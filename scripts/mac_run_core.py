"""
mac_run_core.py — the parts of desktop recipes that need no macOS: checking a
recipe, scoring AX nodes when a cached target has moved, asking a fast model
to pick among candidates, turning a recorded trace into a recipe, and routing
an ask to a recipe. mac-run.py and mac-record.py supply the AX side.

Why this exists: OpenAI's Skydive (2026-12) drives a Mac at near human speed
by streaming the screen to a large model. That is costly per action. For a task
that repeats, the same speed comes almost free if the first run (by Mike, by a
Claude session, or by Skydive itself) leaves a trail, the trail becomes a recipe,
and the recipe replays as Accessibility actions with no model in the loop. A
model is called only when a control has moved: first a fuzzy match (free), then
a fast model choosing from a short candidate list, and only then a big model.

Node attrs are plain dicts (role, subrole, title, description, value,
identifier, help, frame), the same shape mac_guide_core uses.
"""

from __future__ import annotations

import json
import re

import mac_guide_core as guide_core

ACTIONS = {'press', 'setValue', 'type', 'key', 'menu', 'open', 'waitFor', 'shell', 'focus'}
TEXT_FIELDS = ('title', 'description', 'identifier', 'value', 'help')
EDITABLE_ROLES = {'AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField'}
SECRET_ROLES = {'AXSecureTextField'}
SECRET_SUBROLES = {'AXSecureTextField'}
MODIFIERS = ('cmd', 'shift', 'alt', 'ctrl', 'fn')
MOD_ALIASES = {'command': 'cmd', '⌘': 'cmd', 'option': 'alt', 'opt': 'alt', '⌥': 'alt',
               'control': 'ctrl', '⌃': 'ctrl', '⇧': 'shift'}
EXIT_ESCALATE = 5


class RecipeError(ValueError):
    pass


# ---------------------------------------------------------------- recipe file

def check_recipe(recipe):
    """Validate a recipe; returns it. Matchers and doneWhen reuse the guide rules."""
    if not isinstance(recipe, dict):
        raise RecipeError('a recipe is a JSON object')
    if not recipe.get('app') and not recipe.get('open'):
        raise RecipeError('give "app" (bundle id or app name) and/or "open"')
    steps = recipe.get('steps')
    if not isinstance(steps, list) or not steps:
        raise RecipeError('give at least one step')
    for i, step in enumerate(steps):
        where = f'steps[{i}]'
        do = step.get('do')
        if do not in ACTIONS:
            raise RecipeError(f'{where}: "do" must be one of {sorted(ACTIONS)}')
        if do in ('press', 'setValue', 'focus') and not step.get('target'):
            raise RecipeError(f'{where}: {do} needs a target')
        if do == 'setValue' and 'value' not in step:
            raise RecipeError(f'{where}: setValue needs value')
        if do == 'type' and not isinstance(step.get('text'), str):
            raise RecipeError(f'{where}: type needs text')
        if do == 'key':
            parse_keys(step.get('keys', ''))
        if do == 'menu' and not (isinstance(step.get('path'), list) and step['path']):
            raise RecipeError(f'{where}: menu needs a path list, e.g. ["File", "New Window"]')
        if do == 'open' and not (step.get('url') or step.get('app')):
            raise RecipeError(f'{where}: open needs url or app')
        if do == 'waitFor' and not step.get('until'):
            raise RecipeError(f'{where}: waitFor needs until')
        if do == 'shell' and not step.get('cmd'):
            raise RecipeError(f'{where}: shell needs cmd')
        if step.get('target'):
            try:
                guide_core._check_matcher(step['target'], f'{where}.target')
            except guide_core.GuideError as exc:
                raise RecipeError(str(exc))
        for key in ('until',):
            if step.get(key):
                _check_done(step[key], f'{where}.{key}')
    if not recipe.get('doneWhen'):
        raise RecipeError('give doneWhen, so a run can prove the task happened')
    _check_done(recipe['doneWhen'], 'doneWhen')
    return recipe


def _check_done(done, where):
    try:
        guide_core.check_guide({'app': 'x', 'steps': [{'instruction': 'x', 'doneWhen': done}]})
    except guide_core.GuideError as exc:
        raise RecipeError(f'{where}: {str(exc).replace("steps[0].doneWhen", "").strip(": ")}')


def load_recipe(path, values=None):
    with open(path, encoding='utf-8') as fh:
        text = fh.read()
    try:
        filled = guide_core.fill_vars(text, values or {})
    except guide_core.GuideError as exc:
        raise RecipeError(str(exc).replace('guide needs', 'recipe needs'))
    return check_recipe(json.loads(filled))


