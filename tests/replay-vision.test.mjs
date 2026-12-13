import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Script } from "node:vm";

const script = new Script(await readFile(new URL("../replay-vision.js", import.meta.url), "utf8"));
const viewScript = new Script(await readFile(new URL("../replay-view.js", import.meta.url), "utf8"));
const near = (value, expected, tolerance = 1e-6) =>
  assert.ok(Math.abs(value - expected) <= tolerance, `${value} should be close to ${expected}`);

// Record the WebGL contract only. No DOM, network, decoder or GPU is required.
function fakeGL(draws) {
  let crop, enhanced;
  const noop = () => {};
  return {
    NO_ERROR: 0, error: 0, uploads: 0, updates: 0, deleted: 0, linked: true,
    sources: [],
    createProgram: () => ({}), createBuffer: () => ({}), createTexture: () => ({}),
    createShader: () => ({}), shaderSource(_, src) { this.sources.push(src); },
    compileShader: noop, attachShader: noop, deleteShader: noop, linkProgram: noop,
    getProgramParameter() { return this.linked; }, useProgram: noop,
    bindBuffer: noop, bufferData: noop, getAttribLocation: () => 0,
    enableVertexAttribArray: noop, vertexAttribPointer: noop,
    bindTexture: noop, texParameteri: noop, getUniformLocation: (_, name) => name,
    texImage2D() { this.uploads++; }, texSubImage2D() { this.updates++; },
    uniform2f: noop, viewport: noop,
    uniform3f(_, x, y, span) { crop = { x, y, span }; },
    uniform1i(_, value) { enhanced = Boolean(value); },
    drawArrays() { draws.push({ ...crop, enhanced }); },
    getError() { return this.error; },
    deleteTexture() { this.deleted++; }, deleteBuffer() { this.deleted++; }, deleteProgram() { this.deleted++; },
  };
}

