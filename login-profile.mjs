import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";

// Only the browser manages its own site data. The player stores an opaque
// directory name and never reads browser files, passwords or cookies.
export class LoginProfiles {
  constructor(root = join(process.env.LOCALAPPDATA || homedir(), "HFUTClassPlayer", "login")) {
    if (!isAbsolute(root)) throw new Error("需要本机用户目录");
    this.root = root;
    this.pointer = join(root, "remembered");
  }

  get current() {
    try {
      const name = readFileSync(this.pointer, "utf8");
      return this.valid(name) ? name : null;
    } catch { return null; }
  }

  valid(name) {
    if (typeof name !== "string" || !/^player-[a-f0-9-]{36}$/.test(name)) return false;
    const folder = join(this.root, name);
    return existsSync(folder) && lstatSync(folder).isDirectory() && !lstatSync(this.root).isSymbolicLink();
  }

  create() {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (lstatSync(this.root).isSymbolicLink()) throw new Error("专用目录不可用");
    const name = "player-" + randomUUID();
    mkdirSync(join(this.root, name), { mode: 0o700 });
    return name;
  }

  path(name) {
    if (!this.valid(name)) throw new Error("专用目录不可用");
    return join(this.root, name);
  }

  remember(name) {
    this.path(name);
    const previous = this.current;
    if (previous === name) return;
    this.unlink();
    writeFileSync(this.pointer, name, { flag: "wx", mode: 0o600 });
    if (previous) this.discard(previous).catch(() => {});
  }

  unlink() {
    rmSync(this.pointer, { force: true });
  }

  async discard(name) {
    if (!this.valid(name) || this.current === name) return;
    await rm(this.path(name), { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
}
