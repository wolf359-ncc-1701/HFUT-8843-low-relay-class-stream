(function installReplaySubtitleController(global) {
  "use strict";

  let trackSequence = 0;

  class ReplaySubtitleError extends Error {
    constructor(code, message, options = {}) {
      super(message, options.cause ? { cause: options.cause } : undefined);
      this.name = "ReplaySubtitleError";
      this.code = code;
      this.details = options.details || null;
    }
  }

  function finiteNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function normalizeFormat(value) {
    const format = String(value || "").trim().toLowerCase();
    if (format === "srt" || format === "vtt" || format === "webvtt") {
      return format === "webvtt" ? "vtt" : format;
    }
    return "";
  }

  function detectFormat(text, explicitFormat) {
    const explicit = normalizeFormat(explicitFormat);
    if (explicit) return explicit;
    const clean = String(text || "").replace(/^\uFEFF/, "").trimStart();
    if (/^WEBVTT\b/i.test(clean)) return "vtt";
    if (/^\d+\s*\r?\n\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/m.test(clean)) return "srt";
    if (/\d{1,2}:\d{2}:\d{2},\d{1,3}\s*-->/.test(clean)) return "srt";
    return "vtt";
  }

  function parseTimestamp(value) {
    const match = String(value || "").trim().match(
      /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/,
    );
    if (!match) return Number.NaN;
    const hours = Number(match[1] || 0);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const milliseconds = Number(match[4].padEnd(3, "0"));
    return hours * 3600 + minutes * 60 + seconds + milliseconds / 1000;
  }

  function parseTimingLine(line) {
    const parts = String(line || "").split("-->");
    if (parts.length < 2) return null;
    const start = parseTimestamp(parts[0].trim());
    const endToken = parts[1].trim().split(/\s+/)[0];
    const end = parseTimestamp(endToken);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
    return { start, end };
  }

  function parseSubtitleText(text, options = {}) {
    const source = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    if (!source.trim()) {
      throw new ReplaySubtitleError("EMPTY_SUBTITLE_TEXT", "Subtitle text is empty");
    }

    const format = detectFormat(source, options.format);
    const blocks = source.split(/\n{2,}/);
    const cues = [];

    for (const rawBlock of blocks) {
      const block = rawBlock.trim();
      if (!block) continue;
      if (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(block)) {
        const firstTimingIndex = block.indexOf("-->");
        if (firstTimingIndex < 0) continue;
      }

      const lines = block.split("\n");
      const timingIndex = lines.findIndex((line) => line.includes("-->"));
      if (timingIndex < 0) continue;
      const timing = parseTimingLine(lines[timingIndex]);
      if (!timing) continue;

      const cueText = lines.slice(timingIndex + 1).join("\n").trim();
      if (!cueText) continue;
      const identifier = lines.slice(0, timingIndex).join("\n").trim();
      cues.push({
        id: identifier || `cue-${cues.length + 1}`,
        start: timing.start,
        end: timing.end,
        text: cueText,
        settings: lines[timingIndex].split("-->")[1]?.trim().split(/\s+/).slice(1).join(" ") || "",
        raw: lines.slice(timingIndex).join("\n"),
      });
    }

    if (!cues.length) {
      throw new ReplaySubtitleError(
        "SUBTITLE_PARSE_ERROR",
        `No valid ${format.toUpperCase()} cues were found`,
        { details: { format } },
      );
    }

    cues.sort((left, right) => left.start - right.start || left.end - right.end);
    let maxDuration = 0;
    for (const cue of cues) {
      maxDuration = Math.max(maxDuration, cue.end - cue.start);
    }

    return {
      format,
      cues,
      maxDuration,
      language: String(options.language || options.lang || ""),
      label: String(options.label || options.name || ""),
      source: options.source || "text",
    };
  }

  function candidateUrl(value) {
    if (typeof value === "string") return value.trim();
    if (!value || typeof value !== "object") return "";
    return String(
      value.url
      || value.src
      || value.fileUrl
      || value.httpPath
      || value.webUrl
      || value.weburl
      || value.path
      || "",
    ).trim();
  }

  function discoverRemoteTracks(detail, options = {}) {
    const tracks = [];
    const seen = new Set();

    function visit(node, path) {
      if (node == null) return;
      if (Array.isArray(node)) {
        node.forEach((item, index) => visit(item, `${path}[${index}]`));
        return;
      }

      if (typeof node === "object") {
        const url = candidateUrl(node);
        if (/\.(srt|vtt)(?:[?#].*)?$/i.test(url) && !seen.has(url)) {
          seen.add(url);
          const format = /\.vtt(?:[?#]|$)/i.test(url) ? "vtt" : "srt";
          tracks.push({
            id: String(node.id || node.fileId || `remote-${tracks.length + 1}`),
            label: String(node.label || node.name || node.fileName || path.split(".").pop()),
            language: String(node.language || node.lang || node.locale || ""),
            url,
            format,
            path,
            raw: node,
          });
        }
        for (const [key, value] of Object.entries(node)) {
          visit(value, `${path}.${key}`);
        }
        return;
      }

      if (typeof node === "string" && /\.(srt|vtt)(?:[?#].*)?$/i.test(node) && !seen.has(node)) {
        seen.add(node);
        tracks.push({
          id: `remote-${tracks.length + 1}`,
          label: path.split(".").pop() || "Remote subtitles",
          language: "",
          url: node,
          format: /\.vtt(?:[?#]|$)/i.test(node) ? "vtt" : "srt",
          path,
          raw: node,
        });
      }
    }

    visit(detail, "$");
    if (!tracks.length && options.throwOnMissing !== false) {
      throw new ReplaySubtitleError(
        "NO_REMOTE_SUBTITLES",
        detail?.resource?.hasVoiceText === false
          ? "The platform reports hasVoiceText=false and exposes no SRT/VTT URL"
          : "No remote SRT/VTT subtitle resource was found",
        { details: { hasVoiceText: detail?.resource?.hasVoiceText ?? null } },
      );
    }
    return tracks;
  }

  class ReplaySubtitleController {
    constructor(options = {}) {
      if (!options.video || typeof options.video !== "object") {
        throw new ReplaySubtitleError("VIDEO_REQUIRED", "A replay video element is required");
      }

      this.video = options.video;
      this.onCue = typeof options.onCue === "function" ? options.onCue : null;
      this.fetchImpl = options.fetchImpl || global.fetch;
      this.credentials = options.credentials || "same-origin";
      this.tracks = [];
      this.activeTrackId = null;
      this.offset = 0;
      this.started = false;
      this.destroyed = false;
      this._lastCueKey = null;
      this._animationFrame = null;
      this._fallbackTimer = null;
      this._onTimeUpdate = () => this._update();
      this._onSeek = () => this._update();
    }

    static parse(text, options = {}) {
      return parseSubtitleText(text, options);
    }

    static discoverRemoteTracks(detail, options = {}) {
      return discoverRemoteTracks(detail, options);
    }

    loadFromText(text, options = {}) {
      if (this.destroyed) {
        throw new ReplaySubtitleError("DESTROYED", "Replay subtitle controller was destroyed");
      }
      const parsed = parseSubtitleText(text, options);
      return this.addTrack({
        ...parsed,
        id: options.id,
        label: options.label || options.name || `Imported ${parsed.format.toUpperCase()}`,
        language: options.language || options.lang || parsed.language,
        source: options.source || "text",
      }, { activate: options.activate });
    }

    async loadFromFile(file, options = {}) {
      if (!file || typeof file.text !== "function") {
        throw new ReplaySubtitleError("INVALID_FILE", "Subtitle file must provide a text() method");
      }
      const text = await file.text();
      return this.loadFromText(text, {
        ...options,
        label: options.label || file.name || "Local subtitles",
        source: options.source || "file",
      });
    }

    async loadFromUrl(url, options = {}) {
      if (this.destroyed) {
        throw new ReplaySubtitleError("DESTROYED", "Replay subtitle controller was destroyed");
      }
      const requestedUrl = String(url || "").trim();
      if (!requestedUrl) {
        throw new ReplaySubtitleError(
          "NO_REMOTE_SUBTITLES",
          "No remote SRT/VTT URL was provided",
          { details: { url: requestedUrl } },
        );
      }
      if (typeof this.fetchImpl !== "function") {
        throw new ReplaySubtitleError("FETCH_UNAVAILABLE", "No fetch implementation is available");
      }

      let response;
      try {
        response = await this.fetchImpl(requestedUrl, {
          method: "GET",
          credentials: options.credentials || this.credentials,
          cache: "no-store",
          ...(options.requestOptions || {}),
        });
      } catch (cause) {
        throw new ReplaySubtitleError("SUBTITLE_NETWORK_ERROR", "Subtitle request failed", { cause });
      }
      if (response?.ok === false || (Number.isFinite(response?.status) && response.status >= 400)) {
        throw new ReplaySubtitleError(
          "SUBTITLE_HTTP_ERROR",
          `Subtitle request returned HTTP ${response.status}`,
          { details: { url: requestedUrl, status: response.status } },
        );
      }

      let text;
      try {
        text = await response.text();
      } catch (cause) {
        throw new ReplaySubtitleError("SUBTITLE_READ_ERROR", "Subtitle response could not be read", { cause });
      }
      return this.loadFromText(text, {
        ...options,
        source: "url",
        sourceUrl: requestedUrl,
        label: options.label || requestedUrl.split("/").pop() || "Remote subtitles",
      });
    }

    async loadFromPlatform(detail, options = {}) {
      const tracks = discoverRemoteTracks(detail);
      const requested = options.trackId ?? options.trackIndex ?? 0;
      const track = typeof requested === "number"
        ? tracks[requested]
        : tracks.find((item) => item.id === requested || item.url === requested);
      if (!track) {
        throw new ReplaySubtitleError(
          "REMOTE_SUBTITLE_TRACK_NOT_FOUND",
          "The requested platform subtitle track was not found",
        );
      }
      return this.loadFromUrl(track.url, {
        ...options,
        id: options.id || track.id,
        label: options.label || track.label,
        language: options.language || track.language,
        format: options.format || track.format,
      });
    }

    addTrack(track, options = {}) {
      if (this.destroyed) {
        throw new ReplaySubtitleError("DESTROYED", "Replay subtitle controller was destroyed");
      }
      if (!track || !Array.isArray(track.cues) || track.cues.length === 0) {
        throw new ReplaySubtitleError("INVALID_TRACK", "Subtitle track must contain at least one cue");
      }

      const normalizedCues = track.cues
        .map((cue, index) => {
          const start = finiteNumber(cue?.start, Number.NaN);
          const end = finiteNumber(cue?.end, Number.NaN);
          if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
          return {
            id: String(cue.id || `cue-${index + 1}`),
            start,
            end,
            text: String(cue.text || ""),
            settings: String(cue.settings || ""),
          };
        })
        .filter(Boolean)
        .sort((left, right) => left.start - right.start || left.end - right.end);
      if (!normalizedCues.length) {
        throw new ReplaySubtitleError("INVALID_TRACK", "Subtitle track contains no valid cues");
      }

      const id = String(track.id || `track-${++trackSequence}`);
      if (this.tracks.some((item) => item.id === id)) {
        throw new ReplaySubtitleError("DUPLICATE_TRACK", `Subtitle track already exists: ${id}`);
      }

      const added = {
        id,
        label: String(track.label || track.name || `Track ${this.tracks.length + 1}`),
        language: String(track.language || track.lang || ""),
        format: normalizeFormat(track.format) || "vtt",
        source: String(track.source || "text"),
        sourceUrl: String(track.sourceUrl || ""),
        cues: normalizedCues,
      };
      this.tracks.push(added);

      if (!this.activeTrackId) {
        this.activeTrackId = id;
      }
      if (options.activate === true && this.activeTrackId !== id) {
        this.setTrack(id);
      }
      return added;
    }

    setTrack(trackIdOrIndex) {
      if (this.destroyed) {
        throw new ReplaySubtitleError("DESTROYED", "Replay subtitle controller was destroyed");
      }
      const track = typeof trackIdOrIndex === "number"
        ? this.tracks[trackIdOrIndex]
        : this.tracks.find((item) => item.id === String(trackIdOrIndex));
      if (!track) {
        throw new ReplaySubtitleError(
          "TRACK_NOT_FOUND",
          `Subtitle track not found: ${trackIdOrIndex}`,
        );
      }
      if (this.activeTrackId !== track.id) {
        this.activeTrackId = track.id;
        this._lastCueKey = null;
        if (this.started) this._update();
      }
      return track;
    }

    setOffset(seconds) {
      const offset = Number(seconds);
      if (!Number.isFinite(offset)) {
        throw new ReplaySubtitleError("INVALID_OFFSET", "Subtitle offset must be finite");
      }
      this.offset = offset;
      this._lastCueKey = null;
      if (this.started) this._update();
      return this.offset;
    }

    getTracks() {
      return [...this.tracks];
    }

    getActiveTrack() {
      return this.tracks.find((track) => track.id === this.activeTrackId) || null;
    }

    findCueAt(time, options = {}) {
      const track = this.getActiveTrack();
      if (!track) return null;
      const currentTime = finiteNumber(time, 0) + (options.raw ? 0 : this.offset);
      if (currentTime < 0) return null;

      const cues = track.cues;
      let low = 0;
      let high = cues.length - 1;
      let candidate = -1;
      while (low <= high) {
        const middle = (low + high) >> 1;
        if (cues[middle].start <= currentTime) {
          candidate = middle;
          low = middle + 1;
        } else {
          high = middle - 1;
        }
      }
      for (let index = candidate; index >= 0; index -= 1) {
        const cue = cues[index];
        if (currentTime >= cue.start && currentTime < cue.end) return cue;
        if (index === candidate) continue;
        if (cue.end <= currentTime) break;
      }
      return null;
    }

    start() {
      if (this.destroyed) {
        throw new ReplaySubtitleError("DESTROYED", "Replay subtitle controller was destroyed");
      }
      if (this.started) {
        this._update();
        return this;
      }
      this.started = true;
      this.video.addEventListener?.("timeupdate", this._onTimeUpdate);
      this.video.addEventListener?.("seeking", this._onSeek);
      this.video.addEventListener?.("seeked", this._onSeek);
      this._update();
      this._scheduleFrame();
      return this;
    }

    stop() {
      this.started = false;
      this.video.removeEventListener?.("timeupdate", this._onTimeUpdate);
      this.video.removeEventListener?.("seeking", this._onSeek);
      this.video.removeEventListener?.("seeked", this._onSeek);
      if (this._animationFrame !== null && global.cancelAnimationFrame) {
        global.cancelAnimationFrame(this._animationFrame);
      }
      if (this._fallbackTimer !== null) {
        global.clearInterval?.(this._fallbackTimer);
      }
      this._animationFrame = null;
      this._fallbackTimer = null;
      return this;
    }

    destroy() {
      if (this.destroyed) return;
      this.stop();
      this.destroyed = true;
      this.tracks = [];
      this.activeTrackId = null;
      this._lastCueKey = null;
      this.onCue = null;
    }

    _scheduleFrame() {
      if (!this.started) return;
      if (typeof global.requestAnimationFrame === "function") {
        this._animationFrame = global.requestAnimationFrame(() => {
          this._animationFrame = null;
          if (!this.started) return;
          this._update();
          this._scheduleFrame();
        });
        return;
      }
      this._fallbackTimer = global.setInterval?.(() => {
        if (this.started) this._update();
      }, 125);
      if (this._fallbackTimer && typeof this._fallbackTimer.unref === "function") {
        this._fallbackTimer.unref();
      }
    }

    _update() {
      if (!this.started || this.destroyed) return;
      const cue = this.findCueAt(finiteNumber(this.video.currentTime, 0));
      const key = cue
        ? `${this.activeTrackId}:${cue.id}:${cue.start}:${cue.end}:${cue.text}`
        : "";
      if (key === this._lastCueKey) return;
      this._lastCueKey = key;
      try {
        this.onCue?.(cue);
      } catch {
        // Subtitle consumers must not break playback updates.
      }
    }
  }

  global.ReplaySubtitleController = ReplaySubtitleController;
  global.ReplaySubtitleError = ReplaySubtitleError;
  global.parseReplaySubtitleText = parseSubtitleText;
})(typeof window !== "undefined" ? window : globalThis);
