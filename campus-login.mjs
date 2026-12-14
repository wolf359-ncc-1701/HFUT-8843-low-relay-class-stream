import { setTimeout as delay } from "node:timers/promises";
import { LoginProfiles } from "./login-profile.mjs";

const portal = "https://one.hfut.edu.cn";
const webvpn = "https://webvpn.hfut.edu.cn";
export const platform = "http://172.31.241.28:8443";
const listPath = "/api/c/live/list";
const detailPath = "/api/c/live/detail";
const defaultList = { status: 2, pageNo: 1, pageSize: 30, name: "", error: false };

export async function loginUrl(get = fetch) {
  const endpoint = new URL("/api/auth/oauth/loginUrl", portal);
  endpoint.searchParams.set("type", "portal");
  endpoint.searchParams.set("redirect", portal + "/home/index");
  const response = await get(endpoint, { signal: AbortSignal.timeout(12000) });
  const data = await response.json();
  const url = new URL(data.data);
  if (!response.ok || data.code !== 1 || url.origin !== "https://cas.hfut.edu.cn"
      || url.username || url.password) throw new Error("学校认证入口暂不可用");
  return url.href;
}

const contextOptions = { acceptDownloads: false, locale: "zh-CN", viewport: null };
async function launchBrowser({ profile, silent }) {
  const { chromium } = await import("playwright-core");
  for (const channel of ["msedge", "chrome", undefined]) {
    try {
      const options = { channel, chromiumSandbox: true, headless: silent, timeout: 12000,
        args: silent ? [] : ["--start-maximized"] };
      if (!profile) return await chromium.launch(options);
      const context = await chromium.launchPersistentContext(profile, { ...options, ...contextOptions });
      return context.browser();
    } catch { /* Try the next installed browser. */ }
  }
  throw new Error("未找到可用的浏览器");
}

// Only navigate the portal and teaching platform. CAS handles every form and challenge.
function onSite(page, origin) {
  const url = page.url();
  return !page.isClosed?.() && URL.canParse(url) && new URL(url).origin === origin;
}

async function visibleTarget(page, origin, text, allApps = false) {
  for (const frame of page.frames()) {
    if (!onSite(frame, origin)) continue;
    // Restrict “全部” to the portal's business applications, away from other panels.
    const scope = allApps ? frame.getByText("业务系统", { exact: true }).locator(
      "xpath=ancestor::*[.//input[@placeholder='请输入系统名称进行搜索'] and .//*[normalize-space(.)='全部']][1]"
    ) : frame;
    const target = scope.getByText(text, { exact: true }).filter({ visible: true }).first();
    if (await target.isVisible()) return target;
  }
}

async function clickText(page, origin, text, allApps = false) {
  const target = await visibleTarget(page, origin, text, allApps);
  if (!target) return false;
  await target.click({ timeout: 2200 });
  return true;
}

// Browser-owned authentication stays in this temporary context. Only request course data.
async function schoolPost(context, path, data) {
  if (path !== listPath && path !== detailPath) throw new Error("不支持的课程操作");
  const result = await context.request.post(platform + path, {
    data, timeout: 12000, maxRedirects: 0,
  });
  try {
    if ([401, 403].includes(result.status())) return { success: false, expired: true };
    if (!result.ok()) throw new Error("平台暂不可用");
    return await result.json();
  } finally {
    await result.dispose();
  }
}

function isList(result) {
  return result?.success === true && Array.isArray(result.data?.list);
}