def targets_for(recipe, index):
    """Matchers to try for step index: healed ones first, then the written ones."""
    step = recipe['steps'][index]
    written = step.get('target')
    written = written if isinstance(written, list) else [written] if written else []
    learned = (recipe.get('_learned') or {}).get(str(index)) or []
    out = []
    for m in learned + written:
        if m not in out:
            out.append(m)
    return out


def unpin_window(learned, matchers):
    """
    Drop the window title from a healed matcher unless a written matcher named a
    window. A heal must not add a constraint the author did not write: a pinned
    "Untitled 2" makes the next run act on that old document, not the new one.
    """
    if not isinstance(learned, dict) or 'window' not in learned:
        return learned
    if any(isinstance(m, dict) and m.get('window') for m in matchers):
        return learned
    return {k: v for k, v in learned.items() if k != 'window'}


def remember(recipe, index, matcher, keep=3):
    """Put a healed matcher in front for step index (kept in recipe['_learned'])."""
    learned = recipe.setdefault('_learned', {})
    row = [m for m in learned.get(str(index), []) if m != matcher]
    learned[str(index)] = ([matcher] + row)[:keep]
    return recipe


# ---------------------------------------------------------------- keys

def parse_keys(spec):
    """'cmd+shift+n' -> (['cmd', 'shift'], 'n'). Raises on an empty or unknown spec."""
    if not isinstance(spec, str) or not spec.strip():
        raise RecipeError('key needs keys, e.g. "cmd+n"')
    parts = [p.strip().lower() for p in re.split(r'\+(?!$)', spec.strip())]
    mods, key = [], None
    for p in parts:
        p = MOD_ALIASES.get(p, p)
        if p in MODIFIERS:
            if p not in mods:
                mods.append(p)
        elif key is None:
            key = p
        else:
            raise RecipeError(f'key spec {spec!r} names two keys')
    if key is None:
        raise RecipeError(f'key spec {spec!r} has no key')
    return mods, key


def keys_spec(mods, key):
    order = [m for m in MODIFIERS if m in mods]
    return '+'.join(order + [key])


# ---------------------------------------------------------------- fuzzy match

def _tokens(text):
    return set(re.findall(r'[a-z0-9]+', guide_core._norm(text)))


def score(attrs, matcher, window_title=None):
    """
    0..1: how well one node fits a matcher whose exact form failed. Role must
    agree (or be a close cousin); text fields are compared by token overlap.
    """
    if not isinstance(matcher, dict):
        return 0.0
    want_role = matcher.get('role')
    have_role = attrs.get('role')
    if want_role and have_role != want_role:
        cousins = [{'AXButton', 'AXMenuButton', 'AXPopUpButton', 'AXLink'},
                   {'AXTextField', 'AXTextArea', 'AXComboBox', 'AXSearchField'},
                   {'AXCheckBox', 'AXSwitch', 'AXToggle'},
                   {'AXRow', 'AXCell', 'AXOutlineRow'}]
        if not any(want_role in c and have_role in c for c in cousins):
            return 0.0
        role_part = 0.7
    else:
        role_part = 1.0
    wanted = []
    for k in ('title', 'description', 'identifier', 'value', 'help', 'text'):
        if matcher.get(k) not in (None, ''):
            wanted.append((k, matcher[k]))
    if not wanted:
        return 0.5 * role_part
    best = []
    for k, w in wanted:
        wt = _tokens(w)
        if not wt:
            continue
        fields = TEXT_FIELDS if k == 'text' else (k,) + tuple(f for f in TEXT_FIELDS if f != k)
        top = 0.0
        for f in fields:
            ht = _tokens(attrs.get(f))
            if not ht:
                continue
            overlap = len(wt & ht) / len(wt | ht)
            if guide_core._norm(w) == guide_core._norm(attrs.get(f)):
                overlap = 1.0
            # the same field counts fully, another field a little less
            top = max(top, overlap if (f == k or k == 'text') else overlap * 0.85)
        best.append(top)
    text_part = sum(best) / len(best) if best else 0.0
    asked = [f for k, _ in wanted for f in (TEXT_FIELDS if k == 'text' else (k,))]
    if text_part == 0.0 and not any(_tokens(attrs.get(f)) for f in asked):
        # A node of the right role that has none of the fields we asked for (a
        # document's text area has no description) cannot contradict them, so it
        # stays in the running for the model and the escalation list, well below
        # the confident floor. A node whose own value for that field disagrees
        # still scores 0.
        text_part = 0.2
    s = role_part * text_part
    if matcher.get('window') and window_title is not None:
        if guide_core._norm(matcher['window']) not in guide_core._norm(window_title):
            s *= 0.8
    return round(s, 4)


