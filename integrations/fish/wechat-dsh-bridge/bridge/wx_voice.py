# -*- coding: utf-8 -*-
"""wx_voice.py —— 微信「原生语音条」发送（虚拟声卡 + 按住说话 UI）。

微信 4.x 没有可编程的发语音接口，但 UI 里有「发语音(按住右 Alt)」按钮和录音浮层
（取消 / 发送语音）。录音走 Windows 默认录音设备；本机默认录音指向 VB-Audio
Virtual Cable 的 CABLE Output，于是把 TTS 音频播进 CABLE Input 就等于「对着麦克风
说话」，再点「发送语音」即可得到真正的绿色语音条。

对外只有一个函数：

    send_native_voice(text=None, wav=None, chat=None) -> dict
      {"ok": True, "duration_ms":..., "played_sec":..., "fg_kept": True, ...}

失败一律返回 ok=False + reason，不抛给调用方（调用方自己决定回退成文字/文件）。
"""

from __future__ import annotations

import csv
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import wave

BASE = os.path.dirname(os.path.abspath(__file__))
if BASE not in sys.path:
    sys.path.insert(0, BASE)

import numpy as np  # noqa: E402

import wx_bg  # noqa: E402

try:
    from ctypes import wintypes
    import ctypes
    _user32 = ctypes.windll.user32
    try:
        _user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except Exception:
        pass
except Exception:  # pragma: no cover
    wintypes = None
    _user32 = None

WM_MOUSEMOVE, WM_LBUTTONDOWN, WM_LBUTTONUP = 0x0200, 0x0201, 0x0202
START_BTN = "发语音"
SEND_BTN = "发送语音"
CANCEL_BTN = "取消"
BUNDLED = os.environ.get("DSH_SURFCORE_BUNDLED_WECHAT") == "1"
SVV = os.environ.get("SURFCORE_WECHAT_AUDIO_TOOL") or ""
CABLE_MIC = "CABLE Output"
TMP_DIR = os.environ.get("SURFCORE_WECHAT_VOICE_TMP") or os.path.join(tempfile.gettempdir(), "wechat-voice")
TTS_PY = sys.executable
TTS_SCRIPT = os.environ.get("SURFCORE_WECHAT_LEGACY_TTS", "")


def _log(**fields):
    fields.setdefault("ts", time.strftime("%Y-%m-%dT%H:%M:%S"))
    try:
        os.makedirs(TMP_DIR, exist_ok=True)
        with open(os.path.join(TMP_DIR, "native.log"), "a", encoding="utf-8") as f:
            f.write(json.dumps(fields, ensure_ascii=False) + "\n")
    except Exception:
        pass


# ------------------------------------------------------------------ UIA 定位
def _find_named(hwnd, prefix, prefer_button=True):
    """按名字前缀找控件，返回屏幕矩形（优先 XButton）。"""
    automation, UIA = wx_bg._automation()
    if automation is None:
        return None
    root = automation.ElementFromHandle(hwnd)
    found = root.FindAll(UIA.TreeScope_Descendants,
                         automation.CreateTrueCondition())
    fallback = None
    for i in range(int(found.Length)):
        e = found.GetElement(i)
        try:
            name = e.CurrentName or ""
            cls = e.CurrentClassName or ""
            rect = e.CurrentBoundingRectangle
        except Exception:
            continue
        if not name.startswith(prefix):
            continue
        is_btn = "XButton" in cls or "XMouseEventView" in cls
        if is_btn and prefer_button:
            return rect
        if fallback is None:
            fallback = rect
    return fallback


def _click_rect(hwnd, rect):
    """在 WS_EX_NOACTIVATE 保护下点一个屏幕矩形（不抢前台）。"""
    if rect is None:
        return None
    cx = int((rect.left + rect.right) / 2)
    cy = int((rect.top + rect.bottom) / 2)
    point = wintypes.POINT(cx, cy)
    _user32.ScreenToClient(hwnd, ctypes.byref(point))
    lp = ((point.y & 0xFFFF) << 16) | (point.x & 0xFFFF)
    old = wx_bg._enter_no_activate(hwnd)
    try:
        wx_bg._post(hwnd, WM_MOUSEMOVE, 0, lp)
        time.sleep(0.08)
        wx_bg._post(hwnd, WM_LBUTTONDOWN, 1, lp)
        time.sleep(0.06)
        wx_bg._post(hwnd, WM_LBUTTONUP, 0, lp)
    finally:
        wx_bg._exit_no_activate(hwnd, old)
    return [cx, cy, point.x, point.y]


# ------------------------------------------------------------------ 默认录音设备
def _capture_devices():
    tmp = os.path.join(TMP_DIR, "capture.csv")
    os.makedirs(TMP_DIR, exist_ok=True)
    try:
        subprocess.run([SVV, "/scomma", tmp, "/Columns", "Name,Direction,Device Name,Default",
                        "/Filter", "Direction eq Capture"],
                       capture_output=True, timeout=60)
        with open(tmp, "r", encoding="utf-8-sig", newline="") as f:
            return list(csv.DictReader(f))
    except Exception:
        return []


