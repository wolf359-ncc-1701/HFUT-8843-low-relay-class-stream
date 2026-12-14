import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoginProfiles } from "../login-profile.mjs";
import { CampusLogin, loginUrl, platform } from "../campus-login.mjs";
import "../auth-flow.js";

const portal = "https://one.hfut.edu.cn/home/index";
const cas = "https://cas.hfut.edu.cn/cas/oauth2.0/authorize";
const live = "/api/c/live/list";
const detail = "/api/c/live/detail";
const query = { pageNo: 1, pageSize: 30, status: 2, name: "", error: false };
const listing = { success: true, data: { list: [{ name: "电工", id: "lesson" }] } };

test("login uses the official redirect and accepts only the school CAS origin", async () => {
  const supply = url => async request => {
    assert.equal(request.searchParams.get("redirect"), portal);
    return { ok: true, json: async () => ({ code: 1, data: url }) };
  };
  assert.equal(await loginUrl(supply(cas)), cas);
  await assert.rejects(loginUrl(supply("https://example.org/")));
  await assert.rejects(loginUrl(supply("http://cas.hfut.edu.cn/")));
});

function campusFixture(t, { popup = false, native = false, inPage = false, close = false, favorites = true, profiles, remember = false, silent = false } = {}) {
  const clicks = [], pages = [], calls = [];
  const browser = new EventEmitter();
  browser.close = async () => { browser.closed = true; };
  let expired = false;
  const context = {
    pages: () => pages.filter(p => !p.isClosed()),
    newPage: async () => {
      const page = new EventEmitter();
      let url = "about:blank", closed = false;
      page.goto = async address => { url = address; };
      page.url = () => url;
      page.frames = () => [page];
      page.context = () => context;
      page.isClosed = () => closed;
      page.close = async () => { closed = true; page.emit("close"); };
      page.bringToFront = async () => { page.foreground = true; };
      page.waitForResponse = async predicate => {
        const path = pages.length > 1 && !popup ? detail : live;
        assert.equal(predicate({url: () => platform + "/api/login/info", ok: () => true}), false);
        assert.equal(predicate({url: () => platform + path, ok: () => true}), true);
        return { json: async () => native ? null : path === detail
          ? { success: true, data: { id: "lesson" } } : listing };
      };
      page.getByText = label => ({
        first() { return this; }, filter() { return this; },
        locator: () => ({ getByText: page.getByText }),
        isVisible: async () => label !== "课程点播" || favorites,
        click: async () => {
          clicks.push([url, label]);
          if (label === "全部") favorites = true;
          if (label === "课程点播") {
            const target = popup ? await context.newPage() : page;
            await target.goto(platform + "/home");
          }
        },
      });
      pages.push(page);
      return page;
    },
    request: {
      post: async (url, opts) => {
        calls.push(url);
        assert.equal(opts.maxRedirects, 0);
        assert.equal(opts.headers, undefined);
        return {
          ok: () => true, status: () => expired ? 401 : 200,
          json: async () => native || inPage ? { success: false } : listing,
          dispose: async () => {},
        };
      },
    },
  };
  browser.newContext = async () => context;
  const login = new CampusLogin({
    profiles, launch: async options => { browser.options = options; return browser; }, entry: async () => cas,
    pause: async () => {
      if (pages[0].url() === cas) {
        if (close) await pages[0].close();
        else await pages[0].goto(portal);
      }
    },
  });
  t.after(() => login.stop());
  login.start("campus", { remember, silent });
  return { login, browser, pages, clicks, calls, expire() { expired = true; } };
}

for (const popup of [true, false]) {
  test("CAS → portal → live, including automatic first page, popup=" + popup, async t => {
    const { login, pages, clicks, calls, expire } = campusFixture(t, { popup });
    const job = login.attempt;
    login.start();
    assert.equal(login.attempt, job);
    await job.task;
    assert.equal(login.phase, "ready");
    assert.deepEqual(clicks, [[portal, "课程点播"], [platform + "/home", "直播"]]);
    assert.ok(pages.every(p => p.isClosed()));
    assert.equal(await login.courses(live, query), listing);
    assert.deepEqual(calls, [platform + live]);
    expire();
    assert.equal((await login.courses(live, query)).expired, true);
    assert.equal(login.phase, "expired");
  });
}

