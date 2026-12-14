import { spawn } from "node:child_process";
import { CampusLogin, loginUrl, platform as platformBase } from "./campus-login.mjs";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import "./replay.js";
import { ClassroomSpeech } from "./speech.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const runtimeRoot = join(root, "runtime", "hls");
const mediaServer = "172.31.241.177:1935";
const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
const speech = new ClassroomSpeech(ffmpegPath);
const args = process.argv.slice(2);
const portArgumentIndex = args.findIndex((value) => value === "--port");
const requestedPort = portArgumentIndex >= 0 ? Number(args[portArgumentIndex + 1]) : 4173;
const port = Number.isFinite(requestedPort) ? requestedPort : 4173;
const campus = new CampusLogin({ playerPort: port });

const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ts": "video/mp2t",
};

const bridge = {
  streamCode: null,
  sessionPath: null,
  startedAt: null,
  voiceEnhance: "standard",
  processes: {},
  logs: {},
};

const authState = { platformToken: null, user: null };

const voiceFilters = {
  standard: [
    "aresample=async=1:first_pts=0",
    "highpass=f=85",
    "lowpass=f=10000",
    "afftdn=nr=10:nf=-48:tn=1:gs=5",
    "equalizer=f=220:t=q:w=1:g=-2.5",
    "equalizer=f=3200:t=q:w=1.2:g=3.5",
    "acompressor=threshold=0.06:ratio=3:attack=5:release=120:makeup=1.6",
    "alimiter=limit=0.95",
  ].join(","),
  strong: [
    "aresample=async=1:first_pts=0",
    "highpass=f=100",
    "lowpass=f=9000",
    "afftdn=nr=17:nf=-43:tn=1:gs=8",
    "equalizer=f=200:t=q:w=1:g=-3.5",
    "equalizer=f=3000:t=q:w=1.1:g=4.5",
    "acompressor=threshold=0.05:ratio=4:attack=4:release=100:makeup=2",
    "alimiter=limit=0.92",
  ].join(","),
};

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 16 * 1024) {
        reject(new Error("Request body too large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    request.on("error", reject);
  });
}

function appendLog(channel, chunk) {
  const line = chunk.toString("utf8").trim();
  if (!line) return;
  bridge.logs[channel] = line.slice(-500);
}

function channelReady(channel) {
  const playlistPath = join(bridge.sessionPath ?? "", channel, "index.m3u8");
  if (!bridge.sessionPath || !existsSync(playlistPath)) return false;

  try {
    const playlist = readFileSync(playlistPath, "utf8");
    return playlist.includes(".ts") && playlist.includes("#EXT-X-TARGETDURATION:1");
  } catch {
    return false;
  }
}

function bridgeStatus() {
  const screenReady = channelReady("screen");
  const classroomReady = channelReady("classroom");
  return {
    streamCode: bridge.streamCode,
    startedAt: bridge.startedAt,
    voiceEnhance: bridge.voiceEnhance,
    ready: screenReady && classroomReady,
    channels: {
      screen: {
        ready: screenReady,
        running: Boolean(bridge.processes.screen && !bridge.processes.screen.killed),
        log: bridge.logs.screen ?? "",
      },
      classroom: {
        ready: classroomReady,
        running: Boolean(bridge.processes.classroom && !bridge.processes.classroom.killed),
        log: bridge.logs.classroom ?? "",
      },
    },
  };
}

function stopBridge() {
  Object.values(bridge.processes).forEach((processHandle) => {
    if (!processHandle || processHandle.killed) return;
    try {
      processHandle.kill("SIGTERM");
    } catch {
      // The process has already exited.
    }
  });
  bridge.processes = {};
}

