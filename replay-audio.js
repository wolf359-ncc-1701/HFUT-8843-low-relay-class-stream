(function installReplayAudioMixer(global) {
  "use strict";

  const HARD_DRIFT_SECONDS = 0.35;
  const SOFT_DRIFT_SECONDS = 0.05;
  const MAX_RATE_CORRECTION = 0.04;
  const AUTO_SYNC_INTERVAL_MS = 250;
  const SEEK_TOLERANCE = 0.02;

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
      highpass: 75,
      lowMidFrequency: 420,
      lowMidGain: -1,
      presenceFrequency: 2600,
      presenceGain: 1.8,
      airFrequency: 5200,
      airGain: 0,
      lowpass: 12500,
      gateThresholdDb: -52,
      compressorThreshold: -16,
      compressorKnee: 18,
      compressorRatio: 1.7,
      compressorAttack: 0.004,
      compressorRelease: 0.22,
    },
    strong: {
      highpass: 95,
      lowMidFrequency: 380,
      lowMidGain: -2,
      presenceFrequency: 2700,
      presenceGain: 2.8,
      airFrequency: 5800,
      airGain: -1,
      lowpass: 9500,
      gateThresholdDb: -45,
      compressorThreshold: -19,
      compressorKnee: 15,
      compressorRatio: 2.1,
      compressorAttack: 0.003,
      compressorRelease: 0.18,
    },
  };

  // Self-contained so it can run in an AudioWorklet without another script file.
  function installNoiseProcessor() {
    class ReplayNoiseGateProcessor extends AudioWorkletProcessor {
      constructor(options) {
        super();
        this.strong = options.processorOptions?.mode === "strong";
        // Sine analysis and synthesis windows sum to unity at 50% overlap.
        const n = sampleRate <= 32000 ? 512 : sampleRate <= 64000 ? 1024 : 2048;
        const hop = n / 2;
        this.n = n;
        this.hop = hop;
        this.window = new Float32Array(n);
        this.reverse = new Uint16Array(n);
        this.cos = new Float32Array(hop);
        this.sin = new Float32Array(hop);
        this.band = new Uint16Array(n);
        for (let i = 0; i < n; i++) {
          this.window[i] = Math.sin(Math.PI * (i + 0.5) / n);
          this.reverse[i] = (this.reverse[i >> 1] >> 1) | ((i & 1) * hop);
          if (i < hop) {
            this.cos[i] = Math.cos(2 * Math.PI * i / n);
            this.sin[i] = Math.sin(2 * Math.PI * i / n);
          }
        }

        // Narrow bands around the fundamental, wider ones at high frequencies.
        let bands = 0;
        for (let k = 0; k <= hop; bands++) {
          const end = Math.min(hop + 1, k + Math.max(2, Math.round(k * 0.15)));
          for (; k < end; k++) this.band[k] = this.band[(n - k) % n] = bands;
        }
        this.voiceStart = this.band[Math.round(90 * n / sampleRate)];
        this.voiceEnd = this.band[Math.min(hop, Math.round(4800 * n / sampleRate))];
        this.power = new Float32Array(bands);
        this.smooth = new Float32Array(bands);
        this.low = new Float32Array(bands);
        this.previousLow = new Float32Array(bands);
        this.noise = new Float32Array(bands);
        this.mask = new Float32Array(bands);
        this.gain = new Float32Array(bands).fill(1);
        const step = (seconds) => 1 - Math.exp(-hop / (sampleRate * seconds));
        this.average = step(0.04);
        this.rise = step(0.38);
        this.fall = step(0.06);
        this.open = step(0.005);
        this.close = step(0.095);
        this.period = Math.round(0.44 * sampleRate / hop);
        this.age = 0;
        this.real = new Float32Array(n);
        this.imag = new Float32Array(n);
        this.left = new Float32Array(n);
        this.right = new Float32Array(n);
        this.outL = new Float32Array(hop);
        this.outR = new Float32Array(hop);
        this.tailL = new Float32Array(hop);
        this.tailR = new Float32Array(hop);
        this.index = 0;
        this.port.onmessage = ({ data }) => {
          if (data.type === "threshold") this.strong = data.mode === "strong";
          if (data.type === "reset") {
            // Never carry the previous position's overlap into the new phrase.
            this.index = 0;
            this.left.fill(0);
            this.right.fill(0);
            this.outL.fill(0);
            this.outR.fill(0);
            this.tailL.fill(0);
            this.tailR.fill(0);
            this.gain.fill(1);
            this.age = 0;
          }
        };
      }

      fft(inverse) {
        const { n, real, imag, reverse, cos, sin } = this;
        for (let i = 0; i < n; i++) {
          const j = reverse[i];
          if (j <= i) continue;
          const r = real[i], m = imag[i];
          real[i] = real[j];
          imag[i] = imag[j];
          real[j] = r;
          imag[j] = m;
        }
        for (let half = 1; half < n; half *= 2) {
          const stride = n / (2 * half);
          for (let start = 0; start < n; start += 2 * half) {
            for (let i = start, k = 0; i < start + half; i++, k += stride) {
              const j = i + half;
              const c = cos[k], s = inverse ? sin[k] : -sin[k];
              const r = real[j] * c - imag[j] * s;
              const m = real[j] * s + imag[j] * c;
              real[j] = real[i] - r;
              imag[j] = imag[i] - m;
              real[i] += r;
              imag[i] += m;
            }
          }
        }
      }

      updateGains() {
        const { power, smooth, low, previousLow, noise, gain, mask, strong } = this;
        // Two successive minima windows reject short speech peaks. The floor
        // follows quieter rooms faster than it learns a louder background.
        if (this.age % this.period === 0) {
          if (this.age === 0) previousLow.fill(0);
          else previousLow.set(low);
          low.fill(Infinity);
        }
        for (let b = 0; b < power.length; b++) {
          const p = power[b];
          if (this.age === 0) {
            smooth[b] = p;
            // The first frame can already contain speech after a seek.
            noise[b] = p * 0.05;
          }
          smooth[b] += this.average * (p - smooth[b]);
          low[b] = Math.min(low[b], smooth[b]);
          const estimate = Math.min(low[b], previousLow[b]) * 1.25;
          noise[b] += (estimate < noise[b] ? this.fall : this.rise) * (estimate - noise[b]);

          // Relative power, never a fixed amplitude gate. Raw power opens the
          // mask early on consonants, smoothed power protects word endings.
          const ratio = Math.max(smooth[b], p * 0.65) / (noise[b] + 1e-20);
          const excess = Math.max(0, ratio - (strong ? 1.5 : 1.25));
          mask[b] = excess / (excess + (strong ? 2.2 : 1.3));
        }
        for (let b = 0; b < gain.length; b++) {
          const speechBand = b >= this.voiceStart && b <= this.voiceEnd;
          const floor = (strong ? 0.15 : 0.3) + (speechBand ? 0.08 : 0);
          const adjacent = Math.max(mask[b - 1] || 0, mask[b + 1] || 0);
          const target = floor + (1 - floor) * Math.max(mask[b], 0.35 * adjacent);
          gain[b] += (target > gain[b] ? this.open : this.close) * (target - gain[b]);
        }
        this.age++;
      }

      transform() {
        const { n, hop, left, right, window, real, imag, band, power, gain } = this;
        // Pack L + iR into one FFT. Summing each mirrored pair gives joint
        // stereo energy, and a symmetric real mask preserves the stereo image.
        for (let i = 0; i < n; i++) {
          real[i] = left[i] * window[i];
          imag[i] = right[i] * window[i];
        }
        this.fft(false);
        power.fill(0);
        for (let i = 0; i < n; i++) {
          power[band[i]] += real[i] * real[i] + imag[i] * imag[i];
        }
        this.updateGains();
        for (let i = 0; i < n; i++) {
          const scale = gain[band[i]] / n;
          real[i] *= scale;
          imag[i] *= scale;
        }
        this.fft(true);
        for (let i = 0; i < hop; i++) {
          this.outL[i] = this.tailL[i] + real[i] * window[i];
          this.outR[i] = this.tailR[i] + imag[i] * window[i];
          this.tailL[i] = real[i + hop] * window[i + hop];
          this.tailR[i] = imag[i + hop] * window[i + hop];
          left[i] = left[i + hop];
          right[i] = right[i + hop];
        }
      }

      process(inputs, outputs) {
        const input = inputs[0], output = outputs[0];
        if (!output?.length) return true;
        const l = input?.[0], r = input?.[1] || l;
        for (let i = 0; i < output[0].length; i++) {
          const j = this.index;
          this.left[this.hop + j] = l?.[i] || 0;
          this.right[this.hop + j] = r?.[i] || 0;
          output[0][i] = this.outL[j];
          if (output[1]) output[1][i] = this.outR[j];
          if (++this.index === this.hop) {
            this.transform();
            this.index = 0;
          }
        }
        return true;
      }
    }

    registerProcessor("replay-noise-gate", ReplayNoiseGateProcessor);
  }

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

  async function requestPlay(media) {
    return media.play?.();
  }

  // Complementary wet/dry ramps also handle switching again mid-fade.
  function fadeTo(param, value, context, seconds = 0.025) {
    const now = context.currentTime;
    if (!param.linearRampToValueAtTime) return setAudioParam(param, value, context);
    const current = param.value;
    if (param.cancelAndHoldAtTime) {
      param.cancelAndHoldAtTime(now);
    } else {
      param.cancelScheduledValues?.(now);
    }
    param.setValueAtTime(current, now);
    param.linearRampToValueAtTime(value, now + seconds);
  }

  function createPeakGuard(context) {
    if (!context.createWaveShaper) return null;
    // Compressor attack and automatic makeup can still pass short peaks.
    // Keep quiet samples linear and round the last 3 dB below full scale.
    const node = context.createWaveShaper();
    const curve = new Float32Array(4097);
    for (let i = 0; i < curve.length; i++) {
      const x = 2 * i / (curve.length - 1) - 1;
      curve[i] = Math.abs(x) <= 0.7 ? x
        : Math.sign(x) * (0.7 + 0.25 * Math.tanh((Math.abs(x) - 0.7) / 0.25));
    }
    node.curve = curve;
    return node;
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
      this._listeners = [];
      this._waiting = false;
      this._seeking = false;
      this._ended = false;
      this._heldForAudio = false;
      this._fadedForSeek = false;
      this._audioEnd = Infinity;
      this._playVersion = 0;
      this._commandingPlay = null;
      this._pendingAudio = null;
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

      // "visibleVideo" is the API name for the clock. Either element can
      // be hidden or shown, and the teacher element owns the user's volume.
      this.visibleVideo.muted = true;
      this.audioVideo.muted = false;
      this._setAudioRate(this.basePlaybackRate);
      this._bindMediaEvents();
      this._syncTimer = global.setInterval?.(() => {
        if (!this.destroyed && !this.visibleVideo.paused) this.syncNow();
      }, AUTO_SYNC_INTERVAL_MS);
      this._syncTimer?.unref?.();

      this._ensureAudioGraph().then(() => this._applyMode());
    }

    _bindMediaEvents() {
      const master = this.visibleVideo;
      const audio = this.audioVideo;
      const on = (media, types, callback) => {
        for (const type of types.split(" ")) {
          media.addEventListener?.(type, callback);
          this._listeners.push(() => media.removeEventListener?.(type, callback));
        }
      };
      on(master, "volumechange", () => {
        if (!master.muted) master.muted = true;
      });
      on(master, "play", () => {
        if (master.paused || this._commandingPlay === this._playVersion) return;
        this._ended = this._heldForAudio = false;
        this._stats.playCommands++;
        this._follow();
      });
      on(master, "pause", () => {
        // Pause events may arrive after a subsequent play command.
        if (!master.paused || this._heldForAudio) return;
        this._playVersion++;
        this._pauseAudio();
        this.syncNow({ forcePausedSeek: true });
      });
      on(master, "ended", () => {
        this._ended = true;
        this._waiting = this._heldForAudio = this._seeking = false;
        this._pauseAudio();
        this.syncNow({ forcePausedSeek: true });
      });
      on(master, "emptied error", () => {
        this._playVersion++;
        this._ended = this._waiting = this._heldForAudio = this._seeking = false;
        this._pauseAudio();
      });
      on(master, "seeking", () => {
        this._seeking = true;
        this._ended = false;
        this._pauseAudio();
        this.syncNow({ forcePausedSeek: true });
      });
      on(master, "seeked", () => {
        this._seeking = this._ended = false;
        this._waiting = master.readyState < 3 && !master.paused;
        this._follow();
      });
      on(master, "ratechange", () => {
        this.basePlaybackRate = clamp(finiteNumber(master.playbackRate, 1), 0.25, 4);
        this._setAudioRate(this.basePlaybackRate);
      });
      on(master, "waiting stalled", ({ type }) => {
        // A network stall with playable buffered data need not interrupt sound.
        if (master.paused || (type === "stalled" && master.readyState >= 3)) return;
        this._waiting = true;
        this._pauseAudio();
        this.syncNow({ forcePausedSeek: true });
      });
      on(master, "playing canplay", () => {
        const resume = this._waiting || audio.paused;
        this._waiting = false;
        if (resume && !master.paused) this._follow();
      });
      on(master, "timeupdate", () => {
        if (!master.paused && Date.now() - this._lastSyncAt >= AUTO_SYNC_INTERVAL_MS) {
          this.syncNow();
        }
      });

      // Hold the subtitle clock while the teacher track starves. Only undo
      // our own pause. A user pause during buffering cancels this intent.
      on(audio, "waiting stalled", ({ type }) => {
        if (audio.paused || !this._canFollow() || (type === "stalled" && audio.readyState >= 3)) return;
        this._heldForAudio = true;
        this._setAudioRate(this.basePlaybackRate);
        master.pause?.();
      });
      on(audio, "seeking", () => {
        if (!this.graph || !audio.seeking) return;
        this._fadedForSeek = true;
        fadeTo(this.graph.outputGain.gain, 0, this.audioContext, 0.005);
      });
      on(audio, "playing canplay seeked", ({ type }) => {
        if (this._fadedForSeek && !audio.seeking) {
          this._fadedForSeek = false;
          fadeTo(this.graph.outputGain.gain, 1, this.audioContext, 0.015);
        }
        if (type === "seeked" && audio.readyState < 3) return;
        if (this._heldForAudio) this._releaseMaster();
        else if (!this._canFollow()) this._pauseAudio();
        else this.syncNow();
      });
      on(audio, "loadedmetadata", () => {
        this._audioEnd = Infinity;
        this.syncNow({ forcePausedSeek: true });
      });
      on(audio, "ended", () => {
        // A shorter audio resource must not be restarted from zero by play().
        this._audioEnd = Math.min(master.currentTime, audio.currentTime) || Infinity;
        this._setAudioRate(this.basePlaybackRate);
        this._releaseMaster();
      });
      on(audio, "error", () => {
        this._fallbackReason = "Classroom audio is unavailable";
        this.pause();
      });
    }

    _releaseMaster() {
      if (!this._heldForAudio) return;
      this._heldForAudio = false;
      if (this.visibleVideo.ended || this._ended) return;
      this.play().catch((error) => { this._fallbackReason = error.message; });
    }

    _audioDuration() {
      const duration = finiteNumber(this.audioVideo.duration);
      return Math.min(duration > 0 ? duration : Infinity, this._audioEnd);
    }

    _canFollow() {
      const master = this.visibleVideo;
      return !this.destroyed && !this._ended && !this._seeking && !this._waiting
        && !master.paused && !master.seeking && !master.ended
        && master.currentTime < this._audioDuration();
    }

    _follow() {
      this.syncNow({ forcePausedSeek: true });
      if (this._canFollow()) this._resumeAudio();
    }

    _resumeAudio() {
      const version = this._playVersion;
      Promise.all([this.audioContext?.resume?.(), this._playAudio()]).catch((error) => {
        if (this.destroyed || version !== this._playVersion) return;
        this._fallbackReason = error?.message || "Classroom audio play failed";
        this.pause();
      });
    }

    _playAudio() {
      if (this._pendingAudio) return this._pendingAudio;
      if (!this._canFollow() || !this.audioVideo.paused) return;
      const pending = requestPlay(this.audioVideo).catch((error) => {
        // A seek, pause or buffering event may intentionally abort play().
        if (this._pendingAudio === pending) throw error;
      }).finally(() => {
        if (this._pendingAudio === pending) this._pendingAudio = null;
      });
      this._pendingAudio = pending;
      return pending;
    }

    _pauseAudio() {
      this._pendingAudio = null;
      if (!this.audioVideo.paused) this.audioVideo.pause?.();
      this._setAudioRate(this.basePlaybackRate);
    }

    _setAudioRate(rate) {
      if (this.audioVideo.playbackRate !== rate) this.audioVideo.playbackRate = rate;
    }

    async play() {
      if (this.destroyed) {
        throw new ReplayAudioError("DESTROYED", "Replay audio mixer was destroyed");
      }
      const master = this.visibleVideo;
      if (master.ended || this._ended) this.seek(0);
      const version = ++this._playVersion;
      this._heldForAudio = false;
      this._waiting = master.readyState < 3;
      this.syncNow({ forcePausedSeek: true });
      this._stats.playCommands++;
      this._commandingPlay = version;
      try {
        // Issue all requests in the user gesture, before any asynchronous resume.
        await Promise.all([this.audioContext?.resume?.(), requestPlay(master), this._playAudio()]);
      } catch (cause) {
        if (version !== this._playVersion || this._heldForAudio || this.destroyed) return this.getStats();
        this.pause();
        throw new ReplayAudioError("PLAY_ERROR", "Replay videos could not start together", { cause });
      } finally {
        if (this._commandingPlay === version) this._commandingPlay = null;
      }
      return this.getStats();
    }

    pause() {
      if (this.destroyed) return this.getStats();
      this._stats.pauseCommands++;
      this._playVersion++;
      this._heldForAudio = false;
      this.visibleVideo.pause?.();
      this._pauseAudio();
      return this.syncNow({ forcePausedSeek: true });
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
      this._ended = false;
      this.visibleVideo.currentTime = target;
      if (!this._canFollow()) this._pauseAudio();
      this._alignAudio(target);
      if (this._canFollow() && this.audioVideo.paused) this._follow();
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
      this._setAudioRate(this.basePlaybackRate);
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
      const target = Math.min(visibleTime, this._audioDuration());
      const drift = audioTime - target;
      const absoluteDrift = Math.abs(drift);

      this._lastVisibleTime = visibleTime;
      this._lastAudioTime = audioTime;
      this._lastDrift = drift;
      this._maxDrift = Math.max(this._maxDrift, absoluteDrift);
      this._lastSyncAt = Date.now();
      this._stats.syncEvents += 1;

      const stopped = !this._canFollow();
      if (stopped && !this._heldForAudio) this._pauseAudio();
      const rateLimited = (this.basePlaybackRate === 4 && drift < 0)
        || (this.basePlaybackRate === 0.25 && drift > 0);
      const align = stopped || options.forcePausedSeek || this.audioVideo.paused;
      if (this.audioVideo.seeking && !options.forcePausedSeek) {
        // Don't keep restarting an in-progress seek on a slow connection.
        this._setAudioRate(this.basePlaybackRate);
      } else if (absoluteDrift >= this.hardDriftSeconds
        || (align && absoluteDrift > SEEK_TOLERANCE)
        || (rateLimited && absoluteDrift >= this.softDriftSeconds)) {
        if (this._alignAudio(visibleTime)) this._stats.hardSeeks++;
      } else if (!align && absoluteDrift >= this.softDriftSeconds) {
        const correction = clamp(drift * 0.25, -MAX_RATE_CORRECTION, MAX_RATE_CORRECTION);
        this._setAudioRate(clamp(this.basePlaybackRate * (1 - correction), 0.25, 4));
        this._stats.rateCorrections++;
      } else {
        this._setAudioRate(this.basePlaybackRate);
      }
      if (!stopped && !options.forcePausedSeek && this.audioVideo.paused) this._resumeAudio();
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
        waitingForAudio: this._heldForAudio,
        waitingForVideo: this._waiting,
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

      for (const remove of this._listeners) remove();
      this._listeners.length = 0;
      this._pauseAudio();
      this.visibleVideo.muted = this._wasVisibleMuted;
      this.audioVideo.muted = this._wasAudioMuted;
      if (this.graph) {
        this.graph.gate.onprocessorerror = null;
        for (const node of this.graph.nodes) disconnectNode(node);
      }
      this.graph = null;
      this._graphPromise = null;
      this._closeContext();
    }

    _alignAudio(time) {
      const target = Math.min(time, this._audioDuration());
      this._setAudioRate(this.basePlaybackRate);
      this._lastVisibleTime = time;
      try {
        this.audioVideo.currentTime = target;
      } catch {
        // loadedmetadata retries the latest position, including while paused.
        return false;
      }
      this.graph?.gate.port?.postMessage?.({ type: "reset" });
      this._lastAudioTime = target;
      this._lastDrift = 0;
      return true;
    }

    async _ensureAudioGraph() {
      if (this.destroyed || this.graph) return this.graph;
      if (!this._graphPromise) {
        this._graphPromise = this._buildAudioGraph().catch((error) => {
          this._fallbackReason = error?.message || "Web Audio setup failed";
          this._closeContext();
          return null;
        });
      }
      return this._graphPromise;
    }

    _closeContext() {
      const context = this.audioContext;
      this.audioContext = null;
      if (context?.close && context.state !== "closed") {
        Promise.resolve(context.close()).catch(() => {});
      }
    }

    async _buildAudioGraph() {
      if (!this.audioContextFactory) throw new Error("Web Audio is unavailable");
      const context = this.audioContext = this.audioContextFactory();
      if (!context?.audioWorklet?.addModule || !this.AudioWorkletNodeConstructor) {
        throw new Error("AudioWorklet is unavailable");
      }

      // Load the processor before binding the media element. If loading fails
      // its native audio path is still intact, including the user's volume.
      const url = this.workletUrl || this._createWorkletUrl();
      if (!url) throw new Error("AudioWorklet module URL is unavailable");
      try {
        await context.audioWorklet.addModule(url);
      } finally {
        if (!this.workletUrl) global.URL.revokeObjectURL?.(url);
      }
      if (this.destroyed) return null;
      const gate = new this.AudioWorkletNodeConstructor(context, "replay-noise-gate", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: "explicit",
        outputChannelCount: [2],
        processorOptions: {
          mode: this.mode,
          thresholdDb: MODE_SETTINGS[this.mode]?.gateThresholdDb ?? -52,
        },
      });
      const bypassGain = context.createGain();
      const processedGain = context.createGain();
      const highpass = context.createBiquadFilter();
      const lowMid = context.createBiquadFilter();
      const presence = context.createBiquadFilter();
      const air = context.createBiquadFilter();
      const lowpass = context.createBiquadFilter();
      const compressor = context.createDynamicsCompressor();
      const headroom = context.createGain();
      const limiter = context.createDynamicsCompressor();
      const guard = createPeakGuard(context);
      const outputGain = context.createGain();

      highpass.type = "highpass";
      lowMid.type = "peaking";
      presence.type = "peaking";
      air.type = "highshelf";
      lowpass.type = "lowpass";
      bypassGain.gain.value = 1;
      processedGain.gain.value = 0;
      // Leave room for EQ and the compressor's built-in makeup gain.
      headroom.gain.value = 0.75;
      limiter.threshold.value = -2;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.001;
      limiter.release.value = 0.075;

      const wet = [highpass, lowMid, presence, air, lowpass, gate, compressor, headroom, limiter];
      if (guard) wet.push(guard);
      wet.push(processedGain);
      for (let i = 1; i < wet.length; i++) wet[i - 1].connect(wet[i]);
      processedGain.connect(outputGain);
      bypassGain.connect(outputGain);
      outputGain.connect(context.destination);
      const source = context.createMediaElementSource(this.audioVideo);
      source.connect(bypassGain);
      source.connect(highpass);

      this.graph = {
        source, bypassGain, processedGain, highpass, lowMid, presence, air, lowpass,
        gate, compressor, limiter, outputGain,
        nodes: [source, bypassGain, ...wet, outputGain],
        noiseGate: "worklet",
        dspReady: true,
      };
      gate.onprocessorerror = () => {
        if (this.destroyed) return;
        this._fallbackReason = "Replay noise processor failed";
        this.graph.dspReady = false;
        this.graph.noiseGate = "unavailable";
        this._applyMode();
      };
      return this.graph;
    }

    _createWorkletUrl() {
      if (typeof global.Blob !== "function" || !global.URL?.createObjectURL) return "";
      const blob = new global.Blob(["(", installNoiseProcessor.toString(), ")();"], {
        type: "application/javascript",
      });
      return global.URL.createObjectURL(blob);
    }

    _applyMode() {
      const graph = this.graph;
      if (!graph) return;

      const dry = this.mode === "original" || !graph.dspReady;
      fadeTo(graph.bypassGain.gain, dry ? 1 : 0, this.audioContext);
      fadeTo(graph.processedGain.gain, dry ? 0 : 1, this.audioContext);
      if (dry) return;

      const settings = MODE_SETTINGS[this.mode];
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
        mode: this.mode,
        thresholdDb: settings.gateThresholdDb,
      });
    }
  }

  global.ReplayAudioMixer = ReplayAudioMixer;
  global.ReplayAudioError = ReplayAudioError;
})(typeof window !== "undefined" ? window : globalThis);
