import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import test from "node:test";
import { runInNewContext } from "node:vm";
import "../replay-audio.js";
import "../replay-subtitles.js";

class Media extends EventTarget {
  currentTime = 0;
  duration = 100;
  readyState = 4;
  playbackRate = 1;
  paused = true;
  muted = false;
  volume = 0.36;
  plays = 0;

  emit(type) {
    this.dispatchEvent(new Event(type));
  }

  async play() {
    this.plays++;
    this.paused = false;
    this.emit("play");
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.emit("pause");
  }
}

function setup(t, options = {}) {
  const master = new Media();
  const teacher = new Media();
  const mixer = new ReplayAudioMixer({ visibleVideo: master, audioVideo: teacher, ...options });
  t.after(() => mixer.destroy());
  return { master, teacher, mixer };
}

class AudioNode {
  outputs = [];
  constructor() {
    for (const name of ["gain", "frequency", "Q", "threshold", "attack", "release", "knee", "ratio"]) {
      this[name] = {
        value: 1,
        setValueAtTime(value) { this.value = value; },
        linearRampToValueAtTime(value, end) {
          this.value = value;
          this.end = end;
        },
      };
    }
  }

  connect(node) {
    this.outputs.push(node);
  }

  disconnect() {
    this.outputs.length = 0;
  }
}

class Context {
  currentTime = 12;
  destination = new AudioNode();
  state = "running";
  audioWorklet = {
    addModule: async (url) => {
      // Execute exactly the generated worklet, while the blob is still live.
      const source = await resolveObjectURL(url).text();
      runInNewContext(source, {
        sampleRate: this.sampleRate,
        AudioWorkletProcessor: class { port = {}; },
        registerProcessor: (name, Processor) => {
          assert.equal(name, "replay-noise-gate");
          this.Processor = Processor;
        },
      });
    },
  };

  constructor(sampleRate = 48000) { this.sampleRate = sampleRate; }
  createMediaElementSource(media) {
    assert.equal(this.media, undefined);
    this.media = media;
    return new AudioNode();
  }
  createGain() { return new AudioNode(); }
  createBiquadFilter() { return new AudioNode(); }
  createDynamicsCompressor() { return new AudioNode(); }
  createWaveShaper() { return this.guard = new AudioNode(); }
  close() { this.state = "closed"; }
}

class WorkletNode extends AudioNode {
  constructor(context, name, options) {
    super();
    assert.equal(name, "replay-noise-gate");
    const processor = context.processor = new context.Processor(options);
    this.port = { postMessage: (data) => processor.port.onmessage({ data }) };
  }
}

async function setupGraph(t, mode, context = new Context()) {
  const state = setup(t, { audioContextFactory: () => context, AudioWorkletNode: WorkletNode });
  await state.mixer.setMode(mode);
  return { ...state, context, processor: context.processor };
}

function render(processor, left, right) {
  const out = [new Float32Array(left.length), new Float32Array(left.length)];
  for (let i = 0; i < left.length; i += 128) {
    const input = [left.subarray(i, i + 128)];
    if (right) input.push(right.subarray(i, i + 128));
    const output = out.map((channel) => channel.subarray(i, i + 128));
    assert.equal(processor.process([input], [output]), true);
  }
  return out;
}

function amplitude(samples, start, length, hz, rate) {
  let sine = 0, cosine = 0;
  for (let i = start; i < start + length; i++) {
    const angle = 2 * Math.PI * i * hz / rate;
    sine += samples[i] * Math.sin(angle);
    cosine += samples[i] * Math.cos(angle);
  }
  return 2 * Math.hypot(sine, cosine) / length;
}

function rms(samples) {
  return Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
}

test("both modes suppress a louder stationary band without gating a quiet onset in another", async (t) => {
  const rate = 48000;
  const signal = Float32Array.from({ length: 3 * rate }, (_, i) => {
    const hum = 0.012 * Math.sin(2 * Math.PI * 187.5 * i / rate);
    // Below the previous -52 dB gate, including on the first syllable.
    const voice = i >= 2 * rate ? 0.0015 * Math.sin(2 * Math.PI * 1500 * i / rate) : 0;
    return hum + voice;
  });
  const residual = {};
  for (const mode of ["standard", "strong"]) {
    const { processor } = await setupGraph(t, mode);
    const [out, right] = render(processor, signal);
    const onset = 2 * rate + 1024;
    const voice = amplitude(out, onset, 0.08 * rate, 1500, rate) / 0.0015;
    const noise = amplitude(out, onset, 0.24 * rate, 187.5, rate) / 0.012;
    t.diagnostic(`${mode}: hum ${(20 * Math.log10(noise)).toFixed(1)} dB, onset ${(100 * voice).toFixed(1)}%`);
    assert.ok(voice > 0.9 && voice < 1.05);
    assert.ok(noise > 0.1 && noise < 0.5);
    assert.ok(out.every((x, i) => Number.isFinite(x) && Math.abs(x - right[i]) < 1e-6));
    residual[mode] = noise;
  }
  assert.ok(residual.strong < residual.standard * 0.8);
});

