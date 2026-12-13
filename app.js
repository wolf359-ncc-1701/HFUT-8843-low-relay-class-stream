const MEDIA_HOST = "172.31.241.177:81";
const PLATFORM_HOST = "172.31.241.28:8443";

const modeConfig = {
  aggressive: {
    liveSyncDurationCount: 1,
    liveMaxLatencyDurationCount: 2,
    maxBufferLength: 3,
    maxMaxBufferLength: 6,
    catchUpThreshold: 1.5,
    hardSeekThreshold: 5.5,
    label: "贴近直播边缘",
  },
  balanced: {
    liveSyncDurationCount: 2,
    liveMaxLatencyDurationCount: 3,
    maxBufferLength: 6,
    maxMaxBufferLength: 10,
    catchUpThreshold: 2,
    hardSeekThreshold: 7,
    label: "平衡缓冲",
  },
  stable: {
    liveSyncDurationCount: 3,
    liveMaxLatencyDurationCount: 4,
    maxBufferLength: 10,
    maxMaxBufferLength: 16,
    catchUpThreshold: 2.5,
    hardSeekThreshold: 9,
    label: "稳定优先",
  },
};

const channels = {
  screen: {
    video: document.querySelector("#screenVideo"),
    state: document.querySelector("#screenState"),
    latency: document.querySelector("#screenLatency"),
    quality: document.querySelector("#screenQuality"),
    loading: document.querySelector("#screenLoading"),
    name: "投影画面",
  },
  classroom: {
    video: document.querySelector("#classroomVideo"),
    state: document.querySelector("#classroomState"),
    latency: document.querySelector("#classroomLatency"),
    quality: document.querySelector("#classroomQuality"),
    loading: document.querySelector("#classroomLoading"),
    name: "教室画面",
  },
};

const ui = {
  clock: document.querySelector("#localClock"),
  connectionPill: document.querySelector("#connectionPill"),
  connectionLabel: document.querySelector("#connectionLabel"),
  latencyValue: document.querySelector("#latencyValue"),
  latencyFill: document.querySelector("#latencyFill"),
  latencyHint: document.querySelector("#latencyHint"),
  transportStatus: document.querySelector("#transportStatus"),
  playButton: document.querySelector("#playButton"),
  playButtonLabel: document.querySelector("#playButtonLabel"),
  liveButton: document.querySelector("#liveButton"),
  fullscreenButton: document.querySelector("#fullscreenButton"),
  stage: document.querySelector("#stage"),
  autoSync: document.querySelector("#autoSync"),
  streamCode: document.querySelector("#streamCode"),
  applySource: document.querySelector("#applySource"),
  strategyLabel: document.querySelector("#strategyLabel"),
  audioModeLabel: document.querySelector("#audioModeLabel"),
  openLiveList: document.querySelector("#openLiveList"),
  closeLiveList: document.querySelector("#closeLiveList"),
  liveDrawer: document.querySelector("#liveDrawer"),
  drawerBackdrop: document.querySelector("#drawerBackdrop"),
  liveSearch: document.querySelector("#liveSearch"),
  liveList: document.querySelector("#liveList"),
  listMessage: document.querySelector("#listMessage"),
  authGate: document.querySelector("#authGate"),
  authUserLabel: document.querySelector("#authUserLabel"),
  authMessage: document.querySelector("#authMessage"),
  casLoginButton: document.querySelector("#casLoginButton"),
  drawerCasLogin: document.querySelector("#drawerCasLogin"),
  loginUrlInput: document.querySelector("#loginUrlInput"),
  importLoginButton: document.querySelector("#importLoginButton"),
  clipboardLoginButton: document.querySelector("#clipboardLoginButton"),
  subtitleStrip: document.querySelector("#subtitleStrip"),
  captionsToggle: document.querySelector("#captionsToggle"),
  subtitleStatus: document.querySelector("#subtitleStatus"),
  subtitleText: document.querySelector("#subtitleText"),
  replayBar: document.querySelector("#replayBar"),
  replayQuality: document.querySelector("#replayQuality"),
  replayInfoPanel: document.querySelector("#replayInfoPanel"),
  replayAudioState: document.querySelector("#replayAudioState"),
  replayAudioModes: document.querySelectorAll("[data-replay-audio-mode]"),
  replaySubtitleTrack: document.querySelector("#replaySubtitleTrack"),
  importReplaySubtitle: document.querySelector("#importReplaySubtitle"),
  replaySubtitleFile: document.querySelector("#replaySubtitleFile"),
  toast: document.querySelector("#toast"),
};

const state = {
  mode: "aggressive",
  layout: "split",
  streamCode: ui.streamCode.value.trim(),
  voiceEnhance: "standard",
  autoSync: true,
  audioChannel: null,
  started: false,
  bridgeReady: false,
  connectionToken: 0,
  liveStatus: 2,
  liveItems: [],
  selectedLiveId: "",
  listLoading: false,
  platformToken: localStorage.getItem("lcars-platform-token") || "",
  authenticated: false,
  subtitleSourceIp: "",
  subtitleSocket: null,
  subtitleRetryTimer: null,
  replayController: null,
  replayAudioController: null,
  replayAudioMixer: null,
  replayView: null,
  captions: null,
  captionsEnabled: true,
  liveCaptions: null,
  lastPlatformCue: 0,
  courseTitle: "",
  selectionVersion: 0,
  listVersion: 0,
  replayAudioMode: "standard",
  players: {},
  toastTimer: null,
  statsTimer: null,
};

function nowText() {
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date());
}