def default_mic():
    for row in _capture_devices():
        if (row.get("Default") or "").strip() == "Capture":
            return (row.get("Name") or "").strip()
    return ""


def set_default_mic(name):
    try:
        r = subprocess.run([SVV, "/SetDefault", name, "all"],
                           capture_output=True, timeout=60)
        return r.returncode == 0
    except Exception:
        return False


# ------------------------------------------------------------------ 音频播放
def _wav_to_mono(wav_path):
    with wave.open(wav_path, "rb") as w:
        sr, ch = w.getframerate(), w.getnchannels()
        data = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
    x = data.astype(np.float32) / 32768.0
    if ch == 2:
        x = x.reshape(-1, 2).mean(axis=1)
    return x, sr


def play_into_cable(wav_path):
    """把 WAV 播进 CABLE Input（= 微信从默认麦克风听到的声音）。"""
    import pyaudiowpatch as pa
    x, sr = _wav_to_mono(wav_path)
    p = pa.PyAudio()
    try:
        hosts = {i: p.get_host_api_info_by_index(i)["name"]
                 for i in range(p.get_host_api_count())}
        cands = []
        for i in range(p.get_device_count()):
            d = p.get_device_info_by_index(i)
            if "CABLE Input" in d["name"] and hosts[d["hostApi"]] == "Windows WASAPI":
                cands.append(d)
        if not cands:
            raise RuntimeError("cable_device_missing")
        dev = cands[0]
        rs = int(dev["defaultSampleRate"])
        # WASAPI 共享模式必须按设备的真实声道数开口，否则单声道数据会被当成
        # 立体声帧交错读取 —— 表现是「2 倍速播放」，听起来完全听不清（2026-11-29 实测：
        # 1 kHz 单声道播出去，CABLE Output 录回来是 2 kHz）。
        ch = int(dev.get("maxOutputChannels") or 2) or 2
        n = int(round(len(x) * rs / float(sr)))
        y = np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)
        if ch > 1:
            y = np.repeat(y, ch)
        stream = p.open(format=pa.paFloat32, channels=ch, rate=rs, output=True,
                        output_device_index=dev["index"], frames_per_buffer=1024)
        try:
            n = 1024
            lead = np.zeros(int(rs * 0.15), dtype=np.float32)
            for chunk in (lead, y, np.zeros(int(rs * 0.2), dtype=np.float32)):
                for k in range(0, max(len(chunk) - n, 0), n):
                    stream.write(chunk[k:k + n].tobytes(),
                                 exception_on_underflow=False)
        finally:
            stream.stop_stream()
            stream.close()
        return round(len(y) / float(ch) / rs, 2)
    finally:
        p.terminate()


TTS_EDGE = os.environ.get("SURFCORE_WECHAT_LEGACY_EDGE_TTS", "")
TTS_CFG = os.environ.get("SURFCORE_WECHAT_LEGACY_EDGE_CONFIG", "")


