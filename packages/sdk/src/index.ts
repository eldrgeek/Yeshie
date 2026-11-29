// @yeshie/sdk — "ask the app and it does it", built into the vendor's own page.
//
//   <script src="yeshie-sdk.js"></script>
//   <script>
//     const y = Yeshie.init({ recipes: [onboardPerson, offboardPerson], askBox: true });
//     await y.run('onboard-person', { first_name: 'Dana', last_name: 'Reyes', email_prefix: 'dana' });
//   </script>
//
// Recipes are the same JSON the Yeshie extension runs (sites/<domain>/tasks/*.payload.json).
// Steps run through the shared runner in src/run-step.ts with the SDK's page host.
//
// Mike asked for the embeddable SDK; written by Claude Opus 5.5, 2026-11-29.
import { setRuntimeHost } from '../../../src/run-step.js';
import { createPageHost, type NavigateHook } from './page-host.js';
import { runChain, resumeRun, hasSavedRun, savedRunSteps, saveActiveRun, abortedRuns, LAST_KEY, type ChainResult, type RunHooks } from './runner.js';
import { rebaseRecipe } from '../../../src/rebase-recipe.js';
import { mountAskBox, type AskBox } from './ask-box.js';
import { planLocally, recipeId, recipeParams, type Plan } from './planner.js';

export type { ChainResult, Plan };

export interface YeshieOptions {
  /** Recipes this app offers: an array of payloads, or a map of id to payload. */
  recipes?: any[] | Record<string, any>;
  /** In-app navigation, e.g. (url) => router.push(url). Without it, navigate steps reload the page and the run resumes. */
  navigate?: NavigateHook;
  /** Picks a recipe for a question. Default: a local keyword match. The hosted service plugs in here. */
  planner?: (question: string, recipes: any[]) => Plan | null | Promise<Plan | null>;
  /** Show the "how do I..." box. Default true. */
  askBox?: boolean;
  /**
   * Origins the recipes were written for, e.g. ['https://app.yeshid.com']. When the page runs
   * somewhere else (a Jared copy, staging, localhost), each recipe's absolute URLs and
   * state-graph host patterns are rewritten to this page's origin. Default: none.
   */
  appOrigins?: string[];
  /** Register each recipe as a WebMCP tool when the browser supports it. Default true. */
  webmcp?: boolean;
  onStep?: RunHooks['onStep'];
  onComplete?: RunHooks['onComplete'];
}

export interface YeshieInstance {
  readonly version: string;
  recipes(): any[];
  run(recipe: string | any, params?: Record<string, string>): Promise<ChainResult>;
  plan(question: string): Promise<Plan | null>;
  abort(): void;
  lastResult(): ChainResult | null;
  /** Resolves with the result of a run resumed after a page load, or null if none was pending. */
  resumed: Promise<ChainResult | null>;
  askBox?: AskBox;
}

export const VERSION = '0.1.0';

function asList(recipes: YeshieOptions['recipes']): any[] {
  if (!recipes) return [];
  if (Array.isArray(recipes)) return recipes;
  return Object.entries(recipes).map(([id, p]) => ({ ...p, _meta: { id, ...(p as any)._meta } }));
}

/** Expose each recipe to in-browser agents through WebMCP (navigator.modelContext), if present. */
function registerWebMCP(list: any[], run: YeshieInstance['run']): number {
  const mc = (navigator as any).modelContext;
  if (!mc) return 0;
  const tools = list.map((p) => {
    const params = recipeParams(p);
    return {
      name: recipeId(p).replace(/[^a-zA-Z0-9_-]/g, '_'),
      description: p._meta?.description || p._meta?.title || recipeId(p),
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(params.map((k) => [k.name, { type: 'string', description: k.description || k.name }])),
        required: params.filter((k) => k.required).map((k) => k.name),
      },
      execute: async (input: Record<string, string>) => {
        const r = await run(p, input);
        return { content: [{ type: 'text', text: r.success ? `Done: ${recipeId(p)}` : `Failed: ${r.error}` }] };
      },
    };
  });
  if (typeof mc.registerTool === 'function') { for (const t of tools) mc.registerTool(t); return tools.length; }
  if (typeof mc.provideContext === 'function') { mc.provideContext({ tools }); return tools.length; }
  return 0;
}

export function init(opts: YeshieOptions = {}): YeshieInstance {
  const rebase = (p: any) => (opts.appOrigins?.length ? rebaseRecipe(p, opts.appOrigins, location.origin) : p);
  const list = asList(opts.recipes).map(rebase);
  const host = createPageHost({ navigate: opts.navigate, beforeUnload: () => saveActiveRun() }, abortedRuns);
  setRuntimeHost(host);
  let current: string | null = null;
  let box: AskBox | undefined;

  const hooks = (): RunHooks => ({
    onStep: (r, i, n) => { box?.progress(r, i, n); opts.onStep?.(r, i, n); },
    onComplete: (r) => { current = null; box?.done(r); opts.onComplete?.(r); },
  });

  const find = (recipe: string | any) => {
    // A recipe passed in whole is rebased like the registered ones.
    if (typeof recipe !== 'string') return rebase(recipe);
    const p = list.find((x) => recipeId(x) === recipe);
    if (!p) throw new Error(`Yeshie: no recipe named ${recipe}`);
    return p;
  };

  const inst: YeshieInstance = {
    version: VERSION,
    recipes: () => list.slice(),
    run: (recipe, params = {}) => {
      const p = find(recipe);
      const promise = runChain(p, params, hooks());
      return promise;
    },
    plan: async (q) => (opts.planner ? opts.planner(q, list) : planLocally(q, list)),
    abort: () => { if (current) abortedRuns.add(current); },
    lastResult: () => { try { return JSON.parse(sessionStorage.getItem(LAST_KEY) || 'null'); } catch { return null; } },
    resumed: Promise.resolve(null),
  };

  if (opts.askBox !== false && typeof document !== 'undefined') {
    box = mountAskBox({ plan: inst.plan, run: inst.run });
    inst.askBox = box;
    // A run that reloaded the page: show the steps it already finished before going on.
    const prior = savedRunSteps();
    if (prior) prior.results.forEach((r, i) => box!.progress(r, i, prior.total));
  }
  if (opts.webmcp !== false) registerWebMCP(list, inst.run);
  inst.resumed = hasSavedRun() ? resumeRun(hooks()) : Promise.resolve(null);
  return inst;
}

export { planLocally };
