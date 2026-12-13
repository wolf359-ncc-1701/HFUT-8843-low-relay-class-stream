(function installReplayVision(global) {
  "use strict";

  const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
  const fullView = () => ({ x: 0.5, y: 0.5, zoom: 1 });

  // The video texture has its first row at v=0. Invert only the screen Y axis.
  const VERTEX = `
    attribute vec2 position;
    uniform vec3 crop;
    varying highp vec2 uv;
    void main() {
      gl_Position = vec4(position, 0.0, 1.0);
      uv = crop.xy + (position * vec2(0.5, -0.5) + 0.5) * crop.z;
    }
  `;

  // Reconstruct each output sample in source texel space. The 12-tap footprint:
  //     a b
  //   c d e f     d,e,h,i enclose the subpixel sample.
  //   g h i j
  //     k l
  const FRAGMENT = `
    precision highp float;
    varying highp vec2 uv;
    uniform sampler2D frame;
    uniform vec2 size;
    uniform bool enhance;

    float y(vec3 rgb) { return dot(rgb, vec3(0.2126, 0.7152, 0.0722)); }

    // Structure tensor, stored as (xx-yy, 2xy, xx+yy). Opposite gradients
    // reinforce one another on thin strokes, while corners lose directionality.
    vec3 tensor(float x, float y0) {
      return vec3(x*x - y0*y0, 2.0*x*y0, x*x + y0*y0);
    }

    vec4 tap(vec3 color, vec2 d, vec3 metric) {
      // Contract the support across edges and stretch along them. A compact
      // polynomial with a small negative lobe approximates a two-lobe sinc.
      float r2 = min(4.0, dot(metric, vec3(d.x*d.x, d.y*d.y, 2.0*d.x*d.y)));
      float t = 1.0 - 0.25*r2;
      t *= t;
      return vec4(color, 1.0) * ((1.0 - r2)*t*t);
    }

    void main() {
      if (!enhance) {
        gl_FragColor = vec4(texture2D(frame, uv).rgb, 1.0);
        return;
      }
      vec2 p = uv*size - 0.5;
      vec2 sub = fract(p);
      vec2 stepUV = 1.0/size;
      vec2 base = (floor(p) + 0.5)*stepUV;
      vec3 a = texture2D(frame, base + vec2( 0,-1)*stepUV).rgb;
      vec3 b = texture2D(frame, base + vec2( 1,-1)*stepUV).rgb;
      vec3 c = texture2D(frame, base + vec2(-1, 0)*stepUV).rgb;
      vec3 d = texture2D(frame, base).rgb;
      vec3 e = texture2D(frame, base + vec2( 1, 0)*stepUV).rgb;
      vec3 f = texture2D(frame, base + vec2( 2, 0)*stepUV).rgb;
      vec3 g = texture2D(frame, base + vec2(-1, 1)*stepUV).rgb;
      vec3 h = texture2D(frame, base + vec2( 0, 1)*stepUV).rgb;
      vec3 i = texture2D(frame, base + vec2( 1, 1)*stepUV).rgb;
      vec3 j = texture2D(frame, base + vec2( 2, 1)*stepUV).rgb;
      vec3 k = texture2D(frame, base + vec2( 0, 2)*stepUV).rgb;
      vec3 l = texture2D(frame, base + vec2( 1, 2)*stepUV).rgb;

      vec3 s0 = mix(tensor(y(e)-y(c), y(h)-y(a)), tensor(y(f)-y(d), y(i)-y(b)), sub.x);
      vec3 s1 = mix(tensor(y(i)-y(g), y(k)-y(d)), tensor(y(j)-y(h), y(l)-y(e)), sub.x);
      vec3 s = 4.0 * mix(s0, s1, sub.y);
      vec2 n = s.xy * (smoothstep(0.002, 0.065, s.z) / max(0.0001, s.z));
      float scale = 1.0 + 0.18*length(n);
      vec3 metric = vec3(scale, scale, 0.0) + 0.52*vec3(n.x, -n.x, n.y);
      // At a texel center use only its own row/column. Fade neighboring
      // lines in smoothly so that crossing a texel cannot switch the bounds
      // of the anti-ringing clamp abruptly. Exact samples remain unchanged.
      vec2 u = smoothstep(vec2(0.0), vec2(0.24), 1.0-sub);
      vec2 v = smoothstep(vec2(0.0), vec2(0.24), sub);
      vec2 outer = min(u, v);
      vec4 sum = tap(a, vec2( 0,-1)-sub, metric)*(u.x*outer.y) + tap(b, vec2( 1,-1)-sub, metric)*(v.x*outer.y)
               + tap(c, vec2(-1, 0)-sub, metric)*(outer.x*u.y) + tap(d, vec2( 0, 0)-sub, metric)*(u.x*u.y)
               + tap(e, vec2( 1, 0)-sub, metric)*(v.x*u.y) + tap(f, vec2( 2, 0)-sub, metric)*(outer.x*u.y)
               + tap(g, vec2(-1, 1)-sub, metric)*(outer.x*v.y) + tap(h, vec2( 0, 1)-sub, metric)*(u.x*v.y)
               + tap(i, vec2( 1, 1)-sub, metric)*(v.x*v.y) + tap(j, vec2( 2, 1)-sub, metric)*(outer.x*v.y)
               + tap(k, vec2( 0, 2)-sub, metric)*(u.x*outer.y) + tap(l, vec2( 1, 2)-sub, metric)*(v.x*outer.y);

      // Anti-ringing limit per channel. Avoid amplifying low-contrast codec noise.
      vec3 linearRGB = mix(mix(d,e,sub.x), mix(h,i,sub.x), sub.y);
      d = mix(linearRGB, d, u.x*u.y);
      e = mix(linearRGB, e, v.x*u.y);
      h = mix(linearRGB, h, u.x*v.y);
      i = mix(linearRGB, i, v.x*v.y);
      vec3 lo = min(min(d,e), min(h,i));
      vec3 hi = max(max(d,e), max(h,i));
      vec3 estimate = clamp(sum.rgb / max(sum.w, 0.05), lo, hi);
      gl_FragColor = vec4(mix(linearRGB, estimate, 0.92*smoothstep(0.012, 0.07, y(hi-lo))), 1.0);
    }
  `;

  function createRenderer(canvas) {
    const gl = canvas.getContext("webgl", {
      alpha: false, antialias: false, depth: false, stencil: false,
    });
    if (!gl) {
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) throw new Error("Canvas rendering unavailable");
      return {
        gpu: false,
        draw(video, left, top, span) {
          const w = video.videoWidth;
          const h = video.videoHeight;
          ctx.drawImage(video, left*w, top*h, span*w, span*h, 0, 0, canvas.width, canvas.height);
        },
        destroy() {},
      };
    }

    const program = gl.createProgram();
    const buffer = gl.createBuffer();
    const texture = gl.createTexture();
    function destroy() {
      gl.useProgram(null);
      gl.deleteTexture(texture);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    }
    try {
      for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("Vision shader unavailable");
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const position = gl.getAttribLocation(program, "position");
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      const crop = gl.getUniformLocation(program, "crop");
      const size = gl.getUniformLocation(program, "size");
      const enhance = gl.getUniformLocation(program, "enhance");
      let width = 0;
      let height = 0;
      return {
        gpu: true,
        draw(video, left, top, span, enhanced) {
          const resize = width !== video.videoWidth || height !== video.videoHeight;
          if (resize) {
            width = video.videoWidth;
            height = video.videoHeight;
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
            gl.uniform2f(size, width, height);
          } else {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
          }
          gl.viewport(0, 0, canvas.width, canvas.height);
          gl.uniform3f(crop, left, top, span);
          gl.uniform1i(enhance, enhanced ? 1 : 0);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          // Check allocation/upload failures without synchronizing CPU/GPU every frame.
          if (resize && gl.getError() !== gl.NO_ERROR) throw new Error("Video texture unavailable");
        },
        destroy,
      };
    } catch (error) {
      destroy();
      throw error;
    }
  }

  // 3x3 motion blocks in a small, uncropped preview. Never feed a zoomed
  // frame back into the detector: camera motion would look like subject motion.
  const WIDTH = 96;
  const HEIGHT = 54;
  const COLS = WIDTH / 3;
  const ROWS = HEIGHT / 3;
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  class MotionTracker {
    constructor() {
      this.luma = new Uint8Array(WIDTH * HEIGHT);
      this.delta = new Int16Array(this.luma.length);
      this.histogram = new Uint16Array(511);
      this.blocks = new Float32Array(COLS * ROWS);
      this.queue = new Uint16Array(this.blocks.length);
      this.reset();
    }

    reset() {
      this.initialized = false;
      this.target = null;
      this.pending = null;
      this.lastSeen = -Infinity;
    }

    sample(pixels, now, podium) {
      const { luma, delta, histogram, blocks } = this;
      histogram.fill(0);
      for (let i = 0; i < luma.length; i++) {
        const p = i * 4;
        const value = (54 * pixels[p] + 183 * pixels[p+1] + 19 * pixels[p+2]) >> 8;
        delta[i] = value - luma[i];
        histogram[delta[i] + 255]++;
        luma[i] = value;
      }
      if (!this.initialized) {
        this.initialized = true;
        return;
      }

      // Median frame-wide exposure shift ignores local moving foreground.
      let median = 0;
      let count = 0;
      while ((count += histogram[median]) < delta.length / 2) median++;
      const shift = median - 255;
      blocks.fill(0);
      let moving = 0;
      for (let i = 0; i < delta.length; i++) {
        const diff = Math.abs(delta[i] - shift);
        if (diff <= 16) continue;
        moving++;
        const block = Math.floor(i / (WIDTH*3)) * COLS + Math.floor((i % WIDTH) / 3);
        blocks[block] += Math.min(1, (diff - 16) / 32);
      }
      if (moving > delta.length * 0.24) {
        // Scene cuts and large camera moves invalidate the old composition.
        this.target = this.pending = null;
        return;
      }

      const hit = this.bestRegion(podium);
      if (this.target && now - this.lastSeen > (podium ? 4500 : 2200)) this.target = null;
      if (!hit) {
        this.pending = null;
        return;
      }
      if (this.target && distance(hit, this.target) < 0.22) {
        // Dead bands suppress a swaying crop when only hands or a pen move.
        const t = this.target;
        if (Math.abs(hit.x - t.x) > 0.035) t.x += (hit.x - t.x) * 0.42;
        if (Math.abs(hit.y - t.y) > 0.055) t.y += (hit.y - t.y) * 0.26;
        if (Math.abs(hit.zoom - t.zoom) > 0.12) t.zoom += (hit.zoom - t.zoom) * 0.2;
      } else {
        // A new or distant subject needs three consecutive, nearby observations.
        const previous = this.pending;
        hit.hits = previous && distance(hit, previous) < 0.15 ? previous.hits + 1 : 1;
        this.pending = hit;
        if (hit.hits < 3) return;
        this.target = hit;
      }
      this.pending = null;
      this.lastSeen = now;
    }

    bestRegion(podium) {
      const { blocks, queue } = this;
      let best = null;
      let bestScore = 0;
      for (let seed = 0; seed < blocks.length; seed++) {
        if (blocks[seed] < 2) continue;
        let mass = blocks[seed];
        blocks[seed] = 0;
        queue[0] = seed;
        let length = 1;
        let left = COLS, right = 0, top = ROWS, bottom = 0;
        for (let j = 0; j < length; j++) {
          const x = queue[j] % COLS;
          const y = Math.floor(queue[j] / COLS);
          left = Math.min(left, x);
          right = Math.max(right, x + 1);
          top = Math.min(top, y);
          bottom = Math.max(bottom, y + 1);
          // Join the two moving sides of a silhouette across a small static gap.
          for (let row = Math.max(0, y-1); row <= Math.min(ROWS-1, y+1); row++) {
            const reach = row === y ? 4 : 1;
            for (let col = Math.max(0, x-reach); col <= Math.min(COLS-1, x+reach); col++) {
              const index = row * COLS + col;
              if (blocks[index] < 2) continue;
              mass += blocks[index];
              blocks[index] = 0;
              queue[length++] = index;
            }
          }
        }
        const w = (right - left) / COLS;
        const h = (bottom - top) / ROWS;
        const x = (left + right) / (2 * COLS);
        const y = (top + bottom) / (2 * ROWS);
        const nearBoard = podium && y >= 0.13 && y < 0.46;
        if (mass < (nearBoard ? 6 : 12) || h < 0.1 || y < 0.08 || y > 0.8 || w > 0.65) continue;
        if (podium && (y < 0.13 || y > 0.58)) continue;
        const region = { x, y: y - 0.035, zoom: clamp(Math.min(0.5/w, 0.64/h), 1.12, 2.4) };
        // Prefer upright activity near the board over the rows of seated viewers.
        const nearby = this.target && distance(region, this.target) < 0.2;
        const score = Math.sqrt(mass) * Math.min(1, h/0.28) * (y > 0.66 ? 0.35 : 1) * (nearby ? 2 : 1);
        if (score > bestScore) {
          bestScore = score;
          best = region;
        }
      }
      return best;
    }
  }

  function follow(view, target, dt) {
    const goal = target || fullView();
    const speed = goal.zoom > view.zoom ? 0.52 : 0.85;
    view.zoom += (goal.zoom - view.zoom) * (1 - Math.exp(-dt / speed));
    if (Math.abs(goal.zoom - view.zoom) < 0.003) view.zoom = goal.zoom;
    const half = 0.5 / view.zoom;
    const blend = 1 - Math.exp(-dt / 0.32);
    for (const axis of ["x", "y"]) {
      const step = clamp((goal[axis] - view[axis]) * blend, -dt * 0.34, dt * 0.34);
      view[axis] = clamp(view[axis] + step, half, 1 - half);
    }
  }

  const MEDIA_EVENTS = [
    "loadeddata", "canplay", "play", "playing", "pause", "ended", "resize",
    "loadstart", "emptied", "error", "seeking", "seeked",
  ];

  class ReplayVision {
    constructor({ video, canvas, onStatus } = {}) {
      if (!video || !canvas) throw new TypeError("ReplayVision requires video and canvas");
      this.video = video;
      this.canvas = canvas;
      this.document = canvas.ownerDocument || global.document;
      this.onStatus = onStatus;
      this.visible = this.autoFocus = this.enhance = false;
      this.zoom = 1;
      this.anchor = fullView();
      this.tracker = new MotionTracker();
      this._reset();
      this.lastStatusAt = -Infinity;
      canvas.hidden = true;
      if (canvas.style) {
        this.oldFit = canvas.style.objectFit;
        canvas.style.objectFit = "contain";
      }
      for (const type of MEDIA_EVENTS) video.addEventListener(type, this);
      canvas.addEventListener("webglcontextlost", this);
      canvas.addEventListener("webglcontextrestored", this);
      this.document?.addEventListener("visibilitychange", this);
      global.addEventListener?.("resize", this);
      if (global.ResizeObserver) {
        this.observer = new global.ResizeObserver(() => this._refresh());
        this.observer.observe(video);
      }
    }

    setOptions(options = {}) {
      if (this.destroyed) return;
      const wasAuto = this.autoFocus;
      const wasVisible = this.visible;
      const wasPodium = this.podium;
      for (const key of ["visible", "autoFocus", "enhance", "podium"]) {
        if (options[key] !== undefined) this[key] = Boolean(options[key]);
      }
      if (Number.isFinite(Number(options.zoom))) this.zoom = clamp(Number(options.zoom), 1, 3);
      if (wasVisible !== this.visible || wasAuto !== this.autoFocus) this.lastStatus = null;
      if (wasAuto !== this.autoFocus || (wasPodium !== this.podium && this.autoFocus)) {
        if (!this.autoFocus) this.anchor = { ...this.view };
        this._reset();
      }
      this._refresh();
    }

    focusAt(x, y) {
      if (this.destroyed || !Number.isFinite(x) || !Number.isFinite(y)) return;
      // x,y cover the displayed element. Undo centered object-fit:contain,
      // then map the point through the crop that the user actually saw.
      const { canvas, video } = this;
      const element = canvas.hidden ? video : canvas;
      const rect = element.getBoundingClientRect?.();
      const width = rect?.width || element.clientWidth || video.videoWidth;
      const height = rect?.height || element.clientHeight || video.videoHeight;
      if (!width || !height || !video.videoWidth || !video.videoHeight) return;
      const aspect = (width / height) / (video.videoWidth / video.videoHeight);
      const dx = (x - 0.5) * Math.max(1, aspect);
      const dy = (y - 0.5) * Math.max(1, 1 / aspect);
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) return;
      const view = canvas.hidden ? fullView() : this.view;
      this.anchor = { x: view.x + dx / view.zoom, y: view.y + dy / view.zoom };
      if (this.autoFocus) this.lastStatus = null;
      this.autoFocus = false;
      this._reset();
      this._refresh();
      return true;
    }

    handleEvent(event) {
      if (this.destroyed) return;
      switch (event.type) {
        case "webglcontextlost":
          event.preventDefault();
          this.lost = true;
          this.renderer = null;
          break;
        case "webglcontextrestored":
          this.lost = this.failed = false;
          break;
        case "loadstart":
        case "emptied":
          this.probe = null; // A tainted scratch canvas cannot be reused.
          this.failed = false;
          this._reset();
          return this._hide();
        case "error":
        case "seeking":
          this._reset();
          return this._hide();
        case "seeked":
          this._reset();
          break;
      }
      this._refresh();
    }

    _reset() {
      this.tracker.reset();
      this.view = fullView();
      this.elapsed = 0;
      this.lastSample = -Infinity;
      this.lastFrameAt = null;
      this.lastTime = null;
    }

    _cancel() {
      if (!this.pending) return;
      const { id, videoFrame } = this.pending;
      this.pending = null;
      if (videoFrame) this.video.cancelVideoFrameCallback?.(id);
      else global.cancelAnimationFrame?.(id);
    }

    _hide() {
      this._cancel();
      this.canvas.hidden = true;
      this.lastFrameAt = null;
      this._report(false, false);
    }

    _refresh() {
      if (this.destroyed) return;
      this._cancel();
      this._frame(global.performance.now(), this.video.currentTime, "refresh");
    }

    _schedule(retry = false) {
      const { video } = this;
      if (this.destroyed || this.pending || (!retry && (video.paused || video.ended))) return;
      const token = { videoFrame: !retry && typeof video.requestVideoFrameCallback === "function" };
      const next = (now, info) => {
        if (this.pending !== token) return;
        this.pending = null;
        this._frame(now, info?.mediaTime ?? video.currentTime, retry ? "retry" : "playback");
      };
      this.pending = token;
      token.id = token.videoFrame ? video.requestVideoFrameCallback(next) : global.requestAnimationFrame(next);
    }

    _frame(now, time, reason) {
      const { video } = this;
      if (!this.visible || this.document?.hidden || this.failed || this.lost ||
          video.seeking || video.error || video.readyState < 2 || !video.videoWidth || !video.videoHeight ||
          (!this.autoFocus && !this.enhance && this.zoom === 1)) {
        return this._hide();
      }
      const gap = this.lastFrameAt === null ? 0 : now - this.lastFrameAt;
      if (reason === "playback" && (time === this.lastTime || (this.lastFrameAt !== null && gap < 28))) {
        return this._schedule();
      }
      if (this.lastTime !== null && (time < this.lastTime - 0.25 || time > this.lastTime + 1.5)) {
        this._reset();
      }
      const dt = video.paused || this.lastFrameAt === null ? 0 : clamp(gap, 0, 200) / 1000;
      this.lastFrameAt = video.paused ? null : now;
      this.lastTime = time;
      this.elapsed += dt * 1000;
      let enhanced;
      try {
        if (this.autoFocus) {
          if (this.elapsed - this.lastSample >= 125) {
            this.tracker.sample(this._readPreview(), this.elapsed, this.podium);
            this.lastSample = this.elapsed;
          }
          // The rear classroom camera often shows a stationary board above rows of desks.
          const board = this.podium ? { x: 0.5, y: 0.29, zoom: 1.55 } : null;
          const target = this.tracker.target || board;
          if (board && !this.elapsed) this.view = { ...target };
          follow(this.view, target, dt);
        } else {
          const half = 0.5 / this.zoom;
          this.view = {
            x: clamp(this.anchor.x, half, 1-half),
            y: clamp(this.anchor.y, half, 1-half),
            zoom: this.zoom,
          };
        }
        enhanced = this._draw();
      } catch (error) {
        // A blocked origin, invalid texture or missing context must never cover
        // the native video with a stale frame, or retry on every decoded frame.
        this.renderer?.destroy();
        this.renderer = null;
        // The decoder can briefly lack a drawable frame at seeked. Give it
        // one paint cycle even when paused, then wait for another media event.
        this.failed = error?.name !== "InvalidStateError";
        this._hide();
        if (reason !== "retry" && !this.failed) this._schedule(true);
        return;
      }
      if (this.autoFocus || !this.canvas.hidden) this._schedule();
      this._report(enhanced, Boolean(this.autoFocus && this.tracker.target));
    }

    _readPreview() {
      if (!this.probe) {
        const scratch = this.document.createElement("canvas");
        scratch.width = WIDTH;
        scratch.height = HEIGHT;
        this.probe = scratch.getContext("2d", { willReadFrequently: true, alpha: false });
      }
      this.probe.drawImage(this.video, 0, 0, WIDTH, HEIGHT);
      return this.probe.getImageData(0, 0, WIDTH, HEIGHT).data;
    }

    _draw() {
      const { video, canvas, view } = this;
      if (!this.enhance && view.zoom === 1) {
        if (!canvas.hidden) canvas.hidden = true;
        return false;
      }
      this.renderer ||= createRenderer(canvas);
      const w = video.videoWidth;
      const h = video.videoHeight;
      const display = Math.min(video.clientWidth / w, video.clientHeight / h) * (global.devicePixelRatio || 1) || 1;
      // Keep the allocation stable through a zoom. Oversample ordinary 720p
      // footage, cap fragment work, and leave oversized native frames alone.
      const reconstruct = this.enhance && this.renderer.gpu;
      const scale = Math.min(3072 / Math.max(w, h), Math.sqrt(3000000 / (w*h)),
        reconstruct ? Math.max(1.5, display) : display);
      const enhanced = reconstruct && scale * view.zoom > 1;
      if (!enhanced && view.zoom === 1) {
        if (!canvas.hidden) canvas.hidden = true;
        return false;
      }
      // Unlike WebGL, 2D drawImage can silently taint the destination. Test
      // read access on the disposable preview before the first manual crop.
      if (!this.renderer.gpu && !this.probe) this._readPreview();
      const width = Math.max(1, Math.round(w * scale));
      const height = Math.max(1, Math.round(h * scale));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const span = 1 / view.zoom;
      this.renderer.draw(video, view.x - span/2, view.y - span/2, span, enhanced);
      if (canvas.hidden) canvas.hidden = false;
      return enhanced;
    }

    _report(enhanced, tracking) {
      if (typeof this.onStatus !== "function") return;
      const zoom = this.canvas.hidden ? 1 : Math.round(this.view.zoom * 100) / 100;
      this.status = { zoom, enhanced, tracking };
      const last = this.lastStatus;
      if (this.timer != null || (last && last.zoom === zoom && last.enhanced === enhanced && last.tracking === tracking)) return;
      const send = () => {
        this.timer = null;
        this.lastStatusAt = global.performance.now();
        this.lastStatus = this.status;
        try {
          this.onStatus({ ...this.status });
        } catch {
          // A UI callback should not interrupt playback.
        }
      };
      const wait = this.lastStatusAt + 250 - global.performance.now();
      if (wait > 0) this.timer = global.setTimeout(send, wait);
      else send();
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this._cancel();
      if (this.timer != null) global.clearTimeout(this.timer);
      this.observer?.disconnect();
      for (const type of MEDIA_EVENTS) this.video.removeEventListener(type, this);
      this.canvas.removeEventListener("webglcontextlost", this);
      this.canvas.removeEventListener("webglcontextrestored", this);
      this.document?.removeEventListener("visibilitychange", this);
      global.removeEventListener?.("resize", this);
      this.renderer?.destroy();
      this.renderer = this.probe = null;
      this.canvas.hidden = true;
      if (this.canvas.style) this.canvas.style.objectFit = this.oldFit;
    }
  }

  global.ReplayVision = ReplayVision;
})(typeof window !== "undefined" ? window : globalThis);
