(function installReplayAudioMixer(global) {
  "use strict";

  const HARD_DRIFT_SECONDS = 0.75;
  const SOFT_DRIFT_SECONDS = 0.08;
  const MAX_RATE_CORRECTION = 0.04;
  const AUTO_SYNC_INTERVAL_MS = 1000;

  const MODE_ALIASES = new Map([
    ["original", "original"],
    ["原声", "original"],
    ["standard", "standard"],
    ["标准", "standard"],
    ["标准增强", "standard"],
    ["strong", "strong"],
    ["强", "strong"],
    ["强增强", "strong"],
  ]);

  const MODE_SETTINGS = {
    standard: {
      highpass: 85,
      lowMidFrequency: 420,
      lowMidGain: -1.5,
      presenceFrequency: 2600,
      presenceGain: 3.5,
      airFrequency: 5200,
      airGain: 1.5,
      lowpass: 12500,
      gateThresholdDb: -52,
      compressorThreshold: -24,
      compressorKnee: 18,
      compressorRatio: 3,
      compressorAttack: 0.004,
      compressorRelease: 0.22,
    },
    strong: {
      highpass: 110,
      lowMidFrequency: 380,
      lowMidGain: -3.5,
      presenceFrequency: 2700,
      presenceGain: 5.5,
      airFrequency: 5000,
      airGain: 2.5,
      lowpass: 9500,
      gateThresholdDb: -45,
      compressorThreshold: -30,
      compressorKnee: 12,
      compressorRatio: 5,
      compressorAttack: 0.003,
      compressorRelease: 0.18,
    },
  };

  const NOISE_GATE_WORKLET_SOURCE = `
class ReplayNoiseGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const processorOptions = options.processorOptions || {};
    this.setThreshold(processorOptions.thresholdDb);
    this.attack = Math.max(0.001, Number(processorOptions.attack) || 0.004);
    this.release = Math.max(0.01, Number(processorOptions.release) || 0.12);
    this.envelope = 0;
    this.gain = 0;
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === "threshold") {
        this.setThreshold(event.data.thresholdDb);
      }
    };
  }

  setThreshold(thresholdDb) {
    const db = Number.isFinite(Number(thresholdDb)) ? Number(thresholdDb) : -52;
    this.threshold = Math.pow(10, db / 20);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) return true;

    const frames = input[0].length;
    const channels = Math.min(input.length, output.length);
    const attackStep = 1 - Math.exp(-1 / (sampleRate * this.attack));
    const releaseStep = 1 - Math.exp(-1 / (sampleRate * this.release));

    for (let frame = 0; frame < frames; frame += 1) {
      let peak = 0;
      for (let channel = 0; channel < channels; channel += 1) {
        peak = Math.max(peak, Math.abs(input[channel][frame] || 0));
      }

      const envelopeStep = peak > this.envelope ? attackStep : releaseStep;
      this.envelope += (peak - this.envelope) * envelopeStep;
      const target = this.envelope >= this.threshold ? 1 : 0;
      const gainStep = target > this.gain ? attackStep : releaseStep;
      this.gain += (target - this.gain) * gainStep;

      for (let channel = 0; channel < channels; channel += 1) {
        output[channel][frame] = (input[channel][frame] || 0) * this.gain;
      }
    }

    return true;
  }
}

registerProcessor("replay-noise-gate", ReplayNoiseGateProcessor);
`;

  class ReplayAudioError extends Error {
    constructor(code, message, options = {}) {
      super(message, options.cause ? { cause: options.cause } : undefined);
      this.name = "ReplayAudioError";
      this.code = code;
      this.details = options.details || null;
    }
  }

  function normalizeMode(value) {
    const mode = MODE_ALIASES.get(String(value || "").trim().toLowerCase());
    if (!mode) {
      throw new ReplayAudioError(
        "INVALID_AUDIO_MODE",
        `Unsupported replay audio mode: ${value}`,
      );
    }
    return mode;
  }

  function finiteNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
  }

  function isClassConstructor(value) {
    return typeof value === "function"
      && /^\s*class\s/.test(Function.prototype.toString.call(value));
  }

  function requestPlay(media) {
    if (!media || typeof media.play !== "function") return Promise.resolve();
    return media.play();
  }

  function setAudioParam(param, value, context) {
    if (!param) return;
    const now = finiteNumber(context?.currentTime, 0);
    try {
      if (typeof param.cancelScheduledValues === "function") {
        param.cancelScheduledValues(now);
      }
      if (typeof param.setTargetAtTime === "function") {
        param.setTargetAtTime(value, now, 0.015);
      } else if (typeof param.setValueAtTime === "function") {
        param.setValueAtTime(value, now);
      } else {
        param.value = value;
      }
    } catch {
      param.value = value;
    }
  }

  function disconnectNode(node) {
    if (!node || typeof node.disconnect !== "function") return;
    try {
      node.disconnect();
    } catch {
      // A partially constructed Web Audio graph may already be disconnected.
    }
  }

  class ReplayAudioMixer {
    constructor(options = {}) {
      if (!options.visibleVideo || typeof options.visibleVideo !== "object") {
        throw new ReplayAudioError("VISIBLE_VIDEO_REQUIRED", "A visible video element is required");
      }
      if (!options.audioVideo || typeof options.audioVideo !== "object") {
        throw new ReplayAudioError("AUDIO_VIDEO_REQUIRED", "A hidden classroom audio video element is required");
      }
      if (options.visibleVideo === options.audioVideo) {
        throw new ReplayAudioError(
          "SEPARATE_VIDEOS_REQUIRED",
          "Visible and classroom audio must use separate video elements",
        );
      }

      this.visibleVideo = options.visibleVideo;
      this.audioVideo = options.audioVideo;
      this.mode = normalizeMode(options.mode || "standard");
      this.destroyed = false;
      this.basePlaybackRate = clamp(finiteNumber(this.visibleVideo.playbackRate, 1), 0.25, 4);
      this.hardDriftSeconds = finiteNumber(options.hardDriftSeconds, HARD_DRIFT_SECONDS);
      this.softDriftSeconds = finiteNumber(options.softDriftSeconds, SOFT_DRIFT_SECONDS);
      const providedAudioContextFactory = options.audioContextFactory;
      const nativeAudioContextFactory = global.AudioContext || global.webkitAudioContext || null;
      this.audioContextFactory = providedAudioContextFactory
        ? (isClassConstructor(providedAudioContextFactory)
          ? () => new providedAudioContextFactory()
          : providedAudioContextFactory)
        : (nativeAudioContextFactory ? () => new nativeAudioContextFactory() : null);
      this.AudioWorkletNodeConstructor = options.AudioWorkletNode || global.AudioWorkletNode || null;
      this.workletUrl = options.workletUrl || "";
      this.audioContext = null;
      this.graph = null;
      this._graphPromise = null;
      this._fallbackReason = "";
      this._wasVisibleMuted = Boolean(this.visibleVideo.muted);
      this._wasAudioMuted = Boolean(this.audioVideo.muted);
      this._wasVisibleVolume = this.visibleVideo.volume;
      this._wasAudioVolume = this.audioVideo.volume;
      this._wasAudioCrossOrigin = this.audioVideo.crossOrigin;
      this._commandingPlay = false;
      this._commandingPause = false;
      this._lastDrift = 0;
      this._maxDrift = 0;
      this._lastVisibleTime = finiteNumber(this.visibleVideo.currentTime, 0);
      this._lastAudioTime = finiteNumber(this.audioVideo.currentTime, 0);
      this._lastSyncAt = 0;
      this._stats = {
        syncEvents: 0,
        hardSeeks: 0,
        rateCorrections: 0,
        playCommands: 0,
        pauseCommands: 0,
      };

      this.visibleVideo.muted = true;
      this.audioVideo.muted = false;
      this.audioVideo.volume = 1;
      if (!this.audioVideo.crossOrigin) this.audioVideo.crossOrigin = "anonymous";

      this._onVisiblePlay = () => {
        if (this._commandingPlay || this.destroyed) return;
        this._stats.playCommands += 1;
        requestPlay(this.audioVideo).catch((error) => {
          this._fallbackReason = error?.message || "classroom audio play failed";
        });
      };
      this._onVisiblePause = () => {
        if (this._commandingPause || this.destroyed) return;
        this._stats.pauseCommands += 1;
        this.audioVideo.pause?.();
      };
      this._onVisibleSeeking = () => {
        if (this.destroyed) return;
        this._seekAudioToVisible();
      };
      this._onVisibleSeeked = () => {
        if (this.destroyed) return;
        this._seekAudioToVisible();
      };
      this._onVisibleRateChange = () => {
        if (this.destroyed) return;
        this.basePlaybackRate = clamp(finiteNumber(this.visibleVideo.playbackRate, 1), 0.25, 4);
        this.audioVideo.playbackRate = this.basePlaybackRate;
      };

      this.visibleVideo.addEventListener?.("play", this._onVisiblePlay);
      this.visibleVideo.addEventListener?.("pause", this._onVisiblePause);
      this.visibleVideo.addEventListener?.("seeking", this._onVisibleSeeking);
      this.visibleVideo.addEventListener?.("seeked", this._onVisibleSeeked);
      this.visibleVideo.addEventListener?.("ratechange", this._onVisibleRateChange);

      this._syncTimer = global.setInterval?.(() => {
        if (!this.destroyed && this.visibleVideo.paused !== true) this.syncNow();
      }, AUTO_SYNC_INTERVAL_MS);
      if (this._syncTimer && typeof this._syncTimer.unref === "function") this._syncTimer.unref();

      this._ensureAudioGraph()
        .then(() => this._applyMode())
        .catch((error) => {
          this._fallbackReason = error?.message || "Web Audio setup failed";
        });
    }

    async play() {
      if (this.destroyed) {
        throw new ReplayAudioError("DESTROYED", "Replay audio mixer was destroyed");
      }
      this.syncNow({ forcePausedSeek: true });
      await this.audioContext?.resume?.();
      this._stats.playCommands += 1;
      this._commandingPlay = true;
      try {
        await Promise.all([requestPlay(this.visibleVideo), requestPlay(this.audioVideo)]);
      } catch (cause) {
        throw new ReplayAudioError("PLAY_ERROR", "Replay videos could not start together", { cause });
      } finally {
        this._commandingPlay = false;
      }
      return this.getStats();
    }

    pause() {
      if (this.destroyed) return this.getStats();
      this._stats.pauseCommands += 1;
      this._commandingPause = true;
      try {
        this.visibleVideo.pause?.();
        this.audioVideo.pause?.();
      } finally {
        this._commandingPause = false;
      }
      return this.getStats();
    }

    seek(seconds) {
      if (this.destroyed) {
        throw new ReplayAudioError("DESTROYED", "Replay audio mixer was destroyed");
      }
      const requested = finiteNumber(seconds, Number.NaN);
      if (!Number.isFinite(requested)) {
        throw new ReplayAudioError("INVALID_SEEK", "Seek time must be finite");
      }

      const duration = finiteNumber(this.visibleVideo.duration, 0);
      const target = duration > 0
        ? clamp(requested, 0, duration)
        : Math.max(0, requested);
      this.visibleVideo.currentTime = target;
      this.audioVideo.currentTime = target;
      this._lastVisibleTime = target;
      this._lastAudioTime = target;
      this._lastDrift = 0;
      return target;
    }

    setPlaybackRate(rate) {
      if (this.destroyed) {
        throw new ReplayAudioError("DESTROYED", "Replay audio mixer was destroyed");
      }
      const requested = finiteNumber(rate, Number.NaN);
      if (!Number.isFinite(requested) || requested <= 0) {
        throw new ReplayAudioError("INVALID_RATE", "Playback rate must be a positive finite number");
      }
      this.basePlaybackRate = clamp(requested, 0.25, 4);
      this.visibleVideo.playbackRate = this.basePlaybackRate;
      this.audioVideo.playbackRate = this.basePlaybackRate;
      return this.basePlaybackRate;
    }

    async setMode(mode) {
      if (this.destroyed) {
        throw new ReplayAudioError("DESTROYED", "Replay audio mixer was destroyed");
      }
      this.mode = normalizeMode(mode);
      await this._ensureAudioGraph();
      this._applyMode();
      return this.getStats();
    }

    syncNow(options = {}) {
      if (this.destroyed) return this.getStats();
      const visibleTime = Math.max(0, finiteNumber(this.visibleVideo.currentTime, 0));
      const audioTime = Math.max(0, finiteNumber(this.audioVideo.currentTime, 0));
      const drift = audioTime - visibleTime;
      const absoluteDrift = Math.abs(drift);

      this._lastVisibleTime = visibleTime;
      this._lastAudioTime = audioTime;
      this._lastDrift = drift;
      this._maxDrift = Math.max(this._maxDrift, absoluteDrift);
      this._lastSyncAt = Date.now();
      this._stats.syncEvents += 1;

      const shouldHardSeek = absoluteDrift >= this.hardDriftSeconds
        || (options.forcePausedSeek && absoluteDrift > 0.02)
        || (this.visibleVideo.paused === true && absoluteDrift > 0.02);

      if (shouldHardSeek) {
        this.audioVideo.currentTime = visibleTime;
        this.audioVideo.playbackRate = this.basePlaybackRate;
        this._lastAudioTime = visibleTime;
        this._lastDrift = 0;
        this._stats.hardSeeks += 1;
        return this.getStats();
      }

      if (absoluteDrift >= this.softDriftSeconds) {
        const correction = Math.sign(drift) * Math.min(
          MAX_RATE_CORRECTION,
          Math.max(0.005, absoluteDrift * 0.04),
        );
        this.audioVideo.playbackRate = clamp(
          this.basePlaybackRate * (1 - correction),
          0.25,
          4,
        );
        this._stats.rateCorrections += 1;
      } else {
        this.audioVideo.playbackRate = this.basePlaybackRate;
      }

      return this.getStats();
    }

    getStats() {
      return {
        mode: this.mode,
        requestedMode: this.mode,
        effectiveMode: this.graph?.dspReady ? this.mode : "fallback-original",
        destroyed: this.destroyed,
        webAudio: Boolean(this.graph?.source),
        dspReady: Boolean(this.graph?.dspReady),
        noiseGate: this.graph?.noiseGate || "unavailable",
        audioContextState: this.audioContext?.state || "unavailable",
        fallbackReason: this._fallbackReason || null,
        visibleMuted: Boolean(this.visibleVideo.muted),
        audioMuted: Boolean(this.audioVideo.muted),
        basePlaybackRate: this.basePlaybackRate,
        visiblePlaybackRate: finiteNumber(this.visibleVideo.playbackRate, 1),
        audioPlaybackRate: finiteNumber(this.audioVideo.playbackRate, 1),
        visibleTime: this._lastVisibleTime,
        audioTime: this._lastAudioTime,
        lastDrift: this._lastDrift,
        maxDrift: this._maxDrift,
        lastSyncAt: this._lastSyncAt,
        ...this._stats,
      };
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      if (this._syncTimer) {
        global.clearInterval?.(this._syncTimer);
        this._syncTimer = null;
      }

      this.visibleVideo.removeEventListener?.("play", this._onVisiblePlay);
      this.visibleVideo.removeEventListener?.("pause", this._onVisiblePause);
      this.visibleVideo.removeEventListener?.("seeking", this._onVisibleSeeking);
      this.visibleVideo.removeEventListener?.("seeked", this._onVisibleSeeked);
      this.visibleVideo.removeEventListener?.("ratechange", this._onVisibleRateChange);

      this.audioVideo.pause?.();
      this.visibleVideo.muted = this._wasVisibleMuted;
      this.audioVideo.muted = this._wasAudioMuted;
      this.visibleVideo.volume = this._wasVisibleVolume;
      this.audioVideo.volume = this._wasAudioVolume;
      this.audioVideo.crossOrigin = this._wasAudioCrossOrigin;

      if (this.graph) {
        for (const node of this.graph.nodes) disconnectNode(node);
      }
      if (this.graph?.temporaryWorkletUrl && global.URL?.revokeObjectURL) {
        try {
          global.URL.revokeObjectURL(this.graph.temporaryWorkletUrl);
        } catch {
          // The object URL may already have been revoked by the page.
        }
      }

      const context = this.audioContext;
      this.audioContext = null;
      this.graph = null;
      if (context && typeof context.close === "function" && context.state !== "closed") {
        Promise.resolve(context.close()).catch(() => {});
      }
    }

    _seekAudioToVisible() {
      const target = Math.max(0, finiteNumber(this.visibleVideo.currentTime, 0));
      try {
        this.audioVideo.currentTime = target;
        this._lastVisibleTime = target;
        this._lastAudioTime = target;
        this._lastDrift = 0;
      } catch {
        // Metadata may not be available yet; syncNow will retry later.
      }
    }

    async _ensureAudioGraph() {
      if (this.destroyed || this.graph?.source) return this.graph;
      if (this._graphPromise) return this._graphPromise;

      this._graphPromise = this._buildAudioGraph().catch((error) => {
        this._fallbackReason = error?.message || "Web Audio setup failed";
        return null;
      });
      return this._graphPromise;
    }

    async _buildAudioGraph() {
      if (typeof this.audioContextFactory !== "function") {
        this._fallbackReason = "Web Audio is unavailable";
        return null;
      }

      const context = this.audioContextFactory();
      if (!context || typeof context.createMediaElementSource !== "function") {
        this._fallbackReason = "Web Audio context is unavailable";
        return null;
      }
      this.audioContext = context;

      const source = context.createMediaElementSource(this.audioVideo);
      const bypassGain = context.createGain();
      const processedGain = context.createGain();
      const highpass = context.createBiquadFilter();
      const lowMid = context.createBiquadFilter();
      const presence = context.createBiquadFilter();
      const air = context.createBiquadFilter();
      const lowpass = context.createBiquadFilter();
      const compressor = context.createDynamicsCompressor();
      const limiter = context.createDynamicsCompressor();
      const outputGain = context.createGain();
      const nodes = [
        source,
        bypassGain,
        processedGain,
        highpass,
        lowMid,
        presence,
        air,
        lowpass,
        compressor,
        limiter,
        outputGain,
      ];

      highpass.type = "highpass";
      lowMid.type = "peaking";
      presence.type = "peaking";
      air.type = "highshelf";
      lowpass.type = "lowpass";
      setAudioParam(bypassGain.gain, 0, context);
      setAudioParam(processedGain.gain, 1, context);
      setAudioParam(outputGain.gain, 1, context);

      const limiterSettings = {
        threshold: -1.5,
        knee: 0,
        ratio: 20,
        attack: 0.001,
        release: 0.05,
      };
      setAudioParam(limiter.threshold, limiterSettings.threshold, context);
      setAudioParam(limiter.knee, limiterSettings.knee, context);
      setAudioParam(limiter.ratio, limiterSettings.ratio, context);
      setAudioParam(limiter.attack, limiterSettings.attack, context);
      setAudioParam(limiter.release, limiterSettings.release, context);

      source.connect(bypassGain);
      bypassGain.connect(outputGain);

      source.connect(highpass);
      highpass.connect(lowMid);
      lowMid.connect(presence);
      presence.connect(air);
      air.connect(lowpass);

      let gate = null;
      let noiseGate = "unavailable";
      let temporaryWorkletUrl = "";
      const workletUrl = this.workletUrl || this._createWorkletUrl();
      if (workletUrl) {
        temporaryWorkletUrl = this.workletUrl ? "" : workletUrl;
        try {
          if (!context.audioWorklet || typeof context.audioWorklet.addModule !== "function") {
            throw new Error("AudioWorklet is unavailable");
          }
          if (!this.AudioWorkletNodeConstructor) {
            throw new Error("AudioWorkletNode is unavailable");
          }
          await context.audioWorklet.addModule(workletUrl);
          gate = new this.AudioWorkletNodeConstructor(context, "replay-noise-gate", {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCountMode: "max",
            processorOptions: {
              thresholdDb: MODE_SETTINGS.standard.gateThresholdDb,
              attack: 0.004,
              release: 0.12,
            },
          });
          nodes.push(gate);
          noiseGate = "worklet";
        } catch (error) {
          this._fallbackReason = error?.message || "AudioWorklet noise gate is unavailable";
        }
      } else {
        this._fallbackReason = "AudioWorklet module URL is unavailable";
      }

      lowpass.connect(gate || compressor);
      if (gate) gate.connect(compressor);
      compressor.connect(limiter);
      limiter.connect(processedGain);
      processedGain.connect(outputGain);
      outputGain.connect(context.destination);

      this.graph = {
        source,
        bypassGain,
        processedGain,
        highpass,
        lowMid,
        presence,
        air,
        lowpass,
        gate,
        compressor,
        limiter,
        outputGain,
        nodes,
        noiseGate,
        dspReady: true,
        temporaryWorkletUrl,
      };
      return this.graph;
    }

    _createWorkletUrl() {
      if (typeof global.Blob !== "function" || !global.URL?.createObjectURL) return "";
      const blob = new global.Blob([NOISE_GATE_WORKLET_SOURCE], {
        type: "application/javascript",
      });
      return global.URL.createObjectURL(blob);
    }

    _applyMode() {
      const graph = this.graph;
      if (!graph) return;

      if (this.mode === "original") {
        setAudioParam(graph.bypassGain.gain, 1, this.audioContext);
        setAudioParam(graph.processedGain.gain, 0, this.audioContext);
        return;
      }

      const settings = MODE_SETTINGS[this.mode];
      setAudioParam(graph.bypassGain.gain, 0, this.audioContext);
      setAudioParam(graph.processedGain.gain, 1, this.audioContext);
      setAudioParam(graph.highpass.frequency, settings.highpass, this.audioContext);
      setAudioParam(graph.highpass.Q, 0.707, this.audioContext);
      setAudioParam(graph.lowMid.frequency, settings.lowMidFrequency, this.audioContext);
      setAudioParam(graph.lowMid.Q, 0.9, this.audioContext);
      setAudioParam(graph.lowMid.gain, settings.lowMidGain, this.audioContext);
      setAudioParam(graph.presence.frequency, settings.presenceFrequency, this.audioContext);
      setAudioParam(graph.presence.Q, 1.1, this.audioContext);
      setAudioParam(graph.presence.gain, settings.presenceGain, this.audioContext);
      setAudioParam(graph.air.frequency, settings.airFrequency, this.audioContext);
      setAudioParam(graph.air.gain, settings.airGain, this.audioContext);
      setAudioParam(graph.lowpass.frequency, settings.lowpass, this.audioContext);
      setAudioParam(graph.lowpass.Q, 0.707, this.audioContext);
      setAudioParam(graph.compressor.threshold, settings.compressorThreshold, this.audioContext);
      setAudioParam(graph.compressor.knee, settings.compressorKnee, this.audioContext);
      setAudioParam(graph.compressor.ratio, settings.compressorRatio, this.audioContext);
      setAudioParam(graph.compressor.attack, settings.compressorAttack, this.audioContext);
      setAudioParam(graph.compressor.release, settings.compressorRelease, this.audioContext);
      graph.gate?.port?.postMessage?.({
        type: "threshold",
        thresholdDb: settings.gateThresholdDb,
      });
    }
  }

  global.ReplayAudioMixer = ReplayAudioMixer;
  global.ReplayAudioError = ReplayAudioError;
})(typeof window !== "undefined" ? window : globalThis);
