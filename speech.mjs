import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import "./course-terms.js";

const script = fileURLToPath(new URL("./tools/transcribe.py", import.meta.url));
const venvPath = process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python";
const python = fileURLToPath(new URL(venvPath, import.meta.url));
const setupMessage = "请运行启动脚本安装本地转写依赖及模型";
const windowSeconds = 12;

export function decodeAudio(ffmpeg, input, signal) {
  const live = Buffer.isBuffer(input);
  const args = live
    ? ["-f", "mpegts", "-i", "pipe:0"]
    : ["-rw_timeout", "10000000", "-protocol_whitelist", "http,https,tcp,tls",
       "-ss", String(input.offset), "-f", "mov", "-i", input.url];
  return new Promise((resolve, reject) => {
    const decoder = execFile(ffmpeg, [
      "-loglevel", "error", ...args, "-t", String(windowSeconds), "-vn", "-map", "0:a:0",
      "-af", "highpass=f=80,lowpass=f=7600", "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1",
    ], { encoding: "buffer", timeout: 20000, windowsHide: true, signal }, (error, pcm) => {
      if (error || !pcm.length) {
        reject(new Error(error?.code === "ENOENT" ? "未找到 FFmpeg" : "暂时无法读取课堂音频"));
      } else {
        resolve(pcm);
      }
    });
    decoder.stdin?.on("error", () => {}); // The process callback reports decoder failures.
    decoder.stdin?.end(live ? input : undefined);
  });
}

// Keep the model warm across seeks, and process one request per line in FIFO order.
export class SpeechWorker {
  child = null;
  pending = [];

  start() {
    const child = spawn(process.env.HFUT_PYTHON || (existsSync(python) ? python : "python"), ["-u", script], {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    });
    this.child = child;
    const stop = () => {
      if (this.child === child) this.close();
    };
    child.once("error", stop);
    child.once("close", stop);
    child.stdin.on("error", stop);
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.child !== child) return;
      const job = this.pending.shift();
      if (!job) return;
      clearTimeout(job.timer);
      try {
        const data = JSON.parse(line);
        if (data.error) job.reject(new Error(data.error));
        else job.resolve(data.cues);
      } catch {
        job.reject(new Error("转写服务返回异常"));
      }
      if (!this.pending.length) this.idle = setTimeout(stop, 180000).unref();
    });
  }

  recognize(pcm, subject = "", context = "") {
    if (this.pending.length >= 4) throw new Error("转写队列繁忙");
    clearTimeout(this.idle);
    if (!this.child) this.start();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close("本地转写超时"), 45000);
      this.pending.push({ resolve, reject, timer });
      const terms = globalThis.CourseTerms.hints(subject, context);
      const request = { terms, audio: pcm.toString("base64") };
      this.child.stdin.write(JSON.stringify(request) + "\n");
    });
  }

  close(message = setupMessage) {
    clearTimeout(this.idle);
    const child = this.child;
    this.child = null;
    child?.kill();
    for (const job of this.pending.splice(0)) {
      clearTimeout(job.timer);
      job.reject(new Error(message));
    }
  }
}

async function readLiveAudio(bridge, body) {
  if (!bridge.sessionPath || body.streamCode !== bridge.streamCode) return null;
  const directory = join(bridge.sessionPath, "classroom");
  const playlist = await readFile(join(directory, "index.m3u8"), "utf8");
  const segments = playlist.split(/\r?\n/).filter(name => /^seg_\d+\.ts$/.test(name));
  const last = segments.indexOf(body.after);
  const recent = segments.slice(Math.max(last + 1, segments.length - 5));
  if (recent.length < 3) return null;
  const chunks = await Promise.all(recent.map(name => readFile(join(directory, name))));
  return { bytes: Buffer.concat(chunks), after: recent.at(-1) };
}

export class ClassroomSpeech {
  worker = new SpeechWorker();
  courses = new Map();
  active = 0;

  constructor(ffmpeg) {
    this.ffmpeg = ffmpeg;
  }

  remember(snapshot) {
    // Only media returned by a course detail request is eligible. The client sends keys.
    const sources = new Map();
    for (const source of snapshot.channels) {
      if (source.mediaType !== "mp4" || !/^https?:\/\//i.test(source.url)) continue;
      sources.set(source.key, source.url);
    }
    this.courses.delete(snapshot.liveId);
    this.courses.set(snapshot.liveId, sources);
    if (this.courses.size > 24) this.courses.delete(this.courses.keys().next().value);
  }

  async transcribe(body, bridge, signal) {
    if (this.active >= 4) throw new Error("转写队列繁忙");
    this.active++;
    try {
      let input, after;
      if (body.live === true) {
        const live = await readLiveAudio(bridge, body).catch(() => null);
        if (!live) return { cues: [] };
        input = live.bytes;
        after = live.after;
      } else {
        const url = this.courses.get(body.id)?.get(body.source);
        if (!url) throw new Error("请重新选择含 MP4 音轨的回放");
        const offset = body.offset;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset % windowSeconds) {
          throw new Error("无效的转写位置");
        }
        input = { url, offset };
      }
      const pcm = await decodeAudio(this.ffmpeg, input, signal);
      signal.throwIfAborted();
      const subject = Object.hasOwn(globalThis.CourseTerms.subjects, body.subject) ? body.subject : "";
      const cues = await this.worker.recognize(pcm, subject, String(body.context || "").slice(-300));
      return { cues, after };
    } finally {
      this.active--;
    }
  }

  clear() {
    this.courses.clear();
    this.worker.close();
  }
}
