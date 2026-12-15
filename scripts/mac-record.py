#!/usr/bin/env python3
"""
mac-record.py — leave a trail of breadcrumbs while a task is done once in a
native Mac app, by anyone: Mike, a Claude session, or OpenAI's Skydive. The
trail compiles into a desktop recipe (mac-run.py compile) that replays at
machine speed with no model in the loop.

What it sees:
  - every mouse click and key press that reaches the session (a listen-only
    event tap: real input and synthetic events posted by agents alike), each
    click resolved to the AX element under the pointer, with its ancestors;
  - Accessibility notifications from every regular app (AXMenuItemSelected,
    AXValueChanged, AXWindowCreated). An agent that works through AX actions
    (an AXPress on a menu item, an AXValue set) posts no click or key, so
    these are the only trace it leaves. An AXPress on a menu item posts no
    AXMenuItemSelected (macOS 26): only the window it opens shows, so an agent's
    new window carries menuGuess, the app's enabled New... menu items. Each one is marked "agent": true when
    no real click or key came in the second before it, so the compiler adds a
    step for it and skips the echo of input it already recorded;
  - a 4 Hz watch of the frontmost app, focused window and focused element, so
    a flow driven through AX actions (no events) still leaves focus changes.
It never records what is typed into a secure (password) field.

USAGE:
  mac-record.py start [--name N]     # record until Ctrl-C or `stop`; prints the trace path
  mac-record.py stop                 # stop the running recorder
  mac-record.py list                 # recent traces
Traces: ~/.yeshie/mac-traces/<id>.jsonl (YESHIE_MAC_TRACE_DIR overrides).

Needs PyObjC with Quartz, and Accessibility plus Input Monitoring permission for
the app that launches it (Terminal, or the Claude app).
"""

from __future__ import annotations

import argparse
import glob
import importlib.util
import json
import os
import signal
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mac_run_core as core  # noqa: E402

_spec = importlib.util.spec_from_file_location('mac_guide', os.path.join(HERE, 'mac-guide.py'))
mg = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mg)

TRACE_DIR = os.path.expanduser(os.environ.get('YESHIE_MAC_TRACE_DIR', '~/.yeshie/mac-traces'))
PIDFILE = os.path.join(TRACE_DIR, 'recorder.pid')
NAMED_KEYS = {36: 'return', 48: 'tab', 53: 'escape', 51: 'delete', 117: 'forwarddelete',
              123: 'left', 124: 'right', 125: 'down', 126: 'up', 76: 'enter'}
REV_KEYS = None
AX_NOTES = ('AXMenuItemSelected', 'AXValueChanged', 'AXWindowCreated')
AGENT_GAP_S = 1.0  # an AX notification with no click or key this long before it came from an agent


def die(msg):
    print(f'mac-record: {msg}', file=sys.stderr)
    sys.exit(1)


def attrs_of(elem):
    a = mg.AXTree().attrs(elem)
    if a.get('role') in core.SECRET_ROLES or a.get('subrole') in core.SECRET_SUBROLES:
        a['value'] = None
    return {k: v for k, v in a.items() if v not in (None, '')}


def ancestors_of(elem, limit=25):
    out = []
    cur = mg.ax_get(elem, 'AXParent')
    while cur is not None and len(out) < limit:
        a = attrs_of(cur)
        if a.get('role') == 'AXApplication':
            break
        out.append(a)
        cur = mg.ax_get(cur, 'AXParent')
    return list(reversed(out))  # outermost first


def window_title(ancestors):
    for a in ancestors:
        if a.get('role') == 'AXWindow':
            return a.get('title')
    return None


def bundle_for_pid(pid):
    app = mg.AppKit.NSRunningApplication.runningApplicationWithProcessIdentifier_(pid)
    return (app.bundleIdentifier() or app.localizedName()) if app else None