// Off campus the school page owns playback. Use only the links it displays.
// Never construct VPN resource URLs or run the LAN directory/RTMP client.
async function vpnStep(page, job) {
  if (!onSite(page, webvpn) || /^\/login(?:\/|$)/.test(new URL(page.url()).pathname)) return;
  const find = label => visibleTarget(page, webvpn, label);
  if (await find("返回直播列表")) return "vpnManual";
  const pick = async (target, step) => {
    await target.click({ timeout: 2200 });
    job.visited.add(step);
    return step;
  };
  const tabs = await find(/^(正在直播|直播中|直播预告|未开始)$/);
  const replay = await find(/^(回放|直播回放|已结束)$/);
  if (tabs && replay) {
    if (job.mode === "replay") return pick(replay, "vpnReplay");
    const live = await find(/^(正在直播|直播中)$/);
    if (live) return pick(live, "vpnLive");
  }
  if (job.visited.has("vpnDirectory")) return;
  const liveLink = await find("直播");
  if (liveLink && (await find(/^(教务课|教学课|开放式教学平台)$/) || job.visited.has("vpnCourse"))) {
    return pick(liveLink, "vpnDirectory");
  }
  if (job.visited.has("vpnCourse")) return;
  const course = await find(/^(课程点播|学校录播平台|录播平台|开放式教学平台)$/);
  if (course) return pick(course, "vpnCourse");
  if (!job.visited.has("vpnAll") && await find("业务系统")) {
    const all = await visibleTarget(page, webvpn, "全部", true);
    if (all) return pick(all, "vpnAll");
  }
  if (!job.visited.has("vpnPortal") && !job.visited.has("vpnAll")) {
    const home = await find(/^(综合信息门户|信息门户)$/);
    if (home) return pick(home, "vpnPortal");
  }
}

// On platforms that require their own page to load courses, use the visible
// directory controls. Only consume the two course responses, never sign-in traffic.
function courseData(page, path) {
  return page.waitForResponse(r => {
    const url = new URL(r.url());
    return url.origin === platform && url.pathname === path && r.ok();
  }, { timeout: 8000 }).then(r => r.json()).catch(() => null);
}

export class PageDirectory {
  constructor(page, initial) {
    this.page = page;
    this.status = 2;
    this.cache = initial;
    this.known = new Set();
    this.queue = Promise.resolve();
  }

  read(path, data) {
    if (path === detailPath) return this.detail(data.id);
    if (path !== listPath) throw new Error("不支持的课程操作");
    const list = this.queue.then(() => this.list(data));
    this.queue = list.catch(() => {});
    return list;
  }

  async list({ status, name }) {
    const labels = { 1: ["未开始", "直播预告"], 2: ["正在直播", "直播中"], 3: ["回放", "直播回放", "已结束"] };
    if (!labels[status]) throw new Error("未知的课程分类");
    if (!onSite(this.page, platform)) return { expired: true };
    let result = this.cache;
    if (status !== this.status) {
      const next = courseData(this.page, listPath);
      let clicked = false;
      for (const label of labels[status]) {
        if (await clickText(this.page, platform, label)) { clicked = true; break; }
      }
      if (!clicked) throw new Error("请在学校直播窗口切换分类，或使用手动导入");
      result = await next;
      if (!isList(result)) throw new Error("学校列表加载失败，请重试");
      this.status = status;
      this.cache = result;
    }
    for (const item of result.data.list) this.known.add(String(item.id));
    const list = result.data.list.filter(item =>
      [item.name, item.classroomName].some(v => String(v || "").includes(name)));
    return { success: true, data: { list }, currentPageOnly: true };
  }

  async detail(id) {
    if (!this.known.has(id) || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("请重新选择课程");
    const lesson = await this.page.context().newPage();
    try {
      const next = courseData(lesson, detailPath);
      await lesson.goto(platform + "/live/" + id, { waitUntil: "commit", timeout: 12000 });
      const result = await next;
      if (result?.success && String(result.data?.id) === id) return result;
      throw new Error("学校页面未返回课程详情");
    } finally {
      await lesson.close().catch(() => {});
    }
  }
}

export class CampusLogin {
  constructor({ launch = launchBrowser, entry = loginUrl, pause = delay, timeout = 300000, playerPort = 4174, profiles = new LoginProfiles() } = {}) {
    this.profiles = profiles;
    this.playerUrl = new URL("http://127.0.0.1:" + Number(playerPort) + "/").href;
    this.launch = launch;
    this.entry = entry;
    this.pause = pause;
    this.timeout = timeout;
    this.phase = "idle";
  }

  get ready() { return this.phase === "ready"; }
  get busy() { return Boolean(this.attempt) && !this.ready && this.phase !== "native"; }