function startChannel(channel, suffix, sessionPath, voiceEnhance) {
  const channelPath = join(sessionPath, channel);
  mkdirSync(channelPath, { recursive: true });

  const inputUrl = `rtmp://${mediaServer}/live/${bridge.streamCode}_${suffix}`;
  const ffmpegArgs = [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-y",
    "-fflags",
    "nobuffer",
    "-flags",
    "low_delay",
    "-analyzeduration",
    "0",
    "-probesize",
    "32768",
    "-rw_timeout",
    "8000000",
    "-i",
    inputUrl,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
  ];

  if (channel === "classroom" && voiceEnhance !== "off") {
    ffmpegArgs.push(
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-af",
      voiceFilters[voiceEnhance] ?? voiceFilters.standard,
    );
  } else {
    ffmpegArgs.push("-c", "copy");
  }

  ffmpegArgs.push(
    "-avoid_negative_ts",
    "make_zero",
    "-max_muxing_queue_size",
    "1024",
    "-f",
    "hls",
    "-hls_time",
    "1",
    "-hls_list_size",
    "6",
    "-hls_delete_threshold",
    "1",
    "-hls_allow_cache",
    "0",
    "-hls_flags",
    "delete_segments+omit_endlist+independent_segments",
    "-hls_segment_filename",
    join(channelPath, "seg_%06d.ts"),
    join(channelPath, "index.m3u8"),
  );

  const processHandle = spawn(ffmpegPath, ffmpegArgs, {
    cwd: root,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
  });

  bridge.processes[channel] = processHandle;
  processHandle.stderr.on("data", (chunk) => appendLog(channel, chunk));
  processHandle.on("error", (error) => {
    bridge.logs[channel] = error.message;
  });
  processHandle.on("exit", (code) => {
    if (code && code !== 0) {
      appendLog(channel, `ffmpeg exited with code ${code}`);
    }
  });
}

function startBridge(streamCode, voiceEnhance = "standard") {
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(streamCode)) {
    throw new Error("Invalid stream code");
  }
  if (!["off", "standard", "strong"].includes(voiceEnhance)) {
    throw new Error("Invalid voice enhancement mode");
  }
  if (
    bridge.streamCode === streamCode
    && bridge.voiceEnhance === voiceEnhance
    && Object.keys(bridge.processes).length
  ) {
    return bridgeStatus();
  }

  stopBridge();
  bridge.streamCode = streamCode;
  bridge.voiceEnhance = voiceEnhance;
  bridge.startedAt = new Date().toISOString();
  bridge.logs = {};
  bridge.sessionPath = join(runtimeRoot, `${Date.now()}-${streamCode.slice(-10)}`);
  mkdirSync(bridge.sessionPath, { recursive: true });

  startChannel("screen", "4_1", bridge.sessionPath, voiceEnhance);
  startChannel("classroom", "0_1", bridge.sessionPath, voiceEnhance);
  return bridgeStatus();
}

function authStatus() {
  return {
    authenticated: campus.ready || Boolean(authState.platformToken),
    phase: campus.phase,
    mode: campus.attempt?.mode ?? "campus",
    remembered: Boolean(campus.profiles.current),
    restoring: Boolean(campus.busy && campus.attempt?.silent),
    openingPlayer: Boolean(campus.attempt?.openingPlayer),
    playerOpen: campus.playerOpen,
    busy: campus.busy,
    user: campus.ready ? { realName: "HFUT 统一身份认证" } : authState.user,
  };
}

function resetAuthState() {
  campus.stop();
  stopBridge();
  speech.clear();
  authState.platformToken = null;
  authState.user = null;
}

function extractPlatformToken(value) {
  const raw = String(value || "").trim();
  if (/^[A-Fa-f0-9]{32}$/.test(raw)) return raw;
  try {
    const url = new URL(raw);
    if (url.origin === platformBase && url.pathname === "/login-auto") {
      return url.searchParams.get("token");
    }
  } catch { /* Invalid link. */ }
  return "";
}

function extractPlatformTokenOrThrow(value) {
  const token = extractPlatformToken(value);
  if (!/^[A-Fa-f0-9]{32}$/.test(token)) {
    throw new Error("未找到有效的 32 位平台 Token");
  }
  return token.toUpperCase();
}