function setClock() {
  ui.clock.textContent = nowText();
}

function showToast(message) {
  clearTimeout(state.toastTimer);
  ui.toast.textContent = message;
  ui.toast.classList.add("is-visible");
  state.toastTimer = setTimeout(() => {
    ui.toast.classList.remove("is-visible");
  }, 2600);
}

function setConnection(stateName, label) {
  ui.connectionPill.dataset.state = stateName;
  ui.connectionLabel.textContent = label;
}

function streamUrl(channelName) {
  if (state.bridgeReady) {
    return `/bridge/${channelName}/index.m3u8`;
  }
  const suffix = channelName === "screen" ? "4_1" : "0_1";
  return `http://${MEDIA_HOST}/live/${state.streamCode}_${suffix}.m3u8`;
}

function setLoadingText(text) {
  document.querySelectorAll(".channel-loading span:last-child").forEach((label) => {
    label.textContent = text;
  });
}

function delay(milliseconds) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, milliseconds);
  });
}

async function startLocalBridge() {
  const response = await fetch("/api/bridge/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      streamCode: state.streamCode,
      voiceEnhance: state.voiceEnhance,
    }),
  });

  if (!response.ok) {
    throw new Error(`Bridge start failed: ${response.status}`);
  }

  for (let attempt = 0; attempt < 24; attempt += 1) {
    const statusResponse = await fetch("/api/bridge/status", { cache: "no-store" });
    if (!statusResponse.ok) throw new Error(`Bridge status failed: ${statusResponse.status}`);
    const status = await statusResponse.json();
    if (status.ready) return status;
    await delay(350);
  }

  throw new Error("Bridge startup timed out");
}

function getPlaylistEdge(entry) {
  const level = entry.hls?.levels?.[entry.hls.currentLevel ?? 0];
  const details = level?.details;
  if (!details?.fragments?.length) return null;

  if (Number.isFinite(details.edge) && details.edge > 0) {
    return details.edge;
  }

  const last = details.fragments[details.fragments.length - 1];
  return last.start + last.duration;
}

function getPacketLatency(entry) {
  const edge = getPlaylistEdge(entry);
  if (!edge || !Number.isFinite(entry.video.currentTime)) return null;
  return Math.max(0, edge - entry.video.currentTime);
}

function hideLoading(entry) {
  entry.loading.classList.add("is-hidden");
}

function updateChannelQuality(entry) {
  const level = entry.hls?.levels?.[entry.hls.currentLevel ?? -1];
  if (!level) return;
  const height = level.height || entry.video.videoHeight;
  if (height) entry.quality.textContent = `${height}p`;
}

function seekToLive(manual = false) {
  let moved = false;
  Object.values(state.players).forEach((entry) => {
    if (!entry.hls) return;
    const edge = getPlaylistEdge(entry);
    const syncPosition = entry.hls.liveSyncPosition;
    const target = Number.isFinite(syncPosition)
      ? syncPosition
      : edge
        ? edge - 0.35
        : null;

    if (!Number.isFinite(target)) return;
    const delta = target - entry.video.currentTime;
    if (manual || delta > 0.35) {
      entry.video.currentTime = Math.max(0, target);
      moved = true;
    }
  });

  if (manual) {
    showToast(moved ? "已跳到直播清单边缘" : "当前已在直播边缘");
  }
}

function syncChannel(entry) {
  if (!entry.hls || entry.video.paused || !state.autoSync) return;

  const config = modeConfig[state.mode];
  const delay = getPacketLatency(entry);
  if (delay === null) return;

  if (delay > config.hardSeekThreshold) {
    seekToLive(false);
    entry.video.playbackRate = 1;
    return;
  }

  if (delay > config.catchUpThreshold && entry.video.playbackRate === 1) {
    entry.video.playbackRate = delay > 3 ? 1.18 : 1.08;
  } else if (delay <= config.catchUpThreshold - 0.25) {
    entry.video.playbackRate = 1;
  }
}

