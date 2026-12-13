import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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
const platformBase = "http://172.31.241.28:8443";
const portalBase = "https://one.hfut.edu.cn";
const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
const speech = new ClassroomSpeech(ffmpegPath);
const args = process.argv.slice(2);
const portArgumentIndex = args.findIndex((value) => value === "--port");
const requestedPort = portArgumentIndex >= 0 ? Number(args[portArgumentIndex + 1]) : 4173;
const port = Number.isFinite(requestedPort) ? requestedPort : 4173;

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

const authState = {
  sessionId: null,
  portalToken: null,
  platformToken: null,
  user: null,
  serviceNames: [],
  error: null,
  updatedAt: null,
};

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

function cleanPlatformToken(rawToken) {
  const raw = String(rawToken ?? "").trim();
  const match = raw.match(/Token=([A-Za-z0-9]+)/i)
    || raw.match(/JSESSIONID=([A-Za-z0-9]+)/i);
  return match ? match[1] : raw.split(";")[0].trim();
}

function authStatus() {
  return {
    authenticated: Boolean(authState.platformToken),
    portalAuthenticated: Boolean(authState.portalToken),
    user: authState.user,
    serviceNames: authState.serviceNames,
    error: authState.error,
    updatedAt: authState.updatedAt,
  };
}

function resetAuthState() {
  speech.clear();
  authState.sessionId = null;
  authState.portalToken = null;
  authState.platformToken = null;
  authState.user = null;
  authState.serviceNames = [];
  authState.error = null;
  authState.updatedAt = null;
}

function localCallbackUrl(request) {
  const host = request.headers.host || `127.0.0.1:${port}`;
  return `http://${host}/auth/callback`;
}

async function createPortalLoginUrl(callbackUrl) {
  const requestUrl = new URL("/api/auth/oauth/loginUrl", portalBase);
  requestUrl.searchParams.set("type", "portal");
  requestUrl.searchParams.set("redirect", callbackUrl);
  const response = await fetch(requestUrl, { signal: AbortSignal.timeout(12000) });
  const data = await response.json();
  if (data.code !== 1 || !data.data) {
    throw new Error(data.msg || "HFUT CAS login URL unavailable");
  }
  return data.data;
}

async function exchangePortalCode(code, callbackUrl) {
  const requestUrl = new URL("/api/auth/oauth/getToken", portalBase);
  requestUrl.searchParams.set("type", "portal");
  requestUrl.searchParams.set("redirect", callbackUrl);
  requestUrl.searchParams.set("code", code);
  const response = await fetch(requestUrl, { signal: AbortSignal.timeout(15000) });
  const data = await response.json();
  if (data.code !== 1 || !data.data) {
    throw new Error(data.msg || "HFUT CAS code exchange failed");
  }
  return data.data;
}