async function validatePlatformToken(token) {
  const data = await platformPost("/api/login/info", {}, token);
  if (!data.success || !data.data?.login) {
    throw new Error(data.msg || "平台 Token 无效");
  }
  return data.data;
}

function sanitizeUser(user) {
  return {
    id: user?.id || "",
    account: user?.account || user?.code || "",
    realName: user?.realName || "",
    typeName: user?.typeName || "",
    organizationName: user?.organizationName || "",
    clazz: user?.clazz || "",
  };
}

async function platformPost(path, payload, token) {
  if (!token) throw new Error("请先登录");

  const response = await fetch(`${platformBase}${path}`, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "Token": token,
      "User-Agent": "Mozilla/5.0 CampusLiveLocalPlayer/1.0",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12000),
  });

  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Platform returned HTTP ${response.status}`);
  }

  if (!response.ok) {
    throw new Error(data.msg || `Platform returned HTTP ${response.status}`);
  }
  return data;
}

async function courseRequest(path, payload) {
  if (campus.ready) {
    const result = await campus.courses(path, payload);
    if (result.expired) resetAuthState();
    return result;
  }
  if (!authState.platformToken) return { success: false, expired: true, msg: "请重新登录" };
  const result = await platformPost(path, payload, authState.platformToken);
  if (!result.success && /未登录|重新登录|登录失效|登录超时/.test(result.msg)) {
    resetAuthState();
    return { success: false, expired: true, msg: "请重新登录" };
  }
  return result;
}

function serveBridgeAsset(pathname, response) {
  const match = pathname.match(/^\/bridge\/(screen|classroom)\/([a-zA-Z0-9_.-]+)$/);
  if (!match || !bridge.sessionPath) return false;

  const [, channel, filename] = match;
  if (filename !== "index.m3u8" && !/^seg_\d+\.ts$/.test(filename)) {
    return false;
  }

  const filePath = normalize(join(bridge.sessionPath, channel, filename));
  const channelRoot = normalize(join(bridge.sessionPath, channel));
  if (!filePath.startsWith(channelRoot) || !existsSync(filePath)) return false;

  response.writeHead(200, {
    "Content-Type": contentTypes[extname(filePath)] ?? "application/octet-stream",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "X-Content-Type-Options": "nosniff",
  });
  createReadStream(filePath).pipe(response);
  return true;
}

async function handleRequest(request, response) {
  const requestPath = new URL(request.url ?? "/", `http://${request.headers.host}`).pathname;

  if (requestPath === "/api/bridge/start" && request.method === "POST") {
    try {
      const body = await readJsonBody(request);
      sendJson(
        response,
        202,
        startBridge(String(body.streamCode ?? ""), String(body.voiceEnhance ?? "standard")),
      );
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }

  if (requestPath === "/api/bridge/status") {
    sendJson(response, 200, bridgeStatus());
    return;
  }

  if (requestPath === "/auth/login") {
    try {
      response.writeHead(302, { Location: await loginUrl(), "Cache-Control": "no-store" });
      response.end();
    } catch {
      sendJson(response, 502, { msg: "无法打开 HFUT 认证入口，请检查校园网连接" });
    }
    return;
  }

  if ((requestPath.startsWith("/api/auth/") || requestPath.startsWith("/api/platform/")) && request.method === "POST") {
    const local = ["127.0.0.1", "localhost"].map(host => host + ":" + port);
    if (!local.includes(request.headers.host) || request.headers.origin !== "http://" + request.headers.host) {
      return sendJson(response, 403, { msg: "请从本地播放器操作" });
    }
    const startMode = new Map([
      ["/api/auth/start", "campus"],
      ["/api/auth/remember", "campus"],
      ["/api/auth/resume", "campus"],
      ["/api/auth/webvpn-live", "live"],
      ["/api/auth/webvpn-replay", "replay"],
    ]).get(requestPath);
    if (startMode) {
      if (!campus.busy && !campus.ready && !authState.user) {
        await campus.stop();
        campus.start(startMode, {
          remember: requestPath === "/api/auth/remember",
          silent: requestPath === "/api/auth/resume",
        });
      }
      return sendJson(response, 202, authStatus());
    }
    if (requestPath === "/api/auth/focus") {
      await campus.focus();
      return sendJson(response, 200, authStatus());
    }
    if (requestPath === "/api/auth/cancel") {
      if (!campus.ready) campus.stop();
      return sendJson(response, 200, authStatus());
    }
  }

  if (requestPath === "/api/auth/status") {
    sendJson(response, 200, authStatus());
    return;
  }

  if (requestPath === "/api/auth/logout" && request.method === "POST") {
    try {
      await campus.forget();
    } catch {
      resetAuthState();
      return sendJson(response, 500, { success: false, msg: "专用浏览器目录清理失败，请关闭登录窗口后重试。" });
    }
    resetAuthState();
    sendJson(response, 200, { success: true });
    return;
  }

  if (requestPath === "/api/auth/import" && request.method === "POST") {
    try {
      const body = await readJsonBody(request);
      const token = extractPlatformTokenOrThrow(body.value);
      const user = sanitizeUser(await validatePlatformToken(token));
      resetAuthState();
      authState.platformToken = token;
      authState.user = user;
      sendJson(response, 200, { success: true, user });
    } catch (error) {
      sendJson(response, 400, { success: false, msg: error.message });
    }
    return;
  }

  if (requestPath === "/api/platform/live-list" && request.method === "POST") {
    try {
      const body = await readJsonBody(request);
      const result = await courseRequest("/api/c/live/list", {
        pageNo: Math.max(1, Number(body.pageNo) || 1),
        pageSize: Math.min(50, Math.max(1, Number(body.pageSize) || 30)),
        name: String(body.name ?? ""),
        status: Number(body.status) || 2,
        error: false,
      });
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 502, { success: false, msg: error.message });
    }
    return;
  }

  if (requestPath === "/api/platform/live-detail" && request.method === "POST") {
    try {
      const body = await readJsonBody(request);
      const result = await courseRequest("/api/c/live/detail", {
        id: String(body.id ?? ""),
      });
      if (result.success && Number(result.data?.status) === 3) {
        speech.remember(globalThis.ReplayController.normalize(result.data));
      }
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 502, { success: false, msg: error.message });
    }
    return;
  }

  if (requestPath === "/api/transcribe" && request.method === "POST") {
    const abort = new AbortController();
    response.on("close", () => abort.abort());
    try {
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
        sendJson(response, 403, { error: "请在本机播放器中使用转写" });
        return;
      }
      const body = await readJsonBody(request);
      const result = await speech.transcribe(body, bridge, abort.signal);
      if (!response.destroyed) sendJson(response, 200, result);
    } catch (error) {
      if (!response.destroyed) sendJson(response, 503, { error: error.message });
    }
    return;
  }

  if (serveBridgeAsset(requestPath, response)) return;

  const relativePath = requestPath === "/" ? "index.html" : requestPath.slice(1);
  const resolvedPath = normalize(join(root, relativePath));

  if (!resolvedPath.startsWith(root) || !existsSync(resolvedPath) || !statSync(resolvedPath).isFile()) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  response.writeHead(200, {
    "Content-Type": contentTypes[extname(resolvedPath)] ?? "application/octet-stream",
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  createReadStream(resolvedPath).pipe(response);
}

const server = createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    sendJson(response, 500, { error: error.message });
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`LCARS live player: http://127.0.0.1:${port}`);
});

async function shutdown() {
  stopBridge();
  await campus.stop();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

process.on("exit", stopBridge);
process.on("exit", () => campus.stop());
process.on("exit", () => speech.clear());
