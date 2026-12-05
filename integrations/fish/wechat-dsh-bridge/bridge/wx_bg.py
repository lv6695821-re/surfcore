#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""微信 4.x 后台发送通道（零焦点）。

三条腿都不碰前台：
    物化  SystemParametersInfoW(SPI_SETSCREENREADER, TRUE) + 等控件树长起来；用完还原
    读    UIA FindAll(TreeScope_Descendants) 找 chat_input_field / 发送按钮 / 会话行
    写    PostMessage(WM_SETFOCUS) 造伪焦点 + 逐码元 WM_CHAR + WM_KEYDOWN VK_RETURN 提交

对外只有这几个函数：
    send(text, who=None)  -> (ok, reason)   reason 是稳定英文枚举，供桥接决定要不要退前台
    switch_chat(who)      -> (ok, reason)   键盘方向键切会话（会抢前台，opt-in）
    probe()               -> dict           只读诊断：能否物化、当前会话、输入框、编码模式

本机实测（Windows 11 + 微信 4.2.1.11，非管理员，与微信同为 Medium 完整性）与上游文档的差异，
都是实机逼出来的，写在这里免得后来人踩：

1. **鼠标消息会抢前台**。PostMessage 的 WM_LBUTTONDOWN（哪怕打在空白区、哪怕先隐藏窗口
   再点、哪怕加 WS_EX_NOACTIVATE 并 FRAMECHANGED）、UIA `SelectionItem.Select()`、
   `ValuePattern.SetValue()` 都会让微信 `SetForegroundWindow` 到最前（Qt 收到鼠标按下
   会把焦点给控件，进而激活窗口）。所以本通道**不发任何鼠标消息**：
   目标会话没打开默认返回 `chat_not_open`，交给前台通道去切，而不是偷偷抢一次焦点。
   **例外**：`switchChat`（默认关）打开后改用键盘方向键切会话，实测能切，但同样会把
   微信抢到最前（见第 7 条与 SWITCH.md），只作为「宁快勿静」的可选项。
2. **回车只能用 WM_KEYDOWN VK_RETURN**。`WM_CHAR 0x0D` 不会提交（输入框原样留着），
   `WM_KEYDOWN/WM_KEYUP VK_RETURN` 才真正发送，且发送后输入框清空。
3. **WM_CHAR 是 UTF-16 码元语义**（4.2 起；4.1 及以前是 GBK 字节）。本机实测
   `WM_CHAR 0x9CB8` → 输入框回读「鲸」，按 GBK 字节发则不是「鲸」。
   `charMode=auto` 时先按 utf16 打一遍并回读验证，不符再清空换 gbk 重试。
4. **清空输入框没有不做焦点的办法**：回退键 / Ctrl+A+Delete 的 PostMessage 都不生效，
   只有 `ValuePattern.SetValue("")` 有效，而它会抢前台。因此正常路径要求输入框本来就是
   空的（否则 `input_dirty`）；只有编码探测失败要收拾残局时才用 SetValue 清空并记录。
5. **不需要管理员权限**：桥接与微信完整性级别相同时 PostMessage 正常送达；微信提权而
   桥接没提权时 PostMessage 返回 0 + ERROR_ACCESS_DENIED，翻译成 `uipi_denied`。
6. **非 BMP 字符（emoji 等）打不进去**：输入框静默丢弃 WM_CHAR 的代理对（BMP 的 ♥★
   正常），因此这类文本直接返回 `unsupported_char`，不尝试也不硬发。
7. **切会话：键盘方向键可行，但必抢前台**（2026-11-28 E 系列实验）。给主窗口
   `WM_SETFOCUS` 后 `WM_KEYDOWN/WM_KEYUP VK_UP|VK_DOWN` 会让会话列表选中项上下移动
   （选中即切换会话，不需要回车）。实测「文件传输助手 → 鲍子莹 → 皇家会所」两键到位、
   约 0.45s/键。但同一次实验中，**`WM_SETFOCUS` 不抢、`WM_CHAR` 打字不抢、方向键切会话
   就抢**：前台变成微信主窗口。所以这只能做成 `switchChat` 可选项，不能算零焦点。
   搜索框 `SetFocus` 方案、会话行 UIA `Invoke`/`DoDefaultAction` 方案均因抢前台或不支持
   而弃用。
