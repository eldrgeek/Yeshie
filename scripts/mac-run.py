#!/usr/bin/env python3
"""
mac-run.py — do a routine task in a native Mac app at machine speed, from a
desktop recipe, with no model in the loop unless a control has moved.

The desktop half of Yeshie: a recipe is a list of Accessibility (AX) actions
(press, setValue, type, key, menu, open, waitFor, shell). Each target is found
the way mac-guide.py finds one. When a target is missing, the run heals in
tiers, cheapest first, and writes what it learned back into the recipe:

  tier 0  cached / written matcher               (ms, free)
  tier 1  fuzzy score over the visible AX tree   (ms, free)
  tier 2  fast model picks from 20 candidates    (~1-3 s, Haiku)
  tier 3  give up with exit 5: escalate to a big model or Skydive, then
          record that run with mac-record.py so the next one is tier 0.

USAGE:
  mac-run.py run apps/<app>/tasks/<name>.recipe.json [--set k=v] [--no-model] [--dry-run]
  mac-run.py find "<what Mike asked for>"          # which recipe fits, best first
  mac-run.py list                                  # every recipe
  mac-run.py compile <trace.jsonl> --name N [--title T] [--param name=literal]
  mac-run.py check <recipe>                        # validate; resolve targets now if the app is up

RECIPE: see docs/DESKTOP-RECIPES.md. Targets use mac-guide's matcher keys.

EXIT: 0 done and verified, 1 error, 4 ran but doneWhen did not hold,
      5 a target could not be found even after healing (escalate).

ENV: YESHIE_FAST_MODEL (default claude-haiku-5-5), ANTHROPIC_API_KEY (else
     `claude -p` is used), YESHIE_MAC_RUN_DIR (run logs, default ~/.yeshie/mac-runs).
"""

from __future__ import annotations

import argparse
import glob
import importlib.util
import json
import os
import secrets
import shutil
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import mac_guide_core as gcore  # noqa: E402
import mac_run_core as core  # noqa: E402

_spec = importlib.util.spec_from_file_location('mac_guide', os.path.join(HERE, 'mac-guide.py'))
mg = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mg)

FAST_MODEL = os.environ.get('YESHIE_FAST_MODEL', 'claude-haiku-5-5')
RUN_DIR = os.path.expanduser(os.environ.get('YESHIE_MAC_RUN_DIR', '~/.yeshie/mac-runs'))
POLL = 0.05

KEYCODES = {
    'a': 0, 's': 1, 'd': 2, 'f': 3, 'h': 4, 'g': 5, 'z': 6, 'x': 7, 'c': 8, 'v': 9, 'b': 11,
    'q': 12, 'w': 13, 'e': 14, 'r': 15, 'y': 16, 't': 17, '1': 18, '2': 19, '3': 20, '4': 21,
    '6': 22, '5': 23, '=': 24, '9': 25, '7': 26, '-': 27, '8': 28, '0': 29, ']': 30, 'o': 31,
    'u': 32, '[': 33, 'i': 34, 'p': 35, 'return': 36, 'enter': 36, 'l': 37, 'j': 38, "'": 39,
    'k': 40, ';': 41, '\\': 42, ',': 43, '/': 44, 'n': 45, 'm': 46, '.': 47, 'tab': 48,
    'space': 49, '`': 50, 'delete': 51, 'backspace': 51, 'escape': 53, 'esc': 53,
    'forwarddelete': 117, 'home': 115, 'end': 119, 'pageup': 116, 'pagedown': 121,
    'left': 123, 'right': 124, 'down': 125, 'up': 126,
    'f1': 122, 'f2': 120, 'f3': 99, 'f4': 118, 'f5': 96, 'f6': 97, 'f7': 98, 'f8': 100,
}


def need_pyobjc():
    """Re-run this script under a python3 that has PyObjC (mac-guide's list)."""
    if mg.AS is not None:
        return
    if not os.environ.get('MAC_RUN_REEXEC'):
        for py in mg.PYOBJC_PYTHONS:
            if not os.access(py, os.X_OK) or os.path.realpath(py) == os.path.realpath(sys.executable):
                continue
            if subprocess.run([py, '-c', 'import ApplicationServices, AppKit, Quartz'], capture_output=True).returncode == 0:
                os.environ['MAC_RUN_REEXEC'] = '1'
                os.execv(py, [py, os.path.abspath(__file__)] + sys.argv[1:])
    die('PyObjC is missing: pip install pyobjc-framework-ApplicationServices pyobjc-framework-Cocoa pyobjc-framework-Quartz')


