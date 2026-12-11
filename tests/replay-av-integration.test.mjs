import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("replay page loads the audio mixer and subtitle controller modules", async () => {
  const html = await read("index.html");
  assert.match(html, /replay-audio\.js/);
  assert.match(html, /replay-subtitles\.js/);
});

test("replay mode keeps a visible PPT video and a separate classroom audio video", async () => {
  const app = await read("app.js");
  assert.match(app, /ReplayAudioMixer/);
  assert.match(app, /classroomVideo/);
  assert.match(app, /syncNow/);
});

test("replay exposes noise-reduction modes and subtitle rendering", async () => {
  const html = await read("index.html");
  const app = await read("app.js");
  assert.match(app, /ReplaySubtitleController/);
  assert.match(html, /data-replay-audio-mode/);
  assert.match(html, /replaySubtitleTrack/);
});