class Recorder:
    def __init__(self, path):
        self.fh = open(path, 'a', encoding='utf-8')
        self.syswide = mg.AS.AXUIElementCreateSystemWide()
        self.last_front = None
        self.last_focus = None
        self.text_buf = ''
        self.text_node = None
        self.text_app = None
        self.text_window = None
        self.last_input_t = 0.0
        self.observers = {}  # pid -> AXObserver, kept alive while recording
        self.last_value = {}  # (pid, role, title, description, identifier) -> last value seen

    def emit(self, ev):
        ev['t'] = round(time.time(), 3)
        self.fh.write(json.dumps(ev, default=str) + '\n')
        self.fh.flush()

    def flush_text(self):
        if self.text_buf:
            self.emit({'kind': 'text', 'app': self.text_app, 'window': self.text_window,
                       'node': self.text_node or {}, 'text': self.text_buf})
        self.text_buf = ''

    def focused(self):
        el = mg.ax_get(self.syswide, 'AXFocusedUIElement')
        if el is None:
            # macOS 26 answers the system-wide query with -25204 (cannot complete);
            # the frontmost app's own element still knows its focus.
            app = mg.AppKit.NSWorkspace.sharedWorkspace().frontmostApplication()
            if app is not None:
                el = mg.ax_get(mg.AS.AXUIElementCreateApplication(app.processIdentifier()), 'AXFocusedUIElement')
        return el

    def on_click(self, x, y):
        self.last_input_t = time.time()
        self.flush_text()
        try:
            err, el = mg.AS.AXUIElementCopyElementAtPosition(self.syswide, x, y, None)
        except Exception:
            err, el = 1, None
        if err != 0 or el is None:
            self.emit({'kind': 'click', 'at': [x, y], 'node': {}})
            return
        anc = ancestors_of(el)
        try:
            _, pid = mg.AS.AXUIElementGetPid(el, None)
        except Exception:
            pid = None
        self.emit({'kind': 'click', 'at': [round(x), round(y)], 'app': bundle_for_pid(pid) if pid else None,
                   'window': window_title(anc), 'node': attrs_of(el), 'ancestors': anc})

    def on_key(self, keycode, chars, flags):
        self.last_input_t = time.time()
        Q = _q()
        mods = []
        if flags & Q.kCGEventFlagMaskCommand:
            mods.append('cmd')
        if flags & Q.kCGEventFlagMaskControl:
            mods.append('ctrl')
        if flags & Q.kCGEventFlagMaskAlternate and keycode in NAMED_KEYS:
            mods.append('alt')
        if mods or keycode in NAMED_KEYS:
            self.flush_text()
            key = NAMED_KEYS.get(keycode) or _key_name(keycode) or chars.lower()
            if flags & Q.kCGEventFlagMaskShift and mods:
                mods.append('shift')
            self.emit({'kind': 'key', 'app': self.frontmost(), 'keys': core.keys_spec(mods, key)})
            return
        el = self.focused()
        node = attrs_of(el) if el is not None else {}
        if self.text_buf and node != self.text_node:
            self.flush_text()
        if not self.text_buf:
            self.text_node = node
            self.text_app = self.frontmost()
            self.text_window = window_title(ancestors_of(el)) if el is not None else None
        secret = node.get('role') in core.SECRET_ROLES or node.get('subrole') in core.SECRET_SUBROLES
        self.text_buf += '•' if secret else chars

    def frontmost(self):
        app = mg.AppKit.NSWorkspace.sharedWorkspace().frontmostApplication()
        return (app.bundleIdentifier() or app.localizedName()) if app else None

    # -- AX notifications: the trail an agent's AX actions leave

    def watch_app(self, pid):
        if not pid or pid in self.observers or pid == os.getpid():
            return
        try:
            err, obs = mg.AS.AXObserverCreate(pid, _ax_callback(self), None)
        except Exception as exc:
            self.emit({'kind': 'error', 'error': f'AXObserverCreate {pid}: {exc}'})
            return
        if err != 0 or obs is None:
            self.emit({'kind': 'error', 'error': f'AXObserverCreate {pid} returned {err}'})
            return
        app_el = mg.AS.AXUIElementCreateApplication(pid)
        added = []
        for note in AX_NOTES:
            try:
                if mg.AS.AXObserverAddNotification(obs, app_el, note, None) == 0:
                    added.append(note)
            except Exception:
                pass
        Q = _q()
        Q.CFRunLoopAddSource(Q.CFRunLoopGetCurrent(), mg.AS.AXObserverGetRunLoopSource(obs),
                             Q.kCFRunLoopDefaultMode)
        self.observers[pid] = (obs, app_el)
        self.emit({'kind': 'watch', 'pid': pid, 'app': bundle_for_pid(pid), 'notes': added})

    def on_ax(self, observer, element, note, refcon):
        try:
            agent = time.time() - self.last_input_t > AGENT_GAP_S
            a = attrs_of(element)
            try:
                _, pid = mg.AS.AXUIElementGetPid(element, None)
            except Exception:
                pid = None
            if note == 'AXValueChanged':
                if a.get('role') not in core.EDITABLE_ROLES and not core._is_secret(a):
                    return
                key = (pid, a.get('role'), a.get('title'), a.get('description'), a.get('identifier'))
                if self.last_value.get(key) == a.get('value'):
                    return
                self.last_value[key] = a.get('value')
            anc = ancestors_of(element)
            ev = {'kind': 'ax', 'note': str(note), 'agent': agent,
                  'app': bundle_for_pid(pid) if pid else self.frontmost(),
                  'window': window_title(anc) or (a.get('title') if a.get('role') == 'AXWindow' else None),
                  'node': a, 'ancestors': anc}
            if agent:
                self.flush_text()  # typing that came before the agent's action stays before it
                if str(note) == 'AXWindowCreated' and a.get('role') == 'AXWindow' and pid:
                    ev['menuGuess'] = new_item_paths(pid)
            self.emit(ev)
        except Exception as exc:  # a bad notification must not stop the recording
            self.emit({'kind': 'error', 'error': f'ax {note}: {exc}'})

    def watch_all(self):
        # Watch every regular app, not only the frontmost: an agent can activate an
        # app and AXPress its menu within ~100 ms, before the 4 Hz poll sees it.
        for app in mg.AppKit.NSWorkspace.sharedWorkspace().runningApplications():
            if app.activationPolicy() == mg.AppKit.NSApplicationActivationPolicyRegular:
                self.watch_app(app.processIdentifier())

    def poll(self):
        now = time.time()
        if now - getattr(self, '_last_scan', 0) > 1.0:
            self._last_scan = now
            self.watch_all()
        front = self.frontmost()
        if front != self.last_front:
            self.flush_text()
            self.last_front = front
            self.emit({'kind': 'activate', 'app': front})
            app = mg.AppKit.NSWorkspace.sharedWorkspace().frontmostApplication()
            if app is not None:
                self.watch_app(app.processIdentifier())
        el = self.focused()
        if el is not None:
            a = attrs_of(el)
            win = window_title(ancestors_of(el))
            # the window is part of the signature: a new document's text area looks
            # identical to the last one, so without it a new window left no trace
            sig = (a.get('role'), a.get('title'), a.get('description'), a.get('identifier'), win)
            if sig != self.last_focus:
                self.last_focus = sig
                self.emit({'kind': 'focus', 'app': front, 'window': win, 'node': a})