def rank(candidates, matchers, top=20):
    """
    candidates: [(key, attrs, window_title)]; matchers: list tried for this step.
    Returns [(score, key, attrs)] best first, visible nodes only.
    """
    rows = []
    for key, attrs, wt in candidates:
        if not guide_core.usable_frame(attrs.get('frame')):
            continue
        s = max((score(attrs, m, wt) for m in matchers), default=0.0)
        if s > 0:
            rows.append((s, key, attrs))
    rows.sort(key=lambda r: -r[0])
    return rows[:top]


def confident(ranked, floor=0.75, margin=0.15):
    """The top row when it is good enough and clearly ahead of the next one."""
    if not ranked or ranked[0][0] < floor:
        return None
    if len(ranked) > 1 and ranked[0][0] - ranked[1][0] < margin:
        return None
    return ranked[0]


# ---------------------------------------------------------------- fast model

def describe(attrs):
    parts = [attrs.get('role') or '?']
    for k in ('title', 'description', 'identifier', 'value'):
        v = attrs.get(k)
        if v not in (None, '') and not (isinstance(v, str) and len(v) > 80):
            parts.append(f'{k}={json.dumps(v) if isinstance(v, str) else v}')
    if attrs.get('window'):
        parts.append(f'in window {json.dumps(attrs["window"])}')
    return ' '.join(parts)


def model_prompt(step, ranked, intent=None):
    """A short prompt asking a fast model to pick the node the step meant."""
    lines = [
        'A desktop automation recipe could not find a control on a Mac. Pick the control it meant.',
        f'Step: {step.get("do")} {json.dumps(step.get("target"))}',
    ]
    if step.get('note') or intent:
        lines.append(f'Purpose: {step.get("note") or intent}')
    lines.append('Candidates (accessibility tree):')
    for i, (_, _, attrs) in enumerate(ranked):
        lines.append(f'{i}. {describe(attrs)}')
    lines.append('Answer with only the number of the right candidate, or -1 if none fits.')
    return '\n'.join(lines)


def parse_choice(answer, n):
    m = re.search(r'-?\d+', answer or '')
    if not m:
        return None
    i = int(m.group(0))
    return i if 0 <= i < n else None


# ---------------------------------------------------------------- matchers from nodes

def matcher_for(attrs, window_title=None, ancestors=()):
    """
    The most stable matcher for a node seen in a recording or picked by a heal:
    role plus the first useful one of identifier, description, title (exact),
    then value for static text. Adds the window title when there is one.
    """
    m = {}
    if attrs.get('role'):
        m['role'] = attrs['role']
    for k in ('identifier', 'description', 'title'):
        v = attrs.get(k)
        if isinstance(v, str) and v.strip() and len(v) <= 120 and not re.fullmatch(r'_?NS:\d+', v):
            m[k] = v.strip()
            m['exact'] = True
            break
    else:
        v = attrs.get('value')
        if isinstance(v, str) and v.strip() and len(v) <= 80 and attrs.get('role') not in EDITABLE_ROLES:
            m['value'] = v.strip()
            m['exact'] = True
        else:
            # no text of its own: anchor on the nearest labelled ancestor
            for a in reversed(list(ancestors)):
                for k in ('identifier', 'description', 'title'):
                    v = a.get(k)
                    if isinstance(v, str) and v.strip() and a.get('role') not in ('AXWindow', 'AXApplication'):
                        m['within'] = {'role': a.get('role'), k: v.strip(), 'exact': True}
                        break
                if 'within' in m:
                    break
    if window_title:
        m['window'] = window_title
    return m


# ---------------------------------------------------------------- trace -> recipe

def _is_secret(node):
    return bool(node) and (node.get('role') in SECRET_ROLES or node.get('subrole') in SECRET_SUBROLES)


def menu_path(node, ancestors):
    """['File', 'New'] for a menu item and its ancestors, or None when a title is missing."""
    path = [a.get('title') for a in ancestors or []
            if a.get('role') in ('AXMenuBarItem', 'AXMenuItem') and a.get('title')]
    path.append(node.get('title'))
    return path if all(path) and len(path) >= 2 else None