  start(mode = "campus", { remember = false, silent = false } = {}) {
    if (this.attempt) return;
    if (!["campus", "live", "replay"].includes(mode)) throw new Error("不支持的登录方式");
    const profile = mode === "campus" && (remember || silent)
      ? (silent ? this.profiles.current : this.profiles.create()) : null;
    if (silent && !profile) { this.phase = "expired"; return; }
    const attempt = { mode, profile, silent, visited: new Set() };
    attempt.timer = setTimeout(() => {
      if (this.attempt !== attempt) return;
      // A user may already have started watching manually. Do not interrupt playback.
      if (silent) this.stop("resumeFailed");
      else if (mode !== "campus" && attempt.context) this.phase = "vpnManual";
      else this.stop("timeout");
    }, silent ? Math.min(this.timeout, 35000) : this.timeout);
    this.attempt = attempt;
    this.phase = "opening";
    attempt.task = this.run(attempt).catch(() => {
      if (this.attempt === attempt) this.stop(silent ? "resumeFailed" : this.phase === "opening" ? "unavailable" : "failed");
    });
  }

  stop(phase = "idle") {
    const old = this.attempt;
    this.attempt = null;
    this.phase = phase;
    clearTimeout(old?.timer);
    if (!old) return this.closing;
    const close = old.profile && old.context?.close ? old.context.close() : old.browser?.close();
    this.closing = Promise.resolve(close).catch(() => {}).then(async () => {
      if (old.profile && !old.silent) await this.profiles.discard(old.profile);
    }).catch(() => {});
    return this.closing;
  }

  async forget() {
    const name = this.profiles.current;
    this.profiles.unlink();
    await this.stop();
    if (name) await this.profiles.discard(name);
  }

  async finish(job, school) {
    clearTimeout(job.timer);
    if (job.profile) this.profiles.remember(job.profile);
    else if (this.profiles.current) {
      const previous = this.profiles.current;
      this.profiles.unlink();
      this.profiles.discard(previous).catch(() => {});
    }
    this.phase = "ready";
    if (job.silent) return;
    if (job.directory || job.profile) {
      job.openingPlayer = true;
      try {
        await this.showPlayer(job, school);
      } catch {
        // The launcher falls back to the default browser.
      } finally {
        job.openingPlayer = false;
      }
    }
    const pages = job.context.pages().filter(p =>
      !(job.directory && p === school) && !onSite(p, new URL(this.playerUrl).origin));
    await Promise.allSettled(pages.map(p => p.close()));
  }

  get playerOpen() {
    const page = this.attempt?.player;
    return Boolean(page && onSite(page, new URL(this.playerUrl).origin));
  }

  async focus() {
    if (this.playerOpen) return this.attempt.player.bringToFront().catch(() => {});
    const context = this.attempt?.context;
    if (!context || !this.busy || this.attempt.silent) return;
    const page = context.pages().filter(p => !p.isClosed()).at(-1);
    if (page) await page.bringToFront().catch(() => {});
  }

  // In page-backed mode an official directory must remain open. Put the
  // local player in front of it, with no login data in the navigation.
  async showPlayer(job, school) {
    // Reuse the sign-in tab, preserving the directory if it supplies course data.
    const player = job.context.pages().find(page =>
      !(job.directory && page === school) && (onSite(page, portal) || onSite(page, platform))
    ) ?? await job.context.newPage();
    if (this.attempt !== job) return;
    await player.goto(this.playerUrl, { waitUntil: "domcontentloaded", timeout: 10000 });
    if (this.attempt === job && onSite(player, new URL(this.playerUrl).origin)) {
      await player.bringToFront();
      job.player = player;
    }
  }

