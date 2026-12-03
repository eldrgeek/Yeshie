// The SDK's chain runner: the extension's step loop, minus tabs, overlays and the relay.
//
// It calls the shared executeStep (src/run-step.ts), so each step behaves as it does in the
// extension. What it adds is surviving a full page load: before the page navigates away, the
// run is saved to sessionStorage, and resumeRun() picks it up on the next page.
//
// Mike asked for the embeddable SDK; written by Claude Opus 5.5, 2026-11-29.
import { executeStep, haltsChain, routeAssessState, isLoginUrl } from '../../../src/run-step.js';

export const RUN_KEY = 'yeshie:run';
export const LAST_KEY = 'yeshie:last-result';

export interface ChainResult {
  event: 'chain_complete';
  success: boolean;
  goalReached: boolean;
  error?: string;
  payloadName: string;
  stepsExecuted: number;
  stepResults: any[];
  buffer: Record<string, unknown>;
  durationMs: number;
  resolvedTargets: any[];
  host: 'sdk';
}

export interface RunHooks {
  onStep?: (stepResult: any, index: number, total: number) => void;
  onComplete?: (result: ChainResult) => void;
}

interface SavedRun {
  runId: string;
  payload: any;
  params: Record<string, string>;
  buffer: Record<string, unknown>;
  stepResults: any[];
  resolvedTargets: any[];
  nextIndex: number;
  navStep: any;
  startedAt: number;
}

let active: { run: any; index: number; startedAt: number } | null = null;
export const abortedRuns = new Set<string>();

function store(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}

/** Save the active run before the page unloads. The page host calls this. */
export function saveActiveRun(): void {
  if (!active) return;
  const { run, index, startedAt } = active;
  const saved: SavedRun = {
    runId: run.runId, payload: run.payload, params: run.params, buffer: run.buffer,
    stepResults: run.stepResults, resolvedTargets: run.resolvedTargets,
    nextIndex: index + 1, navStep: run.payload.chain[index], startedAt,
  };
  store()?.setItem(RUN_KEY, JSON.stringify(saved));
}

function result(run: any, startedAt: number, success: boolean, error?: string): ChainResult {
  return {
    event: 'chain_complete', success, goalReached: success, error,
    payloadName: run.payload?._meta?.id || run.payload?._meta?.task || run.payload?._meta?.title || 'recipe',
    stepsExecuted: run.stepResults.length, stepResults: run.stepResults, buffer: run.buffer,
    durationMs: Date.now() - startedAt, resolvedTargets: run.resolvedTargets, host: 'sdk',
  };
}

/** Defaults from the payload's own params block, then the caller's params on top. */
export function resolveParams(payload: any, params: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const block = payload?.params || payload?._meta?.params || {};
  for (const [k, v] of Object.entries(block)) {
    // {"default": x} objects and constant strings are defaults; "{{name}}" strings are placeholders.
    const d = typeof v === 'string' ? (/\{\{\w+\}\}/.test(v) ? undefined : v) : (v as any)?.default;
    if (d !== undefined) out[k] = String(d);
  }
  return { ...out, ...params };
}