"""

import ctypes
import os
import sys
import threading
import time
from ctypes import wintypes

VERSION = "1.1.1"

user32 = ctypes.WinDLL("user32", use_last_error=True)

user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.PostMessageW.restype = wintypes.BOOL
user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.SendMessageW.restype = wintypes.LPARAM
user32.ScreenToClient.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.POINT)]
user32.ScreenToClient.restype = wintypes.BOOL
user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
user32.FindWindowW.restype = wintypes.HWND
user32.GetForegroundWindow.restype = wintypes.HWND
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.IsIconic.argtypes = [wintypes.HWND]
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindow.argtypes = [wintypes.HWND]
user32.ShowWindowAsync.argtypes = [wintypes.HWND, ctypes.c_int]
user32.SystemParametersInfoW.argtypes = [wintypes.UINT, wintypes.UINT,
                                         ctypes.c_void_p, wintypes.UINT]
user32.EnumWindows.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
user32.EnumWindows.restype = wintypes.BOOL

WM_SETFOCUS = 0x0007
WM_KILLFOCUS = 0x0008
WM_CHAR = 0x0102
WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
#: WM_ACTIVATE(0x0006) 绝对不发：伪焦点只骗 Qt，伪激活会让系统真的切前台。

VK_RETURN = 0x0D
VK_UP = 0x26
VK_DOWN = 0x28

SPI_GETSCREENREADER = 0x0046
SPI_SETSCREENREADER = 0x0047
SPIF_UPDATEINIFILE = 0x01
SPIF_SENDCHANGE = 0x02

SW_SHOWNOACTIVATE = 4

ERROR_ACCESS_DENIED = 5

CHAT_INPUT_AID = "chat_input_field"
SEND_BUTTON_NAME = "发送"

#: 稳定失败码（桥接据此决定回退与否）
REASON_OK = "ok"
REASON_NO_WINDOW = "no_window"
REASON_WINDOW_MINIMIZED = "window_minimized"
REASON_MATERIALIZE_FAILED = "materialize_failed"
REASON_UIPI_DENIED = "uipi_denied"
REASON_CHAT_NOT_OPEN = "chat_not_open"
REASON_CHAT_NOT_IN_LIST = "chat_not_in_list"
REASON_CHAT_AMBIGUOUS = "chat_ambiguous"
REASON_SWITCH_FAILED = "switch_failed"
REASON_INPUT_DIRTY = "input_dirty"
REASON_CHAR_MODE_UNKNOWN = "char_mode_unknown"
REASON_TYPED_MISMATCH = "typed_mismatch"
REASON_SUBMIT_FAILED = "submit_failed"
REASON_NO_TEXT = "no_text"
#: 非 BMP 字符（大多 emoji）：MMUI 输入框会静默丢弃代理对，只能报不支持，绝不硬发
REASON_UNSUPPORTED_CHAR = "unsupported_char"

#: 这些失败说明「这条路整体不可用」，桥接可以退回前台通道
FALLBACK_REASONS = frozenset({REASON_UIPI_DENIED, REASON_MATERIALIZE_FAILED,
                              REASON_WINDOW_MINIMIZED, REASON_CHAT_NOT_OPEN})

TIMING = {
    "spiSettle": 0.4,       # 开 SPI 后先等这么久再开始数节点
    "spiPoll": 0.2,         # 数节点轮询间隔
    "spiMaxWait": 3.0,      # 物化最多等这么久（文档 §4.1：1~1.5s）
    "unhideSettle": 0.6,    # SW_SHOWNOACTIVATE 之后等
    "focusGap": 0.12,       # WM_SETFOCUS 之后
    "charGap": 0.035,       # 每个 WM_CHAR 之后
    "readbackWait": 0.4,    # 打完字等 UIA 回读同步
    "submitWait": 0.15,     # 回车之后
    "submitPoll": 0.1,      # 轮询输入框是否清空
    "submitTimeout": 3.0,   # 回车后等清空的上限
    "minNodes": 30,         # 少于这个节点数认为树没物化
    "switchGap": 0.45,      # 切会话时每个方向键之后（实测 0.4~0.5s 列表才跟上）
    "switchSettle": 0.5,    # 切完再读一次状态前
}

CONFIG = {"charMode": "auto", "switchChat": False}

LAST_REASON = ""
_LAST_DETAIL = {}
_DETECTED_MODE = {}
_SPI_WAS_SET_BY_US = False
_ATEXIT_REGISTERED = False


def configure(bg_cfg=None):
    """从 config 的 bgSend 覆盖 TIMING 与 charMode（非法值忽略，绝不因此卡死发送）。"""
    cfg = dict(bg_cfg or {})
    over = cfg.get("timing") or {}
    for key in list(TIMING):
        if key not in over:
            continue
        try:
            value = float(over[key])
        except (TypeError, ValueError):
            continue
        if 0.0 <= value <= 10.0:
            TIMING[key] = value
    mode = str(cfg.get("charMode") or "auto").lower()
    if mode in ("auto", "utf16", "gbk"):
        CONFIG["charMode"] = mode
    if "switchChat" in cfg:
        CONFIG["switchChat"] = bool(cfg.get("switchChat"))
    return dict(TIMING)


# ---------------------------------------------------------------- 基础工具
def _log(message):
    try:
        sys.stderr.write("[bg_send %s] %s\n" % (time.strftime("%H:%M:%S"), message))
        sys.stderr.flush()
    except Exception:
        pass


def _fail(reason, **detail):
    global LAST_REASON, _LAST_DETAIL
    LAST_REASON = reason
    _LAST_DETAIL = dict(detail)
    return False, reason


def _window_candidates():
    """所有标题像微信的顶层窗口（登录页、主窗口都算；登录页由 _has_chat_ui 排除）。"""
    found = []
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, ctypes.c_void_p, ctypes.c_void_p)

    def callback(hwnd, _lparam):
        try:
            title = window_title(int(hwnd))
        except Exception:
            return True
        if title in ("微信", "Weixin", "WeChat"):
            found.append(int(hwnd))
        return True

    callback = callback_type(callback)
    try:
        user32.EnumWindows(callback, None)
    except Exception:
        return []
    return found


def _has_chat_ui(hwnd):
    """这个窗口到底是不是已登录的聊天界面（登录页没有 chat_input_field）。"""
    automation, UIA = _automation()
    if automation is None or not hwnd:
        return False
    try:
        root = automation.ElementFromHandle(hwnd)
        condition = automation.CreatePropertyCondition(UIA.UIA_AutomationIdPropertyId,
                                                      CHAT_INPUT_AID)
        return bool(root.FindFirst(UIA.TreeScope_Descendants, condition))
    except Exception:
        return False


def find_hwnd():
    """标题优先：类名随 Qt 版本漂移，标题更稳。

    多窗口（登录页叠在主窗口上、或残留的隐藏窗口）时，优先返回真正有聊天界面的那个，
    避免把登录页当成主窗口。
    """
    candidates = _window_candidates()
    if not candidates:
        for title in ("微信", "Weixin", "WeChat"):
            try:
                hwnd = user32.FindWindowW(None, title)
            except Exception:
                hwnd = 0
            if hwnd:
                return int(hwnd)
        return 0
    if len(candidates) == 1:
        return candidates[0]
    for hwnd in candidates:
        if _has_chat_ui(hwnd):
            return hwnd
    return candidates[0]


def foreground():
    try:
        return int(user32.GetForegroundWindow() or 0)
    except Exception:
        return 0


def window_title(hwnd):
    buffer = ctypes.create_unicode_buffer(256)
    try:
        user32.GetWindowTextW(hwnd, buffer, 256)
    except Exception:
        return ""
    return buffer.value


def norm_chat_name(name):
    """输入框 Name 常带鼠标提示尾巴（「文件传输助手长按鼠标 语音输入」）。"""
    text = str(name or "")
    for tail in ("长按鼠标 语音输入", "长按鼠标", "语音输入"):
        if text.endswith(tail):
            text = text[: -len(tail)]
    return text.strip()


def _blank(value):
    return not str(value or "").strip()


def _same_chat(current, target):
    current = norm_chat_name(current)
    target = str(target or "").strip()
    if not current or not target:
        return False
    if current == target:
        return True
    return len(target) >= 2 and (target in current or current in target)


def _post(hwnd, message, wparam, lparam):
    if user32.PostMessageW(hwnd, message, wparam, lparam):
        return True
    code = ctypes.get_last_error()
    if code == ERROR_ACCESS_DENIED:
        raise PermissionError(code)
    return False


# ---------------------------------------------------------------- SPI 物化
def _screen_reader():
    value = wintypes.BOOL()
    try:
        user32.SystemParametersInfoW(SPI_GETSCREENREADER, 0, ctypes.byref(value), 0)
    except Exception:
        return False
    return bool(value.value)


def _set_screen_reader(enabled):
    try:
        return bool(user32.SystemParametersInfoW(
            SPI_SETSCREENREADER, 1 if enabled else 0, None,
            SPIF_UPDATEINIFILE | SPIF_SENDCHANGE))
    except Exception:
        return False


def _restore_screen_reader(previous):
    """按原值还原；只在「我们改过」时写，避免把别人的设置搞乱。"""
    global _SPI_WAS_SET_BY_US
    if _SPI_WAS_SET_BY_US:
        _set_screen_reader(bool(previous))
        _SPI_WAS_SET_BY_US = False


class _Materialized(object):
    """with 块内保证控件树物化，退出时把 SPI 标志还原（try/finally 语义）。"""

    def __init__(self, hwnd, require_edit=True):
        self.hwnd = hwnd
        self.require_edit = require_edit
        self.previous = None
        self.ok = False
        self.detail = {}

    def __enter__(self):
        global _SPI_WAS_SET_BY_US
        self.previous = _screen_reader()
        if not self.previous:
            _set_screen_reader(True)
            _SPI_WAS_SET_BY_US = True
        deadline = time.time() + max(0.0, TIMING["spiMaxWait"])
        time.sleep(TIMING["spiSettle"])
        detail = read_ui(self.hwnd) if hasattr(self, "hwnd") else {}
        while time.time() < deadline:
            detail = read_ui(self.hwnd)
            if self._good(detail):
                self.ok = True
                self.detail = detail
                return self
            time.sleep(TIMING["spiPoll"])
        # SPI 不够：再走一次 wechatauto 的 gate 热激活（4.2 实测需要）
        try:
            from wechatauto import accessibility
            accessibility.wake([self.hwnd], set_flag=False, verify=True)
        except Exception as exc:
            _log("gate wake skipped: %s: %s" % (type(exc).__name__, exc))
        deadline = time.time() + max(0.5, TIMING["spiMaxWait"])
        while time.time() < deadline:
            detail = read_ui(self.hwnd)
            if self._good(detail):
                self.ok = True
                self.detail = detail
                return self
            time.sleep(TIMING["spiPoll"])
        self.detail = detail
        return self

    def _good(self, detail):
        if not detail or int(detail.get("nodes") or 0) < TIMING["minNodes"]:
            return False
        if self.require_edit and detail.get("edit") is None:
            return False
        return True

    def __exit__(self, exc_type, exc, tb):
        _restore_screen_reader(self.previous)
        return False


# ---------------------------------------------------------------- UIA 读取
_COM = threading.local()


def _ensure_com():
    """桥的 HTTP 请求线程默认没初始化 COM，UIA 会抛 CO_E_NOTINITIALIZED。"""
    if getattr(_COM, "ready", False):
        return
    try:
        # COINIT_APARTMENTTHREADED：主线程若已被别的库初始化成 STA，这里返回 S_FALSE 不报错；
        # 反过来先 MTA 再撞 STA 会抛 RPC_E_CHANGED_MODE（-2147417850）。
        ctypes.windll.ole32.CoInitializeEx(None, 2)
    except Exception as exc:
        _log("CoInitializeEx failed: %s: %s" % (type(exc).__name__, exc))
    _COM.ready = True


def _uia():
    """惰性创建 CUIAutomation（comtypes），失败就返回 (None, None)。"""
    _ensure_com()
    try:
        import comtypes.client
        try:
            comtypes.client.GetModule("UIAutomationCore.dll")
        except Exception:
            pass
        from comtypes.gen import UIAutomationClient as UIA
        automation = comtypes.client.CreateObject(UIA.CUIAutomation,
                                                 interface=UIA.IUIAutomation)
        return automation, UIA
    except Exception as exc:
        _log("UIA unavailable: %s: %s" % (type(exc).__name__, exc))
        return None, None


_UIA = threading.local()


def _automation():
    automation = getattr(_UIA, "automation", None)
    if automation is None:
        automation, module = _uia()
        if automation is None:
            return None, None
        _UIA.automation = automation
        _UIA.module = module
    return _UIA.automation, getattr(_UIA, "module", None)


def _rect_tuple(rect):
    try:
        return (int(rect.left), int(rect.top), int(rect.right), int(rect.bottom))
    except Exception:
        return None


def read_ui(hwnd):
    """FindAll 读一遍控件树；返回节点数、输入框、当前会话、输入框内容、发送按钮矩形。"""
    automation, UIA = _automation()
    if automation is None or not hwnd:
        return {"nodes": 0, "edit": None, "chat": None, "value": None, "send": None}
    try:
        root = automation.ElementFromHandle(hwnd)
    except Exception as exc:
        _log("ElementFromHandle failed: %s: %s" % (type(exc).__name__, exc))
        return {"nodes": 0, "edit": None, "chat": None, "value": None, "send": None}
    detail = {"nodes": 0, "edit": None, "chat": None, "value": None, "send": None}
    try:
        found = root.FindAll(UIA.TreeScope_Descendants, automation.CreateTrueCondition())
        detail["nodes"] = int(found.Length)
    except Exception as exc:
        _log("FindAll failed: %s: %s" % (type(exc).__name__, exc))
        return detail
    try:
        edit = root.FindFirst(
            UIA.TreeScope_Descendants,
            automation.CreatePropertyCondition(UIA.UIA_AutomationIdPropertyId, CHAT_INPUT_AID))
    except Exception:
        edit = None
    if edit is not None:
        detail["edit"] = edit
        try:
            detail["chat"] = norm_chat_name(edit.CurrentName)
        except Exception:
            detail["chat"] = None
        try:
            pattern = edit.GetCurrentPattern(UIA.UIA_ValuePatternId)
            value_pattern = pattern.QueryInterface(UIA.IUIAutomationValuePattern)
            detail["value"] = value_pattern.CurrentValue
        except Exception:
            detail["value"] = None
    try:
        buttons = root.FindAll(
            UIA.TreeScope_Descendants,
            automation.CreatePropertyCondition(UIA.UIA_NamePropertyId, SEND_BUTTON_NAME))
        for index in range(min(int(buttons.Length), 4)):
            element = buttons.GetElement(index)
            try:
                if element.CurrentClassName == "mmui::XOutlineButton":
                    detail["send"] = _rect_tuple(element.CurrentBoundingRectangle)
                    break
            except Exception:
                continue
    except Exception:
        pass
    return detail


def _row_rect(hwnd, prefix, sidebar_ratio=0.42):
    """会话列表行（只在左栏里找，避免命中消息气泡）。"""
    automation, UIA = _automation()
    if automation is None:
        return None
    try:
        root = automation.ElementFromHandle(hwnd)
        items = root.FindAll(
            UIA.TreeScope_Descendants,
            automation.CreatePropertyCondition(UIA.UIA_ControlTypePropertyId,
                                              UIA.UIA_ListItemControlTypeId))
        rect_window = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect_window))
        limit = rect_window.left + (rect_window.right - rect_window.left) * sidebar_ratio
        for index in range(int(items.Length)):
            item = items.GetElement(index)
            try:
                name = item.CurrentName or ""
                rect = item.CurrentBoundingRectangle
            except Exception:
                continue
            if not name.startswith(prefix):
                continue
            if rect.left > limit or (rect.right - rect.left) < 40:
                continue
            return _rect_tuple(rect)
    except Exception as exc:
        _log("row lookup failed: %s: %s" % (type(exc).__name__, exc))
    return None


# ---------------------------------------------------------------- 写
def _has_non_bmp(text):
    """有没有非 BMP 字符（U+10000 以上，emoji 大多在这里）。

    本机 4.2.1.11 实测：`WM_CHAR` 送代理对的两个码元，输入框**一个都不收**（BMP 的
    ♥★ 正常）。所以非 BMP 一律当「编码层不支持」直接报错，不尝试、不清空、不发。
    """
    return any(ord(ch) > 0xFFFF for ch in str(text or ""))


def _encode(text, mode):
    """编码成 WM_CHAR 的 wParam 序列。

    utf16 是按 **16 位码元** 发（4.2 实测；surrogate pair 就是两个码元），
    不是按字节发——按字节发只会把码元低字节送进去。
    """
    if mode == "gbk":
        return list(text.encode("gbk"))
    raw = text.encode("utf-16-le")
    return [raw[index] | (raw[index + 1] << 8) for index in range(0, len(raw), 2)]


def _type_text(hwnd, text, mode):
    """WM_SETFOCUS 造伪焦点 + 逐码元 WM_CHAR。返回是否有 PostMessage 被拒（UIPI）。"""
    units = _encode(text, mode)
    _post(hwnd, WM_SETFOCUS, 0, 0)
    time.sleep(TIMING["focusGap"])
    for unit in units:
        if not _post(hwnd, WM_CHAR, unit, 1):
            return False
        time.sleep(TIMING["charGap"])
    return True


def _submit(hwnd):
    if not _post(hwnd, WM_KEYDOWN, VK_RETURN, 1):
        return False
    time.sleep(0.02)
    _post(hwnd, WM_KEYUP, VK_RETURN, 1)
    return True


# ------------------------------------------------------- 免抢前台（WS_EX_NOACTIVATE）
GWL_EXSTYLE = -20
WS_EX_NOACTIVATE = 0x08000000


def _get_style(hwnd):
    try:
        getter = getattr(user32, "GetWindowLongPtrW", None) or user32.GetWindowLongW
        return int(getter(hwnd, GWL_EXSTYLE))
    except Exception:
        return None


def _set_style(hwnd, style):
    try:
        setter = getattr(user32, "SetWindowLongPtrW", None) or user32.SetWindowLongW
        setter(hwnd, GWL_EXSTYLE, style)
        return True
    except Exception:
        return False


def _enter_no_activate(hwnd):
    """临时给微信主窗口加 WS_EX_NOACTIVATE，让「切会话」不再把它顶到最前。

    2026-11-28 实测（微信 4.2.1.11）：方向键切会话会触发微信 SetForegroundWindow，
    主人正在别的窗口打字时就被弹窗打断；加上这个样式后 switch_chat 照常成功
    （fg 保持不变）。必须配对还原，否则主人自己点微信也激活不了。
    """
    if os.name != "nt" or not hwnd:
        return None
    old = _get_style(hwnd)
    if old is None or (old & WS_EX_NOACTIVATE):
        return None
    if _set_style(hwnd, old | WS_EX_NOACTIVATE):
        _log("no-activate on hwnd=%s" % hwnd)
        return old
    return None


def clear_stale_no_activate(hwnd=None):
    """兜底：进程被杀等情况下样式可能留在窗口上（微信点不动），启动时清一次。"""
    target = int(hwnd or 0) or find_hwnd()
    old = _get_style(target)
    if old is not None and (old & WS_EX_NOACTIVATE):
        _set_style(target, old & ~WS_EX_NOACTIVATE)
        _log("no-activate cleared (stale) hwnd=%s" % target)
        return True
    return False


def _exit_no_activate(hwnd, old_style):
    if old_style is None or not hwnd:
        return
    _set_style(hwnd, old_style)
    _log("no-activate off hwnd=%s" % hwnd)


def _clear_input(hwnd):
    """清空输入框：只有 ValuePattern.SetValue 有效（会抢前台，仅在收拾残局时用）。

    只在失败路径调用；调用后回读确认，最多 3 次。
    """
    automation, UIA = _automation()
    if automation is None:
        return False
    for _attempt in range(3):
        detail = read_ui(hwnd)
        if detail.get("edit") is None or _blank(detail.get("value")):
            return True
        try:
            pattern = detail["edit"].GetCurrentPattern(UIA.UIA_ValuePatternId)
            pattern.QueryInterface(UIA.IUIAutomationValuePattern).SetValue("")
        except Exception as exc:
            _log("clear failed: %s: %s" % (type(exc).__name__, exc))
            time.sleep(0.2)
            continue
        time.sleep(0.35)
        if _blank(read_ui(hwnd).get("value")):
            return True
    return False


def _detect_mode(hwnd, probe_char="鲸"):
    """版本号兜底：4.2+ 用 utf16，4.1- 用 gbk。真正的判定交给打字回读。"""
    return "utf16"


# ---------------------------------------------------------------- 对外 API
def probe(sample_seconds=0.0):
    """只读诊断：物化是否成功、当前会话、输入框、编码模式、前台窗口。

    不打字、不点击、不发消息。
    """
    started = time.time()
    hwnd = find_hwnd()
    result = {
        "ok": False,
        "reason": REASON_NO_WINDOW,
        "version": VERSION,
        "hwnd": hwnd,
        "foregroundBefore": foreground(),
        "nodes": 0,
        "chat": None,
        "value": None,
        "sendButton": None,
        "charMode": CONFIG["charMode"],
        "switchChat": bool(CONFIG.get("switchChat")),
        "iconic": False,
        "elapsedSeconds": 0.0,
    }
    if not hwnd:
        return result
    result["iconic"] = bool(user32.IsIconic(hwnd))
    if result["iconic"]:
        user32.ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE)
        time.sleep(TIMING["unhideSettle"])
    with _Materialized(hwnd) as materialized:
        detail = read_ui(hwnd) if materialized.ok else materialized.detail
        result["nodes"] = int((detail or {}).get("nodes") or 0)
        result["chat"] = (detail or {}).get("chat")
        result["value"] = (detail or {}).get("value")
        result["sendButton"] = (detail or {}).get("send")
        result["materialized"] = bool(materialized.ok)
        if not materialized.ok:
            result["reason"] = REASON_MATERIALIZE_FAILED
        elif (detail or {}).get("edit") is None:
            result["reason"] = REASON_MATERIALIZE_FAILED
        else:
            result["ok"] = True
            result["reason"] = REASON_OK
    if sample_seconds:
        time.sleep(min(5.0, float(sample_seconds)))
    result["foregroundAfter"] = foreground()
    result["foregroundStolen"] = result["foregroundAfter"] == hwnd
    result["elapsedSeconds"] = round(time.time() - started, 2)
    return result


def _session_cells(hwnd):
    """会话列表里当前可见的会话行（按屏幕从上到下排序）。"""
    automation, UIA = _automation()
    if automation is None or not hwnd:
        return []
    try:
        root = automation.ElementFromHandle(hwnd)
        session_list = root.FindFirst(
            UIA.TreeScope_Descendants,
            automation.CreatePropertyCondition(UIA.UIA_AutomationIdPropertyId,
                                               "session_list"))
    except Exception:
        return []
    if not session_list:
        return []
    try:
        found = session_list.FindAll(UIA.TreeScope_Children,
                                     automation.CreateTrueCondition())
    except Exception:
        return []
    cells = []
    for index in range(int(found.Length)):
        element = found.GetElement(index)
        try:
            if element.CurrentClassName != "mmui::ChatSessionCell":
                continue
            name = element.CurrentName or ""
            rect = element.CurrentBoundingRectangle
            cells.append({"name": name.split("\n")[0].strip(),
                          "top": int(rect.top),
                          "draft": "[草稿]" in name})
        except Exception:
            continue
    cells.sort(key=lambda item: item["top"])
    return cells


def switch_chat(who, hwnd=None, *, exact=False):
    """切会话（对外入口）：切之前临时关掉窗口激活，切完还原。

    2026-11-28 主人要求「别弹窗，后台发」：方向键切会话本身不抢焦点，但微信收到
    选中后会 SetForegroundWindow。加 WS_EX_NOACTIVATE 后切换照常生效、前台窗口不变。
    """
    target = int(hwnd or 0) or find_hwnd()
    old_style = _enter_no_activate(target)
    park = _park(target)
    try:
        return _switch_chat_inner(who, target, exact=exact)
    finally:
        _exit_no_activate(target, old_style)
        _unpark(park)


def _switch_chat_inner(who, hwnd=None, *, exact=False):
    """用键盘方向键切到会话 who。成功 (True, "ok")，失败 (False, reason)。

    **会抢前台**：方向键让会话列表选中项上下移动（选中即切换会话，不需要回车），
    微信随即把自己 SetForegroundWindow 到最前；2026-11-28 实测：WM_SETFOCUS 不抢、
    WM_CHAR 打字不抢、方向键切会话就抢。所以只在 config 的 bgSend.switchChat=true
    时才由桥接调用，默认仍是 chat_not_open 交给前台通道。
    """
    global LAST_REASON, _LAST_DETAIL
    LAST_REASON = ""
    _LAST_DETAIL = {}
    if os.name != "nt":
        return _fail(REASON_NO_WINDOW, detail="not windows")
    target = str(who or "").strip()
    same_chat = _same_chat if not exact else lambda current, expected: norm_chat_name(current) == expected
    if not target:
        return _fail(REASON_NO_WINDOW, detail="empty target")

    target_hwnd = int(hwnd or 0) or find_hwnd()
    if not target_hwnd:
        return _fail(REASON_NO_WINDOW)
    if user32.IsIconic(target_hwnd):
        user32.ShowWindowAsync(target_hwnd, SW_SHOWNOACTIVATE)
        time.sleep(TIMING["unhideSettle"])

    try:
        with _Materialized(target_hwnd) as materialized:
            if not materialized.ok:
                detail = materialized.detail or {}
                return _fail(REASON_MATERIALIZE_FAILED, nodes=int(detail.get("nodes") or 0))
            detail = read_ui(target_hwnd)
            if detail.get("edit") is None:
                return _fail(REASON_MATERIALIZE_FAILED, nodes=detail.get("nodes"))
            current = detail.get("chat")
            if same_chat(current, target):
                LAST_REASON = REASON_OK
                _LAST_DETAIL = {"current": current, "steps": 0, "switched": False}
                return True, REASON_OK
            # 输入框有草稿时不动：切走会把草稿留在原会话，且回车风险高
            if not _blank(detail.get("value")):
                return _fail(REASON_INPUT_DIRTY, value=(detail.get("value") or "")[:80])

            cells = _session_cells(target_hwnd)
            names = [cell["name"] for cell in cells]
            matches = [index for index, name in enumerate(names) if same_chat(name, target)]
            if not matches:
                return _fail(REASON_CHAT_NOT_IN_LIST, target=target, list=names[:12])
            if len(matches) > 1:
                return _fail(REASON_CHAT_AMBIGUOUS, target=target,
                             matched=[names[index] for index in matches])
            here = None
            for index, name in enumerate(names):
                if same_chat(name, current):
                    here = index
                    break
            if here is None:
                return _fail(REASON_SWITCH_FAILED, target=target, current=current,
                             detail="current_chat_not_visible")
            delta = matches[0] - here
            key = VK_DOWN if delta > 0 else VK_UP
            # 窗口没被激活过时 Qt 没有焦点控件，方向键会被丢弃：先给窗口伪焦点。
            _post(target_hwnd, WM_SETFOCUS, 0, 0)
            time.sleep(0.25)
            foreground_before = foreground()
            started = time.time()

            def succeed(steps):
                global LAST_REASON, _LAST_DETAIL
                _LAST_DETAIL = {"current": current, "steps": steps,
                                "elapsedSeconds": round(time.time() - started, 2),
                                "foregroundBefore": foreground_before,
                                "foregroundAfter": foreground(),
                                "foregroundStolen": foreground() != foreground_before}
                LAST_REASON = REASON_OK
                return True, REASON_OK

            for step in range(abs(delta)):
                _post(target_hwnd, WM_KEYDOWN, key, 1)
                time.sleep(0.02)
                _post(target_hwnd, WM_KEYUP, key, 1)
                time.sleep(TIMING["switchGap"])
                state = read_ui(target_hwnd).get("chat")
                if same_chat(state, target):
                    return succeed(step + 1)
            time.sleep(TIMING["switchSettle"])
            state = read_ui(target_hwnd).get("chat")
            if same_chat(state, target):
                return succeed(abs(delta))
            return _fail(REASON_SWITCH_FAILED, target=target, current=state,
                         steps=abs(delta), delta=delta)
    except PermissionError:
        return _fail(REASON_UIPI_DENIED)
    except Exception as exc:
        _log("switch_chat raised: %s: %s" % (type(exc).__name__, exc))
        return _fail(REASON_SWITCH_FAILED, error="%s: %s" % (type(exc).__name__, exc))


# ── 离屏暂存：主人在用电脑，窗口一冒头就算打扰 ──────────────────────────────
# UIA 树只在窗口「可见」时才物化，所以不能一直藏着；做法是发之前把窗口挪到屏幕外
# （-32000,-32000，多显示器也不会露出来），发完挪回原位并恢复隐藏/最小化。
SWP_NOACTIVATE = 0x0010
SWP_NOZORDER = 0x0004
PARK_POSITION = (-32000, -32000)


def _park(hwnd):
    """把隐藏/最小化的微信窗口挪到屏幕外再拉可见；返回还原快照（不需要暂存时 None）。"""
    if not hwnd:
        return None
    iconic = bool(user32.IsIconic(hwnd))
    hidden = not bool(user32.IsWindowVisible(hwnd))
    rect = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    # 2026-11-30：微信「收进托盘」时并不隐藏窗口，而是把窗口挪到 (-21333,-21333)，
    # IsWindowVisible 仍为 True、IsIconic 也是 False，于是老的判断放行 → 不做 park、
    # 也不 show，Qt 内部仍在隐藏态，控件树读不到聊天区，发送必然 char_mode_unknown。
    # 所以把「坐标跑到屏幕外」也当成隐藏态，走同一套 park/show/还原。
    offscreen = int(rect.left) <= -10000 or int(rect.top) <= -10000
    if not iconic and not hidden and not offscreen:
        return None
    width = max(240, int(rect.right) - int(rect.left))
    height = max(240, int(rect.bottom) - int(rect.top))
    user32.SetWindowPos(hwnd, 0, PARK_POSITION[0], PARK_POSITION[1], width, height,
                        SWP_NOACTIVATE | SWP_NOZORDER)
    user32.ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE)
    time.sleep(TIMING["unhideSettle"])
    return {"hwnd": hwnd, "left": int(rect.left), "top": int(rect.top),
            "hidden": hidden, "iconic": iconic}


def _unpark(snapshot):
    """挪回原位；原来是隐藏/最小化的恢复成隐藏/最小化（绝不把窗口留在屏幕上）。"""
    if not snapshot:
        return
    hwnd = snapshot["hwnd"]
    rect = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    width = max(240, int(rect.right) - int(rect.left))
    height = max(240, int(rect.bottom) - int(rect.top))
    user32.SetWindowPos(hwnd, 0, snapshot["left"], snapshot["top"], width, height,
                        SWP_NOACTIVATE | SWP_NOZORDER)
    if snapshot["iconic"]:
        user32.ShowWindowAsync(hwnd, 6)   # SW_MINIMIZE
    elif snapshot["hidden"]:
        user32.ShowWindowAsync(hwnd, 0)   # SW_HIDE


def send(text, who=None, hwnd=None, *, exact=False):
    """对外入口：整条后台发送期间关掉窗口激活，发完还原。

    2026-11-28 主人要求「别弹窗，后台发」：WM_CHAR 打字本身不抢焦点，但微信在
    收到输入/回车时偶尔也会 SetForegroundWindow；整段加 WS_EX_NOACTIVATE 后
    发送照常成功、前台窗口不变。异常路径同样还原。
    """
    target = int(hwnd or 0) or find_hwnd()
    old_style = _enter_no_activate(target)
    park = _park(target)
    try:
        return _send_inner(text, who, target, exact=exact)
    finally:
        _exit_no_activate(target, old_style)
        _unpark(park)


def _send_inner(text, who=None, hwnd=None, *, exact=False):
    """把 text 发到已打开的会话 who；成功返回 (True, "ok")，失败返回 (False, reason)。

    前置：目标会话已经是当前会话（零焦点前提下不切会话，见模块文档第 1 条）。
    """
    global LAST_REASON, _LAST_DETAIL
    same_chat = _same_chat if not exact else lambda current, expected: norm_chat_name(current) == expected
    LAST_REASON = ""
    _LAST_DETAIL = {}
    text = "" if text is None else str(text)
    if not text.strip():
        return _fail(REASON_NO_TEXT)
    if _has_non_bmp(text):
        # 不试、不打字、不清空：直接说这条通道不支持，让调用方决定
        return _fail(REASON_UNSUPPORTED_CHAR,
                     sample=[ch for ch in text if ord(ch) > 0xFFFF][:4])
    if os.name != "nt":
        return _fail(REASON_NO_WINDOW, detail="not windows")

    target_hwnd = int(hwnd or 0) or find_hwnd()
    if not target_hwnd:
        return _fail(REASON_NO_WINDOW)

    # 1) 最小化必须取消（SW_SHOWNOACTIVATE 不抢前台）；隐藏（托盘）也可以这样拉出来
    iconic = bool(user32.IsIconic(target_hwnd))
    hidden = not bool(user32.IsWindowVisible(target_hwnd))
    if iconic or hidden:
        user32.ShowWindowAsync(target_hwnd, SW_SHOWNOACTIVATE)
        time.sleep(TIMING["unhideSettle"])
        if user32.IsIconic(target_hwnd):
            return _fail(REASON_WINDOW_MINIMIZED, iconic=True)

    try:
        with _Materialized(target_hwnd) as materialized:
            if not materialized.ok:
                detail = materialized.detail or {}
                return _fail(REASON_MATERIALIZE_FAILED,
                             nodes=int(detail.get("nodes") or 0))
            detail = read_ui(target_hwnd)
            edit = detail.get("edit")
            if edit is None:
                return _fail(REASON_MATERIALIZE_FAILED, nodes=detail.get("nodes"))

            # 2) 会话对不对：默认不切会话，只校验；switchChat=true 时用键盘切（会抢前台）
            current = detail.get("chat")
            if who and not same_chat(current, who):
                if not CONFIG.get("switchChat") and not exact:
                    return _fail(REASON_CHAT_NOT_OPEN, target=who, current=current)
                switched, switch_reason = switch_chat(who, target_hwnd, exact=exact)
                if not switched:
                    # 输入框脏/物化失败这类原因原样上抛，其余统一回落成 chat_not_open
                    if switch_reason in (REASON_INPUT_DIRTY, REASON_MATERIALIZE_FAILED,
                                         REASON_UIPI_DENIED, REASON_NO_WINDOW):
                        return _fail(switch_reason, target=who, current=current,
                                     switchReason=switch_reason)
                    return _fail(REASON_CHAT_NOT_OPEN, target=who, current=current,
                                 switchReason=switch_reason)
                detail = read_ui(target_hwnd)
                if not same_chat(detail.get("chat"), who):
                    return _fail(REASON_CHAT_NOT_OPEN, target=who,
                                 current=detail.get("chat"), switchReason="chat_drifted")
                if not _blank(detail.get("value")):
                    return _fail(REASON_INPUT_DIRTY,
                                 value=(detail.get("value") or "")[:80])

            # 3) 输入框必须是空的：有草稿就不发（清空要抢前台，宁可让前台通道跑）
            if not _blank(detail.get("value")):
                return _fail(REASON_INPUT_DIRTY, value=(detail.get("value") or "")[:80])

            # 4) 打字：auto 时先 utf16 再 gbk，都以回读逐字相等为准
            modes = []
            # 2026-11-29：输入框可能残留上一轮清空留下的换行（值=「\n」时算空但
            # 仍在框里），直接打字会变成「\n正文」，回读永远不符 → 发前先清干净。
            if read_ui(target_hwnd).get("value"):
                _clear_input(target_hwnd)
                time.sleep(0.2)
            configured = CONFIG["charMode"]
            if configured in ("utf16", "gbk"):
                modes = [configured]
            else:
                cached = _DETECTED_MODE.get(target_hwnd)
                modes = [cached] if cached else ["utf16", "gbk"]
            typed_ok = False
            for mode in modes:
                try:
                    _encode(text, mode)
                except UnicodeEncodeError:
                    _log("text 无法用 %s 编码，跳过" % mode)
                    continue
                if not _type_text(target_hwnd, text, mode):
                    _clear_input(target_hwnd)
                    return _fail(REASON_UIPI_DENIED, mode=mode)
                time.sleep(TIMING["readbackWait"])
                got = (read_ui(target_hwnd).get("value") or "")
                if got.replace("\r\n", "\n").strip() == text.replace("\r\n", "\n").strip():
                    typed_ok = True
                    _DETECTED_MODE[target_hwnd] = mode
                    break
                _log("mode=%s 回读不符（got=%r），清空后换下一种" % (mode, got[:40]))
                _clear_input(target_hwnd)
                time.sleep(TIMING["readbackWait"])
            if not typed_ok:
                return _fail(REASON_CHAR_MODE_UNKNOWN, tried=modes)

            # 5) 提交：WM_KEYDOWN VK_RETURN（WM_CHAR 0x0D 无效，本机实测）
            if exact and not same_chat(read_ui(target_hwnd).get("chat"), who):
                return _fail(REASON_CHAT_NOT_OPEN, target=who, switchReason="chat_drifted")
            started = time.time()
            if not _submit(target_hwnd):
                _clear_input(target_hwnd)
                return _fail(REASON_UIPI_DENIED, phase="submit")
            deadline = time.time() + max(0.5, TIMING["submitTimeout"])
            cleared = False
            while time.time() < deadline:
                time.sleep(TIMING["submitPoll"])
                value = read_ui(target_hwnd).get("value")
                if _blank(value):
                    cleared = True
                    break
            if not cleared:
                return _fail(REASON_SUBMIT_FAILED,
                             elapsed=round(time.time() - started, 2))
            _LAST_DETAIL = {"charMode": _DETECTED_MODE.get(target_hwnd),
                            "elapsedSeconds": round(time.time() - started, 2),
                            "foreground": foreground()}
            LAST_REASON = REASON_OK
            return True, REASON_OK
    except PermissionError:
        return _fail(REASON_UIPI_DENIED)
    except Exception as exc:
        _log("send raised: %s: %s" % (type(exc).__name__, exc))
        return _fail(REASON_MATERIALIZE_FAILED, error="%s: %s" % (type(exc).__name__, exc))


_CHAT_UI_CACHE = {"hwnd": 0, "ok": False, "at": 0.0}


def _chat_ui_state(hwnd, ttl=15.0):
    """带缓存的「这个窗口是不是已登录聊天界面」探测（登录页会返回 False）。"""
    now = time.time()
    if _CHAT_UI_CACHE["hwnd"] == hwnd and now - _CHAT_UI_CACHE["at"] < ttl:
        return _CHAT_UI_CACHE["ok"]
    ok = _has_chat_ui(hwnd)
    _CHAT_UI_CACHE.update({"hwnd": hwnd, "ok": ok, "at": now})
    return ok


def available():
    """能不能用（找到窗口 + 是已登录的聊天界面，不做物化、不打字）。

    微信掉到登录页时这里会老实返回 False，避免桥接把登录页当成主窗口瞎试。
    """
    if os.name != "nt":
        return False
    hwnd = find_hwnd()
    if not hwnd:
        return False
    return _chat_ui_state(hwnd)


def last_reason():
    return LAST_REASON


def last_detail():
    return dict(_LAST_DETAIL)


def last_foreground():
    return foreground()


# ---------------------------------------------------------------- 收尾
def shutdown():
    global _SPI_WAS_SET_BY_US
    if _SPI_WAS_SET_BY_US:
        _set_screen_reader(True)
        _SPI_WAS_SET_BY_US = False


def _register_atexit():
    global _ATEXIT_REGISTERED
    if _ATEXIT_REGISTERED:
        return
    try:
        import atexit
        atexit.register(shutdown)
        _ATEXIT_REGISTERED = True
    except Exception:
        pass


_register_atexit()

if __name__ == "__main__":
    import json
    action = (sys.argv[1] if len(sys.argv) > 1 else "probe").lower()
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    if action == "probe":
        print(json.dumps(probe(sample_seconds=1.0), ensure_ascii=False, indent=2))
    elif action == "send":
        text_arg = sys.argv[2] if len(sys.argv) > 2 else ""
        who_arg = sys.argv[3] if len(sys.argv) > 3 else None
        ok, reason = send(text_arg, who_arg)
        print(json.dumps({"ok": ok, "reason": reason, "detail": last_detail(),
                          "foreground": foreground()}, ensure_ascii=False, indent=2))
        sys.exit(0 if ok else 1)
    elif action == "switch":
        who_arg = sys.argv[2] if len(sys.argv) > 2 else ""
        ok, reason = switch_chat(who_arg)
        print(json.dumps({"ok": ok, "reason": reason, "detail": last_detail(),
                          "chat": (read_ui(find_hwnd()).get("chat") if find_hwnd() else None),
                          "foreground": foreground()}, ensure_ascii=False, indent=2))
        sys.exit(0 if ok else 1)
    else:
        print("usage: bg_send.py [probe|send <text> [who]|switch <who>]")
        sys.exit(2)