NEW_TITLES = ('New', 'New Document', 'New Window', 'New Tab', 'New Note', 'New Message',
              'New Folder', 'New Finder Window', 'New Event', 'New Playlist')


def new_item_paths(pid):
    """Enabled menu items titled New... in the app's menu bar, as menu paths. Used to
    name the likely menu step behind a window an agent opened with no input."""
    out = []
    bar = mg.ax_get(mg.AS.AXUIElementCreateApplication(pid), 'AXMenuBar')
    for top in (mg.ax_get(bar, 'AXChildren') or [])[1:]:  # skip the Apple menu
        top_title = mg.ax_get(top, 'AXTitle')
        for menu in mg.ax_get(top, 'AXChildren') or []:
            for item in mg.ax_get(menu, 'AXChildren') or []:
                t = mg.ax_get(item, 'AXTitle')
                if t in NEW_TITLES and mg.ax_get(item, 'AXEnabled'):
                    out.append([top_title, t])
    return out


def _q():
    import Quartz
    return Quartz


_AX_CB = None
_AX_REC = None


def _ax_callback(rec):
    """PyObjC accepts only a closure built with the C signature of AXObserverCallback;
    a bound method raises 'Callable argument is not a PyObjC closure'. Build it once and
    route it to the live recorder."""
    global _AX_CB, _AX_REC
    _AX_REC = rec
    if _AX_CB is None:
        import objc

        @objc.callbackFor(mg.AS.AXObserverCreate)
        def cb(observer, element, note, refcon):
            if _AX_REC is not None:
                _AX_REC.on_ax(observer, element, note, refcon)
        _AX_CB = cb
    return _AX_CB


