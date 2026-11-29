# @yeshie/sdk

_Mike asked for an embeddable Yeshie; built by Claude Opus 5.5, 2026-11-29. Design doc:
[Embeddable Yeshie SDK: design](https://claude.ai/artifact/N7eTTuUVra4Hqc6UVKt1ys)._

Yeshie inside a vendor's own web app, with no browser extension: a user asks the app how to do
something, and the app does it. The SDK runs the same recipes the extension runs
(`sites/<domain>/tasks/*.payload.json`) through the same step code (`src/run-step.ts`).

```html
<script src="yeshie-sdk.js"></script>
<script>
  const yeshie = Yeshie.init({ recipes: [addPerson, removePerson] });   // adds the "Ask how" box
  await yeshie.run('user-add', { first_name: 'Dana', last_name: 'Reyes', /* ... */ });
</script>
```

## How it fits together

| Piece | Where | Shared with the extension? |
| --- | --- | --- |
| Page helpers (31 `PRE_*` functions) | `src/page-helpers.ts` | Yes, the extension injects the same functions |
| Step runner (`executeStep`) | `src/run-step.ts` | Yes, through a `RuntimeHost` |
| Page host | `packages/sdk/src/page-host.ts` | No: direct calls, synthetic input |
| Chain loop, resume after page load | `packages/sdk/src/runner.ts` | Same rules as the extension's loop |
| Ask box | `packages/sdk/src/ask-box.ts` | No |
| Local planner | `packages/sdk/src/planner.ts` | The hosted planner will replace it |

`init` options: `recipes`, `appOrigins` (the origins the recipes were written for; on any other
origin, such as a Jared copy, staging or localhost, their absolute URLs and state-graph host
patterns are rewritten to the page's origin by `src/rebase-recipe.ts`), `navigate` (an in-app router hook, e.g. `(url) => router.push(url)`;
without it a navigate step reloads the page and the run resumes from `sessionStorage`),
`planner`, `askBox` (default on), `webmcp` (default on: each recipe is registered as a WebMCP
tool when `navigator.modelContext` exists), `onStep`, `onComplete`.

## What the SDK cannot do that the extension can

- **Trusted input.** Clicks and typing are synthetic (`isTrusted` is false). Typing uses the
  native value setter plus `input`/`change` events, which React, Vue and Vuetify accept.
- **Other origins.** A navigate step to another origin, and cross-origin iframes, are refused.
- **Tabs.** `open_tab` and `activate_tab` fail with a message naming the extension.
- **Google Docs comments** (`anchor_comment`) need the extension.

## Build and test

```sh
cd packages/sdk && npm ci && npm test
```

`npm test` builds `dist/yeshie-sdk.js` and runs `test/onboard-e2e.mjs`: the live-verified recipe
`sites/yeshid/tasks/01-user-add.payload.json`, unchanged, adds a person in a mock of YeshID's
People pages served at `https://app.yeshid.com`, once from `yeshie.run()` and once from the ask
box, then a third time on a copy at `http://localhost` through `appOrigins`. Each passes only if
the recipe's own before/after count goes from 12 to 13. Set
`YESHIE_CHROMIUM` to a Chromium binary if your Playwright has none.

Try it by hand: `npm run build && node demo/server.mjs`, then open http://localhost:4317/organization/people
(`appOrigins` maps the recipe onto localhost, so it goes green there too).