def compile_trace(events, title=None, app=None):
    """
    Turn recorder events into a draft recipe. Event kinds:
      {"kind": "click", "app", "window", "node": attrs, "ancestors": [attrs]}
      {"kind": "text", "app", "window", "node": attrs, "text": "..."}   typed characters
      {"kind": "key", "app", "keys": "cmd+n"}                          a shortcut or Return/Tab/Esc
      {"kind": "activate", "app"}                                      app came to front
      {"kind": "ax", "note", "agent", "app", "window", "node", "ancestors"}
          an Accessibility notification. Only those marked agent (no click or key
          just before) become steps: AXMenuItemSelected a menu step, AXValueChanged
          on a field a setValue step (consecutive changes to one field keep the last),
          AXWindowCreated with exactly one "menuGuess" path an inferred menu step.
    A click on a text field followed by typing becomes one setValue step. A click
    on a menu item becomes a menu step. Typing into a secure field becomes {{secret}}.
    Returns (recipe, notes) where notes list what a reviewer should settle.
    """
    steps, notes, params = [], [], {}
    first_app = app
    pending_field = None  # (index into steps, node) of a press on an editable field
    last_window, last_input = None, None
    for ev in events:
        kind = ev.get('kind')
        ev_app = ev.get('app')
        first_app = first_app or ev_app
        node = ev.get('node') or {}
        if kind == 'focus':
            # An AX action (another agent's AXPress on a menu, say) posts no input
            # event, so all the trail shows is focus landing in a new window. Say so
            # rather than drop it: the reviewer adds the step that opened the window.
            win = ev.get('window')
            if win and last_window and win != last_window and last_input not in ('click', 'key', 'ax'):
                notes.append(f'before step {len(steps)}: focus moved to window {win!r} with no recorded '
                             'click or key; an AX action did it. Add the step (often a menu step).')
            last_window = win or last_window
            last_input = 'focus'
            continue
        if kind == 'ax':
            if not ev.get('agent'):
                continue  # the echo of a click or key already recorded
            step_app = {'app': ev_app} if ev_app and ev_app != first_app else {}
            note = ev.get('note')
            if note == 'AXMenuItemSelected':
                path = menu_path(node, ev.get('ancestors'))
                if path:
                    steps.append({'do': 'menu', 'path': path, **step_app})
                    last_input, pending_field = 'ax', None
                else:
                    notes.append(f'step {len(steps)}: an agent chose a menu item with no title; add it by hand')
            elif note == 'AXWindowCreated':
                # An AXPress on a menu item posts no AXMenuItemSelected (checked live on
                # macOS 26, TextEdit File > New): only the window it made shows. The
                # recorder lists the app's enabled New... menu items as menuGuess.
                guess = ev.get('menuGuess') or []
                if len(guess) == 1:
                    steps.append({'do': 'menu', 'path': guess[0], '_inferred': 'from a new window', **step_app})
                    win = ev.get('window') or node.get('title')
                    notes[:] = [n for n in notes if not (f'window {win!r} with no recorded' in n)]
                    notes.append(f'step {len(steps) - 1}: menu {guess[0]} is inferred: an agent opened window '
                                 f'{ev.get("window") or node.get("title")!r} with no click or key; confirm it')
                    last_input, pending_field = 'ax', None
                elif guess:
                    notes.append(f'before step {len(steps)}: an agent opened window '
                                 f'{ev.get("window") or node.get("title")!r}; one of {guess} likely did it')
                    last_input = 'ax'
            elif note == 'AXValueChanged':
                m = matcher_for(node, ev.get('window'), ev.get('ancestors') or [])
                value = '{{secret}}' if _is_secret(node) else node.get('value')
                if _is_secret(node):
                    params['secret'] = 'typed into a secure field; never stored'
                if value is None:
                    continue
                last = steps[-1] if steps else {}
                if last.get('do') == 'setValue' and last.get('target') == m:
                    last['value'] = value
                elif last.get('do') == 'focus' and last.get('target') == m:
                    steps[-1] = {'do': 'setValue', 'target': m, 'value': value, **step_app}
                else:
                    steps.append({'do': 'setValue', 'target': m, 'value': value, **step_app})
                last_input, pending_field = 'ax', None
            continue
        if kind in ('click', 'key', 'text'):
            last_input = kind
            if ev.get('window'):
                last_window = ev['window']
        if kind == 'activate':
            if steps and ev_app and ev_app != first_app:
                steps.append({'do': 'open', 'app': ev_app})
            continue
        step_app = {'app': ev_app} if ev_app and ev_app != first_app else {}
        if kind == 'click':
            anc = ev.get('ancestors') or []
            if node.get('role') == 'AXMenuItem':
                path = menu_path(node, anc)
                if path:
                    steps.append({'do': 'menu', 'path': path, **step_app})
                    pending_field = None
                    continue
            if node.get('role') in ('AXMenuBarItem',):
                continue  # the menu step above covers opening the menu
            m = matcher_for(node, ev.get('window'), anc)
            if len(m) <= 2 and 'within' not in m:
                notes.append(f'step {len(steps)}: the clicked {node.get("role")} has no label; check its target')
            if node.get('role') in EDITABLE_ROLES or _is_secret(node):
                pending_field = (len(steps), node)
                steps.append({'do': 'focus', 'target': m, **step_app})
            else:
                pending_field = None
                steps.append({'do': 'press', 'target': m, **step_app})
        elif kind == 'text':
            text = ev.get('text', '')
            if _is_secret(node):
                text = '{{secret}}'
                params['secret'] = 'typed into a secure field; never stored'
            if pending_field is not None and steps and steps[-1].get('do') == 'focus':
                i, field = pending_field
                if _is_secret(field):
                    steps.append({'do': 'type', 'text': text, **step_app})
                else:
                    steps[i] = {'do': 'setValue', 'target': steps[i]['target'], 'value': text,
                                **({'app': steps[i]['app']} if 'app' in steps[i] else {})}
            elif steps and steps[-1].get('do') == 'type' and not step_app:
                steps[-1]['text'] += text
            else:
                steps.append({'do': 'type', 'text': text, **step_app})
            pending_field = None
        elif kind == 'key':
            steps.append({'do': 'key', 'keys': ev.get('keys'), **step_app})
            pending_field = None
    # A window the task itself opened ("Untitled 5") gets a new title on every run,
    # so a target pinned to that title would act on a stale window from an earlier
    # run. Unpin it: without a window, targets resolve front to back, newest first.
    made = {ev.get('window') or (ev.get('node') or {}).get('title') for ev in events
            if ev.get('kind') == 'ax' and ev.get('note') == 'AXWindowCreated'} - {None, ''}
    unpinned = set()
    for st in steps:
        t = st.get('target')
        if isinstance(t, dict) and t.get('window') in made:
            unpinned.add(t.pop('window'))
        if isinstance(t, dict) and t.get('role') == 'AXWindow' and t.get('title') in made:
            unpinned.add(t.pop('title'))
            t.pop('exact', None)
    for w in sorted(unpinned):
        notes.append(f'window {w!r} was opened during the recording, so steps no longer pin its title '
                     '(the next run names it differently); they act on the frontmost matching window')
    if not app and steps and steps[0].get('app'):
        # the recorder starts with whatever app was in front (often the terminal or
        # the agent's own app); the task belongs to the app of its first step
        first_app = steps[0]['app']
        for st in steps:
            if st.get('app') == first_app and st.get('do') != 'open':
                del st['app']
        if steps[0].get('do') == 'open':
            steps.pop(0)
    recipe = {
        'title': title or 'Recorded task',
        'app': first_app,
        'steps': steps,
        'doneWhen': {'appRunning': first_app} if first_app else {},
        '_meta': {'status': 'draft', 'source': 'mac-record'},
    }
    if params:
        recipe['params'] = params
    notes.append('doneWhen is a placeholder (app still running): set a real check, '
                 'such as elementAppears or valueEquals for what the task changes')
    return recipe, notes


