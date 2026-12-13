(function (global) {
  "use strict";

  const WINDOW = 12;
  const element = id => document.getElementById(id);
  const autoTrack = "local-asr";

  async function recognize(body, signal) {
    const response = await fetch("/api/transcribe", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "本地转写暂不可用");
    return data;
  }

  class ReplayCaptions {
    constructor({ video, detail, source, subtitles, render, enabled }) {
      this.video = video;
      this.id = String(detail.id);
      this.source = source;
      this.subtitles = subtitles;
      this.render = render;
      this.enabled = enabled;
      this.track = element("replaySubtitleTrack");
      this.status = element("replaySubtitleState");
      this.subject = element("replaySubject");
      this.terms = element("subjectTerms");
      this.automatic = global.CourseTerms.detect(detail.name);
      this.subject.replaceChildren(new Option("自动 · " + (this.automatic || "通用"), "auto"),
        new Option("通用中文", ""));
      for (const name of Object.keys(global.CourseTerms.subjects)) this.subject.add(new Option(name, name));
      this.track.replaceChildren(new Option("自动语音转写", autoTrack));
      this.cache = new Map();
      this.lifetime = new AbortController();
      const options = { signal: this.lifetime.signal };
      this.subject.addEventListener("change", () => this.reset(), options);
      this.track.addEventListener("change", () => this.choose(this.track.value), options);
      video.addEventListener("seeking", () => this.tick(), options);
      video.addEventListener("seeked", () => this.tick(), options);
      video.addEventListener("timeupdate", () => this.tick(), options);
      this.timer = setInterval(() => this.tick(), 500);
      this.subtitles.onCue = () => this.display();
      this.subtitles.start();
      this.loadPlatform(detail);
    }

    get subjectName() {
      return this.subject.value === "auto" ? this.automatic : this.subject.value;
    }

    async loadPlatform(detail) {
      const remote = global.ReplaySubtitleController.discoverRemoteTracks(detail, { throwOnMissing: false });
      if (!remote.length) return this.choose(autoTrack);
      this.status.textContent = "读取平台字幕";
      this.render("idle", "课堂字幕", "正在读取平台字幕");
      try {
        const track = await this.subtitles.loadFromPlatform(detail, {
          requestOptions: { signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(5000)]) },
          label: "平台字幕",
        });
        if (this.lifetime.signal.aborted) return;
        this.track.add(new Option(track.label, track.id));
        if (!this.selection) this.choose(track.id);
      } catch {
        if (!this.lifetime.signal.aborted && !this.selection) this.choose(autoTrack);
      }
    }

    async importFile(file) {
      const track = await this.subtitles.loadFromFile(file, { label: file.name });
      if (this.lifetime.signal.aborted) return;
      this.track.add(new Option(track.label, track.id));
      this.setEnabled(true);
      this.choose(track.id);
    }

    choose(id) {
      this.cancel();
      this.selection = this.track.value = id;
      if (id !== autoTrack) this.subtitles.setTrack(id);
      this.tick();
    }

    setEnabled(enabled) {
      this.enabled = enabled;
      if (!enabled) this.cancel();
      this.tick();
    }

    cancel() {
      this.pending?.abort.abort();
      this.pending = null;
      this.retryAt = 0;
      this.error = "";
    }

    reset() {
      this.cancel();
      this.cache.clear();
      this.tick();
    }

    tick() {
      if (!this.selection || this.lifetime.signal.aborted) return;
      const current = Math.floor(this.video.currentTime / WINDOW) * WINDOW;
      this.current = current;
      this.display();
      if (!this.enabled || this.selection !== autoTrack || this.video.seeking || this.video.ended) return;
      if (this.pending && ![current, current + WINDOW].includes(this.pending.offset)) this.cancel();
      if (this.pending || this.retryAt > Date.now()) return;
      const offset = this.cache.has(current) ? current + WINDOW : current;
      if (this.cache.has(offset) || offset >= this.video.duration || (this.video.paused && offset > current)) return;
      this.request(offset);
    }

    async request(offset) {
      const abort = new AbortController();
      this.pending = { offset, abort };
      try {
        const context = this.cache.get(offset - WINDOW)?.map(cue => cue.text).join("") || "";
        const result = await recognize({
          id: this.id, source: this.source, offset, subject: this.subjectName, context,
        }, abort.signal);
        if (abort.signal.aborted) return;
        this.cache.set(offset, result.cues);
        this.error = "";
        this.retryAt = 0;
        if (this.cache.size > 180) this.cache.delete(this.cache.keys().next().value);
      } catch (error) {
        if (abort.signal.aborted) return;
        this.error = error.message;
        this.retryAt = Date.now() + 15000;
      } finally {
        if (!abort.signal.aborted) {
          this.pending = null;
          this.tick();
        }
      }
    }

    display() {
      if (!this.selection || this.lifetime.signal.aborted) return;
      const auto = this.selection === autoTrack;
      const track = this.subtitles.getActiveTrack();
      const time = this.video.currentTime;
      const cues = this.cache.get(this.current);
      const cue = auto ? cues?.find(c => c.start <= time - this.current && time - this.current < c.end)
        : this.subtitles.findCueAt(time);
      const label = auto ? "本地转写" : track?.source === "url" ? "平台字幕" : "导入字幕";
      const loading = auto && !cues;
      const error = loading && this.error;
      const state = !this.enabled ? "已关闭" : error ? "等待重试" : loading ? "正在转写" : label;
      const text = error || cue?.text || (loading ? "正在识别教室语音…" : "");
      const context = this.cache.get(this.current - WINDOW)?.map(c => c.text).join("") || "";
      const key = JSON.stringify([this.selection, this.subjectName, state, text, context]);
      if (this.displayKey === key) return;
      this.displayKey = key;
      this.status.textContent = state;
      this.subject.disabled = !auto;
      this.terms.hidden = !auto || !this.subjectName;
      if (!this.terms.hidden) {
        const hints = global.CourseTerms.hints(this.subjectName, context);
        this.terms.querySelector("p").textContent = hints.map(item =>
          item.term + " " + item.score.toFixed(2)).join("　");
      }
      if (this.enabled) this.render(error ? "error" : loading ? "idle" : "connected", label, text);
    }

    destroy() {
      this.lifetime.abort();
      this.cancel();
      clearInterval(this.timer);
      this.subtitles.destroy();
      this.cache.clear();
    }
  }

  class LiveCaptions {
    constructor({ streamCode, title, render }) {
      this.streamCode = streamCode;
      this.subject = global.CourseTerms.detect(title);
      this.render = render;
      this.after = "";
      this.context = "";
      this.abort = new AbortController();
      this.next = 0;
    }

    async tick() {
      if (this.busy || Date.now() < this.next) return;
      this.busy = true;
      try {
        const { cues, after } = await recognize({
          live: true, streamCode: this.streamCode, after: this.after,
          subject: this.subject, context: this.context,
        }, this.abort.signal);
        if (this.abort.signal.aborted) return;
        this.next = Date.now() + 1000;
        if (!after) return;
        this.after = after;
        const text = cues.map(cue => cue.text).join(" ");
        if (text) this.context = text;
        this.render("connected", "本地转写", text);
      } catch (error) {
        if (this.abort.signal.aborted) return;
        this.next = Date.now() + 15000;
        this.render("error", "本地转写", error.message);
      } finally {
        this.busy = false;
      }
    }

    destroy() {
      this.abort.abort();
    }
  }

  global.ReplayCaptions = ReplayCaptions;
  global.LiveCaptions = LiveCaptions;
})(globalThis);
