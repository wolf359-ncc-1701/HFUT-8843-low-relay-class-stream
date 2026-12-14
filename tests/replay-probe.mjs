import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const liveId = process.env.REPLAY_LIVE_ID?.trim();
const platformToken = process.env.PLATFORM_TOKEN || "";
const platformBase = process.env.PLATFORM_BASE || "http://172.31.241.28:8443";
const localBase = process.env.LOCAL_BASE || "http://127.0.0.1:4174";
const runLiveProbe = process.env.REPLAY_PROBE_LIVE === "1";

const pptUrl = "http://media.example/vod/replay_PPT_HD.mp4";
const teacherUrl = "http://media.example/vod/replay_teacher_HD.mp4";
const sdPptUrl = "http://media.example/vod/replay_PPT_SD.mp4";
const sdTeacherUrl = "http://media.example/vod/replay_teacher_SD.mp4";

const sampleDetail = {
  id: "sample-live-id",
  name: "回放样例",
  status: 3,
  itemList: [
    {
      id: "stale-hls",
      name: "已失效的 HLS",
      playUrl: "http://media.example/live/sample_4_1_end.m3u8",
    },
  ],
  resource: {
    duration: 6240,
    type: "MULTISCREEN",
    liveStreams: {
      高清: {
        duration: 6240,
        source: [
          {
            id: "ppt-hd",
            scene: "PPT",
            name: "PPT",
            url: pptUrl,
            webUrl: pptUrl,
          },
          {
            id: "teacher-hd",
            scene: "TEACHER",
            name: "教师",
            url: teacherUrl,
            webUrl: teacherUrl,
          },
        ],
      },
      标清: {
        duration: 6240,
        source: [
          {
            id: "ppt-sd",
            scene: "PPT",
            name: "PPT",
            url: sdPptUrl,
            webUrl: sdPptUrl,
          },
          {
            id: "teacher-sd",
            scene: "TEACHER",
            name: "教师",
            url: sdTeacherUrl,
            webUrl: sdTeacherUrl,
          },
        ],
      },
    },
  },
};

class FakeVideo {
  constructor() {
    this.listeners = new Map();
    this.currentTime = 0;
    this.duration = Number.NaN;
    this.readyState = 0;
    this.paused = true;
    this.src = "";
    this.playCalls = 0;
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    this.listeners.set(type, listeners.filter((item) => item !== listener));
  }

  dispatch(type) {
    for (const listener of this.listeners.get(type) || []) listener({ type, target: this });
  }

  removeAttribute(name) {
    if (name === "src") this.src = "";
  }

  load() {}

  canPlayType() {
    return "";
  }

  async play() {
    this.playCalls += 1;
    this.paused = false;
  }

  pause() {
    this.paused = true;
  }
}

async function getReplayApi() {
  await import("../replay.js");
  assert.equal(typeof globalThis.ReplayController, "function");
  return globalThis.ReplayController;
}

function publicDetailOptions() {
  if (platformToken) {
    return {
      liveId,
      token: platformToken,
      endpoint: `${platformBase}/api/c/live/detail`,
    };
  }
  return {
    liveId,
    endpoint: `${localBase}/api/platform/live-detail`,
    fetchImpl: (url, options) => fetch(url, {
      ...options,
      headers: { ...options.headers, Origin: new URL(localBase).origin },
    }),
  };
}

test("normalizes replay resource channels and ignores replay itemList HLS", async () => {
  const ReplayController = await getReplayApi();
  const normalized = ReplayController.normalize(sampleDetail);

  assert.equal(normalized.duration, 6240);
  assert.deepEqual(normalized.qualities.map((quality) => quality.name), ["高清", "标清"]);
  assert.equal(normalized.qualities[0].channels.length, 2);
  assert.equal(normalized.qualities[0].channels[0].name, "PPT");
  assert.equal(normalized.qualities[0].channels[0].url, pptUrl);
  assert.equal(normalized.qualities[0].channels[0].mediaType, "mp4");
  assert.equal(normalized.qualities[1].channels[0].mediaType, "mp4");
  assert.equal(
    normalized.qualities.flatMap((quality) => quality.channels).some((channel) => channel.url.includes("_end.m3u8")),
    false,
  );
});