async function loop(run: any, from: number, startedAt: number, hooks: RunHooks): Promise<ChainResult> {
  const chain = run.payload.chain || [];
  const finish = (r: ChainResult) => {
    active = null;
    store()?.removeItem(RUN_KEY);
    try { store()?.setItem(LAST_KEY, JSON.stringify(r)); } catch { /* result too large to keep */ }
    hooks.onComplete?.(r);
    return r;
  };
  try {
    for (let i = from; i < chain.length; i++) {
      if (abortedRuns.has(run.runId)) return finish(result(run, startedAt, false, 'Aborted by user'));
      active = { run, index: i, startedAt };
      run.stepIndex = i;
      const step = chain[i];
      const res: any = await executeStep(step, run);
      run.stepResults.push(res);
      hooks.onStep?.(res, i, chain.length);
      if (res.selector && res.resolvedVia && step.target) {
        run.resolvedTargets.push({ abstractName: step.target, selector: res.selector, confidence: res.confidence || 0, resolvedVia: res.resolvedVia, resolvedAt: new Date().toISOString() });
      }
      if (res.status === 'auth_required') {
        return finish(result(run, startedAt, false, 'Sign-in needed: the app sent this page to its login screen'));
      }
      const route: any = step.action === 'assess_state' && res.status === 'ok' ? routeAssessState(step, res) : { kind: 'continue' };
      if (route.kind === 'exit_success') return finish(result(run, startedAt, true));
      if (route.kind === 'fail') { res.status = 'error'; res.error = route.message; }
      if (route.kind === 'branch') {
        const steps = run.payload.branches?.[route.name]?.steps || run.payload.branches?.[route.name] || [];
        for (const b of steps) {
          const bRes: any = await executeStep(b, run);
          run.stepResults.push(bRes);
          hooks.onStep?.(bRes, i, chain.length);
          if (haltsChain(b, bRes)) return finish(result(run, startedAt, false, bRes.error));
        }
      }
      if (haltsChain(step, res)) return finish(result(run, startedAt, false, res.error));
    }
    return finish(result(run, startedAt, true));
  } catch (err: any) {
    return finish(result(run, startedAt, false, err?.message || String(err)));
  }
}

/** Run a recipe in this page. Resolves when the chain ends, unless the page navigates away first. */
export function runChain(payload: any, params: Record<string, string> = {}, hooks: RunHooks = {}): Promise<ChainResult> {
  const runId = `sdk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const run = {
    runId, payload, params: resolveParams(payload, params), tabId: 0,
    abstractTargets: payload.abstractTargets || {}, buffer: {}, stepIndex: 0,
    status: 'running', result: null, stepResults: [] as any[], resolvedTargets: [] as any[],
  };
  return loop(run, 0, Date.now(), hooks);
}

/** The steps a saved run finished before the last page load, so a UI can show them again. */
export function savedRunSteps(): { results: any[]; total: number } | null {
  try {
    const raw = store()?.getItem(RUN_KEY);
    if (!raw) return null;
    const s: SavedRun = JSON.parse(raw);
    return { results: s.stepResults || [], total: s.payload?.chain?.length || 0 };
  } catch { return null; }
}

/** True when a run was saved before the last page load. */
export function hasSavedRun(): boolean {
  return !!store()?.getItem(RUN_KEY);
}

/** Continue a run saved before the last page load. Resolves null when there is none. */
export async function resumeRun(hooks: RunHooks = {}): Promise<ChainResult | null> {
  const raw = store()?.getItem(RUN_KEY);
  if (!raw) return null;
  store()?.removeItem(RUN_KEY);
  const s: SavedRun = JSON.parse(raw);
  const run = {
    runId: s.runId, payload: s.payload, params: s.params, tabId: 0,
    abstractTargets: s.payload.abstractTargets || {}, buffer: s.buffer, stepIndex: s.nextIndex - 1,
    status: 'running', result: null, stepResults: s.stepResults, resolvedTargets: s.resolvedTargets,
  };
  // The navigate step that unloaded the last page finishes here, with the same login check.
  const nav = s.navStep || {};
  const landedOnLogin = isLoginUrl(location.href) && !isLoginUrl(new URL(nav.url || '/', location.href).href);
  const navRes = landedOnLogin
    ? { stepId: nav.stepId, action: 'navigate', status: 'auth_required', url: location.href, durationMs: 0 }
    : { stepId: nav.stepId, action: 'navigate', status: 'ok', url: location.href, durationMs: 0, resumedAfterLoad: true };
  run.stepResults.push(navRes);
  hooks.onStep?.(navRes, s.nextIndex - 1, s.payload.chain.length);
  if (landedOnLogin) {
    const r = result(run, s.startedAt, false, 'Sign-in needed: the app sent this page to its login screen');
    store()?.setItem(LAST_KEY, JSON.stringify(r));
    hooks.onComplete?.(r);
    return r;
  }
  return loop(run, s.nextIndex, s.startedAt, hooks);
}