test("the estimate follows a changed broadband floor and a seek flushes both stereo tails", async (t) => {
  const rate = 32000;
  const { processor, mixer } = await setupGraph(t, "strong", new Context(rate));
  let seed = 47;
  const noise = Float32Array.from({ length: rate * 5 }, (_, i) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return (seed / 2 ** 31 - 1) * (i < rate * 2 ? 0.001 : 0.02);
  });
  const [left, right] = render(processor, noise, new Float32Array(noise.length));
  const ratio = (offset) => {
    const start = offset * rate;
    return rms(left.subarray(start + 512, start + 512 + 6400)) / rms(noise.subarray(start, start + 6400));
  };
  t.diagnostic(`broadband RMS gain before / at / after change: ${[1.7, 2, 4.7].map(i => ratio(i).toFixed(3)).join(" / ")}`);
  assert.ok(ratio(1.7) < 0.5);
  assert.ok(ratio(2) > 0.8);
  assert.ok(ratio(4.7) < 0.5);
  assert.ok(rms(right) < 1e-7);
  mixer.seek(18);
  const silence = render(processor, new Float32Array(1024));
  assert.ok(silence.every((channel) => channel.every((x) => x === 0)));
});

test("dry path bypasses all DSP, mode changes ramp and only the wet path limits peaks", async (t) => {
  const { teacher, mixer, context } = await setupGraph(t, "原声");
  const graph = mixer.graph;
  assert.equal(context.media, teacher);
  assert.ok(graph.source.outputs.includes(graph.bypassGain));
  assert.deepEqual(graph.bypassGain.outputs, [graph.outputGain]);
  assert.deepEqual(graph.outputGain.outputs, [context.destination]);
  assert.equal(graph.bypassGain.gain.value, 1);
  assert.equal(graph.processedGain.gain.value, 0);
  await mixer.setMode("强增强");
  assert.equal(graph.bypassGain.gain.value, 0);
  assert.equal(graph.processedGain.gain.value, 1);
  assert.ok(graph.processedGain.gain.end > context.currentTime);
  assert.equal(graph.bypassGain.gain.end, graph.processedGain.gain.end);
  assert.equal(context.processor.strong, true);
  assert.deepEqual(graph.limiter.outputs, [context.guard]);
  assert.deepEqual(context.guard.outputs, [graph.processedGain]);
  const curve = context.guard.curve;
  assert.equal(curve[3072], 0.5);
  assert.ok(curve.every((x, i) => Math.abs(x) < 0.96 && (!i || x >= curve[i - 1])));
  teacher.seeking = true;
  teacher.emit("seeking");
  assert.equal(graph.outputGain.gain.value, 0);
  teacher.seeking = false;
  teacher.emit("seeked");
  assert.equal(graph.outputGain.gain.value, 1);
  assert.ok(graph.outputGain.gain.end > context.currentTime);
  await mixer.setMode("标准");
  assert.equal(context.processor.strong, false);
  graph.gate.onprocessorerror();
  assert.equal(graph.bypassGain.gain.value, 1);
  assert.equal(graph.processedGain.gain.value, 0);
  assert.equal(mixer.getStats().effectiveMode, "fallback-original");
});

test("failed or cancelled worklet loading never captures native teacher audio", async (t) => {
  const context = new Context();
  context.audioWorklet.addModule = async () => { throw new Error("module unavailable"); };
  const { mixer, teacher } = await setupGraph(t, "standard", context);
  assert.equal(context.media, undefined);
  assert.equal(mixer.getStats().effectiveMode, "fallback-original");
  assert.match(mixer.getStats().fallbackReason, /module unavailable/);
  await mixer.play();
  assert.equal(teacher.paused, false);
  const pending = new Context();
  let finishLoading;
  pending.audioWorklet.addModule = () => new Promise((resolve) => { finishLoading = resolve; });
  const second = setup(t, { audioContextFactory: () => pending, AudioWorkletNode: WorkletNode });
  const switching = second.mixer.setMode("strong");
  second.mixer.destroy();
  finishLoading();
  await switching;
  assert.equal(pending.media, undefined);
  assert.equal(pending.state, "closed");
});

