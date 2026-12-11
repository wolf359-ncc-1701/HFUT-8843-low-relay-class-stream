(function installReplayController(global) {
  "use strict";

  const DEFAULT_DETAIL_ENDPOINT = "/api/platform/live-detail";
  const HLS_CONFIG = {
    enableWorker: true,
    lowLatencyMode: false,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    manifestLoadingMaxRetry: 3,
    levelLoadingMaxRetry: 3,
    fragLoadingMaxRetry: 4,
  };

  class ReplayError extends Error {
    constructor(code, message, options = {}) {
      super(message, options.cause ? { cause: options.cause } : undefined);
      this.name = "ReplayError";
      this.code = code;
      this.source = options.source || null;
      this.details = options.details || null;
    }
  }

  function unwrapDetail(value) {
    if (!value || typeof value !== "object") {
      throw new ReplayError("INVALID_DETAIL", "Replay detail must be an object");
    }
    if ("success" in value && "data" in value) {
      if (!value.success) {
        throw new ReplayError("DETAIL_FAILED", value.msg || "Replay detail request failed", {
          details: { code: value.code ?? null, data: value.data ?? null },
        });
      }
      return value.data;
    }
    return value;
  }

  function inferMediaType(url, explicitType) {
    if (explicitType === "hls" || explicitType === "mp4" || explicitType === "webm" || explicitType === "ogg" || explicitType === "flv") {
      return explicitType;
    }

    const cleanUrl = String(url || "").split("#")[0].split("?")[0].toLowerCase();
    if (cleanUrl.endsWith(".m3u8")) return "hls";
    if (cleanUrl.endsWith(".mp4") || cleanUrl.endsWith(".m4v")) return "mp4";
    if (cleanUrl.endsWith(".webm")) return "webm";
    if (cleanUrl.endsWith(".ogv") || cleanUrl.endsWith(".ogg")) return "ogg";
    if (cleanUrl.endsWith(".flv")) return "flv";
    return "unknown";
  }

  function mediaMimeType(mediaType) {
    return {
      hls: "application/vnd.apple.mpegurl",
      mp4: "video/mp4",
      webm: "video/webm",
      ogg: "video/ogg",
      flv: "video/x-flv",
      unknown: "",
    }[mediaType] || "";
  }

  function sourceUrl(source) {
    return String(
      source?.url
      || source?.webUrl
      || source?.weburl
      || source?.playUrl
      || source?.httpPath
      || source?.rtmpPathExternal
      || source?.rtmpPath
      || "",
    ).trim();
  }

  function sceneLabel(scene) {
    return {
      PPT: "PPT",
      TEACHER: "教师",
    }[scene] || scene || "";
  }

  function normalizeChannel(source, qualityName, qualityDuration, index) {
    const url = sourceUrl(source);
    if (!url) return null;

    const mediaType = inferMediaType(url, source?.mediaType);
    const scene = String(source?.scene || source?.sceneName || "").trim();
    const name = String(source?.name || source?.sceneName || sceneLabel(scene) || `Channel ${index + 1}`).trim();
    const identity = String(source?.id || `${scene || "channel"}-${index}`);

    return {
      key: `${qualityName}:${identity}`,
      id: source?.id ? String(source.id) : identity,
      quality: qualityName,
      name,
      scene,
      url,
      mediaType,
      mimeType: mediaMimeType(mediaType),
      duration: Number(qualityDuration || source?.duration) || null,
      raw: source,
    };
  }

  function addQuality(qualities, seenQualityNames, qualityName, value, fallbackDuration) {
    const channelsValue = Array.isArray(value)
      ? value
      : (value?.source || value?.sources || value?.channels || []);
    if (!Array.isArray(channelsValue) || channelsValue.length === 0) return;

    const duration = Number(value?.duration || fallbackDuration) || 0;
    const channels = channelsValue
      .map((source, index) => normalizeChannel(source, qualityName, duration, index))
      .filter(Boolean);
    if (!channels.length || seenQualityNames.has(qualityName)) return;

    seenQualityNames.add(qualityName);
    qualities.push({
      name: qualityName,
      duration,
      channels,
    });
  }

  function normalizeLiveStreams(qualities, seenQualityNames, liveStreams, fallbackDuration) {
    if (!liveStreams || typeof liveStreams !== "object") return;
    if (Array.isArray(liveStreams)) {
      addQuality(qualities, seenQualityNames, "default", liveStreams, fallbackDuration);
      return;
    }

    Object.entries(liveStreams).forEach(([qualityName, value]) => {
      addQuality(qualities, seenQualityNames, qualityName, value, fallbackDuration);
    });
  }

  function normalizeFileList(qualities, seenQualityNames, fileList, fallbackQuality, fallbackDuration) {
    if (!Array.isArray(fileList) || fileList.length === 0) return;

    const grouped = new Map();
    fileList.forEach((source) => {
      const qualityName = String(source?.stream || fallbackQuality || "default");
      const group = grouped.get(qualityName) || [];
      group.push(source);
      grouped.set(qualityName, group);
    });

    grouped.forEach((sources, qualityName) => {
      addQuality(qualities, seenQualityNames, qualityName, sources, fallbackDuration);
    });
  }

  function normalizeReplayDetail(value) {
    const detail = unwrapDetail(value);
    const resource = detail.resource && typeof detail.resource === "object"
      ? detail.resource
      : null;
    const duration = Number(resource?.duration || detail.duration) || 0;
    const fallbackQuality = String(resource?.curMode || "default");
    const qualities = [];
    const seenQualityNames = new Set();

    normalizeLiveStreams(qualities, seenQualityNames, resource?.liveStreams, duration);
    if (!qualities.length) {
      normalizeFileList(qualities, seenQualityNames, resource?.fileList, fallbackQuality, duration);
    }
    if (!qualities.length) {
      normalizeLiveStreams(qualities, seenQualityNames, resource, duration);
    }
    if (!qualities.length && Array.isArray(detail.itemList)) {
      normalizeFileList(qualities, seenQualityNames, detail.itemList, "HLS", duration);
    }

    const channels = qualities.flatMap((quality) => quality.channels);
    return {
      liveId: String(detail.id || ""),
      title: String(detail.name || resource?.name || ""),
      status: Number(detail.status) || null,
      resourceId: String(detail.resourceId || resource?.id || ""),
      resourceType: String(resource?.type || ""),
      classroomType: Number(detail.classroomType ?? resource?.classroomType) || 0,
      pageUrl: String(detail.moocWebPath || ""),
      duration,
      qualities,
      channels,
      defaultQuality: qualities[0]?.name || "",
      defaultChannel: channels[0] || null,
    };
  }

  function isFinitePositive(value) {
    return Number.isFinite(Number(value)) && Number(value) > 0;
  }

  function requestPlay(video) {
    if (!video || typeof video.play !== "function") return Promise.resolve();
    return video.play();
  }

  class ReplayController {
    constructor(options = {}) {
      if (!options.video || typeof options.video !== "object") {
        throw new ReplayError("VIDEO_REQUIRED", "A video element is required");
      }

      this.video = options.video;
      this.detail = null;
      this.snapshot = null;
      this.currentSource = null;
      this.hls = null;
      this.destroyed = false;
      this.pendingSeek = null;
      this.fetchImpl = options.fetchImpl || global.fetch;
      this.endpoint = options.endpoint || DEFAULT_DETAIL_ENDPOINT;
      this.token = options.token || "";
      this.hlsFactory = typeof options.hlsFactory === "function"
        ? options.hlsFactory
        : () => global.Hls;
      this.callbacks = {
        onError: options.onError || null,
        onReady: options.onReady || null,
        onSourceChange: options.onSourceChange || null,
      };

      this._boundLoadedMetadata = () => this._applyPendingSeek();
      this._boundMediaError = () => {
        const cause = this.video.error || null;
        const error = new ReplayError(
          "MEDIA_ERROR",
          cause?.message || "The browser could not decode the replay media",
          { source: this.currentSource, cause },
        );
        this._emitError(error);
      };

      this.video.addEventListener?.("loadedmetadata", this._boundLoadedMetadata);
      this.video.addEventListener?.("error", this._boundMediaError);

      if (options.detail) this.setDetail(options.detail);
    }

    static normalize(detail) {
      return normalizeReplayDetail(detail);
    }

    static async fetchDetail(liveId, options = {}) {
      const id = String(liveId || "").trim();
      if (!id) throw new ReplayError("LIVE_ID_REQUIRED", "A live id is required");

      const fetchImpl = options.fetchImpl || global.fetch;
      if (typeof fetchImpl !== "function") {
        throw new ReplayError("FETCH_UNAVAILABLE", "No fetch implementation is available");
      }

      const headers = {
        "Content-Type": "application/json",
        ...(options.headers || {}),
      };
      if (options.token) {
        headers.Token = options.token;
        headers.Cookie = `Token=${options.token}; JSESSIONID=${options.token}`;
      }

      let response;
      try {
        response = await fetchImpl(options.endpoint || DEFAULT_DETAIL_ENDPOINT, {
          method: "POST",
          headers,
          credentials: options.credentials || "same-origin",
          cache: "no-store",
          body: JSON.stringify({ id }),
        });
      } catch (cause) {
        throw new ReplayError("DETAIL_NETWORK_ERROR", "Could not request replay detail", { cause });
      }

      if (!response.ok) {
        throw new ReplayError(
          "DETAIL_HTTP_ERROR",
          `Replay detail returned HTTP ${response.status}`,
          { details: { status: response.status } },
        );
      }

      let payload;
      try {
        payload = await response.json();
      } catch (cause) {
        throw new ReplayError("DETAIL_JSON_ERROR", "Replay detail is not valid JSON", { cause });
      }

      if (payload?.success === false) {
        throw new ReplayError("DETAIL_FAILED", payload.msg || "Replay detail request failed", {
          details: { code: payload.code ?? null, data: payload.data ?? null },
        });
      }

      return unwrapDetail(payload);
    }

    static create(options = {}) {
      return new ReplayController(options);
    }

    static async start(options = {}) {
      let detail = options.detail;
      if (!detail) {
        detail = await ReplayController.fetchDetail(options.liveId, options);
      }

      const controller = new ReplayController({ ...options, detail });
      await controller.playFirst({ autoPlay: options.autoPlay !== false });
      return controller;
    }

    static async load(options = {}) {
      return ReplayController.start(options);
    }

    setDetail(detail) {
      this.destroyHls();
      this.detail = unwrapDetail(detail);
      this.snapshot = normalizeReplayDetail(this.detail);
      this.currentSource = null;
      this.pendingSeek = null;
      return this.snapshot;
    }

    setErrorCallback(callback) {
      this.callbacks.onError = typeof callback === "function" ? callback : null;
    }

    getAvailableQualities() {
      return (this.snapshot?.qualities || []).map((quality) => quality.name);
    }

    getAvailableChannels(qualityName) {
      const quality = qualityName
        ? this.snapshot?.qualities.find((item) => item.name === qualityName)
        : this.snapshot?.qualities.find((item) => item.name === this.currentSource?.quality);
      return quality ? [...quality.channels] : [];
    }

    getCurrentSource() {
      return this.currentSource;
    }

    getDuration() {
      const mediaDuration = Number(this.video.duration);
      if (isFinitePositive(mediaDuration)) return mediaDuration;
      const resourceDuration = Number(this.snapshot?.duration);
      return isFinitePositive(resourceDuration) ? resourceDuration : 0;
    }

    getCurrentTime() {
      const currentTime = Number(this.video.currentTime);
      return Number.isFinite(currentTime) ? currentTime : 0;
    }

    seek(seconds) {
      const numericSeconds = Number(seconds);
      if (!Number.isFinite(numericSeconds)) {
        throw new ReplayError("INVALID_SEEK", "Seek time must be finite");
      }

      const duration = this.getDuration();
      const target = duration > 0
        ? Math.min(Math.max(0, numericSeconds), duration)
        : Math.max(0, numericSeconds);

      if (this.video.readyState >= 1 || isFinitePositive(this.video.duration)) {
        this.video.currentTime = target;
        this.pendingSeek = null;
      } else {
        this.pendingSeek = target;
      }
      return target;
    }

    async play() {
      if (this.destroyed) throw new ReplayError("DESTROYED", "Replay controller was destroyed");
      try {
        await requestPlay(this.video);
      } catch (cause) {
        const error = new ReplayError(
          cause?.name === "NotAllowedError" ? "PLAYBACK_BLOCKED" : "PLAY_ERROR",
          "Replay playback could not start",
          { source: this.currentSource, cause },
        );
        this._emitError(error);
        throw error;
      }
    }

    pause() {
      this.video.pause?.();
    }

    async playFirst(options = {}) {
      const source = this.snapshot?.defaultChannel;
      if (!source) {
        const error = new ReplayError("NO_REPLAY_SOURCE", "Replay detail has no playable source");
        this._emitError(error);
        throw error;
      }
      return this._switchTo(source, {
        autoPlay: options.autoPlay !== false,
        preserveTime: false,
      });
    }

    async setChannel(channelNameOrKey, options = {}) {
      if (!this.snapshot) {
        throw new ReplayError("DETAIL_REQUIRED", "Replay detail has not been loaded");
      }

      const requested = String(channelNameOrKey || "");
      const currentQuality = this.snapshot.qualities.find((quality) => quality.name === this.currentSource?.quality);
      let source = currentQuality?.channels.find((channel) => (
        channel.key === requested
        || channel.id === requested
        || channel.name === requested
        || channel.scene === requested
      ));

      if (!source) {
        source = this.snapshot.channels.find((channel) => (
          channel.key === requested
          || channel.id === requested
          || channel.name === requested
          || channel.scene === requested
        ));
      }

      if (!source) {
        const error = new ReplayError("CHANNEL_NOT_FOUND", `Replay channel not found: ${requested}`);
        this._emitError(error);
        throw error;
      }

      return this._switchTo(source, options);
    }

    async setQuality(qualityName, options = {}) {
      if (!this.snapshot) {
        throw new ReplayError("DETAIL_REQUIRED", "Replay detail has not been loaded");
      }

      const quality = this.snapshot.qualities.find((item) => item.name === qualityName);
      if (!quality) {
        const error = new ReplayError("QUALITY_NOT_FOUND", `Replay quality not found: ${qualityName}`);
        this._emitError(error);
        throw error;
      }

      const current = this.currentSource;
      const matchingChannel = quality.channels.find((channel) => (
        channel.id === current?.id
        || channel.scene === current?.scene
        || channel.name === current?.name
      )) || quality.channels[0];

      return this._switchTo(matchingChannel, options);
    }

    async playChannel(channelNameOrKey, options = {}) {
      return this.setChannel(channelNameOrKey, { autoPlay: true, ...options });
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.destroyHls();
      this.video.pause?.();
      this.video.removeEventListener?.("loadedmetadata", this._boundLoadedMetadata);
      this.video.removeEventListener?.("error", this._boundMediaError);
      this.video.removeAttribute?.("src");
      this.video.load?.();
      this.currentSource = null;
      this.pendingSeek = null;
    }

    destroyHls() {
      if (this.hls) {
        try {
          this.hls.destroy();
        } catch {
          // hls.js may already be partially torn down after a fatal error.
        }
        this.hls = null;
      }
    }

    async _switchTo(source, options = {}) {
      if (this.destroyed) throw new ReplayError("DESTROYED", "Replay controller was destroyed");
      if (!source) throw new ReplayError("NO_REPLAY_SOURCE", "Replay source is missing");

      const previousTime = this.getCurrentTime();
      const wasPlaying = !this.video.paused;
      const shouldPlay = options.autoPlay === undefined ? wasPlaying : Boolean(options.autoPlay);
      const shouldPreserveTime = options.preserveTime !== false && previousTime > 0;

      this.video.pause?.();
      this.destroyHls();
      this.currentSource = source;

      if (shouldPreserveTime) this.pendingSeek = previousTime;
      else this.pendingSeek = null;

      try {
        if (source.mediaType === "flv") {
          throw new ReplayError(
            "UNSUPPORTED_MEDIA",
            "FLV replay requires a dedicated demuxer and is not supported",
            { source },
          );
        }

        if (source.mediaType === "hls") {
          this._loadHls(source);
        } else {
          this._loadDirect(source);
        }
      } catch (cause) {
        const error = cause instanceof ReplayError
          ? cause
          : new ReplayError("SOURCE_LOAD_ERROR", "Replay source could not be loaded", { source, cause });
        this._emitError(error);
        throw error;
      }

      this._call("onSourceChange", { source, previousTime, autoPlay: shouldPlay });
      this._call("onReady", { source, duration: this.getDuration() });
      this._applyPendingSeek();

      if (shouldPlay) {
        try {
          await this.play();
        } catch (error) {
          if (error.code !== "PLAYBACK_BLOCKED") throw error;
        }
      }

      return {
        source,
        duration: this.getDuration(),
        currentTime: this.getCurrentTime(),
      };
    }

    _loadDirect(source) {
      this.video.removeAttribute?.("src");
      this.video.src = source.url;
      this.video.load?.();
    }

    _loadHls(source) {
      const HlsConstructor = this.hlsFactory();
      if (HlsConstructor?.isSupported?.()) {
        const hls = new HlsConstructor(HLS_CONFIG);
        this.hls = hls;
        hls.attachMedia(this.video);
        hls.on(HlsConstructor.Events.ERROR, (_event, data) => {
          if (!data?.fatal) return;
          const error = new ReplayError(
            "HLS_ERROR",
            data.details ? `HLS playback failed: ${data.details}` : "HLS playback failed",
            { source, details: data },
          );
          this._emitError(error);
        });
        hls.loadSource(source.url);
        return;
      }

      if (this.video.canPlayType?.("application/vnd.apple.mpegurl")) {
        this._loadDirect(source);
        return;
      }

      throw new ReplayError(
        "HLS_UNSUPPORTED",
        "HLS is unavailable because hls.js or native HLS support is missing",
        { source },
      );
    }

    _applyPendingSeek() {
      if (this.pendingSeek === null) return;
      const duration = Number(this.video.duration);
      const target = isFinitePositive(duration)
        ? Math.min(this.pendingSeek, duration)
        : this.pendingSeek;
      try {
        this.video.currentTime = Math.max(0, target);
        this.pendingSeek = null;
      } catch {
        // Keep the pending value until metadata is available.
      }
    }

    _call(name, payload) {
      const callback = this.callbacks[name];
      if (typeof callback !== "function") return;
      try {
        callback(payload);
      } catch {
        // Consumer callbacks must not break media state transitions.
      }
    }

    _emitError(error) {
      const replayError = error instanceof ReplayError
        ? error
        : new ReplayError("REPLAY_ERROR", error?.message || "Replay error", { cause: error });
      this._call("onError", replayError);
      return replayError;
    }
  }

  global.ReplayController = ReplayController;
  global.ReplayError = ReplayError;
  global.normalizeReplayDetail = normalizeReplayDetail;
})(typeof window !== "undefined" ? window : globalThis);