def die(msg, code=1):
    print(f'mac-run: {msg}', file=sys.stderr)
    sys.exit(code)


# ---------------------------------------------------------------- AX actions

def flags_for(mods):
    Q = _quartz()
    bits = {'cmd': Q.kCGEventFlagMaskCommand, 'shift': Q.kCGEventFlagMaskShift,
            'alt': Q.kCGEventFlagMaskAlternate, 'ctrl': Q.kCGEventFlagMaskControl,
            'fn': Q.kCGEventFlagMaskSecondaryFn}
    out = 0
    for m in mods:
        out |= bits[m]
    return out


def _quartz():
    import Quartz
    return Quartz


def send_keys(spec):
    Q = _quartz()
    mods, key = core.parse_keys(spec)
    if key not in KEYCODES:
        raise core.RecipeError(f'unknown key {key!r} in {spec!r}')
    code, flags = KEYCODES[key], flags_for(mods)
    for down in (True, False):
        ev = Q.CGEventCreateKeyboardEvent(None, code, down)
        Q.CGEventSetFlags(ev, flags)
        Q.CGEventPost(Q.kCGHIDEventTap, ev)
        time.sleep(0.008)


def type_text(text):
    Q = _quartz()
    for i in range(0, len(text), 16):  # CGEvent carries at most ~20 UTF-16 units
        chunk = text[i:i + 16]
        for down in (True, False):
            ev = Q.CGEventCreateKeyboardEvent(None, 0, down)
            Q.CGEventKeyboardSetUnicodeString(ev, len(chunk), chunk)
            Q.CGEventPost(Q.kCGHIDEventTap, ev)
        time.sleep(0.006)


def click_at(frame):
    Q = _quartz()
    x, y = frame[0] + frame[2] / 2, frame[1] + frame[3] / 2
    for kind in (Q.kCGEventLeftMouseDown, Q.kCGEventLeftMouseUp):
        ev = Q.CGEventCreateMouseEvent(None, kind, (x, y), Q.kCGMouseButtonLeft)
        Q.CGEventPost(Q.kCGHIDEventTap, ev)
        time.sleep(0.02)


def ax_press(node, frame):
    AS = mg.AS
    for action in ('AXPress', 'AXConfirm', 'AXPick'):
        try:
            if AS.AXUIElementPerformAction(node, action) == 0:
                return action
        except Exception:
            pass
    if frame:
        click_at(frame)
        return 'click'
    raise RuntimeError('control has no press action and no frame to click')


def ax_set_value(node, value):
    AS = mg.AS
    try:
        AS.AXUIElementSetAttributeValue(node, 'AXFocused', True)
    except Exception:
        pass
    err = AS.AXUIElementSetAttributeValue(node, 'AXValue', value)
    if err == 0 and str(mg.ax_get(node, 'AXValue') or '') == str(value):
        return 'AXValue'
    # some fields ignore AXValue: select all and type instead
    send_keys('cmd+a')
    type_text(str(value))
    return 'typed'


def ax_focus(node, frame):
    AS = mg.AS
    try:
        if AS.AXUIElementSetAttributeValue(node, 'AXFocused', True) == 0:
            return 'AXFocused'
    except Exception:
        pass
    return ax_press(node, frame)


def ax_menu(app_spec, path, wait_s=5.0):
    # A freshly launched app answers AX before its menu bar is filled in, so a
    # cold run used to fail with "menu item 'File' not found". Wait for the
    # top-level item instead of failing on the first read.
    deadline = time.time() + wait_s
    while True:
        elem = mg.app_element(app_spec)
        bar = mg.ax_get(elem, 'AXMenuBar') if elem is not None else None
        tops = [gcore._norm(mg.ax_get(k, 'AXTitle')) for k in (mg.ax_get(bar, 'AXChildren') or [])] if bar is not None else []
        if gcore._norm(path[0]) in tops or time.time() >= deadline:
            break
        time.sleep(POLL)
    if elem is None:
        raise RuntimeError(f'{app_spec} is not running')
    level = bar
    for depth, name in enumerate(path):
        kids = mg.ax_get(level, 'AXChildren') or []
        if depth > 0 and len(kids) == 1 and mg.ax_get(kids[0], 'AXRole') == 'AXMenu':
            kids = mg.ax_get(kids[0], 'AXChildren') or []
        hit = None
        for k in kids:
            if gcore._norm(mg.ax_get(k, 'AXTitle')) == gcore._norm(name):
                hit = k
                break
        if hit is None:
            raise LookupError(f'menu item {name!r} not found (path {path})')
        if depth == len(path) - 1:
            mg.AS.AXUIElementPerformAction(hit, 'AXPress')
            return 'AXPress'
        level = hit
    return 'AXPress'