function attachHls(channelName) {
  const entry = channels[channelName];
  const old = state.players[channelName];
  if (old?.hls) old.hls.destroy();

  entry.loading.classList.remove("is-hidden");
  entry.state.textContent = "连接中";
  entry.latency.textContent = "-- 秒";
  entry.video.playbackRate = 1;

  const player = {
    ...entry,
    hls: null,
    errorCount: 0,
    syncedInitial: false,
  };
  state.players[channelName] = player;

  const config = modeConfig[state.mode];
  const url = streamUrl(channelName);

  if (window.Hls?.isSupported()) {
    const hls = new window.Hls({
      enableWorker: true,
      lowLatencyMode: true,
      backBufferLength: 0,
      maxBufferLength: config.maxBufferLength,
      maxMaxBufferLength: config.maxMaxBufferLength,
      maxBufferSize: 8 * 1024 * 1024,
      liveSyncDurationCount: config.liveSyncDurationCount,
      liveMaxLatencyDurationCount: config.liveMaxLatencyDurationCount,
      liveDurationInfinity: true,
      maxLiveSyncPlaybackRate: 1.5,
      startPosition: -1,
      testBandwidth: false,
      fragLoadingMaxRetry: 6,
      levelLoadingMaxRetry: 5,
      manifestLoadingMaxRetry: 4,
      fragLoadingRetryDelay: 500,
      levelLoadingRetryDelay: 500,
      manifestLoadingRetryDelay: 500,
      highBufferWatchdogPeriod: 1,
      nudgeOffset: 0.1,
      nudgeMaxRetry: 5,
    });

    player.hls = hls;
    hls.attachMedia(player.video);
    hls.loadSource(url);

    hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
      player.state.textContent = "已连接";
      hideLoading(player);
      updateChannelQuality(player);
      player.video.play().then(() => {
        state.started = true;
        updatePlayButton();
      }).catch(() => {
        updatePlayButton();
      });
    });

    hls.on(window.Hls.Events.LEVEL_LOADED, (_, data) => {
      if (!player.syncedInitial && data.details?.live) {
        player.syncedInitial = true;
        window.setTimeout(() => {
          const syncPosition = hls.liveSyncPosition;
          if (Number.isFinite(syncPosition) && Number.isFinite(player.video.currentTime)) {
            player.video.currentTime = syncPosition;
          }
        }, 0);
      }
      updateChannelQuality(player);
    });

    hls.on(window.Hls.Events.LEVEL_SWITCHED, () => updateChannelQuality(player));

    hls.on(window.Hls.Events.ERROR, (_, data) => {
      if (!data.fatal) return;
      player.errorCount += 1;
      player.state.textContent = "连接中断";

      if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && player.errorCount <= 2) {
        hls.startLoad();
        return;
      }
      if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && player.errorCount <= 2) {
        hls.recoverMediaError();
        return;
      }
      setConnection("error", "部分通道中断");
      showToast(`${player.name}连接失败，请检查校园网络或媒体流 ID`);
    });
  } else if (entry.video.canPlayType("application/vnd.apple.mpegurl")) {
    player.video.src = url;
    player.video.addEventListener("loadedmetadata", () => {
      hideLoading(player);
      player.video.play().catch(() => {});
      state.started = true;
      updatePlayButton();
    }, { once: true });
  } else {
    player.state.textContent = "不支持 HLS";
    setConnection("error", "浏览器不支持 HLS");
  }
}

function updatePlayButton() {
  if (state.replayController) {
    const paused = channels.screen.video.paused && !state.replayAudioMixer?.getStats().waitingForAudio;
    ui.playButtonLabel.textContent = paused ? "播放" : "暂停";
    ui.playButton.querySelector(".button-icon").textContent = paused ? "▶" : "Ⅱ";
    return;
  }

  const entries = Object.values(state.players);
  const allPaused = entries.length === 0 || entries.every((entry) => entry.video.paused);
  ui.playButtonLabel.textContent = allPaused ? "播放" : "暂停";
  ui.playButton.querySelector(".button-icon").textContent = allPaused ? "▶" : "Ⅱ";
}

function togglePlayback() {
  if (state.replayController) {
    if (state.replayAudioMixer) {
      if (channels.screen.video.paused && !state.replayAudioMixer.getStats().waitingForAudio) {
        state.replayAudioMixer.play()
          .then(updatePlayButton)
          .catch((error) => showToast(error.message));
      } else {
        state.replayAudioMixer.pause();
        updatePlayButton();
      }
    } else if (channels.screen.video.paused) {
      state.replayController.play()
        .then(updatePlayButton)
        .catch((error) => showToast(error.message));
    } else {
      state.replayController.pause();
      updatePlayButton();
    }
    return;
  }

  const entries = Object.values(state.players);
  if (!entries.length) return;
  const shouldPlay = entries.some((entry) => entry.video.paused);

  if (shouldPlay && !state.audioChannel) {
    setAudio("classroom");
  }

  entries.forEach((entry) => {
    if (shouldPlay) {
      entry.video.play().catch(() => {});
    } else {
      entry.video.pause();
    }
  });

  state.started = shouldPlay;
  updatePlayButton();
}

function setAudio(channelName) {
  const isSame = state.audioChannel === channelName;
  const nextChannel = isSame ? null : channelName;
  state.audioChannel = nextChannel;

  Object.entries(channels).forEach(([name, entry]) => {
    entry.video.muted = name !== nextChannel;
  });

  document.querySelectorAll("[data-audio]").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.audio === nextChannel);
  });

  if (nextChannel) {
    channels[nextChannel].video.play().catch(() => {});
    showToast(`声音已切换到${channels[nextChannel].name}`);
  }
}

function setLayout(layout) {
  if (state.replayView && !state.replayView.allows(layout)) return;
  if (layout === "pip" && !state.replayView) return;
  state.layout = layout;
  ui.stage.className = `stage is-${layout}`;
  state.replayView?.show(layout);
  document.querySelectorAll("[data-layout]").forEach((button) => {
    const active = button.dataset.layout === layout;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

function setMode(mode) {
  if (!modeConfig[mode] || state.mode === mode) return;
  state.mode = mode;
  ui.strategyLabel.textContent = modeConfig[mode].label;

  document.querySelectorAll("[data-mode]").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.mode === mode);
  });

  reconnect();
  showToast(`追帧模式：${modeConfig[mode].label}`);
}

async function reconnect() {
  stopLiveCaptions();
  if (state.replayController) {
    cleanupReplayMedia();
  }

  const connectionToken = state.connectionToken + 1;
  state.connectionToken = connectionToken;
  state.audioChannel = null;
  state.bridgeReady = false;
  state.started = false;

  Object.values(state.players).forEach((entry) => {
    entry.hls?.destroy();
  });
  state.players = {};

  Object.values(channels).forEach((entry) => {
    entry.video.muted = true;
    entry.video.removeAttribute("src");
    entry.loading.classList.remove("is-hidden");
    entry.state.textContent = "准备本地桥接";
    entry.latency.textContent = "-- 秒";
  });
  document.querySelectorAll("[data-audio]").forEach((button) => {
    button.classList.remove("is-active");
  });

  setConnection("loading", "启动低延迟桥");
  setLoadingText("启动本地低延迟桥");
  ui.transportStatus.textContent = "RTMP 直拉 · 本地 1 秒分片";

  try {
    await startLocalBridge();
    if (connectionToken !== state.connectionToken) return;
    state.bridgeReady = true;
    setLoadingText("连接本地 1 秒分片");
  } catch {
    if (connectionToken !== state.connectionToken) return;
    state.bridgeReady = false;
    setLoadingText("本地桥不可用，连接原始 HLS");
    showToast("本地桥接不可用，已回退到原始 HLS");
  }

  attachHls("screen");
  attachHls("classroom");
  setConnection("loading", state.bridgeReady ? "连接本地流" : "连接原始 HLS");
}