test("layout changes leave the hidden master in charge of subtitles, audio and volume", async (t) => {
  const { mixer, master, teacher } = await setupGraph(t, "standard");
  assert.equal(teacher.volume, 0.36);
  master.src = teacher.src = "teacher.mp4";
  master.hidden = true;
  teacher.hidden = false;
  teacher.volume = 0.17;
  let cue;
  const subtitles = new ReplaySubtitleController({ video: master, onCue: (item) => { cue = item; } });
  t.after(() => subtitles.destroy());
  subtitles.loadFromText("1\n00:00:02,000 --> 00:00:03,000\nHello");
  subtitles.start();
  await master.play();
  assert.equal(teacher.paused, false);
  master.currentTime = 2.1;
  master.emit("seeking");
  assert.equal(cue.text, "Hello");
  assert.equal(teacher.currentTime, 2.1);
  assert.equal(teacher.paused, true);
  master.emit("seeked");
  assert.equal(teacher.paused, false);
  master.hidden = false;
  teacher.hidden = true;
  master.currentTime = 3.1;
  master.emit("timeupdate");
  assert.equal(cue, null);
  master.muted = false;
  master.emit("volumechange");
  assert.equal(master.muted, true);
  await mixer.setMode("strong");
  await mixer.setMode("原声");
  assert.equal(teacher.volume, 0.17);
  mixer.destroy();
  master.emit("play");
  assert.equal(teacher.paused, true);
  assert.equal(teacher.volume, 0.17);
});

test("pause, seek and native rate changes cancel temporary drift corrections", async (t) => {
  const { mixer, master, teacher } = setup(t);
  await mixer.play();
  mixer.setPlaybackRate(1.5);
  master.currentTime = 9;
  teacher.currentTime = 9.15;
  mixer.syncNow();
  assert.ok(teacher.playbackRate >= 1.44 && teacher.playbackRate < 1.5);
  master.pause();
  assert.equal(teacher.currentTime, 9);
  assert.equal(teacher.playbackRate, 1.5);
  assert.equal(teacher.paused, true);
  master.playbackRate = 0.75;
  master.emit("ratechange");
  assert.equal(teacher.playbackRate, 0.75);
  mixer.seek(20);
  master.emit("seeked");
  assert.equal(teacher.paused, true);
  await mixer.play();
  teacher.currentTime = 19.8;
  mixer.syncNow();
  assert.ok(teacher.playbackRate > 0.75);
  mixer.seek(40);
  assert.equal(teacher.playbackRate, 0.75);
  assert.equal(teacher.currentTime, 40);
  teacher.currentTime = 39;
  teacher.seeking = true;
  mixer.syncNow();
  assert.equal(teacher.currentTime, 39);
  teacher.seeking = false;
  mixer.syncNow();
  assert.equal(teacher.currentTime, 40);
  assert.equal(master.playbackRate, 0.75);
  assert.equal(mixer.seek(200), 100);
  assert.equal(mixer.seek(-1), 0);
});

test("retry the most recent paused seek after late teacher metadata", (t) => {
  const { mixer, teacher } = setup(t);
  teacher.readyState = 0;
  let time = 0;
  Object.defineProperty(teacher, "currentTime", {
    get() { return time; },
    set(value) {
      if (!this.readyState) throw new Error("no metadata");
      time = value;
    },
  });
  mixer.seek(24);
  mixer.seek(32);
  assert.equal(time, 0);
  teacher.readyState = 1;
  teacher.emit("loadedmetadata");
  assert.equal(time, 32);
  assert.equal(teacher.paused, true);
});

test("master buffering freezes audio, seeked cannot restart a paused session", async (t) => {
  const { mixer, master, teacher } = setup(t);
  await mixer.play();
  master.emit("stalled");
  assert.equal(teacher.paused, false);
  master.readyState = 2;
  master.emit("waiting");
  assert.equal(teacher.paused, true);
  master.currentTime = 5.25;
  master.readyState = 4;
  master.emit("canplay");
  master.emit("playing");
  assert.equal(teacher.currentTime, 5.25);
  assert.equal(teacher.paused, false);
  assert.equal(teacher.plays, 2);
  master.currentTime = 12;
  master.emit("seeking");
  master.emit("waiting");
  mixer.pause();
  master.emit("seeked");
  master.emit("playing");
  assert.equal(teacher.paused, true);
  assert.equal(teacher.plays, 2);
});

test("teacher buffering holds the master only until recovery or a user pause", async (t) => {
  const { mixer, master, teacher } = setup(t);
  await mixer.play();
  master.currentTime = 7;
  teacher.currentTime = 6.9;
  teacher.readyState = 2;
  teacher.emit("waiting");
  assert.equal(master.paused, true);
  teacher.readyState = 4;
  teacher.emit("canplay");
  teacher.emit("playing");
  assert.equal(master.paused, false);
  assert.equal(teacher.paused, false);
  assert.equal(teacher.currentTime, 7);
  teacher.readyState = 2;
  teacher.emit("stalled");
  assert.equal(master.paused, true);
  mixer.pause();
  teacher.readyState = 4;
  teacher.emit("canplay");
  assert.equal(master.paused, true);
  assert.equal(teacher.paused, true);
});

