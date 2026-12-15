# Desktop recipes: Skydive speed for routine Mac tasks

_Written 2026-12-15 by Claude Opus 5.5 for Mike Wolf (project "SkyDive Tracking"). Mike's ask: "create our best effort at copying the speed capability of SkyDive ... for tasks that are more routine ... making them increasingly deterministic and capable of being operated by heuristics and fast models."_

## Why

OpenAI's Skydive (2026-12) drives a Mac at up to ~300 clicks a minute by streaming live desktop video to a large model. It is fast on new tasks, but every action is paid for in inference: about 5 hours a week uses up a Pro 100 plan. Most of what we do on the Mac repeats. A task that repeats does not need a model to look at the screen; it needs a recipe.

Yeshie already does this for web pages (record with ⌃⌥R, replay at page speed, heal selectors). This is the same idea for native Mac apps, built on the Accessibility (AX) tree that `mac-guide.py` already reads.

## The loop

1. **First run, any actor.** Mike, a Claude session (computer use), or Skydive does the task once while `mac-record.py start --name <task>` runs. The recorder sees every click and key press that reaches the session (real input and agent-posted events alike) and resolves each click to the AX control under the pointer. It also watches focus at 4 Hz, so a flow driven by AX actions still leaves a trail. Password fields are never recorded.
2. **Compile.** `mac-run.py compile <trace> --name <task> --param name=literal` turns the trail into `apps/<bundle>/tasks/<task>.recipe.json`: menu clicks become `menu` steps, a click on a field followed by typing becomes one `setValue`, shortcuts become `key` steps. Set a real `doneWhen` and review the notes it prints.
3. **Replay.** `mac-run.py run <recipe> --set name=value` does the task as AX actions: a press is `AXPress`, a field is set through `AXValue`, with no screenshots and no model. A step takes milliseconds, plus whatever the app itself takes to respond.
4. **Heal, cheapest first.** When a control has moved:
   - tier 0: the cached or written matcher (polls for up to 3 s while the UI settles);
   - tier 1: a fuzzy score over the visible AX tree (role cousins, token overlap); it is used only when one candidate is clearly ahead;
   - tier 2: a fast model (`YESHIE_FAST_MODEL`, default `claude-haiku-5-5`) picks from the top 20 candidates, which is one short prompt;
   - tier 3: exit 5, escalate. A big model or Skydive does that step, and you record it again.
   A heal from tier 1 or 2 is written back into the recipe's `_learned`, so the next run is tier 0 again. The more a recipe runs, the more deterministic it gets.
5. **Route.** `mac-run.py find "<what Mike asked>"` ranks recipes by title and `aliases`. If nothing scores, the task is new: hand it to a big model or Skydive, and record it.

Every run writes a log to `~/.yeshie/mac-runs/<runId>.json`, with the time and the healing tier for each step.

## Recipe format

```json
{
  "title": "New TextEdit document with text",
  "aliases": ["write this in TextEdit"],
  "app": "com.apple.TextEdit",
  "params": {"text": "what to type"},
  "steps": [
    {"do": "menu", "path": ["File", "New"], "until": {"elementAppears": {"role": "AXTextArea"}}},
    {"do": "type", "text": "{{text}}"}
  ],
  "doneWhen": {"textAppears": "{{text}}"}
}
```

Actions: `press`, `focus`, `setValue` (target and value), `type` (text, optional target), `key` (`"cmd+shift+n"`), `menu` (path), `open` (url or app), `waitFor` (until), `shell` (cmd). Any step can carry `optional: true` (if its target is not there within `waitS`, default 0.8 s, the step is skipped with no healing), `until` (a doneWhen to wait for), `timeoutS`, `waitS` (how long to look for its target) and `app` (when the step acts in another app). Targets and doneWhen use the same keys as Mac guides (see `scripts/mac-guide.py`). `doneWhen` is required, because a run that cannot prove the task happened is reported as unverified (exit 4).

## Ask the frontier models

`scripts/ask-frontier "<question>" [--only claude,chatgpt,antigravity,grok] [--dry-run] [--web]` puts one question to four models, each in a new chat in its own desktop app. It runs the four `new-chat` recipes one after another, because they share the screen and keyboard focus, and prints each app's status and time. It exits 1 if any app failed.

| App | Bundle | What the recipe does | Live result 2026-12-15 |
| --- | --- | --- | --- |
| Claude | `com.anthropic.claudefordesktop` | Chat mode, File > New Chat, waits for the page title "New session - Claude", fills the composer, sends, waits for the composer to empty | done, 2.1 s |
| ChatGPT | `com.openai.codex` (the current ChatGPT.app) | New chat, removes a project chip if the chat came bound to a folder, fills "Ask ChatGPT" (only a plain chat has that label), sends | done, 2.4 s |
| Antigravity | `com.google.antigravity` | New Conversation, project `ask-frontier` (the empty folder `~/Projects/_scratch/ask-frontier`, never a code workspace), model Gemini 4 Neon Medium, sends | done, 2.1 s |
| Grok Bot | `com.anysphere.sand` | Opens the bot named "Frontier" (Grok Bot has no new-chat control; each bot is one standing conversation), sends | draft: the Frontier bot does not exist yet |

Each recipe proves a fresh chat is open before it types, so a question never lands in an existing conversation or over a draft. `--web` runs Yeshie's web recipes for claude.ai, chatgpt.com, grok.com and gemini.google.com through the relay instead; those capture the answers. Antigravity has no web twin, so Gemini stands in for it.

Two things learned while building it. Electron and Chromium apps (Antigravity, Grok Bot) show their content to AX only after a client sets `AXManualAccessibility`, and forget it when they relaunch, so `mac-guide.py` now sets it on every app it opens. Several apps mark a fresh chat with a 1-pixel screen-reader heading, which the visible-only search skips; guard on a visible control or the page title instead.

## Where this beats Skydive and where it doesn't

- It wins on routine work: it needs no model calls, it is limited only by how fast the app responds, it runs unattended, and its result is checked.
- It loses on anything new, on anything that needs judgement about what is on screen, and on apps with a poor AX tree (canvas apps, some Electron apps). Those go to a big model or Skydive. Record that run, and the next one is routine.
- Web pages still go to Yeshie web recipes (`_estate/WEB-WORK-ROUTING.md`). This covers native apps.

## Permissions

The app that launches these scripts (Terminal, or Claude) needs Accessibility. `mac-record.py` also needs Input Monitoring. Use `/opt/homebrew/bin/python3`, which has PyObjC (`pyobjc-framework-ApplicationServices`, `-Cocoa`, `-Quartz`).