function updateStats() {
  if (state.replayController) {
    setConnection("live", "回放模式");
    updatePlayButton();
    return;
  }

  const latencies = [];
  if (state.bridgeReady && state.captionsEnabled && !channels.classroom.video.paused &&
      Date.now() - state.lastPlatformCue > 8000) {
    state.liveCaptions ??= new window.LiveCaptions({
      streamCode: state.streamCode, title: state.courseTitle, render: setSubtitleState,
    });
    state.liveCaptions.tick();
  }
  let hasPlaying = false;

  Object.values(state.players).forEach((entry) => {
    const delay = getPacketLatency(entry);
    if (delay !== null) {
      latencies.push(delay);
      entry.latency.textContent = `${delay.toFixed(1)} 秒`;
      entry.state.textContent = entry.video.paused ? "已暂停" : "正在播放";
      if (!entry.video.paused) hasPlaying = true;
    }

    if (entry.video.videoWidth && entry.video.videoHeight) {
      entry.quality.textContent = `${entry.video.videoHeight}p`;
    }

    syncChannel(entry);
  });

  if (latencies.length) {
    const average = latencies.reduce((sum, value) => sum + value, 0) / latencies.length;
    ui.latencyValue.textContent = average.toFixed(1);
    ui.latencyFill.style.width = `${Math.min(100, average * 8)}%`;
    ui.latencyHint.textContent = average <= 2
      ? "已贴近分片边缘"
      : average <= 6
        ? "接近 6 秒分片下限"
        : "正在追赶直播边缘";
    setConnection("live", hasPlaying ? "直播中" : "已就绪");
  } else {
    ui.latencyValue.textContent = "--";
    ui.latencyFill.style.width = "0%";
  }

  updatePlayButton();
}

function setDrawer(open) {
  if (open && !state.authenticated) {
    showAuthGate(true);
    return;
  }
  ui.liveDrawer.classList.toggle("is-open", open);
  ui.liveDrawer.setAttribute("aria-hidden", String(!open));
  ui.drawerBackdrop.hidden = !open;
  document.body.classList.toggle("has-drawer", open);
  if (open && !state.liveItems.length && state.authenticated) {
    loadLiveList();
  }
}

function persistPlatformToken(token) {
  state.platformToken = token;
  try {
    if (token) {
      localStorage.setItem("lcars-platform-token", token);
    } else {
      localStorage.removeItem("lcars-platform-token");
    }
  } catch {
    // Local storage may be unavailable in hardened browser profiles.
  }
}

function showAuthGate(open) {
  ui.authGate.hidden = !open;
  document.body.classList.toggle("has-auth-gate", open);
}

function setAuthenticatedUser(user) {
  state.authenticated = Boolean(user);
  ui.authUserLabel.textContent = user?.realName
    ? `${user.realName} · ${user.account || user.code || ""}`.trim()
    : "未登录";
}

async function importPlatformLogin(rawValue) {
  const value = String(rawValue || "").trim();
  if (!value) throw new Error("请粘贴课程点播链接或平台 Token");

  const response = await fetch("/api/auth/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value }),
  });
  const data = await response.json();
  if (!response.ok || !data.success) throw new Error(data.msg || "登录信息导入失败");

  persistPlatformToken(data.token);
  setAuthenticatedUser(data.user);
  showAuthGate(false);
  ui.authMessage.textContent = "";
  ui.loginUrlInput.value = "";
  await loadLiveList();
  setDrawer(true);
}

async function initializeAuth() {
  try {
    const statusResponse = await fetch("/api/auth/status", { cache: "no-store" });
    const status = await statusResponse.json();
    if (status.authenticated) {
      setAuthenticatedUser(status.user);
      showAuthGate(false);
      await loadLiveList();
      return;
    }

    if (state.platformToken) {
      await importPlatformLogin(state.platformToken);
      return;
    }
  } catch {
    // Fall through to the login gate.
  }

  setAuthenticatedUser(null);
  showAuthGate(true);
}

function openCasLogin() {
  window.open("/auth/login", "_blank", "noopener");
  ui.authMessage.textContent = "已打开 HFUT 门户，完成 CAS 登录后进入“课程点播”并复制地址。";
}

async function importFromClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    ui.loginUrlInput.value = text;
    await importPlatformLogin(text);
  } catch (error) {
    ui.authMessage.textContent = error.message;
  }
}

function liveStatusLabel(status) {
  return { 1: "未开始", 2: "直播中", 3: "回放" }[status] || "未知";
}

