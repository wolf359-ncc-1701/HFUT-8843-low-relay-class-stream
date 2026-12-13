"""Local SenseVoice worker. Input is mono 16 kHz PCM, output times are window-relative."""

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import urllib.request

REPOSITORY = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"
REVISION = "2365baeacb507f821a0c8120fcee3d484dba7a07"
FILES = {
    "model.int8.onnx": "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51",
    "tokens.txt": "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc",
}


def model_dir():
    if os.getenv("HFUT_ASR_MODEL"):
        return Path(os.environ["HFUT_ASR_MODEL"])
    hub = Path(os.environ.get("HF_HOME", Path.home() / ".cache" / "huggingface")) / "hub"
    snapshot = hub / ("models--" + REPOSITORY.replace("/", "--")) / "snapshots" / REVISION
    if all((snapshot / name).is_file() for name in FILES):
        return snapshot
    return Path.home() / ".cache" / "hfut-player" / REVISION


def checksum(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def prepare():
    directory = model_dir()
    directory.mkdir(parents=True, exist_ok=True)
    for name, expected in FILES.items():
        target = directory / name
        if target.exists() and checksum(target) == expected:
            continue
        if os.getenv("HFUT_ASR_MODEL"):
            raise ValueError(f"Missing or incompatible model file: {target}")
        print(f"Downloading {name} ...", flush=True)
        url = f"https://huggingface.co/{REPOSITORY}/resolve/{REVISION}/{name}"
        with tempfile.TemporaryDirectory(dir=directory) as temp:
            partial = Path(temp) / name
            with urllib.request.urlopen(url, timeout=120) as response, partial.open("wb") as dest:
                shutil.copyfileobj(response, dest)
            if checksum(partial) != expected:
                raise ValueError(f"Model checksum mismatch: {name}")
            os.replace(partial, target)


def correct_terms(text, hints):
    """Prefer longer, high-weight near-identical homophones in the selected field."""
    from pypinyin import lazy_pinyin

    if not hints:
        return text
    candidates = []
    for hint in hints:
        term = hint["term"]
        if term.isascii():
            if " " in term:
                pattern = r"\b" + term.replace(" ", "") + r"\b"
                text = re.sub(pattern, term, text, flags=re.I)
            continue
        if len(term) >= 3 and hint["score"] >= 0.9 and re.fullmatch(r"[\u4e00-\u9fff]+", term):
            candidates.append((term, lazy_pinyin(term), hint["score"]))
    candidates.sort(key=lambda item: (len(item[0]), item[2]), reverse=True)

    def correct_run(match):
        run = match.group()
        sounds = lazy_pinyin(run)
        result = []
        pos = 0
        while pos < len(run):
            for term, pronunciation, _ in candidates:
                end = pos + len(term)
                if sounds[pos:end] != pronunciation:
                    continue
                if sum(a != b for a, b in zip(run[pos:end], term)) > 1:
                    continue
                result.append(term)
                pos = end
                break
            else:
                result.append(run[pos])
                pos += 1
        return "".join(result)

    return re.sub(r"[\u4e00-\u9fff]{3,}", correct_run, text) if candidates else text


def split_cues(result, duration, terms):
    tokens = result.tokens
    times = result.timestamps
    if not tokens or not times or len(tokens) != len(times):
        text = correct_terms(result.text.strip(), terms)
        return [dict(start=0, end=duration, text=text)] if any(c.isalnum() for c in text) else []
    cues = []
    phrase = ""
    for i, token in enumerate(tokens):
        if not phrase:
            start = times[i]
        phrase += token.replace("▁", " ")
        last = i + 1 == len(tokens)
        next_time = duration if last else times[i + 1]
        pause = next_time - times[i]
        boundary = (last or pause > 0.65 or phrase.endswith(("。", "！", "？", "!", "?"))
                    or len(phrase) >= 26 or times[i] - start >= 5
                    or (len(phrase) >= 12 and phrase.endswith(("，", ","))))
        if boundary:
            text = phrase.strip()
            end = min(duration, next_time, times[i] + 0.75)
            if end > start and any(c.isalnum() for c in text):
                cues.append(dict(start=round(start, 3), end=round(end, 3), text=correct_terms(text, terms)))
            phrase = ""
    return cues


def serve():
    import numpy as np
    import sherpa_onnx

    directory = model_dir()
    model = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(directory / "model.int8.onnx"), tokens=str(directory / "tokens.txt"),
        num_threads=min(4, os.cpu_count() or 2), language="auto", use_itn=True,
    )
    for line in sys.stdin.buffer:
        try:
            request = json.loads(line)
            pcm = base64.b64decode(request["audio"])
            samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
            stream = model.create_stream()
            stream.accept_waveform(16000, samples)
            model.decode_stream(stream)
            cues = split_cues(stream.result, min(12, len(samples) / 16000), request["terms"])
            result = {"cues": cues}
        except Exception:
            result = {"error": "语音识别失败"}
        print(json.dumps(result, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    if "--prepare" in sys.argv:
        prepare()
    else:
        serve()