# ---------------------------------------------------------------- finding, with heals

class Finder:
    def __init__(self, app, use_model, log):
        self.app = app
        self.use_model = use_model
        self.log = log

    def probe(self, app=None):
        return mg.Probe(app or self.app, True)

    def tier0(self, matchers, app, wait_s):
        deadline = time.time() + wait_s
        while True:
            p = self.probe(app)
            for m in matchers:
                node = p.find(m)
                if node is not None:
                    return node, p.frame(node), m
            if time.time() >= deadline:
                return None, None, None
            time.sleep(POLL)

    def candidates(self, app, matchers):
        tree = mg.AXTree()
        out = []
        win = None
        for m in matchers:
            if isinstance(m, dict) and m.get('window'):
                win = m['window']
        roots = mg.roots_for(app, {'window': win} if win else {}) or mg.roots_for(app, {})
        for wi, root in enumerate(roots):
            wt = str(mg.ax_get(root, 'AXTitle') or '')
            for node, anc in gcore.walk(root, tree.children):
                a = tree.attrs(node)
                if not a.get('frame') or gcore.clipped(a['frame'], [tree.attrs(x) for x in anc]):
                    continue
                # AXWindows lists front to back; name the window so a model (or a
                # person reading an escalation) can tell one document's control
                # from the same control in another open document
                if wt and mg.ax_get(root, 'AXRole') == 'AXWindow':
                    a = dict(a, window=wt + (' (front)' if wi == 0 else ''))
                out.append((node, a, wt))
        return out

    def resolve(self, step, matchers, app, wait_s=3.0):
        """(node, frame, tier, learned_matcher) or (None, None, None, None)."""
        node, frame, m = self.tier0(matchers, app, wait_s)
        if node is not None:
            return node, frame, 0, None
        cands = self.candidates(app, matchers)
        ranked = core.rank(cands, matchers)
        top = core.confident(ranked)
        if top is not None:
            _, node, attrs = top
            return node, attrs['frame'], 1, core.unpin_window(core.matcher_for(attrs, _window_of(cands, node)), matchers)
        if not self.use_model or not ranked:
            self.log['escalate'] = {'step': step, 'candidates': [core.describe(r[2]) for r in ranked[:10]]}
            return None, None, None, None
        prompt = core.model_prompt(step, ranked)
        t0 = time.time()
        answer = ask_fast_model(prompt)
        self.log.setdefault('modelCalls', []).append({'ms': int((time.time() - t0) * 1000), 'answer': answer})
        i = core.parse_choice(answer, len(ranked))
        if i is None:
            self.log['escalate'] = {'step': step, 'candidates': [core.describe(r[2]) for r in ranked[:10]]}
            return None, None, None, None
        _, node, attrs = ranked[i]
        return node, attrs['frame'], 2, core.unpin_window(core.matcher_for(attrs, _window_of(cands, node)), matchers)


def _window_of(cands, node):
    for n, _, wt in cands:
        if n is node:
            return wt or None
    return None