function renderLiveItems() {
  ui.liveList.replaceChildren();

  if (state.listLoading) {
    const empty = document.createElement("div");
    empty.className = "list-empty";
    empty.textContent = "正在加载直播列表";
    ui.liveList.append(empty);
    return;
  }

  if (!state.liveItems.length) {
    const empty = document.createElement("div");
    empty.className = "list-empty";
    empty.textContent = state.authenticated ? "没有符合条件的课程" : "请先通过 HFUT CAS 登录";
    ui.liveList.append(empty);
    return;
  }

  state.liveItems.forEach((item) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "live-item";
    button.classList.toggle("is-selected", item.id === state.selectedLiveId);

    const head = document.createElement("span");
    head.className = "live-item-head";
    const title = document.createElement("strong");
    title.textContent = item.name || "未命名课程";
    const status = document.createElement("em");
    status.textContent = liveStatusLabel(state.liveStatus);
    head.append(title, status);

    const meta = document.createElement("span");
    meta.className = "live-item-meta";
    const room = document.createElement("span");
    room.textContent = item.classroomName || "教室待定";
    const time = document.createElement("span");
    time.textContent = item.startTime || "时间待定";
    meta.append(room, time);

    button.append(head, meta);
    button.addEventListener("click", () => selectLiveItem(item));
    ui.liveList.append(button);
  });
}

async function loadLiveList() {
  const version = ++state.listVersion;
  if (!state.authenticated) {
    state.liveItems = [];
    ui.listMessage.textContent = "需要 HFUT 身份认证";
    renderLiveItems();
    return;
  }

  state.listLoading = true;
  ui.listMessage.textContent = "正在加载";
  renderLiveItems();

  try {
    const response = await fetch("/api/platform/live-list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: state.platformToken,
        status: state.liveStatus,
        name: ui.liveSearch.value.trim(),
        pageNo: 1,
        pageSize: 30,
      }),
    });
    const data = await response.json();
    if (version !== state.listVersion) return;
    if (!data.success) throw new Error(data.msg || "直播列表加载失败");

    state.liveItems = Array.isArray(data.data?.list) ? data.data.list : [];
    ui.listMessage.textContent = `${state.liveItems.length} 门课程`;
  } catch (error) {
    if (version !== state.listVersion) return;
    state.liveItems = [];
    ui.listMessage.textContent = error.message;
  } finally {
    if (version === state.listVersion) {
      state.listLoading = false;
      renderLiveItems();
    }
  }
}

function extractMediaCode(detail) {
  const items = Array.isArray(detail?.itemList) ? detail.itemList : [];
  for (const item of items) {
    const source = String(item.playUrl || item.url || "");
    const match = source.match(/\/live\/([a-zA-Z0-9_-]+?)_\d+_\d+\.(?:m3u8|flv|ts)/);
    if (match) return match[1];
    const rtmpMatch = source.match(/\/live\/([a-zA-Z0-9_-]+?)(?:_\d+_\d+)?$/);
    if (rtmpMatch && !rtmpMatch[1].includes(".")) return rtmpMatch[1];
  }
  return "";
}

function normalizeSubtitleMessage(rawMessage) {
  let text = String(rawMessage ?? "").trim();
  if (!text) return "";

  try {
    const parsed = JSON.parse(text);
    text = String(
      parsed.text || parsed.content || parsed.subtitle || parsed.data || text,
    ).trim();
  } catch {
    // Most platform subtitle messages are already plain text.
  }

  const lines = text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^\d+$/.test(line))
    .filter((line) => !line.includes("-->"));
  return lines.join(" ").replace(/<[^>]+>/g, "").trim();
}

function setSubtitleState(stateName, status, text) {
  ui.subtitleStrip.dataset.state = stateName;
  ui.subtitleStatus.textContent = status;
  if (text !== undefined) ui.subtitleText.textContent = text;
}

function stopLiveCaptions() {
  state.liveCaptions?.destroy();
  state.liveCaptions = null;
}

function setCaptionsEnabled(enabled) {
  state.captionsEnabled = enabled;
  ui.captionsToggle.setAttribute("aria-pressed", String(enabled));
  ui.subtitleStrip.hidden = !enabled;
  if (!enabled) stopLiveCaptions();
  state.captions?.setEnabled(enabled);
}

function closeSubtitleSocket() {
  stopLiveCaptions();
  state.lastPlatformCue = 0;
  clearTimeout(state.subtitleRetryTimer);
  state.subtitleRetryTimer = null;
  if (state.subtitleSocket) {
    state.subtitleSocket.onclose = null;
    state.subtitleSocket.onopen = null;
    state.subtitleSocket.onerror = null;
    state.subtitleSocket.onmessage = null;
    state.subtitleSocket.close();
    state.subtitleSocket = null;
  }
}

function connectSubtitles(sourceIp) {
  const cleanSource = String(sourceIp || "")
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .trim();

  closeSubtitleSocket();
  state.subtitleSourceIp = cleanSource;

  if (!cleanSource) {
    setSubtitleState("idle", "本地转写", "等待教室音频");
    return;
  }

  openSubtitleSocket(cleanSource);
}

function openSubtitleSocket(cleanSource) {
  if (!state.liveCaptions) setSubtitleState("idle", "连接字幕", "正在连接实时字幕");
  const socket = new WebSocket(`ws://${PLATFORM_HOST}/websocket/ln/${encodeURIComponent(cleanSource)}/conn`);
  state.subtitleSocket = socket;

  socket.onopen = () => {
    if (!state.liveCaptions) setSubtitleState("connected", "字幕已连接", "等待老师语音");
  };

  socket.onmessage = (event) => {
    const text = normalizeSubtitleMessage(event.data);
    if (text) {
      state.lastPlatformCue = Date.now();
      stopLiveCaptions();
      setSubtitleState("connected", "实时字幕", text);
    }
  };

  socket.onerror = () => {
    if (!state.liveCaptions) setSubtitleState("error", "字幕异常", "实时字幕连接异常");
  };

  socket.onclose = () => {
    if (state.subtitleSocket !== socket) return;
    state.subtitleSocket = null;
    if (!state.subtitleSourceIp) return;
    if (!state.liveCaptions) setSubtitleState("idle", "字幕重连中", "实时字幕连接已断开");
    state.subtitleRetryTimer = window.setTimeout(() => {
      if (!state.replayController && state.subtitleSourceIp === cleanSource) openSubtitleSocket(cleanSource);
    }, 3000);
  };
}

