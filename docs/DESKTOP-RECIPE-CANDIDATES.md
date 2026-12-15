# Desktop recipe candidates: which Mac tasks to record first

_Written 2026-12-15 by Claude Opus 5.5 (Claude Code on the Mac) for Mike Wolf, who set the goal: make routine, repeated tasks deterministic and fast, so a fast model or a heuristic can run them instead of an expensive computer-use agent. The data below are counts only. No screen text, message text or window contents were read._

## What the ranking is based on

| Source | What it gave | Limit |
| --- | --- | --- |
| Screenpipe's frozen database (copy on the VPS, opened read-only with `immutable=1`) | Frames, active days and switches into each app, 2026-09-19 to 2026-10-19 (131,689 frames) | Screenpipe was retired on 2026-10-20 and the local copy was deleted on 2026-10-26, so it does not cover the last 30 days. This is the most recent month of native-app data that exists. |
| Omi screen activity, 2026-11-15 to 2026-12-15 | Nothing: zero observations | Omi is not syncing screen activity, so there is no record of Mike's app use after 10-20. Fixing that is the first step to keep this list current. |
| AI activity aggregator (`yeshid-control-plane/data/activity`: `now.json`, 30 daily digests) | What AI sessions did: 22,795 automated runs and 34 browser runs in 30 days | It counts AI sessions and file operations, not Mike's own app use. |
| `~/.dispatch/traces` | Empty | No dispatch traces were kept. |
| Yeshie run stats (`sites/**/*.run-stats.json`) and `~/.yeshie/mac-runs` | `claude.ai/export-data` ran 73 times; one Stripe run; desktop runs are only test runs | Run stats exist only for runs since 2026-10-21. |

"Switches in" is the number of times Mike moved into the app from another app. It is the closest proxy for how many times a task was started. "Days" is how many of the 23 recorded days the app appeared.

Google Chrome was the most-used app (60,229 frames, 23 of 23 days, 5,423 switches in). That is web work, which Yeshie's browser recipes cover, so it is left out of this native-app list.

## Ranked native-app workflows

| # | App | What is done | How often (09-19 to 10-19) | Existing coverage | Record a desktop recipe? |
| --- | --- | --- | --- | --- | --- |
| 1 | Zoom | Join a meeting, share a screen or window, stop sharing, mute and unmute | 21 of 23 days, 1,722 switches in, 16,771 frames; share-screen windows appear 416 times | The Zoom web API schedules meetings but cannot act inside a running meeting. `soma-zoom-presence` adds AI participants; it does not drive Mike's own client. | **Yes, first.** Recipes: "share my screen", "share window X", "stop share", "mute", "join meeting from link". All are menu or button presses in Zoom's AX tree. |
| 2 | Claude Desktop | Switch session or mode, start a new task, type a message into a session | 23 of 23 days, 3,249 switches in, 28,175 frames | `mac-controller/cc.py` already does these through AX. | **Yes, as a port.** Turning cc.py's commands into recipes gives them healing (fuzzy match, then Haiku) and lets the recorder learn new ones. This is also the app a Skydive or Claude agent recording would mostly show. |
| 3 | Fathom (desktop) | Start or confirm recording when a Zoom meeting starts; open the meeting it detected | 22 of 23 days, 539 switches in | The Fathom MCP connector is read-only (recordings and transcripts). Nothing starts a recording. | **Yes.** "Record this meeting" is a short, fixed flow that repeats every meeting day. |
| 4 | Notification Center alerts | Dismiss or act on a notification banner or alert | 8 days, 439 switches in (almost one switch per frame, so these are short interruptions) | None | **Yes, with a split.** Record "dismiss" and "open" for known, harmless alert types. Permission prompts and anything that grants access stay with Mike. |
| 5 | ChatGPT (desktop) | Open a conversation (Dottie's) and send a prompt | 10 days, 97 switches in, 1,856 frames | The switchboard reaches Dottie's ChatGPT through Chrome on port 9222, not the desktop app. | **Yes.** "Send this to Dottie in the ChatGPT app" is two or three steps and replaces a computer-use turn. |
| 6 | Finder | Open Downloads or Recents, find the newest file, move or open it | 16 days, 44 switches in | The shell does this (`ls -t ~/Downloads`, `mv`, `open`). | Low. A recipe adds little over the shell, except "reveal this file in Finder" for Mike. |
| 7 | Activity Monitor | Look at All Processes for a memory or CPU hog | 10 days, 40 switches in | `ps`, `top` and the mac-triage job do this from the shell. | No. Use the shell. |
| 8 | Wispr Flow | Check dictation status, turn it on or off | 9 days, 32 switches in | None | Maybe. Short toggle recipe once Wispr's AX tree is checked. |
| 9 | Fieldy (desktop) | Check that the pendant is connected and syncing | 11 days, 18 switches in | The Fieldy MCP connector reads conversations; it does not show device status. | Maybe. A status-read recipe (read only) is cheap. |
| 10 | Omi (desktop) | Check status, sign in again | 7 days, 31 switches in | The Omi MCP connector reads data only. | Maybe. Also relevant because Omi's screen sync is empty (see above). |
| 11 | QuickTime Player | Open a rendered video and play it for review | 2 days, 19 switches in (film work weeks) | `open -a "QuickTime Player" file` opens it. | Low. Play, pause and jump-to-time are a small recipe if review becomes routine. |
| 12 | Grok (desktop) | Send a prompt | 5 days, 32 switches in | The `grok` CLI covers this headless. | No. Use the CLI. |
| 13 | Tailscale (menu bar) | Check connection, reconnect | 7 days, 14 switches in | `tailscale status` and `tailscale up` from the shell. | No. Use the CLI. |
| 14 | System Settings | Grant Accessibility, Input Monitoring or Screen Recording to an app | Seen on several days through permission flows | `apps/com.apple.systempreferences/accessibility-permission.guide.json` guides Mike to the switch. | Keep as a guide. The final toggle is Mike's fingertip. |

Not candidates: SecurityAgent and coreautha (49 and 19 frames) are password and Touch ID prompts. Those are Mike's fingertip by rule. An unnamed app ("?") had 20,041 frames and 7,149 switches in; Screenpipe recorded no app name for it (lock screen, login window or a second display), so nothing can be said about it.

## What to record first

1. Zoom in-meeting controls (share, stop share, mute, join from link).
2. Claude Desktop: port cc.py's switch-session, new-task and type-message commands to recipes.
3. Fathom: start recording for the current meeting.
4. Notification banners: dismiss and open, for harmless alert types only.
5. ChatGPT desktop: send a prompt to a named conversation.

Each of these repeats on most working days, has a short fixed path through menus and buttons, and is not covered by an API. Record each once with `mac-record.py start --name <task>` while Mike or an agent does it, compile it with `mac-run.py compile`, and review the notes it prints. A menu step that an agent ran through AX shows as `"_inferred"` and needs a reviewer's confirmation (see `DESKTOP-RECIPES.md`).

## To keep this list current

Omi's screen sync returned nothing for the last 30 days. Until it records again, or another app-and-window counter replaces Screenpipe, there is no new data on which native apps Mike uses. The cheapest replacement is a small local counter of frontmost app changes (the recorder's 4 Hz poll already computes this), writing only app names and counts per day.