def _tts_cfg():
    try:
        with open(TTS_CFG, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


VOXD_URL = "http://127.0.0.1:8765"


def _voxd_speak(text, out, cfg):
    """用 SurfCore 的语音包（voxd，GPT-SoVITS 本地微调）合成，音色 loli12-gsv。"""
    import urllib.request
    url = str(cfg.get("voxd") or VOXD_URL).rstrip("/") + "/v1/speak/file"
    body = json.dumps({"text": text,
                       "voice": str(cfg.get("voxd_voice") or "loli12-gsv"),
                       "format": "wav", "sr": int(cfg.get("voxd_sr") or 24000)}).encode("utf-8")
    req = urllib.request.Request(url, data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = resp.read()
    if not data or len(data) < 800:
        raise RuntimeError("voxd_empty:" + str(len(data or b"")))
    if data[0:4] != b"RIFF":
        # 服务端返回裸 PCM（16 bit 单声道）时自己套一层 WAV 头
        import wave
        sr = int(cfg.get("voxd_sr") or 24000)
        with wave.open(out, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(sr)
            w.writeframes(data)
        return out
    with open(out, "wb") as f:
        f.write(data)
    return out


def _synth(text):
    os.makedirs(TMP_DIR, exist_ok=True)
    out = os.path.join(TMP_DIR, "native_%d.wav" % int(time.time() * 1000))
    cfg = _tts_cfg()
    engine = str(cfg.get("engine") or "edge")
    # 首选 SurfCore 语音包（voxd 8765，loli12-gsv 音色）；没起服务就落回后面
    if engine == "surfcore":
        try:
            return _voxd_speak(text, out, cfg)
        except Exception as exc:
            _log(**{"voxd_failed": repr(exc)[:140]})
    # 其次微软 Edge 在线音色（自然得多）；失败或没网就落回本地 piper
    if engine in ("surfcore", "edge") and os.path.isfile(TTS_EDGE):
        try:
            _r = subprocess.run(
                [TTS_PY, TTS_EDGE, text, out,
                 str(cfg.get("voice") or "zh-CN-XiaoxiaoNeural"),
                 str(cfg.get("rate") or "+0%")],
                capture_output=True, timeout=120)
            if _r.returncode == 0 and os.path.isfile(out):
                return out
            _log(**{"edge_tts_failed": (_r.stdout or b"").decode("utf-8", "ignore")[:120]})
        except Exception as exc:
            _log(**{"edge_tts_error": repr(exc)[:120]})
    r = subprocess.run([TTS_PY, TTS_SCRIPT, text, out],
                       capture_output=True, timeout=180)
    if r.returncode != 0 or not os.path.isfile(out):
        raise RuntimeError("tts_failed:" + (r.stderr or b"").decode("utf-8", "ignore")[:120])
    return out


# ------------------------------------------------------------------ 主流程
def send_native_voice(text=None, wav=None, chat=None, mic_restore=True, before_send=None):
    started = time.time()
    out = {"ok": False}
    if BUNDLED and (not wav or not SVV or not os.path.isfile(SVV)):
        return {**out, "reason": "shared_wav_or_audio_tool_missing"}
    hwnd = wx_bg.find_hwnd()
    if not hwnd:
        out["reason"] = "wechat_window_missing"
        return out
    out["hwnd"] = int(hwnd)
    if chat:
        try:
            switched = wx_bg.switch_chat(chat, hwnd)
            out["switched"] = bool(switched)
        except Exception as exc:
            out["switched"] = False
            out["switch_error"] = repr(exc)[:120]
    if not wav:
        if not text:
            out["reason"] = "empty_text"
            return out
        try:
            wav = _synth(text)
        except Exception as exc:
            out["reason"] = "tts_failed"
            out["detail"] = repr(exc)[:160]
            return out
    out["wav"] = wav
    x, sr = _wav_to_mono(wav)
    out["audio_sec"] = round(len(x) / sr, 2)

    previous_mic = default_mic()
    out["mic_before"] = previous_mic
    if before_send and not previous_mic:
        out["reason"] = "capture_device_unknown"
        return out
    if before_send and not previous_mic:
        out["reason"] = "capture_device_unknown"
        return out
    if previous_mic and CABLE_MIC not in previous_mic:
        out["mic_switched"] = set_default_mic(CABLE_MIC)
        if before_send and not out["mic_switched"]:
            out["reason"] = "capture_device_switch_failed"
            return out
        time.sleep(0.3)

    fg_before = wx_bg.foreground()
    previous_spi = wx_bg._screen_reader()
    wx_bg._set_screen_reader(True)
    recording_started = False
    try:
        if before_send and not before_send():
            out["reason"] = "voice_target_changed"
            return out
        cancel = _find_named(hwnd, CANCEL_BTN)
        if cancel:
            if before_send:
                out["reason"] = "voice_recording_in_progress"
                return out
            out["cancelled_stale"] = _click_rect(hwnd, cancel)
            time.sleep(0.3)
        start = _find_named(hwnd, START_BTN)
        if not start:
            out["reason"] = "voice_button_missing"
            return out
        out["click_start"] = _click_rect(hwnd, start)
        recording_started = True
        time.sleep(0.5)
        out["played_sec"] = play_into_cable(wav)
        time.sleep(0.25)
        send = _find_named(hwnd, SEND_BTN)
        if not send:
            out["reason"] = "send_voice_button_missing"
            return out
        if before_send and not before_send():
            out["reason"] = "voice_target_changed"
            return out
        # A failed click can still have queued a mouse message. Do not retry it.
        out["attempted"] = True
        out["click_send"] = _click_rect(hwnd, send)
    except Exception as exc:
        out["reason"] = "ui_failed"
        out["detail"] = repr(exc)[:160]
        return out
    finally:
        if before_send and recording_started and not out.get("attempted"):
            try:
                _click_rect(hwnd, _find_named(hwnd, CANCEL_BTN))
            except Exception:
                pass
        wx_bg._set_screen_reader(previous_spi)
        if out.get("mic_switched") and mic_restore and previous_mic:
            set_default_mic(previous_mic)

    time.sleep(2.2)
    out["fg_kept"] = wx_bg.foreground() == fg_before
    out["ok"] = True
    out["elapsed_ms"] = int((time.time() - started) * 1000)
    _log(**{k: v for k, v in out.items() if k != "wav"})
    return out


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--text", default=None)
    ap.add_argument("--wav", default=None)
    ap.add_argument("--chat", default=None)
    args = ap.parse_args()
    print(json.dumps(send_native_voice(args.text, args.wav, args.chat),
                     ensure_ascii=True))
