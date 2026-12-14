"""Prepare only missing playback dependencies, then start the loopback server."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import urllib.request
import venv
import webbrowser
import time

ROOT = Path(__file__).resolve().parent
ENV = ROOT / ".venv"
BIN = ENV / ("Scripts" if os.name == "nt" else "bin")
PYTHON = BIN / ("python.exe" if os.name == "nt" else "python")


def available(python):
    return subprocess.run(
        [python, "-c", "import sherpa_onnx, numpy, pypinyin; assert sherpa_onnx.__version__ == '1.12.39'"],
        stderr=subprocess.DEVNULL,
    ).returncode == 0


def prepare_login(node):
    """Use the installed Edge/Chrome. No second browser download is needed."""
    manifest = ROOT / "node_modules" / "playwright-core" / "package.json"
    required = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["dependencies"]["playwright-core"]
    if manifest.is_file() and json.loads(manifest.read_text(encoding="utf-8"))["version"] == required:
        return
    env = os.environ.copy()
    env["PATH"] = str(Path(node).parent) + os.pathsep + env.get("PATH", "")
    npm = shutil.which("npm", path=env["PATH"])
    if npm:
        try:
            subprocess.run([npm, "install", "--ignore-scripts", "--no-audit", "--no-fund",
                            "--cache", str(ROOT / "runtime" / "npm-cache")],
                           cwd=ROOT, env=env, timeout=100, check=True)
            return
        except (OSError, subprocess.SubprocessError):
            pass
    print("Automatic login unavailable. Install npm and run npm ci. Manual login is available.")


def prepare():
    node = shutil.which("node")
    if node and int(subprocess.check_output([node, "-p", "process.versions.node.split('.')[0]"])) < 20:
        node = None
    ffmpeg = os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg")
    python = os.environ.get("HFUT_PYTHON") or (PYTHON if PYTHON.exists() else sys.executable)
    if not (node and ffmpeg and available(python)):
        if not PYTHON.exists():
            venv.create(ENV, with_pip=True)
        python = PYTHON
        packages = []
        if not available(python):
            packages.extend(["-r", str(ROOT / "requirements.txt")])
        if not node:
            node = shutil.which("node", path=str(BIN))
            if not node:
                packages.append("nodejs-wheel==24.15.0")
        if not ffmpeg:
            try:
                ffmpeg = bundled_ffmpeg(python)
            except subprocess.CalledProcessError:
                packages.append("imageio-ffmpeg==0.6.0")
        if packages:
            subprocess.run([python, "-m", "pip", "install", "--only-binary=:all:",
                            "--timeout", "120", *packages], check=True)
        node = node or shutil.which("node", path=str(BIN))
        ffmpeg = ffmpeg or bundled_ffmpeg(python)
    prepare_login(node)
    os.environ["HFUT_PYTHON"] = str(python)
    os.environ["FFMPEG_PATH"] = ffmpeg
    subprocess.run([python, ROOT / "tools" / "transcribe.py", "--prepare"], check=True)
    return node


def bundled_ffmpeg(python):
    return subprocess.check_output(
        [python, "-c", "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())"],
        text=True, stderr=subprocess.DEVNULL,
    ).strip()


def running(url):
    try:
        with urllib.request.urlopen(url, timeout=1) as page:
            return "本地低延迟播放器".encode() in page.read(2048)
    except OSError:
        return False


def login_status(url, action="status"):
    request = urllib.request.Request(url + "api/auth/" + action)
    if action != "status":
        request.method = "POST"
        request.add_header("Origin", url.rstrip("/"))
    with urllib.request.urlopen(request, timeout=6) as reply:
        return json.load(reply)


def launch_player(url, manual=False):
    """Start one sign-in attempt per desktop launch. Keep the browser URL manual."""
    if manual:
        webbrowser.open(url)
        return
    try:
        state = login_status(url)
        if state.get("busy") or state.get("playerOpen") or state.get("openingPlayer"):
            login_status(url, "focus")
            return
        if state.get("authenticated") or "playerOpen" not in state:
            webbrowser.open(url)
            return
        if state.get("remembered"):
            print("Restoring university sign-in...", flush=True)
            state = login_status(url, "resume")
            deadline = time.monotonic() + 45
            while state.get("restoring") and time.monotonic() < deadline:
                time.sleep(0.5)
                state = login_status(url)
            if state.get("authenticated") or state.get("busy") or state.get("phase") != "expired":
                webbrowser.open(url)
                return
        print("Sign in on the HFUT page. The player will open automatically.", flush=True)
        state = login_status(url, "remember")
        deadline = time.monotonic() + 320
        while (state.get("busy") or state.get("openingPlayer")) and time.monotonic() < deadline:
            if state.get("phase") in ("portalHelp", "platformHelp"):
                break
            time.sleep(0.6)
            state = login_status(url)
        # Explicit cancellation came from a local player that is already open.
        if state.get("playerOpen") or state.get("phase") == "idle":
            return
    except (OSError, ValueError):
        pass
    webbrowser.open(url)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=4174)
    parser.add_argument("--prepare", action="store_true", help="Only install and cache dependencies")
    parser.add_argument("--manual", action="store_true", help="Show login options instead of starting campus login")
    args = parser.parse_args()
    url = f"http://127.0.0.1:{args.port}/"
    if not args.prepare and running(url):
        launch_player(url, args.manual)
        return
    node = prepare()
    if args.prepare:
        return
    with subprocess.Popen([node, "server.mjs", "--port", str(args.port)], cwd=ROOT) as process:
        try:
            for _ in range(50):
                if process.poll() is not None:
                    raise SystemExit(process.returncode)
                if running(url):
                    launch_player(url, args.manual)
                    break
                time.sleep(0.1)
            raise SystemExit(process.wait())
        except KeyboardInterrupt:
            process.terminate()


if __name__ == "__main__":
    main()
