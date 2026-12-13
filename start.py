"""Prepare only missing playback dependencies, then start the loopback server."""

import argparse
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=4174)
    parser.add_argument("--prepare", action="store_true", help="Only install and cache dependencies")
    args = parser.parse_args()
    url = f"http://127.0.0.1:{args.port}/"
    if not args.prepare and running(url):
        webbrowser.open(url)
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
                    webbrowser.open(url)
                    break
                time.sleep(0.1)
            raise SystemExit(process.wait())
        except KeyboardInterrupt:
            process.terminate()


if __name__ == "__main__":
    main()