function clearLivePlayersForReplay() {
  state.connectionToken += 1;
  Object.values(state.players).forEach((entry) => {
    entry.hls?.destroy();
  });
  state.players = {};
  Object.values(channels).forEach((entry) => {
    entry.video.pause();
    entry.video.muted = true;
    entry.video.removeAttribute("src");
    entry.video.load();
  });
}

function cleanupReplayMedia() {
  state.captions?.destroy();
  state.captions = null;
  state.replayView?.destroy();
  state.replayView = null;
  state.replayAudioMixer?.destroy();
  state.replayAudioMixer = null;
  state.replayAudioController?.destroy();
  state.replayAudioController = null;
  state.replayController?.destroy();
  state.replayController = null;
  ui.replaySubtitleTrack.replaceChildren();
  channels.screen.video.playbackRate = 1;
  channels.screen.video.muted = true;
  document.body.classList.remove("is-replay");
  document.querySelector("#viewerMode").textContent = "LIVE EDGE";
  ui.replayBar.hidden = true;
  ui.replayInfoPanel.hidden = true;
  ui.liveButton.textContent = "贴着直播边缘";
  setLayout("split");
}

function updateReplayAudioState() {
  const stats = state.replayAudioMixer?.getStats();
  const mode = state.replayAudioMode;
  if (!stats) {
    ui.replayAudioState.textContent = "仅原始音轨";
    return;
  }

  if (mode === "original") {
    ui.replayAudioState.textContent = "教师原声";
  } else if (stats.effectiveMode === mode) {
    ui.replayAudioState.textContent = mode === "strong" ? "强降噪" : "标准降噪";
  } else {
    ui.replayAudioState.textContent = "原声降级";
  }
}

async function setReplayAudioMode(mode) {
  const mixer = state.replayAudioMixer;
  if (!mixer) return;
  const normalized = mode === "off" ? "original" : mode;
  await mixer.setMode(normalized);
  if (state.replayAudioMixer !== mixer) return;
  state.replayAudioMode = normalized;
  ui.replayAudioModes.forEach((button) => {
    button.classList.toggle("is-active", button.dataset.replayAudioMode === mode);
  });
  updateReplayAudioState();
}

async function importReplaySubtitleFile(file) {
  const captions = state.captions;
  if (!file || !captions) return;
  try {
    await captions.importFile(file);
    if (state.captions !== captions) return;
    setCaptionsEnabled(true);
    showToast(`已导入字幕：${file.name}`);
  } catch (error) {
    if (state.captions === captions) showToast(error.message);
  } finally {
    ui.replaySubtitleFile.value = "";
  }
}

function formatReplayDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  return [hours, minutes, remainder]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function updateReplayControls() {
  const controller = state.replayController;
  const quality = controller.getCurrentSource().quality;
  const qualities = controller.getAvailableQualities();
  ui.replayQuality.replaceChildren(...qualities.map(name => new Option(name, name, false, name === quality)));
  ui.replayQuality.hidden = qualities.length < 2;
  ui.replayAudioModes.forEach(button => {
    button.disabled = !state.replayAudioMixer;
    const mode = button.dataset.replayAudioMode === "off" ? "original" : button.dataset.replayAudioMode;
    button.classList.toggle("is-active", state.replayAudioMixer ? mode === state.replayAudioMode : mode === "original");
  });
  updateReplayAudioState();
}

async function switchReplayQuality(quality) {
  const controller = state.replayController;
  if (!controller) return;
  const { master, teacher, ppt } = window.replaySources(controller.getAvailableChannels(quality));
  if (!master) return;
  const audio = state.replayAudioController;
  const position = controller.getCurrentTime();
  const shouldPlay = !controller.video.paused;
  if (Boolean(teacher) !== Boolean(audio) || Boolean(ppt) !== state.replayView.hasPpt) {
    await startReplay(controller.detail, { quality, position, shouldPlay, layout: state.layout });
    return;
  }
  state.replayAudioMixer?.pause();
  await controller.setChannel(master.key, { autoPlay: false });
  if (controller !== state.replayController) return;
  controller.seek(position);
  if (audio) {
    await audio.setChannel(teacher.key, { autoPlay: false });
    if (controller !== state.replayController) return;
    audio.seek(position);
  }
  state.captions.source = (teacher || master).key;
  state.replayAudioMixer?.syncNow({ forcePausedSeek: true });
  updateReplayControls();
  if (shouldPlay) await (state.replayAudioMixer || controller).play();
}

