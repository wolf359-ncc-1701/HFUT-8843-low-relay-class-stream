import assert from "node:assert/strict";
import test from "node:test";

class FakeMedia {
  constructor(src = "") {
    this.src = src;
    this.currentTime = 0;
    this.duration = 6239;
    this.readyState = 4;
    this.paused = true;
    this.muted = false;
    this.volume = 1;
    this.playbackRate = 1;
    this.playCalls = 0;
    this.pauseCalls = 0;
    this.listeners = new Map();
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    this.listeners.set(type, listeners.filter((item) => item !== listener));
  }

  dispatch(type) {
    for (const listener of this.listeners.get(type) || []) {
      listener({ type, target: this });
    }
  }

  async play() {
    this.playCalls += 1;
    this.paused = false;
    this.dispatch("play");
  }

  pause() {
    this.pauseCalls += 1;
    this.paused = true;
    this.dispatch("pause");
  }

  load() {}

  removeAttribute(name) {
    if (name === "src") this.src = "";
  }
}

class FakeAudioParam {
  constructor(value = 0) {
    this.value = value;
  }

  setValueAtTime(value) {
    this.value = value;
  }

  linearRampToValueAtTime(value) {
    this.value = value;
  }
}

class FakeAudioNode {
  constructor(kind) {
    this.kind = kind;
    this.connections = [];
    this.gain = new FakeAudioParam(1);
    this.frequency = new FakeAudioParam(350);
    this.Q = new FakeAudioParam(1);
    this.threshold = new FakeAudioParam(-24);
    this.knee = new FakeAudioParam(18);
    this.ratio = new FakeAudioParam(3);
    this.attack = new FakeAudioParam(0.003);
    this.release = new FakeAudioParam(0.2);
    this.port = { postMessage() {} };
  }

  connect(target) {
    this.connections.push(target);
    return target;
  }

  disconnect() {
    this.connections = [];
  }
}

class FakeAudioContext {
  constructor() {
    this.state = "running";
    this.sampleRate = 48000;
    this.currentTime = 0;
    this.destination = new FakeAudioNode("destination");
    this.nodes = [];
    this.workletModules = [];
    this.audioWorklet = {
      addModule: async (url) => {
        this.workletModules.push(url);
      },
    };
  }

  createMediaElementSource(media) {
    const node = new FakeAudioNode("media-source");
    node.media = media;
    this.nodes.push(node);
    return node;
  }

  createBiquadFilter() {
    const node = new FakeAudioNode("filter");
    this.nodes.push(node);
    return node;
  }

  createGain() {
    const node = new FakeAudioNode("gain");
    this.nodes.push(node);
    return node;
  }

  createDynamicsCompressor() {
    const node = new FakeAudioNode("compressor");
    this.nodes.push(node);
    return node;
  }

  async resume() {
    this.state = "running";
  }
}

class FakeAudioWorkletNode extends FakeAudioNode {
  constructor(context, name, options) {
    super(`worklet:${name}`);
    this.context = context;
    this.options = options;
    context.nodes.push(this);
  }
}

async function loadAudioApi() {
  await import("../replay-audio.js");
  assert.equal(typeof globalThis.ReplayAudioMixer, "function");
  return globalThis.ReplayAudioMixer;
}

async function loadSubtitleApi() {
  await import("../replay-subtitles.js");
  assert.equal(typeof globalThis.ReplaySubtitleController, "function");
  return globalThis.ReplaySubtitleController;
}

test("ReplayAudioMixer keeps visible and classroom videos synchronized", async () => {
  const ReplayAudioMixer = await loadAudioApi();
  const visibleVideo = new FakeMedia("ppt.mp4");
  const audioVideo = new FakeMedia("teacher-audio.mp4");
  const mixer = new ReplayAudioMixer({ visibleVideo, audioVideo, mode: "original" });

  await mixer.play();
  assert.equal(visibleVideo.playCalls, 1);
  assert.equal(audioVideo.playCalls, 1);
  assert.equal(visibleVideo.muted, true);
  assert.equal(audioVideo.muted, false);

  visibleVideo.currentTime = 20;
  audioVideo.currentTime = 18.8;
  const stats = mixer.syncNow();
  assert.equal(audioVideo.currentTime, 20);
  assert.equal(stats.hardSeeks, 1);

  mixer.seek(42.5);
  assert.equal(visibleVideo.currentTime, 42.5);
  assert.equal(audioVideo.currentTime, 42.5);

  mixer.setPlaybackRate(1.5);
  assert.equal(visibleVideo.playbackRate, 1.5);
  assert.equal(audioVideo.playbackRate, 1.5);

  mixer.pause();
  assert.equal(visibleVideo.paused, true);
  assert.equal(audioVideo.paused, true);

  visibleVideo.src = "teacher-visible.mp4";
  await visibleVideo.play();
  assert.equal(audioVideo.src, "teacher-audio.mp4");
  assert.equal(audioVideo.paused, false);

  mixer.destroy();
});

