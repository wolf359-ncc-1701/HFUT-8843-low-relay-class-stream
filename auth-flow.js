(function (root) {
  "use strict";
  const destination = mode => mode === "campus" ? "https://one.hfut.edu.cn/" : "https://webvpn.hfut.edu.cn/login";
  const instructions = {
    campus: "登录后，请在门户的“业务系统”中选择“课程点播”。",
    live: "登录 WebVPN 后，请在录播平台选择“直播”。",
    replay: "登录 WebVPN 后，请在录播平台选择“直播”中的“回放”。",
  };
  const labels = {
    opening: "正在打开学校认证窗口…",
    restoring: "正在后台恢复学校登录并加载本地课程列表…",
    resumeFailed: "自动登录未完成。请检查校园网或点击上方按钮重新认证。",
    cas: "请在学校窗口完成登录和必要的身份验证。播放器不会读取你的密码。",
    vpnLogin: "请在 WebVPN 窗口完成学校认证。如果未自动跳转，请在资源列表中打开“课程点播”或“录播平台”。",
    vpnPortal: "已选择综合信息门户，正在查找课程点播…",
    vpnAll: "正在全部业务系统中查找课程点播…",
    vpnCourse: "已选择录播平台，请在学校窗口完成必要验证或选择“直播”。",
    vpnDirectory: "已选择直播入口。若未自动进入，请在学校窗口选择直播或回放。",
    vpnLive: "已选择直播栏目，请在 WebVPN 窗口选课观看。关闭窗口将结束本次校外访问。",
    vpnReplay: "已选择回放栏目，请在 WebVPN 窗口选课观看。关闭窗口将结束本次校外访问。",
    vpnManual: "自动导航已停止。可以继续在学校窗口操作，观看结束后再关闭窗口。",
    portal: "正在打开门户中的“课程点播”…",
    portalHelp: "请在学校门户的“业务系统”中选择“全部”，点一下“课程点播”，播放器会继续。",
    platform: "正在进入教学平台…",
    platformHelp: "请检查课程点播窗口是否已登录，或点击页面顶部的“直播”。",
    checking: "正在加载直播列表…",
    native: "已进入学校平台，但未能加载本地列表。请重试，或展开“手动导入校内课程列表”。",
    unavailable: "无法打开认证窗口。请检查校园网和 Edge 或 Chrome，也可以使用下方官方门户入口。",
    closed: "学校窗口已关闭，可重新登录。",
    timeout: "登录等待超时，请重新登录。",
    failed: "学校页面暂时无法打开，请重试或使用下方官方门户入口。",
    expired: "登录已失效，请重新认证。",
  };

  class LoginFlow {
    constructor({ ui, enter, leave }) {
      this.ui = ui;
      this.enter = enter;
      this.leave = leave;
      this.serial = 0;
      this.resumeChecked = false;
      ui.forgetLogin.addEventListener("click", () => this.run("logout"));
      ui.casLoginButton.addEventListener("click", () => this.waiting ? this.run("cancel") : this.open("campus"));
      ui.vpnLive.addEventListener("click", () => this.open("live"));
      ui.vpnReplay.addEventListener("click", () => this.open("replay"));
      ui.authMode.addEventListener("change", () => this.show("idle"));
      ui.authFocus.addEventListener("click", () => this.run("focus"));
      ui.drawerCasLogin.addEventListener("click", () => this.run("logout"));
      ui.manualLogin.addEventListener("submit", event => {
        event.preventDefault();
        if (!this.waiting) this.run("import", ui.loginUrlInput.value.trim());
      });
    }

    open(mode) {
      if (this.waiting) return;
      const ui = this.ui;
      if (ui.authMode.value !== "browser" && mode === "campus") {
        return this.run(ui.rememberLogin.checked ? "remember" : "start");
      }
      // Use the click's user activation before any fetch. Detach the opener before navigation.
      this.serial++;
      clearTimeout(this.timer);
      this.show("idle");
      const url = destination(mode);
      ui.authDirect.href = url;
      ui.authDirect.hidden = false;
      let popup;
      try {
        popup = root.open("about:blank", "_blank", "popup=yes,width=1080,height=800,resizable=yes,scrollbars=yes");
        if (!popup || popup.closed) throw new Error("blocked");
        popup.opener = null;
        popup.location.replace(url);
      } catch {
        popup?.close();
        ui.authMessage.textContent = "未能弹出窗口，请点下方链接在新标签页打开。" + instructions[mode];
        ui.authMessage.dataset.error = "true";
        return;
      }
      ui.authMessage.textContent = instructions[mode];
    }

    show(phase, waiting = false, error = "", mode = "campus") {
      const ui = this.ui;
      this.waiting = waiting;
      if (waiting) ui.authMode.value = "auto";
      ui.authMode.disabled = waiting;
      ui.rememberRow.hidden = ui.rememberNote.hidden = ui.authMode.value === "browser";
      ui.rememberLogin.disabled = ui.forgetLogin.disabled = waiting;
      ui.authHelp.textContent = ui.authMode.value !== "browser"
        ? "连接校园网，在弹出的学校窗口完成认证。课程列表加载后，在本地播放器选课和播放。"
        : "此选项只打开门户，无法自动登录本地播放器。";
      ui.authFocus.hidden = !waiting || phase === "opening" || phase === "restoring";
      ui.authDirect.hidden = waiting || (!error && (!phase || phase === "idle"));
      ui.authDirect.href = destination(mode);
      ui.casLoginButton.textContent = waiting
        ? (mode === "campus" ? "取消登录" : "关闭 WebVPN 窗口")
        : (ui.authMode.value === "browser" ? "打开学校门户" : "使用 HFUT 统一身份认证");
      ui.vpnLive.disabled = ui.vpnReplay.disabled = waiting;
      ui.authMessage.textContent = error || labels[phase] || "";
      ui.authMessage.dataset.error = String(Boolean(error || (phase && phase !== "idle" && !waiting)));
      ui.importLoginButton.disabled = waiting;
      ui.loginUrlInput.disabled = waiting;
    }

    expire() {
      clearTimeout(this.timer);
      this.serial++;
      this.leave();
      this.show("expired");
    }

    async run(action = "status", value) {
      const serial = ++this.serial;
      clearTimeout(this.timer);
      const ui = this.ui;
      const button = ui.casLoginButton;
      button.disabled = ui.drawerCasLogin.disabled = ui.importLoginButton.disabled = true;
      ui.vpnLive.disabled = ui.vpnReplay.disabled = true;
      if (action === "start" || action === "remember" || action.startsWith("webvpn-")) {
        this.requestedMode = action.split("-")[1] || "campus";
        this.show("opening", true, "", this.requestedMode);
      }
      if (action === "resume") this.show("restoring", true);
      try {
        const options = { cache: "no-store", signal: AbortSignal.timeout(18000) };
        if (action !== "status") options.method = "POST";
        if (action === "import") {
          options.headers = { "Content-Type": "application/json" };
          options.body = JSON.stringify({ value });
          ui.loginUrlInput.value = "";
        }
        const response = await fetch("/api/auth/" + action, options);
        const result = await response.json();
        if (serial !== this.serial) return;
        if (!response.ok || result.success === false) {
          this.show("", false, result.msg || "操作失败，请重试", this.requestedMode);
          return;
        }
        ui.forgetLogin.hidden = !result.remembered;
        if (action === "logout") ui.rememberLogin.checked = false;
        if (!this.resumeChecked) {
          this.resumeChecked = true;
          if (action === "status" && result.remembered && !result.busy && !result.authenticated && result.phase === "idle") {
            return this.run("resume");
          }
        }
        if (action === "logout" || result.authenticated || (action === "import" && result.user)) {
          try { root.localStorage?.removeItem("lcars-platform-token"); } catch { /* Storage is optional. */ }
        }
        if (result.authenticated || (action === "import" && result.user)) {
          this.show("idle");
          ui.loginUrlInput.value = "";
          this.enter(result.user);
          return;
        }
        this.leave();
        if (result.busy) this.requestedMode = result.mode;
        this.show(result.restoring ? "restoring" : result.phase, result.busy, "", result.busy ? result.mode : this.requestedMode);
        const watching = ["vpnLive", "vpnReplay", "vpnManual"].includes(result.phase);
        if (result.busy) this.timer = setTimeout(() => this.run(), watching ? 5000 : 950);
      } catch {
        if (serial === this.serial) this.show("", false, "无法连接播放器，请检查本地服务后重试。", this.requestedMode);
      } finally {
        if (serial === this.serial) {
          button.disabled = ui.drawerCasLogin.disabled = false;
          ui.importLoginButton.disabled = this.waiting;
        }
      }
    }
  }

  root.LoginFlow = LoginFlow;
})(globalThis);