test("search all portal applications if course playback isn't in favorites", async t => {
  const { login, clicks } = campusFixture(t, { favorites: false });
  await login.attempt.task;
  assert.equal(login.phase, "ready");
  assert.deepEqual(clicks, [[portal, "全部"], [portal, "课程点播"], [platform + "/home", "直播"]]);
});

test("a school page can provide the directory when direct course requests are unavailable", async t => {
  const { login, pages } = campusFixture(t, { inPage: true });
  await login.attempt.task;
  assert.equal(login.phase, "ready");
  assert.equal(pages.at(-1).url(), "http://127.0.0.1:4174/");
  assert.equal(pages.at(-1).foreground, true);
  assert.equal((await login.courses(live, { ...query, name: "电工" })).data.list.length, 1);
  assert.equal((await login.courses(live, { ...query, name: "其他" })).data.list.length, 0);
  await assert.rejects(login.courses(detail, { id: "missing" }));
  assert.equal((await login.courses(detail, { id: "lesson" })).data.id, "lesson");
  await pages[0].close();
  assert.equal(login.phase, "expired");
});

test("do not leave the user at the native live page or report a false login", async t => {
  const { login, pages } = campusFixture(t, { native: true });
  await login.attempt.task;
  assert.equal(login.phase, "native");
  assert.equal(login.ready, false);
  assert.equal(login.busy, false);
  assert.equal(login.attempt, null);
});

test("closing CAS ends polling, and cancel ignores delayed browser launch", async t => {
  const { login } = campusFixture(t, { close: true });
  await login.attempt.task;
  assert.equal(login.phase, "closed");
  let finish;
  login.launch = () => new Promise(r => { finish = r; });
  login.start();
  const task = login.attempt.task;
  await Promise.resolve();
  login.stop();
  let cleaned = false;
  finish({ close: async () => { cleaned = true; } });
  await task;
  assert.ok(cleaned);
  assert.equal(login.phase, "idle");
});

function loginUI() {
  return Object.fromEntries(["authMessage", "casLoginButton", "vpnLive", "vpnReplay", "drawerCasLogin",
    "rememberRow", "rememberNote", "rememberLogin", "forgetLogin",
    "authMode", "authHelp", "authFocus", "authDirect", "importLoginButton", "loginUrlInput", "manualLogin"]
    .map(id => [id, Object.assign(new EventTarget(), { dataset: {} })]));
}

test("UI resumes a pending login, enters once on success, and logs out", async t => {
  const ui = loginUI();
  const events = [];
  const flow = new LoginFlow({ ui, enter: user => events.push(user.realName), leave: () => events.push("gate") });
  const replies = [{ phase: "cas", busy: true }, { authenticated: true, user: { realName: "HFUT" } }, { success: true }];
  t.mock.method(globalThis, "fetch", async () => Response.json(replies.shift()));
  await flow.run();
  assert.equal(flow.waiting, true);
  assert.equal(ui.casLoginButton.textContent, "取消登录");
  await flow.run();
  assert.equal(flow.waiting, false);
  await flow.run("logout");
  assert.deepEqual(events, ["gate", "HFUT", "gate"]);
});

function vpnFixture(t, mode, { manual = false, timeout = 5000 } = {}) {
  const base = "https://webvpn.hfut.edu.cn";
  const browser = new EventEmitter();
  const clicks = [], opened = [], inspected = [];
  let url, waits = 0;
  const labels = {
    "/resources": mode === "live" ? ["录播平台"] : ["综合信息门户"],
    "/portal": ["课程点播"],
    "/courses": ["教务课", "直播"],
    "/directory": ["正在直播", "未开始", "回放"],
  };
  const page = {
    url: () => url, frames: () => [page], isClosed: () => false,
    goto: async address => { url = address; opened.push(address); },
    bringToFront: async () => { page.front = true; },
    getByText(label) {
      inspected.push(url);
      const visible = labels[new URL(url).pathname] || [];
      const match = visible.find(text => typeof label === "string" ? label === text : label.test(text));
      return {
        filter() { return this; }, first() { return this; },
        isVisible: async () => Boolean(match),
        click: async () => {
          clicks.push(match);
          const next = { "综合信息门户": "/portal", "录播平台": "/courses", "课程点播": "/courses", "直播": "/directory" }[match];
          if (next) url = base + next;
        },
      };
    },
  };
  browser.close = async () => { browser.closed = true; };
  browser.newContext = async () => ({ newPage: async () => page, pages: () => [page] });
  const login = new CampusLogin({
    launch: async () => browser, timeout,
    entry: async () => assert.fail("unexpected on-campus entry"),
    pause: async () => {
      if (++waits > 10) throw new Error("navigation did not finish");
      if (manual) return new Promise(resolve => setTimeout(resolve, 20));
      if (waits === 1) url = cas;
      if (waits === 2) url = "https://example.org/resources";
      if (waits === 3) url = base + "/resources";
    },
  });
  t.after(() => login.stop());
  login.start(mode);
  return { login, clicks, inspected, opened, browser, page, base };
}