def parameterize(recipe, values):
    """Replace literal typed values with {{name}} so one recipe serves many runs."""
    out = json.loads(json.dumps(recipe))
    for name, literal in values.items():
        for s in out['steps']:
            for k in ('value', 'text'):
                if isinstance(s.get(k), str) and literal and literal in s[k]:
                    s[k] = s[k].replace(literal, '{{' + name + '}}')
        out.setdefault('params', {})[name] = f'was "{literal}" when recorded'
    return out


# ---------------------------------------------------------------- routing

def route(ask, recipes, floor=0.34):
    """
    recipes: [(path, recipe)]. Ranks by token overlap of the ask with each
    recipe's title, aliases and app. Returns [(score, path)] best first.
    """
    at = _tokens(ask) - {'the', 'a', 'an', 'to', 'my', 'in', 'on', 'for', 'of', 'and', 'please'}
    rows = []
    for path, r in recipes:
        names = [r.get('title', '')] + list(r.get('aliases') or [])
        best = 0.0
        for n in names:
            nt = _tokens(n)
            if nt and at:
                best = max(best, len(at & nt) / (len(at) * len(nt)) ** 0.5)
        if best >= floor:
            rows.append((round(best, 3), path))
    rows.sort(key=lambda r: -r[0])
    return rows