async function startReplay(detail, options = {}) {
  const video = channels.screen.video;
  const snapshot = window.ReplayController.normalize(detail);
  const quality = options.quality || snapshot.defaultQuality;
  const sources = snapshot.qualities.find(item => item.name === quality)?.channels;
  if (!sources?.length) throw new Error("课程暂无可用回放源");
  const { master, ppt, teacher } = window.replaySources(sources);
  clearLivePlayersForReplay();
  closeSubtitleSocket();
  if (state.replayController) cleanupReplayMedia();
  const controller = new window.ReplayController({
    detail, video,
    onError: error => {
      if (controller === state.replayController) showToast(error.message);
    },
  });
  state.replayController = controller;
  document.querySelector("#sessionTitle").textContent = detail.name || "课堂回放";
  document.body.classList.add("is-replay");
  document.querySelector("#viewerMode").textContent = "课堂回放";
  ui.replayBar.hidden = false;
  ui.replayInfoPanel.hidden = false;
  ui.replaySubtitleFile.value = "";
  ui.liveButton.textContent = "退出回放";
  setConnection("live", "回放模式");
  Object.values(channels).forEach(entry => entry.loading.classList.add("is-hidden"));
  video.controls = false;
  video.muted = true;
  try {
    const settings = { autoPlay: false, preserveTime: false };
    await controller.setChannel(master.key, settings);
    if (controller !== state.replayController) return;
    if (options.position) controller.seek(options.position);
    let audioVideo = null;
    if (teacher) {
      // Each element can only be bound to one MediaElementAudioSourceNode.
      audioVideo = document.createElement("video");
      audioVideo.id = "replayRoom";
      audioVideo.crossOrigin = "anonymous";
      audioVideo.playsInline = true;
      audioVideo.preload = "auto";
      audioVideo.setAttribute("aria-label", "教室画面和声音");
      const audio = new window.ReplayController({
        detail, video: audioVideo,
        onError: () => {
          if (controller !== state.replayController) return;
          ui.replayAudioState.textContent = "教室音轨不可用";
          showToast("教室音轨加载失败，请检查网络或重新选择课程");
        },
      });
      state.replayAudioController = audio;
      await audio.setChannel(teacher.key, settings);
      if (controller !== state.replayController) return;
      if (options.position) audio.seek(options.position);
      state.replayAudioMixer = new window.ReplayAudioMixer({
        visibleVideo: video, audioVideo, mode: state.replayAudioMode,
      });
    }
    state.replayView = new window.ReplayView({
      controller, teacher: audioVideo, hasPpt: Boolean(ppt),
      setLayout, togglePlayback, formatTime: formatReplayDuration,
    });
    const layout = options.layout || "pip";
    setLayout(state.replayView.allows(layout) ? layout : ppt ? "screen" : "classroom");
    state.captions = new window.ReplayCaptions({
      video, detail, source: (teacher || master).key,
      subtitles: new window.ReplaySubtitleController({ video }),
      enabled: state.captionsEnabled, render: setSubtitleState,
    });
    updateReplayControls();
    const mixer = state.replayAudioMixer;
    if (mixer) {
      mixer.setMode(state.replayAudioMode).then(() => {
        if (state.replayAudioMixer === mixer) updateReplayAudioState();
      });
    }
    setDrawer(false);
    if (options.shouldPlay !== false) await (mixer || controller).play();
  } catch (error) {
    if (controller !== state.replayController) return;
    if (!state.replayView || !state.captions) {
      cleanupReplayMedia();
      reconnect();
      throw error;
    }
    showToast(error.cause?.name === "NotAllowedError" ? "点击播放以启动教室声音" : error.message);
  }
  updatePlayButton();
}

function exitReplay() {
  if (!state.replayController) return;
  cleanupReplayMedia();
  document.querySelector("#sessionTitle").textContent = state.courseTitle || "课堂实时画面";
  if (state.subtitleSourceIp) connectSubtitles(state.subtitleSourceIp);
  else setSubtitleState("idle", "字幕未连接", "选择课程后接收实时字幕");
  reconnect();
}

async function selectLiveItem(item) {
  const version = ++state.selectionVersion;
  state.selectedLiveId = item.id;
  renderLiveItems();
  ui.listMessage.textContent = "正在读取课程详情";

  try {
    const response = await fetch("/api/platform/live-detail", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: state.platformToken,
        id: item.id,
      }),
    });
    const data = await response.json();
    if (version !== state.selectionVersion) return;
    if (!data.success || !data.data) throw new Error(data.msg || "课程详情加载失败");

    const detail = data.data;
    if (Number(detail.status) === 3) {
      await startReplay(detail);
      return;
    }

    if (Number(detail.status) !== 2) {
      ui.listMessage.textContent = "课程尚未开始";
      return;
    }

    const mediaCode = extractMediaCode(detail);
    if (!mediaCode) throw new Error("课程详情中没有可用的媒体流 ID");

    state.courseTitle = detail.name || item.name;
    document.querySelector("#sessionTitle").textContent = state.courseTitle || "课堂实时画面";
    connectSubtitles(detail.sourceIp);
    state.streamCode = mediaCode;
    ui.streamCode.value = mediaCode;
    setDrawer(false);
    reconnect();
    showToast(`正在播放：${detail.name || item.name || "当前课程"}`);
  } catch (error) {
    if (version !== state.selectionVersion) return;
    ui.listMessage.textContent = error.message;
    showToast(error.message);
  }
}

function setVoiceEnhance(mode) {
  if (!["off", "standard", "strong"].includes(mode) || state.voiceEnhance === mode) return;
  const selectedAudio = state.audioChannel;
  state.voiceEnhance = mode;
  document.querySelectorAll("[data-enhance]").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.enhance === mode);
  });
  ui.audioModeLabel.textContent = {
    off: "原声 · 不处理",
    standard: "人声增强 · 标准",
    strong: "人声增强 · 强",
  }[mode];
  reconnect().then(() => {
    if (selectedAudio) setAudio(selectedAudio);
  });
  showToast(`教室音频：${ui.audioModeLabel.textContent}`);
}