for (const mode of ["live", "replay"]) {
  test("WebVPN opens only the official " + mode + " tab and keeps playback in the school window", async t => {
    const { login, clicks, inspected, opened, browser, page, base } = vpnFixture(t, mode);
    await login.attempt.task;
    assert.deepEqual(opened, [base + "/login"]);
    assert.ok(inspected.every(u => u.startsWith(base + "/") && u !== base + "/login"));
    assert.deepEqual(clicks, mode === "live" ? ["录播平台", "直播", "正在直播"] : ["综合信息门户", "课程点播", "直播", "回放"]);
    assert.equal(login.phase, mode === "live" ? "vpnLive" : "vpnReplay");
    assert.ok(page.front);
    assert.equal(login.ready, false);
    await assert.rejects(login.courses(live, query));
    browser.emit("disconnected");
    assert.equal(login.busy, false);
    assert.equal(login.phase, "closed");
  });
}

test("WebVPN stops navigation on timeout without closing a manual viewing session", async t => {
  const { login, browser, clicks } = vpnFixture(t, "live", { manual: true, timeout: 5 });
  await login.attempt.task;
  assert.equal(login.phase, "vpnManual");
  assert.deepEqual(clicks, []);
  assert.ok(!browser.closed);
  login.stop();
  assert.ok(browser.closed);
});

test("WebVPN refresh and cancel stay outside the local directory", async t => {
  const ui = loginUI();
  const requests = [];
  const flow = new LoginFlow({ ui, enter: () => assert.fail(), leave: () => {} });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push([url, options.method, options.body]);
    return Response.json(url.endsWith("cancel") ? { phase: "idle" } : { phase: "vpnReplay", mode: "replay", busy: true });
  });
  await flow.run("webvpn-replay");
  await flow.run();
  assert.equal(ui.casLoginButton.textContent, "关闭 WebVPN 窗口");
  assert.equal(ui.authMode.value, "auto");
  assert.equal(ui.authFocus.hidden, false);
  assert.equal(ui.authDirect.href, "https://webvpn.hfut.edu.cn/login");
  assert.ok(ui.vpnLive.disabled && ui.loginUrlInput.disabled);
  await flow.run("cancel");
  assert.equal(ui.vpnLive.disabled, false);
  assert.equal(ui.authFocus.hidden, true);
  assert.deepEqual(requests, [
    ["/api/auth/webvpn-replay", "POST", undefined],
    ["/api/auth/status", undefined, undefined],
    ["/api/auth/cancel", "POST", undefined],
  ]);
});

test("all three buttons open in the browser synchronously, with an isolated opener and visible fallback", t => {
  const ui = loginUI();
  ui.authMode.value = "browser";
  const opened = [];
  const original = globalThis.open;
  t.after(() => { if (original) globalThis.open = original; else delete globalThis.open; });
  new LoginFlow({ ui });
  for (const [button, url] of [[ui.casLoginButton, "https://one.hfut.edu.cn/"], [ui.vpnLive, "https://webvpn.hfut.edu.cn/login"],
    [ui.vpnReplay, "https://webvpn.hfut.edu.cn/login"]]) {
    globalThis.open = (initial, target) => {
      const popup = { opener: {}, location: { replace(dest) {
        opened.push([initial, target, popup.opener, dest]);
      } } };
      return popup;
    };
    button.dispatchEvent(new Event("click"));
    assert.deepEqual(opened.pop(), ["about:blank", "_blank", null, url]);
    assert.equal(ui.authDirect.href, url);
    assert.equal(ui.authDirect.hidden, false);
    globalThis.open = () => null;
    button.dispatchEvent(new Event("click"));
    assert.match(ui.authMessage.textContent, /新标签页/);
    assert.equal(ui.authDirect.href, url);
    assert.equal(ui.authDirect.hidden, false);
  }
});