async function portalGet(path, portalToken) {
  const response = await fetch(`${portalBase}${path}`, {
    headers: {
      "Authorization": `Bearer ${portalToken}`,
      "Accept": "application/json",
      "User-Agent": "Mozilla/5.0 CampusLiveLocalPlayer/1.0",
    },
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.msg || `Portal HTTP ${response.status}`);
  return data;
}

function collectServiceCandidates(value, output = []) {
  if (!value) return output;
  if (Array.isArray(value)) {
    value.forEach((item) => collectServiceCandidates(item, output));
    return output;
  }
  if (typeof value === "object") {
    const label = String(value.name || value.title || value.appName || value.serviceName || "");
    const url = String(value.url || value.href || value.link || value.targetUrl || value.appUrl || "");
    if (label || url) {
      output.push({ ...value, _label: label, _url: url });
    }
    Object.values(value).forEach((item) => {
      if (item && typeof item === "object") collectServiceCandidates(item, output);
    });
  }
  return output;
}

function extractPlatformToken(rawValue) {
  const value = String(rawValue || "");
  const match = value.match(/[?&]token=([A-Fa-f0-9]{32})/)
    || value.match(/\b([A-Fa-f0-9]{32})\b/);
  return match ? match[1].toUpperCase() : "";
}

async function resolvePlatformToken(portalToken) {
  const endpointPaths = [
    "/api/aggr/aggrlightapp/getMyServiceList?pcCode=PC_CAMPUS_PORTAL",
    "/api/aggr/aggrlightapp/getAggrLightappMsg?pcCode=PC_CAMPUS_PORTAL",
  ];

  const payloads = [];
  for (const path of endpointPaths) {
    try {
      payloads.push(await portalGet(path, portalToken));
    } catch {
      // The portal variants differ between deployments; try the next endpoint.
    }
  }

  const candidates = payloads.flatMap((payload) => collectServiceCandidates(payload.data ?? payload));
  authState.serviceNames = [...new Set(candidates.map((item) => item._label).filter(Boolean))].slice(0, 40);

  for (const candidate of candidates) {
    const directToken = extractPlatformToken(candidate._url);
    if (directToken) return directToken;
  }

  const teachingCandidates = candidates.filter((candidate) => {
    const haystack = `${candidate._label} ${candidate._url}`;
    return /课程|点播|直播|教学|class|live|vod/i.test(haystack);
  });

  for (const candidate of teachingCandidates) {
    const clickId = candidate.code
      || candidate.appCode
      || candidate.lightappCode
      || candidate.id
      || candidate.appId
      || candidate.lightappId;
    if (!clickId) continue;

    try {
      const clickData = await portalGet(
        `/api/aggr/aggrlightapp/lightappClick?code=${encodeURIComponent(clickId)}&pcCode=PC_CAMPUS_PORTAL`,
        portalToken,
      );
      const clickCandidates = collectServiceCandidates(clickData.data ?? clickData);
      for (const clickCandidate of clickCandidates) {
        const token = extractPlatformToken(clickCandidate._url);
        if (token) return token;
      }
      const rawToken = extractPlatformToken(JSON.stringify(clickData));
      if (rawToken) return rawToken;
    } catch {
      // Continue through known services.
    }
  }

  return "";
}

function extractPlatformTokenOrThrow(value) {
  const token = extractPlatformToken(value) || cleanPlatformToken(value);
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
  const cleanedToken = cleanPlatformToken(token);
  if (!cleanedToken) throw new Error("Missing platform token");

  const response = await fetch(`${platformBase}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Token": cleanedToken,
      "Cookie": `Token=${cleanedToken}; JSESSIONID=${cleanedToken}`,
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
      const loginUrl = await createPortalLoginUrl("https://one.hfut.edu.cn/home/index");
      response.writeHead(302, { Location: loginUrl, "Cache-Control": "no-store" });
      response.end();
    } catch (error) {
      response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(`HFUT CAS login unavailable: ${error.message}`);
    }
    return;
  }

  if (requestPath === "/auth/callback") {
    response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("HFUT CAS 未将本地地址列入授权回调白名单。请使用官方门户登录入口。");
    return;
  }

  if (requestPath === "/api/auth/status") {
    sendJson(response, 200, authStatus());
    return;
  }

  if (requestPath === "/api/auth/logout" && request.method === "POST") {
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
      authState.sessionId = randomUUID();
      authState.platformToken = token;
      authState.user = user;
      authState.updatedAt = new Date().toISOString();
      sendJson(response, 200, { success: true, user, token: token });
    } catch (error) {
      authState.error = error.message;
      sendJson(response, 400, { success: false, msg: error.message });
    }
    return;
  }

  if (requestPath === "/api/platform/live-list" && request.method === "POST") {
    try {
      const body = await readJsonBody(request);
      const result = await platformPost("/api/c/live/list", {
        pageNo: Math.max(1, Number(body.pageNo) || 1),
        pageSize: Math.min(50, Math.max(1, Number(body.pageSize) || 30)),
        name: String(body.name ?? ""),
        status: Number(body.status) || 2,
        error: false,
      }, body.token || authState.platformToken);
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 502, { success: false, msg: error.message });
    }
    return;
  }

  if (requestPath === "/api/platform/live-detail" && request.method === "POST") {
    try {
      const body = await readJsonBody(request);
      const result = await platformPost("/api/c/live/detail", {
        id: String(body.id ?? ""),
      }, body.token || authState.platformToken);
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

process.on("SIGINT", () => {
  stopBridge();
  process.exit(0);
});

process.on("SIGTERM", () => {
  stopBridge();
  process.exit(0);
});

process.on("exit", stopBridge);
process.on("exit", () => speech.clear());