  async run(job) {
    const offCampus = job.mode !== "campus";
    const url = offCampus ? webvpn + "/login" : await this.entry();
    if (this.attempt !== job) return;
    const browser = await this.launch({
      profile: job.profile ? this.profiles.path(job.profile) : null,
      silent: job.silent,
    });
    if (this.attempt !== job) {
      await browser.close();
      if (job.profile && !job.silent) await this.profiles.discard(job.profile);
      return;
    }
    job.browser = browser;
    browser.on("disconnected", () => {
      if (this.attempt === job) this.stop(this.ready ? "expired" : "closed");
    });
    const context = browser.contexts?.()[0] ?? await browser.newContext(contextOptions);
    job.context = context;
    const first = context.pages()[0] ?? await context.newPage();
    if (this.attempt !== job) return;
    await first.goto(url, { waitUntil: "commit", timeout: 25000 });
    if (this.attempt !== job) return;
    this.phase = offCampus ? "vpnLogin" : "cas";
    await this.focus();
    if (offCampus) return this.navigateVpn(job);
    let clicked = false;
    let expanded = false;
    let portalSince;
    let platformSince;
    let casSince;
    while (this.attempt === job) {
      const pages = context.pages();
      if (!pages.length) return this.stop("closed");
      const school = pages.find(p => onSite(p, platform));
      const home = pages.find(p => onSite(p, portal));
      if (job.silent && !school && !home && pages.some(p => onSite(p, "https://cas.hfut.edu.cn"))) {
        casSince ??= Date.now();
        if (Date.now() - casSince >= 6500) return this.stop("expired");
      }
      if (school) {
        platformSince ??= Date.now();
        this.phase = "platform";
        // Wait for the official sign-in redirect to finish before opening the live directory.
        const directory = new URL(school.url()).pathname !== "/login-auto" &&
          await visibleTarget(school, platform, "直播").catch(() => null);
        if (directory) {
          const fromPage = courseData(school, listPath);
          if (!await directory.click({ timeout: 2200 }).then(() => true, () => false)) {
            await this.pause(600);
            continue;
          }
          if (this.attempt !== job) return;
          this.phase = "checking";
          const list = await schoolPost(context, listPath, defaultList).catch(() => null);
          if (this.attempt !== job) return;
          if (isList(list)) {
            job.initial = list;
            return this.finish(job, school);
          }
          let initial = await fromPage;
          // Re-selecting an already active tab can leave the site displaying
          // the existing list without loading it again.
          if (!isList(initial) && this.attempt === job && onSite(school, platform)
              && school.reload && await visibleTarget(school, platform, /^(正在直播|直播中|直播预告|未开始)$/).catch(() => false)) {
            const next = courseData(school, listPath);
            await school.reload({ waitUntil: "commit", timeout: 10000 }).catch(() => {});
            initial = await next;
          }
          if (this.attempt !== job) return;
          clearTimeout(job.timer);
          if (isList(initial)) {
            job.directory = new PageDirectory(school, initial);
            school.once("close", () => {
              if (this.attempt === job) this.stop("expired");
            });
            return this.finish(job, school);
          }
          return this.stop(job.silent ? "resumeFailed" : "native");
        }
        if (Date.now() - platformSince > 15000) this.phase = "platformHelp";
      } else if (home) {
        portalSince ??= Date.now();
        if (!clicked) clicked = await clickText(home, portal, "课程点播").catch(() => false);
        if (!clicked && !expanded && this.attempt === job && onSite(home, portal)) {
          expanded = await clickText(home, portal, "全部", true).catch(() => false);
        }
        if (this.attempt !== job) return;
        this.phase = Date.now() - portalSince > 12000 ? "portalHelp" : "portal";
      }
      await this.pause(600);
    }
  }

  async navigateVpn(job) {
    while (this.attempt === job && this.phase !== "vpnManual") {
      const pages = job.context.pages().slice().reverse();
      if (!pages.length) return this.stop("closed");
      for (const page of pages) {
        if (this.attempt !== job || this.phase === "vpnManual") return;
        const step = await vpnStep(page, job).catch(() => null);
        if (!step) continue;
        if (this.attempt !== job || this.phase === "vpnManual") return;
        this.phase = step;
        if (step === "vpnLive" || step === "vpnReplay" || step === "vpnManual") {
          clearTimeout(job.timer);
          await page.bringToFront().catch(() => {});
          return;
        }
        break;
      }
      await this.pause(1000);
    }
  }

  async courses(path, data) {
    const job = this.attempt;
    if (!this.ready) throw new Error("请先登录");
    const first = job.initial;
    job.initial = null;
    if (first && path === listPath && Object.keys(defaultList).every(k => defaultList[k] === data[k])) {
      return first;
    }
    let result;
    try {
      result = job.directory ? await job.directory.read(path, data) : await schoolPost(job.context, path, data);
    } catch {
      throw new Error("学校课程读取失败，请重试或在学校直播窗口查看");
    }
    if (this.attempt !== job) throw new Error("登录已切换");
    if (result.expired || (!result.success && /未登录|重新登录|登录失效|登录超时/.test(result.msg))) {
      this.stop("expired");
      return { success: false, expired: true, msg: "登录已过期，请重新登录" };
    }
    return result;
  }
}