test("end and replay realign both clocks and never loop a shorter teacher track", async (t) => {
  const { mixer, master, teacher } = setup(t);
  teacher.duration = 80;
  await mixer.play();
  master.currentTime = teacher.currentTime = 80;
  teacher.pause();
  teacher.emit("ended");
  master.currentTime = 83;
  mixer.syncNow();
  master.emit("playing");
  assert.equal(teacher.currentTime, 80);
  assert.equal(teacher.plays, 1);
  assert.equal(master.paused, false);
  master.currentTime = 100;
  master.pause();
  master.emit("ended");
  await mixer.play();
  assert.equal(master.currentTime, 0);
  assert.equal(teacher.currentTime, 0);
  assert.equal(teacher.paused, false);
  master.currentTime = 15;
  master.emit("ended");
  assert.equal(teacher.paused, true);
  assert.equal(teacher.currentTime, 15);
});

test("a late context resume cannot undo pause, and a failed play stops both tracks", async (t) => {
  const context = new Context();
  let finishResume;
  const resume = new Promise((resolve) => { finishResume = resolve; });
  context.resume = () => resume;
  const { mixer, master, teacher } = await setupGraph(t, "strong", context);
  const pending = mixer.play();
  mixer.pause();
  finishResume();
  await pending;
  assert.equal(master.paused, true);
  assert.equal(teacher.paused, true);
  teacher.play = async () => { throw new Error("play blocked"); };
  await assert.rejects(mixer.play(), { code: "PLAY_ERROR" });
  assert.equal(master.paused, true);
  assert.equal(teacher.paused, true);
  mixer.destroy();
  await assert.rejects(mixer.play(), { code: "DESTROYED" });
});

test("a sustained quiet syllable retains its harmonics and fading tail above broadband noise", async (t) => {
  const rate = 44100;
  const { processor } = await setupGraph(t, "strong", new Context(rate));
  const start = 2 * rate;
  const voice = Float32Array.from({ length: 3 * rate }, (_, i) => {
    const seconds = (i - start) / rate;
    if (seconds <= 0 || seconds >= 0.72) return 0;
    const phase = 2 * Math.PI * (175 * seconds + 12 * seconds * seconds);
    const envelope = Math.min(1, seconds * 80, (0.72 - seconds) / 0.16);
    return 0.001 * envelope * (Math.sin(phase) + 0.6 * Math.sin(3 * phase) + 0.4 * Math.sin(8 * phase));
  });
  let seed = 37;
  const mixture = voice.map((sample) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return sample + 0.001 * (seed / 2 ** 31 - 1);
  });
  const [out] = render(processor, mixture);
  const gain = (from, to) => {
    let original = 0, filtered = 0;
    for (let i = start + Math.round(rate * from); i < start + Math.round(rate * to); i++) {
      original += voice[i] * mixture[i];
      filtered += voice[i] * out[i + 1024];
    }
    return filtered / original;
  };
  const vowel = gain(0.05, 0.56);
  const tail = gain(0.56, 0.72);
  t.diagnostic(`vowel / tail amplitude ratios: ${vowel.toFixed(3)} / ${tail.toFixed(3)}`);
  assert.ok(vowel > 0.85);
  assert.ok(tail > 0.7);
});

test("a paused follower recovers without a seek loop at the playback-rate limits", async (t) => {
  const { mixer, master, teacher } = setup(t);
  await mixer.play();
  master.currentTime = 23;
  teacher.currentTime = 22.8;
  mixer.setPlaybackRate(4);
  mixer.syncNow();
  assert.equal(teacher.currentTime, 23);
  assert.equal(teacher.playbackRate, 4);
  teacher.pause();
  teacher.currentTime = 19;
  mixer.syncNow();
  assert.equal(teacher.paused, false);
  assert.equal(teacher.currentTime, 23);
  assert.equal(teacher.plays, 2);
  mixer.setPlaybackRate(0.25);
  teacher.currentTime = 23.2;
  mixer.syncNow();
  assert.equal(teacher.currentTime, 23);
  assert.equal(teacher.playbackRate, 0.25);
  mixer.seek(master.duration);
  assert.equal(teacher.paused, true);
});

test("teacher metadata and buffering events cannot resurrect playback after a master source reset", async (t) => {
  const { mixer, master, teacher } = setup(t);
  await mixer.play();
  teacher.emit("waiting");
  assert.equal(master.paused, true);
  master.emit("emptied");
  teacher.emit("loadedmetadata");
  teacher.emit("canplay");
  assert.equal(master.paused, true);
  assert.equal(teacher.paused, true);
});