def _key_name(code):
    global REV_KEYS
    if REV_KEYS is None:
        spec = importlib.util.spec_from_file_location('mac_run', os.path.join(HERE, 'mac-run.py'))
        mr = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mr)
        REV_KEYS = {}
        for name, c in mr.KEYCODES.items():
            REV_KEYS.setdefault(c, name)
    return REV_KEYS.get(code)


def cmd_start(args):
    if mg.AS is None:
        die('PyObjC is missing (pip install pyobjc-framework-ApplicationServices pyobjc-framework-Cocoa pyobjc-framework-Quartz)')
    if not mg.ax_trusted():
        die('no Accessibility permission for this process')
    Q = _q()
    os.makedirs(TRACE_DIR, exist_ok=True)
    trace_id = time.strftime('%Y%m%d-%H%M%S') + (f'-{args.name}' if args.name else '')
    path = os.path.join(TRACE_DIR, f'{trace_id}.jsonl')
    rec = Recorder(path)

    def callback(proxy, etype, event, refcon):
        try:
            if etype == Q.kCGEventLeftMouseDown:
                x, y = Q.CGEventGetLocation(event)
                rec.on_click(float(x), float(y))
            elif etype == Q.kCGEventKeyDown:
                code = Q.CGEventGetIntegerValueField(event, Q.kCGKeyboardEventKeycode)
                _, chars = Q.CGEventKeyboardGetUnicodeString(event, 32, None, None)  # agents post up to ~20 units per event; 8 truncated them
                rec.on_key(int(code), chars or '', Q.CGEventGetFlags(event))
            elif etype in (Q.kCGEventTapDisabledByTimeout, Q.kCGEventTapDisabledByUserInput):
                Q.CGEventTapEnable(tap, True)
        except Exception as exc:  # a bad event must not kill the tap
            rec.emit({'kind': 'error', 'error': str(exc)})
        return event

    mask = Q.CGEventMaskBit(Q.kCGEventLeftMouseDown) | Q.CGEventMaskBit(Q.kCGEventKeyDown)
    tap = Q.CGEventTapCreate(Q.kCGSessionEventTap, Q.kCGHeadInsertEventTap,
                             Q.kCGEventTapOptionListenOnly, mask, callback, None)
    if tap is None:
        die('could not create the event tap: grant Input Monitoring to this app in System Settings')
    src = Q.CFMachPortCreateRunLoopSource(None, tap, 0)
    loop = Q.CFRunLoopGetCurrent()
    Q.CFRunLoopAddSource(loop, src, Q.kCFRunLoopCommonModes)
    Q.CGEventTapEnable(tap, True)

    with open(PIDFILE, 'w') as fh:
        fh.write(f'{os.getpid()}\n{path}\n')
    stop = {'now': False}

    def on_signal(*_):
        stop['now'] = True
        Q.CFRunLoopStop(loop)
    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)
    rec.emit({'kind': 'start', 'name': args.name})
    print(json.dumps({'recording': path, 'pid': os.getpid()}), flush=True)
    while not stop['now']:
        Q.CFRunLoopRunInMode(Q.kCFRunLoopDefaultMode, 0.25, False)
        rec.poll()
    rec.flush_text()
    rec.emit({'kind': 'stop'})
    try:
        os.remove(PIDFILE)
    except OSError:
        pass
    print(json.dumps({'trace': path}))
    return 0


def cmd_stop(_args):
    try:
        pid, path = open(PIDFILE).read().split('\n')[:2]
    except OSError:
        die('no recorder is running')
    os.kill(int(pid), signal.SIGINT)
    print(json.dumps({'stopped': int(pid), 'trace': path}))
    return 0


def cmd_list(_args):
    for p in sorted(glob.glob(os.path.join(TRACE_DIR, '*.jsonl')))[-20:]:
        with open(p) as fh:
            n = sum(1 for _ in fh)
        print(f'{p}\t{n} events')
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description='Record a desktop task as AX breadcrumbs')
    sub = p.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('start')
    s.add_argument('--name')
    sub.add_parser('stop')
    sub.add_parser('list')
    args = p.parse_args(argv)
    sys.exit({'start': cmd_start, 'stop': cmd_stop, 'list': cmd_list}[args.cmd](args))


if __name__ == '__main__':
    main()