function setup(t, { gpu = false, raf = false, paused = true } = {}) {
  let now = 0;
  let serial = 0;
  const timers = new Map();
  const frames = new Map();
  const schedule = fn => {
    frames.set(++serial, fn);
    return serial;
  };
  const cancel = id => frames.delete(id);
  const advance = ms => {
    now += ms;
    for (const [id, { fn, due }] of timers) {
      if (due <= now) {
        timers.delete(id);
        fn();
      }
    }
  };
  const video = Object.assign(new EventTarget(), {
    videoWidth: 1280, videoHeight: 720, clientWidth: 960, clientHeight: 540,
    currentTime: 0, readyState: 4, paused, hidden: false,
  });
  if (!raf) {
    video.requestVideoFrameCallback = schedule;
    video.cancelVideoFrameCallback = cancel;
  }
  const draws = [];
  const gl = gpu ? fakeGL(draws) : null;
  const preview = {
    reads: 0,
    drawImage() {},
    getImageData(_, __, w, h) {
      this.reads++;
      if (this.denied) throw new DOMException("origin blocked", "SecurityError");
      const data = new Uint8ClampedArray(4*w*h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const p = 4 * (y*w + x);
          data.fill(this.image(x, y), p, p+3);
          data[p+3] = 255;
        }
      }
      return { data };
    },
    image: () => 60,
  };
  const document = Object.assign(new EventTarget(), {
    createElement: () => ({ getContext: () => preview }),
  });
  const canvas = Object.assign(new EventTarget(), {
    style: { objectFit: "fill" }, ownerDocument: document,
    clientWidth: 960, clientHeight: 540,
    getContext: type => type === "webgl" ? gl : {
      drawImage(source, sx, sy, sw, sh) {
        draws.push({ x: sx/source.videoWidth, y: sy/source.videoHeight,
          span: sw/source.videoWidth, height: sh/source.videoHeight, enhanced: false });
      },
    },
  });
  const window = Object.assign(new EventTarget(), {
    document, performance: { now: () => now },
    requestAnimationFrame: schedule, cancelAnimationFrame: cancel,
    setTimeout(fn, delay) {
      timers.set(++serial, { fn, due: now + delay });
      return serial;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  script.runInNewContext({ window });
  const states = [];
  const vision = new window.ReplayVision({
    video, canvas, onStatus: status => states.push({ ...status }),
  });
  t.after(() => vision.destroy());
  function step(ms = 40, image = preview.image, time = video.currentTime + ms/1000) {
    advance(ms);
    video.currentTime = time;
    preview.image = image;
    assert.equal(frames.size, 1, "one pending frame");
    const [id, fn] = frames.entries().next().value;
    frames.delete(id);
    fn(now, raf ? undefined : { mediaTime: time });
  }
  return {
    vision, video, canvas, document, window, gl, preview, draws, states, frames, timers, advance, step,
    last: () => draws.at(-1), status: () => states.at(-1),
    emit: type => video.dispatchEvent(new Event(type)),
  };
}

test("classic script stays native until a frame and a visible effect are available", t => {
  const f = setup(t, { paused: false });
  const { video, canvas, vision, frames } = f;
  assert.equal(canvas.hidden, true);
  video.readyState = 1;
  vision.setOptions({ visible: true, enhance: true, zoom: 2 });
  assert.equal(frames.size, 0);
  assert.equal(canvas.hidden, true);
  video.readyState = 2;
  f.emit("loadeddata");
  assert.equal(canvas.hidden, false);
  assert.equal(frames.size, 1);
  f.advance(250);
  assert.deepEqual(f.status(), { zoom: 2, enhanced: false, tracking: false });
  vision.setOptions({ zoom: 0 });
  assert.equal(canvas.hidden, true, "no WebGL at 1x uses the video");
  assert.equal(frames.size, 0);
  vision.setOptions({ zoom: 6 });
  near(f.last().span, 1/3);
  near(f.last().height, 1/3);
  vision.setOptions({ visible: false });
  assert.equal(frames.size, 0);
  assert.equal(canvas.hidden, true);
  assert.equal(video.hidden, false);
  assert.equal(video.paused, false);
});

test("a quiet lecture in a small window starts framed on the board", t => {
  const f = setup(t, { paused: false });
  f.vision.setOptions({ visible: true, autoFocus: true, podium: true });
  near(f.last().span, 1 / 1.55);
  near(f.last().y, 0);
  for (let i = 0; i < 8; i++) f.step(130);
  assert.equal(f.status().tracking, false);
  near(f.status().zoom, 1.55);
  f.vision.setOptions({ podium: false });
  for (let i = 0; i < 45; i++) f.step(130);
  assert.equal(f.status().zoom, 1);
});

test("manual focus inverts the displayed crop and keeps the point across zoom changes", t => {
  const f = setup(t);
  const { canvas, vision, frames } = f;
  vision.setOptions({ visible: true, autoFocus: true, zoom: 1 });
  vision.focusAt(0.7, 0.3);
  vision.setOptions({ autoFocus: false, zoom: 2 });
  near(f.last().x, 0.45);
  near(f.last().y, 0.05);
  vision.focusAt(0.2, 0.7);
  near(f.last().x, 0.30);
  near(f.last().y, 0.15);
  vision.setOptions({ zoom: 3 });
  vision.focusAt(1, 0);
  near(f.last().x, 0.55);
  near(f.last().y, 0.4 - 1/3);
  vision.focusAt(1, 0);
  near(f.last().x, 2/3);
  near(f.last().y, 0);
  assert.equal(canvas.hidden, false);
  assert.equal(frames.size, 0, "paused controls redraw without polling");
  assert.equal(f.preview.reads, 1);
});

test("focus uses the full display box and rejects both letterbox and pillarbox bars", t => {
  const f = setup(t);
  const { canvas, video, vision } = f;
  video.clientHeight = 720;
  vision.setOptions({ visible: true, autoFocus: true, zoom: 2 });
  vision.focusAt(0.7, 0.05);
  assert.equal(f.draws.length, 0);
  vision.focusAt(0.7, 0.35);
  near(f.last().x, 0.45);
  near(f.last().y, 0.05);
  canvas.clientWidth = 1920;
  vision.focusAt(0.1, 0.5);
  assert.equal(f.draws.length, 1);
  vision.focusAt(0.35, 0.5);
  near(f.last().x, 0.30);
  near(f.last().y, 0.05);
});

test("WebGL oversamples 720p, reuses the texture and switches to a plain crop", t => {
  const f = setup(t, { gpu: true, paused: false });
  const { vision, canvas, gl } = f;
  vision.setOptions({ visible: true, enhance: true });
  assert.equal(canvas.width, 1920);
  assert.equal(canvas.height, 1080);
  assert.deepEqual(f.status(), { zoom: 1, enhanced: true, tracking: false });
  assert.equal(gl.sources.length, 2);
  assert.equal(f.last().enhanced, true);
  f.step();
  f.step();
  assert.equal(gl.uploads, 1);
  assert.equal(gl.updates, 2);
  assert.equal(f.preview.reads, 0, "no CPU readback for GPU-only playback");
  vision.setOptions({ zoom: 2.5, enhance: false });
  near(f.last().x, 0.3);
  near(f.last().span, 0.4);
  assert.equal(f.last().enhanced, false);
  f.video.videoWidth = 3840;
  f.video.videoHeight = 2160;
  f.emit("resize");
  assert.equal(gl.uploads, 2);
  assert.ok(canvas.width * canvas.height < 3010000);
  vision.setOptions({ zoom: 1, enhance: true });
  assert.equal(canvas.hidden, true, "avoid downsampling a native 4K panorama");
  vision.destroy();
  assert.equal(gl.deleted, 3);
});

const subject = (left, height = 14) => (x, y) =>
  x >= left && x < left+9 && y >= 13 && y < 13+height ? 180 : 60;
function followSubject(f, n = 16, left = 65, height = 14) {
  for (let i = 0; i < n; i++) f.step(130, subject(left + (i % 2)*3, height));
}

test("auto framing confirms local motion, pans gradually and holds through a brief stop", t => {
  const f = setup(t, { paused: false, gpu: true });
  f.vision.setOptions({ visible: true, autoFocus: true, enhance: true, zoom: 3 });
  followSubject(f, 2);
  assert.equal(f.last().span, 1);
  followSubject(f);
  assert.equal(f.status().tracking, true);
  assert.ok(f.status().zoom > 1.8 && f.status().zoom <= 2.4);
  const frame = f.last();
  assert.ok(frame.x + frame.span/2 > 0.65);
  assert.ok(frame.y + frame.span/2 < 0.45);
  for (let i = 1; i < f.draws.length; i++) {
    const prev = f.draws[i-1], curr = f.draws[i];
    assert.ok(Math.abs(curr.x + curr.span/2 - prev.x - prev.span/2) < 0.05);
    assert.ok(Math.abs(1/curr.span - 1/prev.span) < 0.32);
    assert.ok(curr.x >= 0 && curr.y >= 0 && curr.x + curr.span <= 1 && curr.y + curr.span <= 1);
  }
  for (let i = 0; i < 10; i++) f.step(130);
  assert.equal(f.status().tracking, true);
  f.video.paused = true;
  f.emit("pause");
  assert.equal(f.frames.size, 0);
  const paused = f.last();
  f.advance(30000);
  f.emit("resize");
  assert.deepEqual(f.last(), paused);
  f.video.paused = false;
  f.emit("playing");
  for (let i = 0; i < 58; i++) f.step(130);
  assert.equal(f.last().span, 1);
  assert.equal(f.status().tracking, false);
});

test("promoting the room holds the last focal point at 1.3x even when motion moves away", t => {
  const f = setup(t, { gpu: true, paused: false });
  f.vision.setOptions({ visible: true, autoFocus: true, podium: true, enhance: true });
  followSubject(f, 20, 49);
  assert.equal(f.status().tracking, true);
  const prior = f.last();
  const center = prior.x + prior.span / 2;
  assert.ok(center > 0.52);
  f.vision.setOptions({ autoFocus: false, podium: false, zoom: 1.3 });
  const fixed = f.last();
  near(fixed.span, 1 / 1.3);
  near(fixed.x + fixed.span / 2, Math.min(center, 1 - fixed.span / 2));
  const reads = f.preview.reads;
  followSubject(f, 30, 5);
  assert.equal(f.status().tracking, false);
  assert.equal(f.preview.reads, reads);
  assert.deepEqual(f.last(), fixed);
});

test("PiP swap freezes the room, preserves the corner, and restores automatic or manual framing", t => {
  const f = setup(t, { paused: false });
  const context = { document: { getElementById: () => ({}) }, clearTimeout };
  viewScript.runInNewContext(context);
  const panel = () => ({
    classList: {
      remove(...names) { for (const name of names) delete this[name]; },
      toggle(name, active) { this[name] = active; },
      contains(name) { return !!this[name]; },
    },
    querySelector() { return { append() {} }; },
  });
  const room = panel(), screen = panel();
  const view = Object.assign(Object.create(context.ReplayView.prototype), {
    vision: f.vision, room, screen, panel: room, points: new Map(), width: 0.45,
    stage: { clientWidth: 1000, clientHeight: 600, style: { setProperty(k, v) { this[k] = v; } } },
    corner: { right: false, bottom: false }, swapButton: { setAttribute() {} },
    enhance: { checked: true }, auto: { checked: true }, zoom: { value: 1.6 },
  });
  view.show("pip");
  const position = { ...view.stage.style };
  view.swap();
  assert.equal(screen.classList.contains("pip-window"), true);
  assert.equal(room.classList.contains("pip-window"), false);
  assert.deepEqual(view.stage.style, position);
  assert.equal(f.vision.autoFocus, false);
  near(f.last().span, 1 / 1.3);
  view.show("classroom");
  assert.equal(f.vision.autoFocus, false);
  view.show("pip");
  view.swap();
  assert.equal(room.classList.contains("pip-window"), true);
  assert.equal(f.vision.autoFocus, true);
  view.auto.checked = false;
  view.zoom.value = 2.2;
  view.refreshCamera();
  view.swap();
  view.swap();
  assert.equal(f.vision.autoFocus, false);
  near(f.last().span, 1 / 2.2);
});

test("activity extent controls automatic zoom, and a manual lock persists until explicit autoFocus", t => {
  const f = setup(t, { paused: false });
  f.vision.setOptions({ visible: true, autoFocus: true, zoom: 2 });
  followSubject(f, 20, 63, 24);
  assert.equal(f.status().tracking, true);
  assert.ok(f.status().zoom > 1.15 && f.status().zoom < 1.6);
  const old = f.last();
  f.vision.focusAt(0.4, 0.5);
  const locked = f.last();
  near(locked.span, 0.5);
  near(locked.x, old.x + old.span*0.4 - 0.25);
  const reads = f.preview.reads;
  f.vision.setOptions({ enhance: true });
  followSubject(f, 16, 15);
  assert.deepEqual(f.last(), locked);
  assert.equal(f.status().tracking, false);
  assert.equal(f.preview.reads, reads);
  f.vision.setOptions({ autoFocus: true });
  followSubject(f, 20, 15);
  assert.equal(f.status().tracking, true);
  assert.ok(f.status().zoom > 1.8);
  assert.ok(f.last().x + f.last().span/2 < 0.32);
});

test("a moving lecturer stays in frame across the board despite a distant two-frame distraction", t => {
  const f = setup(t, { gpu: true, paused: false });
  f.vision.setOptions({ visible: true, autoFocus: true, enhance: true });
  const centers = [];
  for (let i = 0; i < 56; i++) {
    const left = 13 + i;
    const person = subject(left);
    f.step(130, (x, y) => {
      if (i === 15 && x >= 70 && x < 84 && y >= 12 && y < 33) return 245;
      return person(x, y);
    });
    const { x, span } = f.last();
    centers.push(x + span/2);
    if (i > 9) {
      assert.ok(left/96 > x && (left+9)/96 < x+span, "entire subject remains visible");
      assert.equal(f.status().tracking, true);
    }
  }
  assert.ok(centers[12] < 0.35);
  assert.ok(centers[20] < 0.45);
  assert.ok(centers.at(-1) > 0.65);
});

test("exposure flicker, low-level noise, isolated specks and the bottom row never take focus", t => {
  const f = setup(t, { paused: false });
  f.vision.setOptions({ visible: true, autoFocus: true });
  for (let i = 0; i < 40; i++) {
    f.step(130, (x, y) => {
      if (x === 48 + i%2 && y === 20) return 255;
      if (x > 22 && x < 39 && y > 44) return i%2 ? 10 : 220;
      return 60 + (i%2)*35 + (x*7 + y*11 + i*3)%11;
    });
  }
  assert.equal(f.draws.length, 0);
  assert.equal(f.canvas.hidden, true);
  assert.deepEqual(f.states, [{ zoom: 1, enhanced: false, tracking: false }]);
  followSubject(f);
  assert.equal(f.status().tracking, true);
  // A full slide transition should release a previous target immediately.
  f.step(130, (x, y) => (x+y)%2 ? 0 : 255);
  f.advance(250);
  assert.equal(f.status().tracking, false);
});

test("seeking hides stale frames, ignores a late callback and rebuilds from paused seeked", t => {
  const f = setup(t, { gpu: true, paused: false });
  f.vision.setOptions({ visible: true, autoFocus: true, enhance: true });
  followSubject(f);
  assert.equal(f.status().tracking, true);
  const late = f.frames.values().next().value;
  f.video.seeking = true;
  f.emit("seeking");
  assert.equal(f.canvas.hidden, true);
  assert.equal(f.frames.size, 0);
  f.video.currentTime = 63;
  f.video.seeking = false;
  f.video.paused = true;
  f.emit("seeked");
  late(3000, { mediaTime: 1 });
  f.advance(250);
  assert.equal(f.frames.size, 0);
  assert.equal(f.canvas.hidden, false);
  assert.equal(f.last().span, 1);
  assert.deepEqual(f.status(), { zoom: 1, enhanced: true, tracking: false });
  f.emit("emptied");
  assert.equal(f.canvas.hidden, true);
});

test("a paused seek gets one paint retry when the decoder has no drawable frame yet", t => {
  const f = setup(t, { gpu: true });
  f.vision.setOptions({ visible: true, enhance: true });
  const upload = f.gl.texSubImage2D;
  f.gl.texSubImage2D = () => { throw new DOMException("not ready", "InvalidStateError"); };
  f.emit("seeked");
  assert.equal(f.canvas.hidden, true);
  f.gl.texSubImage2D = upload;
  f.step(16, undefined, 0);
  assert.equal(f.canvas.hidden, false);
  assert.equal(f.frames.size, 0);
  f.gl.texSubImage2D = f.gl.texImage2D = () => { throw new DOMException("not ready", "InvalidStateError"); };
  f.emit("seeked");
  f.step(16, undefined, 0);
  assert.equal(f.canvas.hidden, true);
  assert.equal(f.frames.size, 0, "a persistent error must not lead to a retry loop");
});

test("rAF fallback skips duplicates, bounds preview and status rates and suspends in background", t => {
  const f = setup(t, { gpu: true, raf: true, paused: false });
  f.vision.setOptions({ visible: true, autoFocus: true, enhance: true });
  for (let i = 0; i < 5; i++) f.step(40, undefined, 0);
  assert.equal(f.draws.length, 1);
  for (let i = 0; i < 150; i++) f.step(16, subject(20 + Math.floor(i/8)%2 * 4));
  assert.ok(f.draws.length <= 77 && f.draws.length > 60);
  assert.ok(f.preview.reads < 22 && f.preview.reads > 10);
  assert.ok(f.states.length < 12 && f.states.length > 3);
  f.document.hidden = true;
  f.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(f.frames.size, 0);
  assert.equal(f.canvas.hidden, true);
  f.document.hidden = false;
  f.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(f.frames.size, 1);
  f.vision.setOptions({ visible: false });
  f.advance(250);
  assert.deepEqual(f.status(), { zoom: 1, enhanced: false, tracking: false });
});

test("unreadable media falls back once, leaving the output clean for a new source", t => {
  const f = setup(t, { paused: false });
  f.preview.denied = true;
  f.vision.setOptions({ visible: true, zoom: 2 });
  f.emit("playing");
  f.emit("canplay");
  assert.equal(f.preview.reads, 1);
  assert.equal(f.draws.length, 0);
  assert.equal(f.frames.size, 0);
  assert.equal(f.canvas.hidden, true);
  f.emit("loadstart");
  f.preview.denied = false;
  f.emit("loadeddata");
  assert.equal(f.preview.reads, 2);
  assert.equal(f.canvas.hidden, false);
  assert.equal(f.frames.size, 1);
});

test("shader link and initial texture errors leave the original video uncovered", t => {
  for (const failure of [{ linked: false }, { error: 1281 }]) {
    const f = setup(t, { gpu: true, paused: false });
    Object.assign(f.gl, failure);
    f.vision.setOptions({ visible: true, enhance: true });
    assert.equal(f.canvas.hidden, true);
    assert.equal(f.frames.size, 0);
    assert.equal(f.gl.deleted, 3);
    assert.deepEqual(f.status(), { zoom: 1, enhanced: false, tracking: false });
  }
});

test("context restoration redraws and destroy is final, including queued status and resize events", t => {
  const f = setup(t, { gpu: true, paused: false });
  f.vision.setOptions({ visible: true, zoom: 2, enhance: true });
  const lost = new Event("webglcontextlost", { cancelable: true });
  f.canvas.dispatchEvent(lost);
  assert.ok(lost.defaultPrevented);
  assert.equal(f.canvas.hidden, true);
  assert.equal(f.frames.size, 0);
  f.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.equal(f.canvas.hidden, false);
  assert.equal(f.gl.uploads, 2);
  const late = f.frames.values().next().value;
  const count = f.draws.length;
  f.vision.destroy();
  f.vision.destroy();
  late(600, { mediaTime: 0.6 });
  f.emit("playing");
  f.window.dispatchEvent(new Event("resize"));
  f.vision.setOptions({ visible: true, zoom: 3 });
  f.vision.focusAt(0, 1);
  f.advance(1000);
  assert.equal(f.timers.size, 0);
  assert.equal(f.states.length, 1);
  assert.equal(f.frames.size, 0);
  assert.equal(f.draws.length, count);
  assert.equal(f.canvas.hidden, true);
  assert.equal(f.canvas.style.objectFit, "fill");
});