test("ReplayAudioMixer creates real Web Audio processing and an AudioWorklet gate", async () => {
  const ReplayAudioMixer = await loadAudioApi();
  const visibleVideo = new FakeMedia("ppt.mp4");
  const audioVideo = new FakeMedia("teacher-audio.mp4");
  const context = new FakeAudioContext();
  const mixer = new ReplayAudioMixer({
    visibleVideo,
    audioVideo,
    mode: "standard",
    audioContextFactory: class {
      constructor() {
        return context;
      }
    },
    AudioWorkletNode: FakeAudioWorkletNode,
    workletUrl: "blob:replay-gate",
  });

  await mixer.setMode("strong");
  const stats = mixer.getStats();
  const filters = context.nodes.filter((node) => node.kind === "filter");
  const compressors = context.nodes.filter((node) => node.kind === "compressor");
  const worklets = context.nodes.filter((node) => node.kind === "worklet:replay-noise-gate");

  assert.ok(filters.length >= 4);
  assert.ok(compressors.length >= 2);
  assert.equal(worklets.length, 1);
  assert.deepEqual(context.workletModules, ["blob:replay-gate"]);
  assert.equal(stats.mode, "strong");
  assert.equal(stats.webAudio, true);
  assert.equal(stats.dspReady, true);
  assert.equal(stats.noiseGate, "worklet");

  mixer.destroy();
});

test("ReplaySubtitleController parses SRT and VTT and switches offset tracks", async () => {
  const ReplaySubtitleController = await loadSubtitleApi();
  const video = new FakeMedia("ppt.mp4");
  const cues = [];
  const controller = new ReplaySubtitleController({
    video,
    onCue: (cue) => cues.push(cue),
  });

  const srt = `1
00:00:01,000 --> 00:00:03,000
第一句

2
00:00:04,500 --> 00:00:06,000
第二句`;
  const vtt = `WEBVTT

NOTE generated by test

cue-1
00:01.000 --> 00:02.500 align:start
VTT 第一句

00:00:03.000 --> 00:00:04.000
VTT 第二句`;

  const srtTrack = controller.loadFromText(srt, { label: "本地 SRT" });
  const vttTrack = controller.loadFromText(vtt, { label: "本地 VTT" });
  assert.equal(srtTrack.cues.length, 2);
  assert.equal(vttTrack.cues.length, 2);
  assert.equal(vttTrack.cues[0].start, 1);
  assert.equal(controller.findCueAt(2).text, "第一句");

  controller.setTrack(vttTrack.id);
  assert.equal(controller.findCueAt(1.5).text, "VTT 第一句");

  controller.setOffset(1);
  video.currentTime = 0.3;
  controller.start();
  await Promise.resolve();
  video.dispatch("timeupdate");
  assert.equal(cues.at(-1)?.text, "VTT 第一句");

  controller.destroy();
});

test("ReplaySubtitleController reports NO_REMOTE_SUBTITLES when no remote URL exists", async () => {
  const ReplaySubtitleController = await loadSubtitleApi();
  const controller = new ReplaySubtitleController({ video: new FakeMedia() });

  await assert.rejects(
    controller.loadFromUrl(""),
    (error) => error.code === "NO_REMOTE_SUBTITLES",
  );
  assert.throws(
    () => ReplaySubtitleController.discoverRemoteTracks({
      resource: { hasVoiceText: false, fileList: [] },
      itemList: [],
    }),
    (error) => error.code === "NO_REMOTE_SUBTITLES",
  );

  controller.destroy();
});
