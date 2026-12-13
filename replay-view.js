(function (global) {
  "use strict";
  const element = id => document.getElementById(id);
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

  function sourcesFor(channels) {
    const teacher = channels.find(s => /teacher|教师|教室/i.test(s.scene + s.name));
    const ppt = channels.find(s => /ppt|投影|课件/i.test(s.scene + s.name))
      || channels.find(s => s !== teacher);
    return { teacher, ppt, master: ppt || teacher };
  }

  class ReplayView {
    constructor({ controller, teacher, hasPpt, setLayout, togglePlayback, formatTime }) {
      this.controller = controller;
      this.teacher = teacher;
      this.hasPpt = hasPpt;
      this.setLayout = setLayout;
      this.abort = new AbortController();
      this.stage = element("stage");
      this.room = element("roomPanel");
      this.screen = element("screenPanel");
      this.panel = this.room;
      this.tools = this.room.querySelector(".pip-tools");
      this.swapButton = element("pipSwap");
      this.swapped = false;
      this.zoom = element("roomZoom");
      this.auto = element("autoFocus");
      this.enhance = element("enhanceRoom");
      this.corner = { right: true, bottom: true };
      this.width = 0.32;
      this.points = new Map();
      const master = controller.video;
      const elapsed = element("replayElapsed");
      const progress = element("replaySeek");
      const volume = element("replayVolume");
      const mute = element("replayMute");
      const speed = element("replaySpeed");
      const audio = teacher || master;
      const updateProgress = () => {
        const duration = controller.getDuration();
        progress.max = duration || 1;
        element("replayInfoDuration").textContent = formatTime(duration);
        if (!this.scrubbing) {
          progress.value = controller.getCurrentTime();
          elapsed.value = formatTime(controller.getCurrentTime());
        }
      };
      const updateVolume = () => {
        audio.volume = Number(volume.value);
        audio.muted = mute.getAttribute("aria-pressed") === "true";
        mute.textContent = audio.muted || audio.volume === 0 ? "静音" : "声音";
        mute.setAttribute("aria-label", audio.muted ? "取消静音" : "静音");
      };
      this.on(progress, "input", () => {
        this.scrubbing = true;
        elapsed.value = formatTime(progress.value);
      });
      this.on(progress, "change", () => {
        this.scrubbing = false;
        controller.seek(Number(progress.value));
      });
      this.on(progress, "pointercancel", () => { this.scrubbing = false; });
      this.on(master, "timeupdate", updateProgress);
      this.on(master, "durationchange", updateProgress);
      this.on(master, "click", () => {
        if (!this.screen.classList.contains("pip-window")) togglePlayback();
      });
      this.on(speed, "change", () => { master.playbackRate = Number(speed.value); });
      this.on(master, "loadedmetadata", () => {
        master.playbackRate = Number(speed.value);
        element("screenQuality").textContent = master.videoHeight + "p";
      });
      this.on(mute, "click", () => {
        const muted = mute.getAttribute("aria-pressed") === "true";
        if (!Number(volume.value)) volume.value = 0.75;
        mute.setAttribute("aria-pressed", String(!muted && audio.volume > 0));
        updateVolume();
      });
      this.on(volume, "input", () => {
        mute.setAttribute("aria-pressed", "false");
        updateVolume();
      });
      updateVolume();
      updateProgress();
      element("visionPanel").hidden = !teacher;
      for (const button of document.querySelectorAll("[data-layout]")) {
        button.disabled = !this.allows(button.dataset.layout);
      }
      if (teacher) this.attachCamera();
    }

    on(target, event, listener) {
      target.addEventListener(event, listener, { signal: this.abort.signal });
    }

    allows(layout) {
      if (layout === "screen") return this.hasPpt;
      if (layout === "classroom") return Boolean(this.teacher);
      return this.hasPpt && Boolean(this.teacher);
    }

    attachCamera() {
      const wrap = this.room.querySelector(".video-wrap");
      this.canvas = document.createElement("canvas");
      this.canvas.hidden = true;
      this.canvas.setAttribute("aria-label", "教室增强画面");
      wrap.prepend(this.teacher, this.canvas);
      this.zoom.value = 1;
      this.auto.checked = true;
      this.vision = new global.ReplayVision({
        video: this.teacher,
        canvas: this.canvas,
        onStatus: ({ zoom, enhanced, tracking }) => {
          if (this.abort.signal.aborted || this.layout === "screen") return;
          const mode = this.auto.checked ? (tracking ? "跟随中" : zoom > 1.05 ? "讲台" : "全景") : "手动";
          element("visionStatus").textContent = enhanced ? mode + " · 超分" : mode;
          element("roomZoomValue").value = zoom.toFixed(1) + "×";
          if (this.auto.checked) this.zoom.value = zoom;
        },
      });
      this.on(this.teacher, "loadedmetadata", () => {
        element("classroomQuality").textContent = this.teacher.videoHeight + "p";
      });
      this.on(this.auto, "change", () => this.refreshCamera());
      this.on(this.enhance, "change", () => this.refreshCamera());
      this.on(this.zoom, "input", () => {
        this.auto.checked = false;
        this.refreshCamera();
      });
      this.on(this.swapButton, "click", () => this.swap());
      this.on(element("pipClose"), "click", () => this.setLayout(this.swapped ? "classroom" : "screen"));
      this.on(element("pipExpand"), "click", () => this.setLayout(this.swapped ? "screen" : "classroom"));
      this.on(element("pipSize"), "click", () => this.toggleSize());
      this.on(this.room, "click", event => {
        if (!this.room.classList.contains("pip-window") && !event.target.closest("button")) this.lockFocus(event);
      });
      for (const panel of [this.screen, this.room]) {
        this.on(panel, "pointerdown", event => this.beginGesture(event));
        this.on(panel, "pointermove", event => this.moveGesture(event));
        this.on(panel, "pointerup", event => this.finishGesture(event));
        this.on(panel, "pointercancel", () => this.cancelGesture());
      }
      this.observer = new ResizeObserver(() => this.snap());
      this.observer.observe(this.stage);
    }

    swap() {
      if (this.layout !== "pip") return;
      this.swapped = !this.swapped;
      this.show("pip");
    }

    show(layout) {
      this.layout = layout;
      if (!this.vision) return;
      const pip = layout === "pip";
      const roomMain = pip && this.swapped;
      this.swapButton.hidden = !pip;
      this.swapButton.setAttribute("aria-pressed", String(roomMain));
      this.panel.classList.remove("pip-window", "moving");
      this.panel = roomMain ? this.screen : this.room;
      this.panel.classList.toggle("pip-window", pip);
      this.panel.querySelector(".video-wrap").append(this.tools);
      this.screen.title = roomMain ? "拖动吸附到角落，双击切换大小" : "";
      this.room.title = pip && !roomMain ? "拖动吸附到角落，双击切换大小，点按锁定焦点" : "点按锁定焦点";
      this.cancelGesture();
      if (roomMain && !this.previousFocus) {
        this.previousFocus = { auto: this.auto.checked, zoom: this.zoom.value };
        this.auto.checked = false;
        this.zoom.value = 1.3;
      } else if (!roomMain && layout !== "classroom" && this.previousFocus) {
        this.auto.checked = this.previousFocus.auto;
        this.zoom.value = this.previousFocus.zoom;
        this.previousFocus = null;
      }
      element("visionHint").textContent = roomMain
        ? "教室主画面默认固定焦点，点按可重新取景。拖动 PPT 小窗可吸附到四角。"
        : pip ? "拖动小窗可吸附到四角，双击或双指缩放，点按锁定焦点。"
              : "点按教室画面锁定焦点，打开自动追焦可恢复跟随。";
      this.refreshCamera();
    }

    refreshCamera() {
      if (this.layout === "screen") element("visionStatus").textContent = "教室画面已收起";
      this.vision.setOptions({
        visible: this.layout !== "screen", autoFocus: this.auto.checked,
        enhance: this.enhance.checked, zoom: Number(this.zoom.value),
        podium: this.layout === "pip" && !this.swapped,
      });
    }

    snap() {
      if (this.layout !== "pip" || this.points.size) return;
      const { clientWidth: w, clientHeight: h } = this.stage;
      const inset = Math.min(14, w * 0.025);
      const width = Math.min(clamp(w * this.width, Math.min(164, w * 0.46), w * 0.65), (h - 2 * inset) * 16 / 9);
      this.place(this.corner.right ? w - width - inset : inset,
        this.corner.bottom ? h - width * 9 / 16 - inset : inset, width);
    }

    place(x, y, width) {
      const style = this.stage.style;
      style.setProperty("--pip-x", clamp(x, 0, this.stage.clientWidth - width) + "px");
      style.setProperty("--pip-y", clamp(y, 0, this.stage.clientHeight - width * 9 / 16) + "px");
      style.setProperty("--pip-width", width + "px");
    }

    toggleSize() {
      this.width = this.width < 0.49 ? 0.58 : 0.32;
      this.snap();
    }

    beginGesture(event) {
      if (this.layout !== "pip" || event.currentTarget !== this.panel) return;
      if (event.button !== 0 || event.target.closest("button")) return;
      this.panel.setPointerCapture(event.pointerId);
      this.points.set(event.pointerId, event);
      if (this.points.size === 1) {
        this.origin = event;
        this.moved = false;
        this.box = this.panel.getBoundingClientRect();
      } else if (this.points.size === 2) {
        this.pinchStart = this.distance();
        this.startWidth = this.box.width;
        this.moved = true;
      }
    }

    distance() {
      const [a, b] = this.points.values();
      return Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
    }

    moveGesture(event) {
      if (!this.points.has(event.pointerId)) return;
      this.points.set(event.pointerId, event);
      const dx = event.clientX - this.origin.clientX;
      const dy = event.clientY - this.origin.clientY;
      if (Math.hypot(dx, dy) > 5) this.moved = true;
      if (!this.moved || this.layout !== "pip") return;
      this.panel.classList.add("moving");
      const stage = this.stage.getBoundingClientRect();
      const box = this.box;
      if (this.points.size >= 2) {
        const width = Math.min(clamp(this.startWidth * this.distance() / this.pinchStart,
          stage.width * 0.22, stage.width * 0.65), stage.height * 1.6);
        this.width = width / stage.width;
        this.place(box.left - stage.left + (box.width - width) / 2,
          box.top - stage.top + (box.height - width * 9 / 16) / 2, width);
      } else if (!this.pinchStart) {
        this.place(box.left - stage.left + dx, box.top - stage.top + dy, box.width);
      }
    }

    finishGesture(event) {
      if (!this.points.delete(event.pointerId) || this.points.size) return;
      if (this.moved) {
        if (this.layout === "pip") {
          const stage = this.stage.getBoundingClientRect();
          const box = this.panel.getBoundingClientRect();
          this.corner.right = box.left + box.width / 2 > stage.left + stage.width / 2;
          this.corner.bottom = box.top + box.height / 2 > stage.top + stage.height / 2;
        }
        this.cancelGesture();
        return;
      }
      if (this.tapTimer) {
        clearTimeout(this.tapTimer);
        this.tapTimer = null;
        this.toggleSize();
        return;
      }
      this.tapTimer = setTimeout(() => {
        this.tapTimer = null;
        if (!this.swapped) this.lockFocus(event);
      }, 260);
    }

    lockFocus(event) {
      const bounds = (this.canvas.hidden ? this.teacher : this.canvas).getBoundingClientRect();
      const x = (event.clientX - bounds.left) / bounds.width;
      const y = (event.clientY - bounds.top) / bounds.height;
      if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return;
      const zoom = this.previousFocus ? Number(this.zoom.value) : Math.max(1.8, Number(this.zoom.value));
      if (!this.vision.focusAt(x, y)) return;
      this.auto.checked = false;
      this.zoom.value = zoom;
      this.refreshCamera();
    }

    cancelGesture() {
      this.points.clear();
      this.pinchStart = 0;
      clearTimeout(this.tapTimer);
      this.tapTimer = null;
      this.panel.classList.remove("moving");
      this.snap();
    }

    destroy() {
      this.abort.abort();
      clearTimeout(this.tapTimer);
      this.observer?.disconnect();
      this.vision?.destroy();
      this.canvas?.remove();
      this.teacher?.remove();
      this.room.title = this.screen.title = "";
      this.room.querySelector(".video-wrap").append(this.tools);
      this.swapButton.hidden = true;
      for (const property of ["--pip-x", "--pip-y", "--pip-width"]) this.stage.style.removeProperty(property);
      this.panel.classList.remove("moving", "pip-window");
      document.querySelectorAll("[data-layout]").forEach(button => { button.disabled = false; });
      this.controller.video.controls = true;
    }
  }

  global.ReplayView = ReplayView;
  global.replaySources = sourcesFor;
})(globalThis);
