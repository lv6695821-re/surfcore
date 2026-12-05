"""Transcribe WeChat audio using an explicitly provisioned local model."""

import json
import os
import sys


def transcribe(file):
    model_path = os.environ.get("SURFCORE_WECHAT_ASR_MODEL", "")
    if not os.path.isdir(model_path):
        return {"ok": False, "code": "wechat_asr_model_missing"}
    from faster_whisper import WhisperModel

    model = WhisperModel(model_path, device="cpu", compute_type="int8", local_files_only=True)
    segments, _ = model.transcribe(file, language="zh", vad_filter=True)
    return {"ok": True, "text": "".join(segment.text for segment in segments).strip()}


if __name__ == "__main__":
    try:
        print(json.dumps(transcribe(sys.argv[1]), ensure_ascii=False))
    except (ImportError, OSError, RuntimeError, ValueError):
        print(json.dumps({"ok": False, "code": "wechat_asr_failed"}))