function applySource() {
  const value = ui.streamCode.value.trim();
  if (!/^[a-zA-Z0-9_-]{8,}$/.test(value)) {
    showToast("请输入有效的媒体流 ID");
    return;
  }
  state.streamCode = value;
  reconnect();
  showToast("正在使用新的媒体流地址");
}

function toggleFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen();
    return;
  }
  document.querySelector(".viewer").requestFullscreen?.();
}

function bindEvents() {
  document.querySelectorAll("[data-layout]").forEach((button) => {
    button.addEventListener("click", () => setLayout(button.dataset.layout));
  });

  document.querySelectorAll("[data-mode]").forEach((button) => {
    button.addEventListener("click", () => setMode(button.dataset.mode));
  });

  document.querySelectorAll("[data-audio]").forEach((button) => {
    button.addEventListener("click", () => setAudio(button.dataset.audio));
  });

  document.querySelectorAll("[data-enhance]").forEach((button) => {
    button.addEventListener("click", () => setVoiceEnhance(button.dataset.enhance));
  });

  document.querySelectorAll("[data-live-status]").forEach((button) => {
    button.addEventListener("click", () => {
      state.liveStatus = Number(button.dataset.liveStatus);
      state.selectedLiveId = "";
      document.querySelectorAll("[data-live-status]").forEach((tab) => {
        const active = tab === button;
        tab.classList.toggle("is-active", active);
        tab.setAttribute("aria-selected", String(active));
      });
      loadLiveList();
    });
  });

  ui.playButton.addEventListener("click", togglePlayback);
  ui.liveButton.addEventListener("click", () => {
    if (state.replayController) {
      exitReplay();
    } else {
      seekToLive(true);
    }
  });
  ui.fullscreenButton.addEventListener("click", toggleFullscreen);
  ui.applySource.addEventListener("click", applySource);
  ui.openLiveList.addEventListener("click", () => setDrawer(true));
  ui.closeLiveList.addEventListener("click", () => setDrawer(false));
  ui.drawerBackdrop.addEventListener("click", () => setDrawer(false));
  ui.replayQuality.addEventListener("change", async () => {
    if (!state.replayController) return;
    try {
      await switchReplayQuality(ui.replayQuality.value);
    } catch (error) {
      showToast(error.message);
    }
  });
  ui.replayAudioModes.forEach((button) => {
    button.addEventListener("click", () => {
      setReplayAudioMode(button.dataset.replayAudioMode).catch((error) => {
        showToast(error.message);
      });
    });
  });
  ui.importReplaySubtitle.addEventListener("click", () => ui.replaySubtitleFile.click());
  ui.replaySubtitleFile.addEventListener("change", () => {
    const file = ui.replaySubtitleFile.files?.[0];
    if (file) importReplaySubtitleFile(file);
  });
  ui.captionsToggle.addEventListener("click", () => setCaptionsEnabled(!state.captionsEnabled));

  ui.casLoginButton.addEventListener("click", openCasLogin);
  ui.drawerCasLogin.addEventListener("click", openCasLogin);
  ui.importLoginButton.addEventListener("click", () => {
    importPlatformLogin(ui.loginUrlInput.value).catch((error) => {
      ui.authMessage.textContent = error.message;
    });
  });
  ui.clipboardLoginButton.addEventListener("click", importFromClipboard);
  ui.loginUrlInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      importPlatformLogin(ui.loginUrlInput.value).catch((error) => {
        ui.authMessage.textContent = error.message;
      });
    }
  });

  let searchTimer = null;
  ui.liveSearch.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(loadLiveList, 300);
  });

  ui.autoSync.addEventListener("change", () => {
    state.autoSync = ui.autoSync.checked;
    if (!state.autoSync) {
      Object.values(state.players).forEach((entry) => {
        entry.video.playbackRate = 1;
      });
    }
  });

  Object.values(channels).forEach((entry) => {
    entry.video.addEventListener("play", updatePlayButton);
    entry.video.addEventListener("pause", updatePlayButton);
    entry.video.addEventListener("waiting", () => {
      entry.state.textContent = "缓冲中";
    });
    entry.video.addEventListener("playing", () => {
      entry.state.textContent = "正在播放";
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.target.matches("input, select, textarea") || event.isComposing) return;
    if (event.code === "Space" && event.target.matches("button, summary")) return;

    if (event.key === "Escape" && ui.liveDrawer.classList.contains("is-open")) {
      setDrawer(false);
    } else if (event.code === "Space") {
      event.preventDefault();
      togglePlayback();
    } else if (event.key.toLowerCase() === "l") {
      seekToLive(true);
    } else if (event.key.toLowerCase() === "f") {
      toggleFullscreen();
    } else if (event.key.toLowerCase() === "x" && !event.ctrlKey && !event.metaKey && !event.repeat) {
      state.replayView?.swap();
    } else if (["1", "2", "3", "4"].includes(event.key)) {
      setLayout({ 1: "split", 2: "screen", 3: "classroom", 4: "pip" }[event.key]);
    } else if (state.replayController && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
      event.preventDefault();
      const controller = state.replayController;
      controller.seek(controller.getCurrentTime() + (event.key === "ArrowLeft" ? -5 : 5));
    }
  });
}

function init() {
  setClock();
  setInterval(setClock, 1000);
  ui.audioModeLabel.textContent = "人声增强 · 标准";
  bindEvents();
  renderLiveItems();
  reconnect();
  initializeAuth();
  state.statsTimer = setInterval(updateStats, 800);
}

init();
