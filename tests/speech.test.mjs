import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ClassroomSpeech } from "../speech.mjs";
import "../replay.js";
import "../replay-view.js";
import "../replay-subtitles.js";
import "../speech-captions.js";

test("course names and previous utterances rank subject-specific terms", () => {
  assert.equal(CourseTerms.detect("电工与电子技术A-第11周"), "电工电子");
  assert.equal(CourseTerms.detect("电工学B-第14周"), "电工电子");
  assert.equal(CourseTerms.detect("模拟电子线路"), "模拟电子");
  assert.equal(CourseTerms.detect("选修课"), "");
  assert.deepEqual(CourseTerms.hints(""), []);
  assert.equal(CourseTerms.hints("概率统计", "我们来推一下贝叶斯公式")[0].term, "贝叶斯公式");
  assert.ok(CourseTerms.hints("电工电子", "相量与阻抗").some(t => t.term === "容抗"));
  assert.ok(!CourseTerms.hints("理论力学", "相量与阻抗").some(t => t.term === "容抗"));
});

test("the master and classroom remain distinct when source order changes", () => {
  const ppt = { scene: "PPT", name: "投影" };
  const teacher = { scene: "TEACHER", name: "教师" };
  assert.deepEqual(replaySources([teacher, ppt]), { ppt, teacher, master: ppt });
  assert.equal(replaySources([teacher]).ppt, undefined);
  assert.equal(replaySources([teacher]).master, teacher);
  assert.equal(replaySources([ppt]).teacher, undefined);
});

test("only known MP4 sources and aligned offsets reach the audio decoder", async () => {
  const service = new ClassroomSpeech("unused");
  const signal = new AbortController().signal;
  service.remember({ liveId: "a", channels: [
    { key: "teacher", mediaType: "mp4", url: "https://example.org/media.mp4" },
    { key: "other", mediaType: "hls", url: "https://example.org/live.m3u8" },
  ] });
  const run = (source, offset = 0) => service.transcribe({ id: "a", source, offset }, {}, signal);
  await assert.rejects(run("other"), /MP4/);
  await assert.rejects(run("teacher", -12), /转写位置/);
  await assert.rejects(run("teacher", 1.5), /转写位置/);
  service.clear();
  await assert.rejects(run("teacher"), /MP4/);
  assert.equal(service.active, 0);
});

function setup(t, detail = {}) {
  const elements = new Map();
  class Control extends EventTarget {
    replaceChildren(first) { this.value = first.value; }
    add() {}
    querySelector() { return this; }
  }
  t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected request"); });
  const requests = [];
  globalThis.fetch.mock.mockImplementation((url, { body, signal }) => new Promise(resolve => {
    requests.push({ url, signal, body: body && JSON.parse(body), resolve });
  }));
  globalThis.document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Control());
      return elements.get(id);
    },
  };
  globalThis.Option = class { constructor(label, value) { this.value = value; } };
  const video = Object.assign(new EventTarget(), { currentTime: 1, duration: 600, paused: false });
  const output = [];
  const captions = new ReplayCaptions({
    video, detail: { id: "lesson", name: "电工与电子技术", ...detail }, source: "mic",
    subtitles: new ReplaySubtitleController({ video }), enabled: true,
    render: (...line) => output.push(line),
  });
  t.after(() => {
    captions.destroy();
    delete globalThis.Option;
    delete globalThis.document;
  });
  const deliver = async (index, text) => {
    requests[index].resolve({ ok: true, json: async () => ({ cues: [{ start: 0, end: 3, text }] }) });
    await nextTurn();
  };
  return { captions, video, output, requests, deliver, elements };
}

test("automatic captions use the mic, prefetch, ignore stale responses and clear on silence", async t => {
  const { video, requests, deliver, output, captions } = setup(t);
  assert.deepEqual(requests[0].body, {
    id: "lesson", source: "mic", offset: 0, subject: "电工电子", context: "",
  });
  await deliver(0, "相量");
  assert.equal(output.at(-1)[2], "相量");
  assert.equal(requests[1].body.offset, 12);
  assert.equal(requests[1].body.context, "相量");
  video.currentTime = 121;
  video.dispatchEvent(new Event("seeked"));
  assert.ok(requests[1].signal.aborted);
  await deliver(1, "旧片段");
  assert.equal(requests[2].body.offset, 120);
  await deliver(2, "新片段");
  assert.equal(output.at(-1)[2], "新片段");
  video.currentTime = 128;
  video.dispatchEvent(new Event("timeupdate"));
  assert.equal(output.at(-1)[2], "");
  captions.setEnabled(false);
  assert.ok(requests[3].signal.aborted);
  video.currentTime = 121;
  captions.setEnabled(true);
  assert.equal(output.at(-1)[2], "新片段");
});

test("switching subject discards the previous vocabulary and reprocesses the current window", async t => {
  const { elements, requests, output, deliver } = setup(t);
  const subject = elements.get("replaySubject");
  subject.value = "模拟电子";
  subject.dispatchEvent(new Event("change"));
  assert.ok(requests[0].signal.aborted);
  assert.equal(requests[1].body.subject, "模拟电子");
  await deliver(0, "旧词");
  await deliver(1, "静态工作点");
  assert.equal(output.at(-1)[2], "静态工作点");
});

test("platform and manually imported cues override recognition at the current playback time", async t => {
  const { captions, requests, output } = setup(t, { subtitles: "https://example.org/lesson.vtt" });
  assert.equal(requests[0].url, "https://example.org/lesson.vtt");
  const file = text => ({ name: "sample.vtt", ok: true,
    text: async () => "WEBVTT\n\n00:00.000 --> 00:03.000\n" + text });
  requests[0].resolve(file("平台轨道"));
  await nextTurn();
  assert.equal(output.at(-1)[2], "平台轨道");
  await captions.importFile(file("手工轨道"));
  assert.equal(output.at(-1)[2], "手工轨道");
  assert.equal(requests.length, 1);
});
