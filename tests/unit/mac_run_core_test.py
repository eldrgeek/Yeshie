#!/usr/bin/env python3
"""
Unit tests for scripts/mac_run_core.py: recipe checks, key specs, fuzzy healing,
the fast-model prompt, trace compilation and routing, over plain dicts, so they
run without macOS. Run with:

  python3 -m unittest tests/unit/mac_run_core_test.py -v
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.join(os.path.dirname(__file__), '..', '..')
sys.path.insert(0, os.path.join(ROOT, 'scripts'))
import mac_run_core as core  # noqa: E402

F = (10, 10, 50, 20)


def recipe(**over):
    r = {'title': 'New note', 'app': 'com.apple.Notes',
         'steps': [{'do': 'press', 'target': {'role': 'AXButton', 'description': 'New Note'}}],
         'doneWhen': {'appRunning': 'com.apple.Notes'}}
    r.update(over)
    return r


class RecipeChecks(unittest.TestCase):
    def test_valid(self):
        self.assertIs(core.check_recipe(recipe())['app'], 'com.apple.Notes')

    def test_needs_done_when(self):
        r = recipe()
        del r['doneWhen']
        with self.assertRaises(core.RecipeError):
            core.check_recipe(r)

    def test_unknown_action(self):
        with self.assertRaisesRegex(core.RecipeError, 'do'):
            core.check_recipe(recipe(steps=[{'do': 'teleport'}]))

    def test_press_needs_target(self):
        with self.assertRaisesRegex(core.RecipeError, 'target'):
            core.check_recipe(recipe(steps=[{'do': 'press'}]))

    def test_bad_matcher_key(self):
        with self.assertRaisesRegex(core.RecipeError, 'unknown keys'):
            core.check_recipe(recipe(steps=[{'do': 'press', 'target': {'colour': 'red'}}]))

    def test_bad_done_key(self):
        with self.assertRaisesRegex(core.RecipeError, 'unknown keys'):
            core.check_recipe(recipe(doneWhen={'vibes': 1}))

    def test_menu_and_key(self):
        core.check_recipe(recipe(steps=[{'do': 'menu', 'path': ['File', 'New Note']},
                                        {'do': 'key', 'keys': 'cmd+shift+n'},
                                        {'do': 'type', 'text': 'hi'}]))
        with self.assertRaises(core.RecipeError):
            core.check_recipe(recipe(steps=[{'do': 'menu', 'path': []}]))

    def test_load_fills_vars(self):
        r = recipe(steps=[{'do': 'type', 'text': 'Hello {{who}}'}])
        with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as fh:
            json.dump(r, fh)
        try:
            self.assertEqual(core.load_recipe(fh.name, {'who': 'Mike'})['steps'][0]['text'], 'Hello Mike')
            with self.assertRaisesRegex(core.RecipeError, 'recipe needs --set who'):
                core.load_recipe(fh.name, {})
        finally:
            os.remove(fh.name)


class Keys(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(core.parse_keys('cmd+shift+N'), (['cmd', 'shift'], 'n'))
        self.assertEqual(core.parse_keys('Command+Option+Esc'), (['cmd', 'alt'], 'esc'))
        self.assertEqual(core.parse_keys('return'), ([], 'return'))
        self.assertEqual(core.parse_keys('cmd++'), (['cmd'], '+'))

    def test_bad(self):
        for bad in ('', 'cmd', 'a+b'):
            with self.assertRaises(core.RecipeError):
                core.parse_keys(bad)

    def test_spec_order(self):
        self.assertEqual(core.keys_spec(['shift', 'cmd'], 'n'), 'cmd+shift+n')


class Healing(unittest.TestCase):
    def test_score_exact_and_renamed(self):
        m = {'role': 'AXButton', 'description': 'New Note'}
        self.assertEqual(core.score({'role': 'AXButton', 'description': 'New Note', 'frame': F}, m), 1.0)
        renamed = core.score({'role': 'AXButton', 'description': 'Create a New Note', 'frame': F}, m)
        self.assertGreater(renamed, 0.4)
        self.assertEqual(core.score({'role': 'AXStaticText', 'value': 'New Note', 'frame': F}, m), 0.0)

    def test_unlabelled_same_role_stays_in_running(self):
        m = {'role': 'AXTextArea', 'description': 'Documnt bdy'}
        s = core.score({'role': 'AXTextArea', 'frame': F}, m)
        self.assertGreater(s, 0.0)
        self.assertIsNone(core.confident([(s, 'a', {})]))  # never acted on without the model
        self.assertEqual(core.score({'role': 'AXTextArea', 'description': 'Notes', 'frame': F}, m), 0.0)
        self.assertEqual(core.score({'role': 'AXStaticText', 'frame': F}, m), 0.0)
        # an identifier cannot contradict a description (TextEdit's text area)
        self.assertGreater(core.score({'role': 'AXTextArea', 'identifier': 'First Text View', 'frame': F}, m), 0.0)

    def test_score_cousin_role_and_field_move(self):
        m = {'role': 'AXButton', 'title': 'Share'}
        s = core.score({'role': 'AXMenuButton', 'description': 'Share', 'frame': F}, m)
        self.assertGreater(s, 0.5)
        self.assertLess(s, 1.0)

    def test_rank_and_confident(self):
        cands = [
            ('a', {'role': 'AXButton', 'description': 'Create New Note', 'frame': F}, 'Notes'),
            ('b', {'role': 'AXButton', 'description': 'Delete', 'frame': F}, 'Notes'),
            ('c', {'role': 'AXButton', 'description': 'New Note', 'frame': (0, 0, 0, 0)}, 'Notes'),
        ]
        ranked = core.rank(cands, [{'role': 'AXButton', 'description': 'New Note'}])
        self.assertEqual([r[1] for r in ranked], ['a'])  # c is invisible, b scores 0
        self.assertIsNotNone(core.confident(ranked, floor=0.6))
        self.assertIsNone(core.confident(ranked, floor=0.9))

    def test_heal_does_not_pin_a_window_the_author_did_not(self):
        learned = {'role': 'AXTextArea', 'identifier': 'First Text View', 'exact': True, 'window': 'Untitled 2'}
        self.assertNotIn('window', core.unpin_window(learned, [{'role': 'AXTextArea', 'description': 'x'}]))
        self.assertEqual(core.unpin_window(learned, [{'role': 'AXTextArea', 'window': 'Untitled'}]), learned)

    def test_describe_names_the_window(self):
        d = core.describe({'role': 'AXTextArea', 'identifier': 'First Text View', 'window': 'Untitled 3 (front)'})
        self.assertIn('in window "Untitled 3 (front)"', d)

    def test_confident_needs_margin(self):
        ranked = [(0.9, 'a', {}), (0.85, 'b', {})]
        self.assertIsNone(core.confident(ranked))

    def test_targets_for_puts_learned_first(self):
        r = recipe()
        core.remember(r, 0, {'role': 'AXButton', 'identifier': 'newNote', 'exact': True})
        ms = core.targets_for(r, 0)
        self.assertEqual(ms[0]['identifier'], 'newNote')
        self.assertEqual(ms[1]['description'], 'New Note')
        core.remember(r, 0, {'role': 'AXButton', 'identifier': 'newNote', 'exact': True})
        self.assertEqual(len(r['_learned']['0']), 1)

    def test_model_prompt_and_choice(self):
        ranked = [(0.5, 'a', {'role': 'AXButton', 'description': 'Compose'}),
                  (0.4, 'b', {'role': 'AXButton', 'title': 'Delete'})]
        p = core.model_prompt({'do': 'press', 'target': {'description': 'New Note'}}, ranked)
        self.assertIn('0. AXButton description="Compose"', p)
        self.assertIn('1. AXButton title="Delete"', p)
        self.assertEqual(core.parse_choice(' 0', 2), 0)
        self.assertIsNone(core.parse_choice('-1', 2))
        self.assertIsNone(core.parse_choice('7', 2))
        self.assertIsNone(core.parse_choice('none', 2))


class Matchers(unittest.TestCase):
    def test_prefers_identifier(self):
        m = core.matcher_for({'role': 'AXButton', 'identifier': 'send', 'title': 'Send'}, 'Mail')
        self.assertEqual(m, {'role': 'AXButton', 'identifier': 'send', 'exact': True, 'window': 'Mail'})

    def test_skips_generated_ids(self):
        m = core.matcher_for({'role': 'AXButton', 'identifier': '_NS:42', 'title': 'OK'})
        self.assertEqual(m['title'], 'OK')

    def test_unlabelled_uses_ancestor(self):
        m = core.matcher_for({'role': 'AXButton'}, None,
                             [{'role': 'AXWindow', 'title': 'W'}, {'role': 'AXGroup', 'description': 'Toolbar'}])
        self.assertEqual(m['within'], {'role': 'AXGroup', 'description': 'Toolbar', 'exact': True})

    def test_text_field_value_not_used(self):
        m = core.matcher_for({'role': 'AXTextField', 'value': 'what Mike typed'})
        self.assertNotIn('value', m)


class Compile(unittest.TestCase):
    EVENTS = [
        {'kind': 'start'},
        {'kind': 'activate', 'app': 'com.apple.Notes'},
        {'kind': 'click', 'app': 'com.apple.Notes', 'window': 'Notes',
         'node': {'role': 'AXMenuItem', 'title': 'New Note'},
         'ancestors': [{'role': 'AXMenuBar'}, {'role': 'AXMenuBarItem', 'title': 'File'}, {'role': 'AXMenu'}]},
        {'kind': 'focus', 'app': 'com.apple.Notes', 'node': {'role': 'AXTextArea'}},
        {'kind': 'text', 'app': 'com.apple.Notes', 'node': {'role': 'AXTextArea'}, 'text': 'Buy milk'},
        {'kind': 'key', 'app': 'com.apple.Notes', 'keys': 'return'},
        {'kind': 'click', 'app': 'com.apple.Notes', 'window': 'Notes',
         'node': {'role': 'AXTextField', 'description': 'Search'}, 'ancestors': []},
        {'kind': 'text', 'app': 'com.apple.Notes', 'node': {'role': 'AXTextField', 'description': 'Search'},
         'text': 'milk'},
        {'kind': 'click', 'app': 'com.apple.Notes', 'window': 'Login',
         'node': {'role': 'AXTextField', 'subrole': 'AXSecureTextField', 'description': 'Password'},
         'ancestors': []},
        {'kind': 'text', 'app': 'com.apple.Notes',
         'node': {'role': 'AXTextField', 'subrole': 'AXSecureTextField'}, 'text': '••••'},
        {'kind': 'click', 'app': 'com.apple.Notes', 'window': 'Login',
         'node': {'role': 'AXButton', 'title': 'Sign In'}, 'ancestors': []},
        {'kind': 'stop'},
    ]

    def test_compile(self):
        r, notes = core.compile_trace(self.EVENTS, title='Note about milk')
        do = [s['do'] for s in r['steps']]
        self.assertEqual(do, ['menu', 'type', 'key', 'setValue', 'focus', 'type', 'press'])
        self.assertEqual(r['steps'][0]['path'], ['File', 'New Note'])
        self.assertEqual(r['steps'][3]['value'], 'milk')
        self.assertEqual(r['steps'][5]['text'], '{{secret}}')
        self.assertEqual(r['steps'][6]['target'], {'role': 'AXButton', 'title': 'Sign In', 'exact': True,
                                                   'window': 'Login'})
        self.assertEqual(r['app'], 'com.apple.Notes')
        self.assertIn('secret', r['params'])
        self.assertTrue(any('doneWhen' in n for n in notes))
        core.check_recipe(r)

    def test_ax_driven_window_change_is_noted(self):
        # a run driven by AX actions (mac-run itself, or another agent) posts no
        # click for the menu, so only focus moving to a new window shows it
        events = [
            {'kind': 'activate', 'app': 'com.apple.TextEdit'},
            {'kind': 'focus', 'app': 'com.apple.TextEdit', 'window': 'Untitled 2', 'node': {'role': 'AXTextArea'}},
            {'kind': 'focus', 'app': 'com.apple.TextEdit', 'window': 'Untitled 3', 'node': {'role': 'AXTextArea'}},
            {'kind': 'text', 'app': 'com.apple.TextEdit', 'node': {'role': 'AXTextArea'}, 'text': 'hello'},
        ]
        r, notes = core.compile_trace(events)
        self.assertEqual([s['do'] for s in r['steps']], ['type'])
        self.assertTrue(any("'Untitled 3'" in n and 'AX action' in n for n in notes))

    def test_click_then_new_window_is_not_noted(self):
        events = [
            {'kind': 'focus', 'app': 'a', 'window': 'One', 'node': {}},
            {'kind': 'key', 'app': 'a', 'keys': 'cmd+n'},
            {'kind': 'focus', 'app': 'a', 'window': 'Two', 'node': {}},
        ]
        _, notes = core.compile_trace(events)
        self.assertFalse(any('AX action' in n for n in notes))

    def test_parameterize(self):
        r, _ = core.compile_trace(self.EVENTS[:6])
        p = core.parameterize(r, {'item': 'milk'})
        self.assertEqual(p['steps'][1]['text'], 'Buy {{item}}')
        self.assertIn('item', p['params'])


class AgentTrail(unittest.TestCase):
    """What an agent working through AX actions leaves: notifications, no input."""
    MENU_ANC = [{'role': 'AXMenuBar'}, {'role': 'AXMenuBarItem', 'title': 'File'}, {'role': 'AXMenu'}]
    FIELD = {'role': 'AXTextField', 'description': 'To'}

    def test_agent_menu_and_value(self):
        events = [
            {'kind': 'activate', 'app': 'com.apple.mail'},
            {'kind': 'ax', 'note': 'AXMenuItemSelected', 'agent': True, 'app': 'com.apple.mail',
             'node': {'role': 'AXMenuItem', 'title': 'New Message'}, 'ancestors': self.MENU_ANC},
            {'kind': 'focus', 'app': 'com.apple.mail', 'window': 'New Message', 'node': {'role': 'AXTextField'}},
            {'kind': 'ax', 'note': 'AXValueChanged', 'agent': True, 'app': 'com.apple.mail', 'window': 'New Message',
             'node': {**self.FIELD, 'value': 'e'}},
            {'kind': 'ax', 'note': 'AXValueChanged', 'agent': True, 'app': 'com.apple.mail', 'window': 'New Message',
             'node': {**self.FIELD, 'value': 'eric@example.com'}},
        ]
        r, notes = core.compile_trace(events)
        self.assertEqual(r['steps'][0], {'do': 'menu', 'path': ['File', 'New Message']})
        self.assertEqual(len(r['steps']), 2)
        self.assertEqual(r['steps'][1]['do'], 'setValue')
        self.assertEqual(r['steps'][1]['value'], 'eric@example.com')
        self.assertEqual(r['steps'][1]['target']['description'], 'To')
        self.assertFalse(any('no recorded click' in n for n in notes))
        core.check_recipe(r)

    def test_echo_of_real_input_is_skipped(self):
        events = [
            {'kind': 'click', 'app': 'com.apple.mail', 'node': {'role': 'AXMenuItem', 'title': 'New Message'},
             'ancestors': self.MENU_ANC},
            {'kind': 'ax', 'note': 'AXMenuItemSelected', 'agent': False, 'app': 'com.apple.mail',
             'node': {'role': 'AXMenuItem', 'title': 'New Message'}, 'ancestors': self.MENU_ANC},
            {'kind': 'ax', 'note': 'AXValueChanged', 'agent': False, 'app': 'com.apple.mail',
             'node': {**self.FIELD, 'value': 'x'}},
        ]
        r, _ = core.compile_trace(events)
        self.assertEqual([s['do'] for s in r['steps']], ['menu'])

    def test_agent_secret_value_is_never_kept(self):
        events = [{'kind': 'ax', 'note': 'AXValueChanged', 'agent': True, 'app': 'x',
                   'node': {'role': 'AXTextField', 'subrole': 'AXSecureTextField', 'description': 'Password'}}]
        r, _ = core.compile_trace(events)
        self.assertEqual(r['steps'][0]['value'], '{{secret}}')
        self.assertIn('secret', r['params'])

    def test_untitled_agent_menu_item_is_flagged(self):
        events = [{'kind': 'ax', 'note': 'AXMenuItemSelected', 'agent': True, 'app': 'x',
                   'node': {'role': 'AXMenuItem'}, 'ancestors': []}]
        r, notes = core.compile_trace(events)
        self.assertEqual(r['steps'], [])
        self.assertTrue(any('no title' in n for n in notes))


    def test_agent_new_window_infers_one_menu_step(self):
        # AXPress on a menu item posts no AXMenuItemSelected; only the window shows.
        events = [
            {'kind': 'activate', 'app': 'com.apple.TextEdit'},
            {'kind': 'ax', 'note': 'AXWindowCreated', 'agent': True, 'app': 'com.apple.TextEdit',
             'window': 'Untitled 3', 'node': {'role': 'AXWindow', 'title': 'Untitled 3'},
             'menuGuess': [['File', 'New']]},
            {'kind': 'focus', 'app': 'com.apple.TextEdit', 'window': 'Untitled 3', 'node': {'role': 'AXTextArea'}},
        ]
        events.insert(0, {'kind': 'activate', 'app': 'com.anthropic.claudefordesktop'})
        events.insert(2, {'kind': 'focus', 'app': 'com.apple.TextEdit', 'window': 'Untitled 2', 'node': {}})
        events.insert(3, {'kind': 'focus', 'app': 'com.apple.TextEdit', 'window': 'Untitled 3', 'node': {}})
        r, notes = core.compile_trace(events)
        self.assertEqual(r['app'], 'com.apple.TextEdit')
        self.assertEqual(r['steps'][0]['do'], 'menu')
        self.assertNotIn('app', r['steps'][0])
        self.assertEqual(r['steps'][0]['path'], ['File', 'New'])
        self.assertTrue(any('inferred' in n for n in notes))
        self.assertFalse(any('no recorded click' in n for n in notes))
        core.check_recipe(r)

    def test_window_opened_during_recording_is_not_pinned(self):
        events = [
            {'kind': 'ax', 'note': 'AXWindowCreated', 'agent': True, 'app': 'a', 'window': 'Untitled 5',
             'node': {'role': 'AXWindow', 'title': 'Untitled 5'}, 'menuGuess': [['File', 'New']]},
            {'kind': 'ax', 'note': 'AXValueChanged', 'agent': True, 'app': 'a', 'window': 'Untitled 5',
             'node': {'role': 'AXTextArea', 'identifier': 'First Text View', 'value': 'v'}},
            {'kind': 'click', 'app': 'a', 'window': 'Inbox', 'node': {'role': 'AXButton', 'title': 'Go'}},
        ]
        r, notes = core.compile_trace(events)
        self.assertNotIn('window', r['steps'][1]['target'])
        self.assertEqual(r['steps'][2]['target'].get('window'), 'Inbox')  # a pre-existing window stays pinned
        self.assertTrue(any("'Untitled 5' was opened during" in n for n in notes))

    def test_agent_new_window_with_several_guesses_is_only_noted(self):
        events = [{'kind': 'ax', 'note': 'AXWindowCreated', 'agent': True, 'app': 'x', 'window': 'W',
                   'node': {'role': 'AXWindow', 'title': 'W'}, 'menuGuess': [['File', 'New'], ['File', 'New Tab']]}]
        r, notes = core.compile_trace(events)
        self.assertEqual(r['steps'], [])
        self.assertTrue(any('likely did it' in n for n in notes))

    def test_window_from_real_input_adds_nothing(self):
        events = [{'kind': 'ax', 'note': 'AXWindowCreated', 'agent': False, 'app': 'x', 'window': 'W',
                   'node': {'role': 'AXWindow', 'title': 'W'}, 'menuGuess': [['File', 'New']]}]
        r, _ = core.compile_trace(events)
        self.assertEqual(r['steps'], [])

class Routing(unittest.TestCase):
    def test_route(self):
        recipes = [('a', {'title': 'New note in Notes', 'aliases': ['jot this down']}),
                   ('b', {'title': 'Export the Keynote deck as PDF'}),
                   ('c', {'title': 'Empty the trash'})]
        self.assertEqual(core.route('make a new note', recipes)[0][1], 'a')
        self.assertEqual(core.route('jot this down', recipes)[0][1], 'a')
        self.assertEqual(core.route('export keynote to pdf', recipes)[0][1], 'b')
        self.assertEqual(core.route('book a flight', recipes), [])


class Cli(unittest.TestCase):
    def test_compile_cli_and_list(self):
        with tempfile.TemporaryDirectory() as d:
            trace = os.path.join(d, 't.jsonl')
            with open(trace, 'w') as fh:
                for ev in Compile.EVENTS[:6]:
                    fh.write(json.dumps(ev) + '\n')
            out = os.path.join(d, 'x.recipe.json')
            r = subprocess.run([sys.executable, os.path.join(ROOT, 'scripts', 'mac-run.py'), 'compile', trace,
                                '--name', 'x', '--out', out, '--param', 'item=milk'],
                               capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(out) as fh:
                self.assertIn('{{item}}', fh.read())
            r = subprocess.run([sys.executable, os.path.join(ROOT, 'scripts', 'mac-run.py'), 'check', out,
                                '--set', 'item=eggs'], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == '__main__':
    unittest.main()