test("focus brings back the current managed page without another login", async t => {
  const { login } = vpnFixture(t, "live");
  const job = login.attempt;
  await job.task;
  const current = job.context.pages()[0];
  current.front = false;
  await login.focus();
  assert.equal(current.front, true);
  assert.equal(login.attempt, job);
  login.stop();
  await login.focus();
});

function isolatedProfiles(t) {
  const dir = mkdtempSync(join(tmpdir(), "hfut-profile-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new LoginProfiles(dir);
}

test("interactive sign-in returns to localhost, next launch restores silently, logout forgets the dedicated profile", async t => {
  const profiles = isolatedProfiles(t);
  const initial = campusFixture(t, { profiles, remember: true });
  assert.equal(profiles.current, null);
  await initial.login.attempt.task;
  const folder = profiles.path(profiles.current);
  assert.equal(initial.pages.length, 1);
  assert.ok(initial.login.playerOpen);
  assert.equal(initial.pages.at(-1).url(), "http://127.0.0.1:4174/");
  assert.deepEqual(initial.browser.options, { profile: folder, silent: false });
  await initial.login.stop();
  const resumed = campusFixture(t, { profiles: new LoginProfiles(profiles.root), silent: true });
  await resumed.login.attempt.task;
  assert.deepEqual(resumed.browser.options, { profile: folder, silent: true });
  assert.ok(resumed.login.ready);
  assert.equal(resumed.login.playerOpen, false);
  assert.equal(resumed.pages.some(p => p.foreground), false);
  assert.equal(await resumed.login.courses(live, query), listing);
  await resumed.login.forget();
  assert.equal(profiles.current, null);
  assert.equal(existsSync(folder), false);
});

test("the portal tab returns to the player while the directory remains available in the background", async t => {
  const { login, pages } = campusFixture(t, { inPage: true, popup: true });
  await login.attempt.task;
  assert.equal(pages.length, 2);
  assert.equal(pages[0].url(), "http://127.0.0.1:4174/");
  assert.equal(pages[1].isClosed(), false);
  assert.equal((await login.courses(live, query)).data.list.length, 1);
  pages[0].foreground = false;
  await login.focus();
  assert.equal(pages[0].foreground, true);
  await pages[0].close();
  assert.equal(login.playerOpen, false);
});

test("cancelled sign-in does not enable auto-login and missing profiles do not launch a browser", async t => {
  const profiles = isolatedProfiles(t);
  const { login } = campusFixture(t, { profiles, remember: true, close: true });
  const folder = profiles.path(login.attempt.profile);
  await login.attempt.task;
  await login.closing;
  assert.equal(existsSync(folder), false);
  assert.equal(profiles.current, null);
  login.start("campus", { silent: true });
  assert.equal(login.phase, "expired");
  assert.equal(login.attempt, null);
});

test("startup asks for a single background restore, no user input or credentials are sent", async t => {
  const ui = loginUI();
  const requests = [], entries = [];
  const replies = [{ phase: "idle", remembered: true }, { busy: true, mode: "campus", restoring: true },
    { authenticated: true, user: { realName: "HFUT" } }, { success: true }];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push([url, init.body]);
    return Response.json(replies.shift());
  });
  const flow = new LoginFlow({ ui, enter: user => entries.push(user.realName), leave() {} });
  await flow.run();
  assert.match(ui.authMessage.textContent, /后台恢复/);
  assert.equal(ui.authFocus.hidden, true);
  await flow.run();
  assert.deepEqual(entries, ["HFUT"]);
  await flow.run("logout");
  assert.equal(ui.rememberLogin.checked, false);
  assert.deepEqual(requests, ["status", "resume", "status", "logout"].map(k => ["/api/auth/" + k, undefined]));
});