test("starts a direct MP4 source, switches channels, seeks, and reports duration", async () => {
  const ReplayController = await getReplayApi();
  const video = new FakeVideo();
  const controller = await ReplayController.start({
    detail: sampleDetail,
    video,
    autoPlay: false,
  });

  assert.equal(video.src, pptUrl);
  assert.equal(controller.getCurrentSource().name, "PPT");
  assert.equal(controller.getDuration(), 6240);

  controller.seek(42);
  video.readyState = 1;
  video.duration = 6240;
  video.dispatch("loadedmetadata");
  assert.equal(video.currentTime, 42);

  await controller.setChannel("教师");
  assert.equal(video.src, teacherUrl);
  assert.equal(controller.getCurrentSource().name, "教师");

  await controller.setQuality("标清");
  assert.equal(video.src, sdTeacherUrl);
  assert.equal(controller.getCurrentSource().quality, "标清");
});

test("posts only the live id to the local replay-detail proxy by default", async () => {
  const ReplayController = await getReplayApi();
  const calls = [];
  const detail = structuredClone(sampleDetail);

  await ReplayController.start({
    liveId: "local-proxy-id",
    video: new FakeVideo(),
    autoPlay: false,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ success: true, data: detail }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/platform/live-detail");
  assert.equal(calls[0].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].options.body), { id: "local-proxy-id" });
  assert.equal(calls[0].options.headers.Token, undefined);
});

test("reports unsupported media through the error callback", async () => {
  const ReplayController = await getReplayApi();
  const errors = [];
  const detail = structuredClone(sampleDetail);
  detail.resource.liveStreams = {
    FLV: {
      source: [
        {
          id: "flv-channel",
          name: "FLV",
          scene: "FLV",
          url: "http://media.example/replay.flv",
        },
      ],
    },
  };

  await assert.rejects(
    ReplayController.start({
      detail,
      video: new FakeVideo(),
      autoPlay: false,
      onError: (error) => errors.push(error),
    }),
    (error) => error.code === "UNSUPPORTED_MEDIA",
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "UNSUPPORTED_MEDIA");
});

test("uses the injected hls.js implementation for HLS sources", async () => {
  const ReplayController = await getReplayApi();
  const video = new FakeVideo();
  const hlsCalls = [];
  const hlsUrl = "http://media.example/replay/master.m3u8";
  const detail = structuredClone(sampleDetail);
  detail.resource.liveStreams = {
    高清: {
      source: [
        {
          id: "hls-channel",
          name: "HLS",
          scene: "PPT",
          url: hlsUrl,
        },
      ],
    },
  };

  class FakeHls {
    static Events = { ERROR: "hlsError" };

    static isSupported() {
      return true;
    }

    constructor(config) {
      this.config = config;
      this.handlers = new Map();
      hlsCalls.push(["construct", config]);
    }

    attachMedia(media) {
      hlsCalls.push(["attachMedia", media]);
    }

    loadSource(url) {
      hlsCalls.push(["loadSource", url]);
    }

    on(event, callback) {
      this.handlers.set(event, callback);
    }

    destroy() {
      hlsCalls.push(["destroy"]);
    }
  }

  await ReplayController.start({
    detail,
    video,
    autoPlay: false,
    hlsFactory: () => FakeHls,
  });

  assert.deepEqual(hlsCalls[1], ["attachMedia", video]);
  assert.deepEqual(hlsCalls[2], ["loadSource", hlsUrl]);
});

test("probes the real replay detail and media URL", { skip: !runLiveProbe }, async () => {
  assert.ok(liveId, "Set REPLAY_LIVE_ID to a replay you are authorized to view.");
  const ReplayController = await getReplayApi();
  const detail = await ReplayController.fetchDetail(liveId, publicDetailOptions());
  const normalized = ReplayController.normalize(detail);
  const firstSource = normalized.qualities[0]?.channels[0];

  assert.ok(firstSource, "detail should contain at least one normalized replay source");
  assert.equal(Number(detail.status), 3);
  assert.equal(normalized.duration > 0, true);

  const response = await fetch(firstSource.url, {
    method: "GET",
    headers: { Range: "bytes=0-2047" },
  });
  assert.equal(response.ok, true);
  assert.ok([200, 206].includes(response.status));
  assert.match(response.headers.get("content-type") || "", /video\/mp4|application\/vnd\.apple\.mpegurl/);

  if (firstSource.mediaType === "mp4") {
    assert.equal(response.status, 206);
    assert.match(response.headers.get("content-range") || "", /^bytes 0-2047\//);
    const body = await response.arrayBuffer();
    assert.equal(body.byteLength, 2048);

    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=format_name,duration:stream=codec_type,codec_name",
      "-of",
      "json",
      firstSource.url,
    ], { timeout: 30_000 });
    const probe = JSON.parse(stdout);
    assert.match(probe.format.format_name, /mp4/);
    assert.ok(probe.streams.some((stream) => stream.codec_type === "video" && stream.codec_name === "h264"));
    assert.ok(probe.streams.some((stream) => stream.codec_type === "audio" && stream.codec_name === "aac"));
  }
});