def ask_fast_model(prompt):
    key = os.environ.get('ANTHROPIC_API_KEY')
    if key:
        body = json.dumps({'model': FAST_MODEL, 'max_tokens': 8,
                           'messages': [{'role': 'user', 'content': prompt}]}).encode()
        req = urllib.request.Request('https://api.anthropic.com/v1/messages', data=body, headers={
            'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                data = json.load(r)
            return ''.join(b.get('text', '') for b in data.get('content', []))
        except Exception as exc:
            return f'error {exc}'
    claude = shutil.which('claude')
    if not claude:
        return 'error: no ANTHROPIC_API_KEY and no claude CLI'
    try:
        r = subprocess.run([claude, '-p', '--model', 'haiku', prompt], capture_output=True, text=True, timeout=60)
        return r.stdout.strip()
    except Exception as exc:
        return f'error {exc}'


# ---------------------------------------------------------------- run

def bring_up(recipe):
    if recipe.get('open') or recipe.get('app'):
        mg.bring_up({'app': recipe.get('app') or '', 'open': recipe.get('open')})
    app = mg.running_app(recipe.get('app')) if recipe.get('app') else None
    if app is not None:
        app.activateWithOptions_(mg.AppKit.NSApplicationActivateIgnoringOtherApps)


def wait_done(done, app, timeout_s):
    watch = gcore.StepWatch()
    deadline = time.time() + timeout_s
    while True:
        if gcore.is_step_done(done, watch, mg.Probe(app, True)):
            return True
        if time.time() >= deadline:
            return False
        time.sleep(POLL * 2)


def run_recipe(path, values, use_model=True, dry_run=False, heal_write=True):
    recipe = core.load_recipe(path, values)
    raw = json.load(open(path, encoding='utf-8'))  # unfilled, for writing heals back
    run_id = f'mr_{int(time.time())}_{secrets.token_hex(3)}'
    log = {'runId': run_id, 'recipe': path, 'title': recipe.get('title'), 'steps': [], 'startedAt': time.time()}
    if not mg.ax_trusted():
        die('no Accessibility permission for this process (System Settings > Privacy > Accessibility)')
    t_all = time.time()
    bring_up(recipe)
    finder = Finder(recipe.get('app'), use_model, log)
    healed = False
    status = 'done'
    for i, step in enumerate(recipe['steps']):
        t0 = time.time()
        app = step.get('app') or recipe.get('app')
        row = {'i': i, 'do': step['do']}
        try:
            node = frame = None
            if step.get('target'):
                matchers = core.targets_for(recipe, i)
                if step.get('optional'):
                    # an optional control (a chip that only some states show): look
                    # for it briefly at tier 0, and skip the step without healing
                    node, frame, _m = finder.tier0(matchers, app, step.get('waitS', 0.8))
                    tier, learned = (0 if node is not None else None), None
                    if node is None:
                        row['skipped'] = 'optional target not present'
                        row['ms'] = int((time.time() - t0) * 1000)
                        log['steps'].append(row)
                        continue
                else:
                    node, frame, tier, learned = finder.resolve(step, matchers, app, step.get('waitS', 3.0))
                row['tier'] = tier
                if node is None:
                    status = 'escalate'
                    row['error'] = 'target not found'
                    log['steps'].append(row)
                    break
                if learned and heal_write:
                    core.remember(raw, i, learned)
                    healed = True
                    row['learned'] = learned
            if dry_run:
                row['would'] = step['do']
            elif step['do'] == 'press':
                row['via'] = ax_press(node, frame)
            elif step['do'] == 'focus':
                row['via'] = ax_focus(node, frame)
            elif step['do'] == 'setValue':
                row['via'] = ax_set_value(node, step['value'])
            elif step['do'] == 'type':
                if node is not None:
                    ax_focus(node, frame)
                type_text(step['text'])
            elif step['do'] == 'key':
                send_keys(step['keys'])
            elif step['do'] == 'menu':
                row['via'] = ax_menu(app, step['path'])
            elif step['do'] == 'open':
                mg.bring_up({'app': step.get('app') or '', 'open': step.get('url')})
            elif step['do'] == 'shell':
                r = subprocess.run(step['cmd'], shell=True, capture_output=True, text=True, timeout=step.get('timeoutS', 60))
                if r.returncode != 0:
                    raise RuntimeError(f'shell exited {r.returncode}: {r.stderr[-300:]}')
            if step.get('until') or step['do'] == 'waitFor':
                done = step.get('until')
                if not dry_run and not wait_done(done, app, step.get('timeoutS', 10)):
                    raise TimeoutError(f'step {i}: {json.dumps(done)} did not hold')
            elif not dry_run:
                time.sleep(step.get('settleS', 0.08))
        except core.RecipeError as exc:
            row['error'] = str(exc)
            status = 'error'
        except Exception as exc:  # keep the log; the failure is the result
            row['error'] = f'{type(exc).__name__}: {exc}'
            status = 'error'
        row['ms'] = int((time.time() - t0) * 1000)
        log['steps'].append(row)
        if status != 'done':
            break
    if status == 'done' and not dry_run:
        if not wait_done(recipe['doneWhen'], recipe.get('app'), recipe.get('verifyS', 10)):
            status = 'unverified'
    log['status'] = status
    log['ms'] = int((time.time() - t_all) * 1000)
    if healed and heal_write:
        with open(path, 'w', encoding='utf-8') as fh:
            json.dump(raw, fh, indent=2)
            fh.write('\n')
        log['recipeUpdated'] = True
    os.makedirs(RUN_DIR, exist_ok=True)
    with open(os.path.join(RUN_DIR, f'{run_id}.json'), 'w') as fh:
        json.dump(log, fh, indent=1, default=str)
    print(json.dumps(log, default=str))
    return {'done': 0, 'unverified': 4, 'escalate': core.EXIT_ESCALATE}.get(status, 1)


# ---------------------------------------------------------------- other commands

def all_recipes():
    out = []
    for p in sorted(glob.glob(os.path.join(ROOT, 'apps', '*', 'tasks', '*.recipe.json'))):
        try:
            out.append((p, json.load(open(p, encoding='utf-8'))))
        except (OSError, ValueError):
            pass
    return out


def cmd_find(args):
    rows = core.route(args.ask, all_recipes())
    print(json.dumps([{'score': s, 'recipe': os.path.relpath(p, ROOT)} for s, p in rows], indent=1))
    return 0 if rows else 2


def cmd_list(_args):
    for p, r in all_recipes():
        print(f'{os.path.relpath(p, ROOT)}\t{r.get("title", "")}\t{(r.get("_meta") or {}).get("status", "")}')
    return 0


def cmd_compile(args):
    events = []
    with open(args.trace, encoding='utf-8') as fh:
        for line in fh:
            line = line.strip()
            if line:
                events.append(json.loads(line))
    recipe, notes = core.compile_trace(events, title=args.title)
    params = dict(kv.split('=', 1) for kv in args.param)
    if params:
        recipe = core.parameterize(recipe, params)
    app = recipe.get('app') or 'unknown'
    out = args.out or os.path.join(ROOT, 'apps', app, 'tasks', f'{args.name}.recipe.json')
    if os.path.exists(out) and not args.force:
        die(f'{out} exists; pass --force to overwrite')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, 'w', encoding='utf-8') as fh:
        json.dump(recipe, fh, indent=2)
        fh.write('\n')
    print(json.dumps({'recipe': out, 'steps': len(recipe['steps']), 'notes': notes}, indent=1))
    return 0


def cmd_check(args):
    try:
        recipe = core.load_recipe(args.recipe, dict(kv.split('=', 1) for kv in args.set))
    except (OSError, ValueError) as exc:
        die(str(exc))
    rows = []
    if mg.AS is not None and mg.ax_trusted() and mg.running_app(recipe.get('app')):
        for i, step in enumerate(recipe['steps']):
            if step.get('target'):
                p = mg.Probe(step.get('app') or recipe.get('app'), True)
                hit = next((p.find(m) for m in core.targets_for(recipe, i) if p.find(m) is not None), None)
                rows.append({'step': i, 'found': hit is not None})
    print(json.dumps({'ok': True, 'steps': len(recipe['steps']), 'targetsNow': rows}))
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description='Run desktop recipes at machine speed')
    sub = p.add_subparsers(dest='cmd', required=True)
    r = sub.add_parser('run')
    r.add_argument('recipe')
    r.add_argument('--set', action='append', default=[], metavar='NAME=VALUE')
    r.add_argument('--no-model', action='store_true', help='never call the fast model; escalate instead')
    r.add_argument('--no-heal-write', action='store_true', help='do not write healed targets back')
    r.add_argument('--dry-run', action='store_true', help='resolve targets, act on nothing')
    f = sub.add_parser('find')
    f.add_argument('ask')
    sub.add_parser('list')
    c = sub.add_parser('compile')
    c.add_argument('trace')
    c.add_argument('--name', required=True)
    c.add_argument('--title')
    c.add_argument('--param', action='append', default=[], metavar='NAME=LITERAL')
    c.add_argument('--out')
    c.add_argument('--force', action='store_true')
    k = sub.add_parser('check')
    k.add_argument('recipe')
    k.add_argument('--set', action='append', default=[], metavar='NAME=VALUE')
    args = p.parse_args(argv)
    if args.cmd == 'run':
        need_pyobjc()
        try:
            values = dict(kv.split('=', 1) for kv in args.set)
            sys.exit(run_recipe(args.recipe, values, use_model=not args.no_model,
                                dry_run=args.dry_run, heal_write=not args.no_heal_write))
        except (OSError, ValueError) as exc:
            die(str(exc))
    sys.exit({'find': cmd_find, 'list': cmd_list, 'compile': cmd_compile, 'check': cmd_check}[args.cmd](args))


if __name__ == '__main__':
    main()
