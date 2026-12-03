// Step runner: executeStep and the pure chain helpers around it.
//
// Moved out of packages/extension/src/entrypoints/background.ts on 2026-11-29 so the
// extension and the embeddable SDK (packages/sdk) run one copy of the step logic. The code
// below the plumbing is byte-for-byte what background.ts had, dedented two spaces.
//
// The runner reaches the page and the browser only through a RuntimeHost:
//   - the extension's host wraps chrome.scripting, chrome.debugger and chrome.tabs;
//   - the SDK's host calls the page helpers directly inside the vendor's page.
// One host per JavaScript realm: call setRuntimeHost() once before the first step.
//
// Mike asked for the embeddable SDK; extracted by Claude Opus 5.5, 2026-11-29.
// @ts-nocheck -- these bodies were type-loose inside background.ts; kept byte-for-byte.
import { keyRepeatCount, repeatedKeys, dragSelection } from './cdp-input.js';
import { createSurpriseEvidence } from './runtime-contract.js';
import { ContentStabilityTracker, expectedWaitState, quietMsOf, stateWaitMatched, waitStateGraph, wantsStable } from './wait-for.js';
import { assertFailureMessage, assertNeedsPage, evaluateAssert } from './assert-step.js';
import { buildResponse } from './respond-step.js';
import { describeOptions, pickOptionIndex } from './select-option.js';
import { pickRowIndex, rowScope } from './row-scope.js';
import { RUNTIME_FEATURES } from './runtime-features.js';
import {
  PRE_FIND_BY_LABEL, PRE_RESOLVE_TARGET, PRE_GUARDED_CLICK, PRE_CAPTURE_SIGNATURE_BASELINE, PRE_MATCH_RESPONSE_SIGNATURES, PRE_GUARDED_READ, PRE_SELECT_SNAPSHOT, PRE_SET_SELECT_INDEX, PRE_CLEAR_FIELD, PRE_SCROLL, PRE_PASTE_HTML, PRE_ROW_SNAPSHOTS, PRE_CLICK_NTH, PRE_PAGE_SNAPSHOT, PRE_CHECK_AUTH, PRE_WAIT_FOR_AUTH, PRE_CLICK_SSO_BUTTON, PRE_CLICK_GOOGLE_ACCOUNT, PRE_ASSERT_SNAPSHOT, PRE_ASSESS_STATE, PRE_ARM_MUTATION_OBSERVER, PRE_READ_MUTATIONS, PRE_FLUSH_UI, PRE_CLICK_PRESET, PRE_MATCH_WAIT_FOR, PRE_FIND_ROW_AND_CLICK, PRE_FIND_AND_CLICK_TEXT, PRE_SELECT_ENTITY, PRE_PAGE_RECON, PRE_CAPTURE_ENTITIES, PRE_RUN_DOMQUERY,
} from './page-helpers.js';

/**
 * What the step runner needs from wherever it runs. `tabId` and `frameId` are opaque to the
 * runner: the extension passes Chrome's ids, the SDK passes 0 and null.
 */
export interface RuntimeHost {
  /** Run a self-contained page function with these arguments and return its result. */
  execInTab(tabId: number, fn: Function, args: any[], frameId?: number | null): Promise<any>;
  /** The frame whose URL contains this text, or null. */
  resolveFrameId(tabId: number, urlSubstring: string): Promise<number | null>;
  navigateAndWait(tabId: number, url: string): Promise<{ ok: boolean; url: string }>;
  openTabAndWait(url: string, ...rest: any[]): Promise<any>;
  /** Trusted (isTrusted) input. The SDK host may reject these; the step then fails with its message. */
  ensureInputDebugger(tabId: number, cancelled: () => boolean): Promise<any>;
  trustedCoordClick(tabId: number, opts: any): Promise<any>;
  trustedType(tabId: number, selector: string, text: string, submit?: boolean, frameId?: number | null): Promise<any>;
  /** True when the run with this id was cancelled. */
  isAborted(runId: string): boolean;
  /** Send a desktop notification (the `notify` action). */
  notify?(message: string, title?: string): void;
  /** Browser-level APIs (tabs, windows, debugger, runtime). The extension passes `chrome`. */
  chrome?: any;
  /** Google Docs comment helpers, extension only. */
  docsCommentDOM?: Function;
  anchorComment?: Function;
}

let host: RuntimeHost | null = null;

/** Install the host the runner uses. Call once per realm, before the first step. */
export function setRuntimeHost(h: RuntimeHost): void {
  host = h;
}

function H(): RuntimeHost {
  if (!host) throw new Error('Yeshie: no runtime host set (call setRuntimeHost first)');
  return host;
}

function unavailable(what: string): never {
  throw new Error(`${what} is not available in this Yeshie host`);
}

// The names the moved code uses, bound to the host. Kept as plain names so the code below
// reads exactly as it did inside background.ts.
const execInTab = (tabId: number, fn: Function, args: any[] = [], frameId: number | null = null) => H().execInTab(tabId, fn, args, frameId);
const resolveFrameId = (tabId: number, s: string) => H().resolveFrameId(tabId, s);
const navigateAndWait = (tabId: number, url: string) => H().navigateAndWait(tabId, url);
const openTabAndWait = (...a: any[]) => (H().openTabAndWait as any)(...a);
const ensureInputDebugger = (tabId: number, c: () => boolean) => H().ensureInputDebugger(tabId, c);
const trustedCoordClick = (tabId: number, o: any) => H().trustedCoordClick(tabId, o);
const trustedType = (...a: any[]) => (H().trustedType as any)(...a);
const abortFlags = { get: (runId: string) => H().isAborted(runId) };
const socket = { emit: (_event: string, p: any) => (H().notify ? H().notify!(p?.message, p?.title) : unavailable('notify')) };
const chrome: any = new Proxy({}, { get: (_t, k) => (H().chrome ? H().chrome[k] : unavailable(`chrome.${String(k)}`)) });
const anchorComment = (...a: any[]) => (H().anchorComment ? (H().anchorComment as any)(...a) : unavailable('anchor_comment'));

export function interpolate(str: string, params: Record<string, any>): string {
  if (typeof str !== 'string') return str;
  return str.replace(/\{\{(\w+)\}\}/g, (_, k) => params[k] ?? '');
}

// What a step result does to the chain. 'error' halts it, and so does
// 'unsupported' (this runtime has no handler for the step's action), unless
// the recipe marked the step `optional: true`. An optional failure stays in
// the result as 'skipped_error' and the chain goes on. Before 2026-09-15
// only 'error' halted, so an unsupported step was skipped silently: until
// #66 `select` did nothing and recipes ran on with the dropdown unset.
export function haltsChain(step: any, res: any): boolean {
  if (res.status !== 'error' && res.status !== 'unsupported') return false;
  if (!step.optional) return true;
  res.failedStatus = res.status;
  res.status = 'skipped_error';
  res.optionalFailure = true;
  return false;
}

// execInTab arguments for PRE_ASSESS_STATE: the graph, and its node names in
// the order written. The names travel as an array because executeScript
// hands an object argument to the page with its keys sorted, which made
// every state graph judge its nodes alphabetically until 2026-09-16.
export function assessArgs(graph: any): [any, string[]] {
  return [graph, Object.keys(graph?.nodes || {})];
}

// What an assess_state result does to the chain: 'continue', 'branch' (to
// payload.branches[name]), 'exit_success', or 'fail' with a message.
//   onMismatch applies when the page is not in the expected state.
//   onMatch applies when it is; with no `expect`, when the page is in any
//   state of the graph. onMatch may also map state names to outcomes:
//   {"auth_required": "exit_fail"}.
//   Outcomes: "branch:<name>", "exit_with_error:<reason>", "report_failure"
//   and "exit_fail" (fail), "exit_success", "continue".
// Until 2026-09-16 the loop honoured only onMatch "exit_success" and
// onMismatch "branch:<name>". It read every other value as a branch it could
// not find and ran on, so 19 recipes' sign-in guards never fired. Any other
// value now fails the step. A branch that payload.branches does not define
// still continues, as before.
export function routeAssessState(step: any, res: any): { kind: string; name?: string; message?: string } {
  const id = step.stepId ? ` [${step.stepId}]` : '';
  const outcome = (value: any, why: string) => {
    if (value === 'continue') return { kind: 'continue' };
    if (value === 'exit_success') return { kind: 'exit_success' };
    if (value === 'exit_fail' || value === 'report_failure') return { kind: 'fail', message: `assess_state${id}: ${why}` };
    if (typeof value === 'string' && value.startsWith('exit_with_error:')) {
      return { kind: 'fail', message: `assess_state${id}: ${why} (${value.slice('exit_with_error:'.length).trim()})` };
    }
    if (typeof value === 'string' && value.startsWith('branch:')) return { kind: 'branch', name: value.slice('branch:'.length) };
    return { kind: 'fail', message: `assess_state${id}: unsupported routing ${JSON.stringify(value)}` };
  };
  if (step.onMatch !== undefined && step.onMatch !== null) {
    if (typeof step.onMatch === 'object' && !Array.isArray(step.onMatch)) {
      const hit = Object.keys(step.onMatch).find((name) => res.states?.includes(name));
      if (hit) return outcome(step.onMatch[hit], `the page is in state "${hit}"`);
    } else if (step.expect ? res.matched : !!res.state && res.state !== 'unknown') {
      return outcome(step.onMatch, `the page is in state "${res.state}"`);
    }
  }
  if (!res.matched && step.onMismatch !== undefined && step.onMismatch !== null) {
    const expected = step.expect?.state ?? (Array.isArray(step.expect?.state_any) ? step.expect.state_any.join('" or "') : '');
    return outcome(step.onMismatch, `expected state "${expected}", saw "${res.state || 'unknown'}"`);
  }
  return { kind: 'continue' };
}


export function getSignatureTimeout(signatures: any[] = [], fallback = 2000) {
  const values: number[] = [];
  function visit(sig: any) {
    if (!sig) return;
    if (typeof sig.timeout === 'number') values.push(sig.timeout);
    if (Array.isArray(sig.any_of)) sig.any_of.forEach(visit);
  }
  signatures.forEach(visit);
  return values.length > 0 ? Math.max(...values) : fallback;
}

export function resolveEntityNavigation(step: any, buffer: Record<string, any>) {
  const identifier = interpolate(step.identifier || step.value || '', buffer);
  const entityMapName = String(step.entity_map || 'entities');
  const entityMap = buffer[entityMapName] || {};
  const entry = Object.entries(entityMap).find(([key]) => key.toLowerCase() === String(identifier).toLowerCase())?.[1] as any;

  if (!entry) throw new Error(`Entity not found: ${identifier} in ${entityMapName}`);

  const schema = step.urlSchema?.[step.urlSchemaKey || step.entity] || step.urlSchema?.[step.urlSchemaKey] || null;
  const urlTemplate = step.urlTemplate || schema?.template || '';
  if (urlTemplate) {
    const entityId = entry.id || null;
    if (entityId) {
      return {
        identifier,
        entityId,
        url: String(urlTemplate).replace(/\{(?:entityId|id|uuid)\}/g, entityId),
        strategy: 'direct',
      };
    }
  }

  if (entry.href) {
    return {
      identifier,
      entityId: entry.id || null,
      url: entry.href,
      strategy: 'href',
    };
  }

  return {
    identifier,
    entityId: entry.id || null,
    url: null,
    strategy: 'row_click_fallback',
    listUrl: step.listUrl || schema?.list || null,
  };
}

export async function evaluateActionOutcome(tabId: number, step: any, initialUrl: string, failureBaseline: Record<string, string | null>, responseBaseline: Record<string, string | null>, stateGraph: any = null, frameId: number | null = null) {
  const hasFailure = Array.isArray(step.failureSignature) && step.failureSignature.length > 0;
  const hasResponse = Array.isArray(step.responseSignature) && step.responseSignature.length > 0;
  await execInTab(tabId, PRE_FLUSH_UI, [], frameId);

  const failureTimeout = getSignatureTimeout(step.failureSignature, 0);
  const responseTimeout = getSignatureTimeout(step.responseSignature, 0);
  const timeout = hasFailure || hasResponse
    ? Math.max(failureTimeout, responseTimeout, 2000)
    : 600;
  const startedAt = Date.now();

  let failureSignature = hasFailure ? await execInTab(tabId, PRE_MATCH_RESPONSE_SIGNATURES, [step.failureSignature, initialUrl, failureBaseline, stateGraph], frameId) : undefined;
  let responseSignature = hasResponse ? await execInTab(tabId, PRE_MATCH_RESPONSE_SIGNATURES, [step.responseSignature, initialUrl, responseBaseline, stateGraph], frameId) : undefined;
  while ((hasFailure || hasResponse) && Date.now() - startedAt < timeout) {
    if (failureSignature?.matched || responseSignature?.matched) break;
    await new Promise(r => setTimeout(r, 200));
    if (hasFailure) failureSignature = await execInTab(tabId, PRE_MATCH_RESPONSE_SIGNATURES, [step.failureSignature, initialUrl, failureBaseline, stateGraph], frameId);
    if (hasResponse) responseSignature = await execInTab(tabId, PRE_MATCH_RESPONSE_SIGNATURES, [step.responseSignature, initialUrl, responseBaseline, stateGraph], frameId);
  }

  const mutationDiagnostics = await execInTab(tabId, PRE_READ_MUTATIONS, [true], frameId);

  const outcome =
    failureSignature?.matched ? 'failure'
    : responseSignature?.matched ? 'success'
    : hasFailure || hasResponse ? 'ambiguous' : undefined;

  const verificationStatus =
    failureSignature?.matched ? 'error'
    : responseSignature?.matched ? 'confirmed'
    : (hasFailure || hasResponse) ? 'timeout' : undefined;
  const verificationMessage =
    failureSignature?.matched ? (failureSignature.text || 'Failure signal detected')
    : responseSignature?.matched ? (responseSignature.text || 'Action confirmed')
    : (hasFailure || hasResponse) ? 'No confirmation received within timeout' : undefined;
  const verification = verificationStatus
    ? { status: verificationStatus, message: verificationMessage }
    : undefined;

  return {
    failureSignature,
    responseSignature,
    outcome,
    verification,
    diagnostics: {
      mutationCount: mutationDiagnostics?.count || 0,
      mutations: mutationDiagnostics?.records || [],
    },
  };
}

// ── Step executor ─────────────────────────────────────────────────────────────
export async function executeStep(step: any, run: any) {
  const t0 = Date.now();
  const { tabId, params, buffer, abstractTargets } = run;
  const a = step.action;

  // An item with no action whose keys all start with "_" is a comment that
  // labels a section of the chain ({"_": "PHASE 2 — OAuth Consent Screen"}).
  // It is not a step. Any other item without a handler is 'unsupported'.
  if (a === undefined && Object.keys(step).every((k) => k.startsWith('_'))) {
    return { stepId: step.stepId, action: a, status: 'skipped', comment: true, durationMs: 0 };
  }

  // A step marked `disabled: true` does not run. Until 2026-09-16 the flag
  // was ignored, so steps an author had switched off still ran, among them
  // the three Deactivate clicks in okta/07-user-profile-actions.
  if (step.disabled === true) {
    return { stepId: step.stepId, action: a, status: 'skipped', disabled: true, durationMs: 0 };
  }

  // A falsy `condition` skips a step — except on `assert`, where the
  // condition IS the assertion. Skipping it let every `assert false` guard
  // pass silently and the chain run on into destructive steps.
  if (step.condition && a !== 'assert') {
    const val = interpolate(step.condition, { ...params, ...buffer });
    if (!val || val === 'false' || val === '0' || val === 'undefined') {
      return { stepId: step.stepId, action: a, status: 'skipped', durationMs: 0 };
    }
  }

  try {
    // Per-step frame scoping: `frame` = URL substring of the target iframe
    // (e.g. the Google Docs share dialog lives in a /drivesharing/driveshare
    // iframe — no top-document selector can reach inside it). Resolved fresh
    // every step because dialog iframes come and go; wait_for re-resolves in
    // its own poll loop instead, so it can await an iframe that hasn't
    // loaded yet.
    let frameId: number | null = null;
    if (step.frame && a !== 'wait_for') {
      frameId = await resolveFrameId(tabId, interpolate(step.frame, { ...params, ...buffer }));
      if (frameId == null) throw new Error('frame not found: ' + step.frame);
    }

    if (a === 'navigate') {
      const url = interpolate(step.url || step.value || '', { ...params, ...buffer });
      if (!url) throw new Error('navigate step missing url');
      const r = await navigateAndWait(tabId, url);
      // Mid-chain auth detection: check if navigate landed on /login
      const currentUrl = await execInTab(tabId, () => window.location.href, []);
      if (currentUrl && isLoginUrl(currentUrl) && !isLoginUrl(url)) {
        // We asked for a real page but got redirected to login — session expired
        return {
          stepId: step.stepId,
          action: a,
          status: 'auth_required',
          url: currentUrl,
          requestedUrl: url,
          surpriseEvidence: [
            createSurpriseEvidence('url_mismatch', {
              stepId: step.stepId,
              expected: url,
              observed: currentUrl,
              details: 'Navigation redirected to login',
            }),
          ],
          durationMs: Date.now() - t0,
        };
      }
      return { stepId: step.stepId, action: a, status: 'ok', url: r.url, durationMs: Date.now() - t0 };
    }

    if (a === 'open_tab') {
      const url = interpolate(step.url || step.value || '', { ...params, ...buffer });
      if (!url) throw new Error('open_tab step missing url');
      const r = await openTabAndWait(url);
      if (step.store_tab_id) buffer[step.store_tab_id] = r.tabId;
      run.tabId = r.tabId;
      return { stepId: step.stepId, action: a, status: 'ok', url: r.url, tabId: r.tabId, durationMs: Date.now() - t0 };
    }

    if (a === 'activate_tab') {
      // Bring the run's tab to the front and focus its window, then wait until
      // the page says it is visible. Chrome does not render a hidden tab:
      // requestAnimationFrame, IntersectionObserver and ResizeObserver stop, so
      // a lazily rendered list stays empty. Suno's clip list did (2026-09-15),
      // which is why its create-song proof raises the tab before reading it.
      const timeout = step.timeout || 5000;
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab?.windowId != null) {
        const win = await chrome.windows.get(tab.windowId);
        await chrome.windows.update(tab.windowId, win?.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true });
      }
      const start = Date.now();
      let visibility = 'unknown';
      while (Date.now() - start < timeout) {
        try {
          visibility = await execInTab(tabId, () => document.visibilityState, []);
        } catch (_) {
          // executeScript throws while the page is mid-navigation; retry until the deadline.
        }
        if (visibility === 'visible') return { stepId: step.stepId, action: a, status: 'ok', visibility, durationMs: Date.now() - t0 };
        await new Promise(r => setTimeout(r, 200));
      }
      throw new Error(`activate_tab: the tab is still "${visibility}" after ${timeout} ms (is another window covering Chrome?)`);
    }

    if (a === 'capture_entities') {
      const entities = await execInTab(tabId, PRE_CAPTURE_ENTITIES, [step]);
      if (step.store_as) buffer[step.store_as] = entities;
      return { stepId: step.stepId, action: a, status: 'ok', result: entities, storedAs: step.store_as, durationMs: Date.now() - t0 };
    }

    if (a === 'navigate_to_entity') {
      const resolved = resolveEntityNavigation(step, { ...params, ...buffer });
      if (resolved.url) {
        const r = await navigateAndWait(tabId, resolved.url);
        return { stepId: step.stepId, action: a, status: 'ok', url: r.url, value: r.url, result: resolved, durationMs: Date.now() - t0 };
      }

      const initialUrl = await execInTab(tabId, () => window.location.href, []);
      let clickResult = await execInTab(tabId, PRE_FIND_ROW_AND_CLICK, [resolved.identifier]);

      if (!clickResult?.found && resolved.listUrl) {
        const absoluteListUrl = String(resolved.listUrl).startsWith('http')
          ? resolved.listUrl
          : new URL(String(resolved.listUrl), params?.base_url || step.base_url || 'https://app.yeshid.com').toString();
        const currentUrl = await execInTab(tabId, () => window.location.href, []);
        if (currentUrl !== absoluteListUrl) {
          await navigateAndWait(tabId, absoluteListUrl);
        }

        const rowStartedAt = Date.now();
        while (Date.now() - rowStartedAt < 5000) {
          const rowReady = await execInTab(tabId, () => !!document.querySelector('.v-data-table__tr, tbody tr, [role="row"]'), []);
          if (rowReady) break;
          await new Promise(r => setTimeout(r, 200));
        }

        clickResult = await execInTab(tabId, PRE_FIND_ROW_AND_CLICK, [resolved.identifier]);
      }

      if (!clickResult?.found) throw new Error('Row not found: ' + resolved.identifier);

      const startedAt = Date.now();
      let currentUrl = initialUrl;
      while (Date.now() - startedAt < 5000) {
        await new Promise(r => setTimeout(r, 200));
        currentUrl = await execInTab(tabId, () => window.location.href, []);
        if (currentUrl && currentUrl !== initialUrl) break;
      }

      return {
        stepId: step.stepId,
        action: a,
        status: 'ok',
        url: currentUrl,
        value: currentUrl,
        result: { ...resolved, url: currentUrl, clickResult },
        durationMs: Date.now() - t0,
      };
    }

    if (a === 'type') {
      const value = interpolate(step.value || '', { ...params, ...buffer });
      const initialUrl = await execInTab(tabId, () => window.location.href, [], frameId);
      await execInTab(tabId, PRE_ARM_MUTATION_OBSERVER, [], frameId);
      const failureBaseline = step.failureSignature?.length
        ? await execInTab(tabId, PRE_CAPTURE_SIGNATURE_BASELINE, [step.failureSignature], frameId)
        : {};
      const responseBaseline = step.responseSignature?.length
        ? await execInTab(tabId, PRE_CAPTURE_SIGNATURE_BASELINE, [step.responseSignature], frameId)
        : {};
      const tgt = step.target ? abstractTargets?.[step.target] : null;
      let resolvedSelector = step.selector ? interpolate(step.selector, { ...params, ...buffer }) : null;
      let resolvedVia = 'direct';
      let confidence = 1.0;
      if (tgt) {
        const res = await execInTab(tabId, PRE_RESOLVE_TARGET, [tgt], frameId);
        if (!res?.found) throw new Error('Cannot resolve: ' + step.target);
        resolvedSelector = res.selector;
        resolvedVia = res.resolvedVia;
        confidence = res.confidence;
        if (resolvedSelector && res.resolvedVia !== 'cached') {
          tgt.cachedSelector = resolvedSelector;
          tgt.cachedConfidence = res.confidence;
          tgt.resolvedOn = new Date().toISOString();
        }
      }
      if (!resolvedSelector) throw new Error('No selector for: ' + (step.target || step.selector));
      await trustedType(tabId, resolvedSelector, value, !!step.submit, frameId);
      const outcomeFields = await evaluateActionOutcome(tabId, step, initialUrl, failureBaseline, responseBaseline, run.payload?.stateGraph || null, frameId);
      if (outcomeFields.outcome === 'failure') {
        const msg = outcomeFields.failureSignature?.text || 'Form action rejected by the page';
        return { stepId: step.stepId, action: a, status: 'error', error: msg, value, selector: resolvedSelector, resolvedVia, confidence, target: step.target, ...outcomeFields, durationMs: Date.now() - t0 };
      }
      return { stepId: step.stepId, action: a, status: 'ok', value, selector: resolvedSelector, resolvedVia, confidence, target: step.target, ...outcomeFields, durationMs: Date.now() - t0 };
    }

    if (a === 'click') {
      const initialUrl = await execInTab(tabId, () => window.location.href, [], frameId);
      await execInTab(tabId, PRE_ARM_MUTATION_OBSERVER, [], frameId);
      const failureBaseline = step.failureSignature?.length
        ? await execInTab(tabId, PRE_CAPTURE_SIGNATURE_BASELINE, [step.failureSignature], frameId)
        : {};
      const responseBaseline = step.responseSignature?.length
        ? await execInTab(tabId, PRE_CAPTURE_SIGNATURE_BASELINE, [step.responseSignature], frameId)
        : {};
      const tgt = step.target ? abstractTargets?.[step.target] : null;
      let resolvedSelector = step.selector ? interpolate(step.selector, { ...params, ...buffer }) : null;
      let resolvedVia = 'direct';
      let buttonText = null;
      if (tgt) {
        const res = await execInTab(tabId, PRE_RESOLVE_TARGET, [tgt], frameId);
        if (!res?.found) throw new Error('Cannot resolve: ' + step.target);
        resolvedSelector = res.selector;
        resolvedVia = res.resolvedVia;
        buttonText = res.buttonText || null;
      }
      let r: any;
      if (step.within_row !== undefined) {
        // Row-scoped click (src/row-scope.ts): the match must sit in exactly one
        // row that within_row names, by text or by exact cells, or nothing is clicked.
        if (!resolvedSelector) throw new Error('within_row needs a selector or target');
        if (step.trusted) throw new Error('within_row does not support trusted clicks');
        const scope = rowScope(step.within_row, (s) => interpolate(s, { ...params, ...buffer }));
        const pick = pickRowIndex((await execInTab(tabId, PRE_ROW_SNAPSHOTS, [resolvedSelector], frameId)) || [], scope);
        if (!pick.ok) throw new Error('click within_row: ' + pick.reason);
        r = await execInTab(tabId, PRE_CLICK_NTH, [resolvedSelector, pick.index, scope], frameId);
      } else {
        r = step.trusted
          ? await trustedCoordClick(tabId, { selector: resolvedSelector, text: buttonText, frameId, framePattern: step.frame ? interpolate(step.frame, { ...params, ...buffer }) : null, timeoutMs: step.timeout || 5000 })
          : await execInTab(tabId, PRE_GUARDED_CLICK, [resolvedSelector, buttonText], frameId);
      }
      if (!r?.ok) throw new Error(r?.error || 'Click failed');
      const outcomeFields = await evaluateActionOutcome(tabId, step, initialUrl, failureBaseline, responseBaseline, run.payload?.stateGraph || null, frameId);
      if (outcomeFields.outcome === 'failure') {
        const msg = outcomeFields.failureSignature?.text || 'Action rejected by the page';
        return { stepId: step.stepId, action: a, status: 'error', error: msg, selector: resolvedSelector, resolvedVia, target: step.target, clickDiag: r, ...outcomeFields, durationMs: Date.now() - t0 };
      }
      return { stepId: step.stepId, action: a, status: 'ok', selector: resolvedSelector, resolvedVia, target: step.target, clickDiag: r, ...outcomeFields, durationMs: Date.now() - t0 };
    }

    if (a === 'wait_for') {
      const timeout = step.timeout || 8000;
      const start = Date.now();
      // onTimeout: 'continue' — a SETTLE wait. Resolve the instant the target
      // appears; if it never does, proceed anyway (status 'ok', timedOut:true)
      // instead of failing the chain. This is what makes a delay→wait_for
      // conversion strictly safe: it's faster than the old fixed sleep when the
      // content shows up early, and never worse than it when the selector guess
      // is wrong. Use it ONLY for settle/paint waits — a wait_for that guards a
      // real precondition should still throw loudly (omit onTimeout).
      const softTimeout = step.onTimeout === 'continue';
      const stable = wantsStable(step);
      const quietMs = quietMsOf(step);
      const tracker = new ContentStabilityTracker();
      const trackKey = String(step.stepId || step.selector || step.text || 'wait');

      // URL pattern mode: poll until window.location matches
      if (step.url_pattern) {
        const pat = interpolate(step.url_pattern, { ...params, ...buffer });
        while (Date.now() - start < timeout) {
          const match = await execInTab(tabId, PRE_MATCH_WAIT_FOR, [{ ...step, url_pattern: pat }, null, run.payload?.stateGraph || null]);
          if (match?.matched) return { stepId: step.stepId, action: a, status: 'ok', url: match.url, durationMs: Date.now() - t0 };
          await new Promise(r => setTimeout(r, 200));
        }
        if (softTimeout) return { stepId: step.stepId, action: a, status: 'ok', url_pattern: pat, timedOut: true, durationMs: Date.now() - t0 };
        throw new Error('wait_for url timeout: ' + pat);
      }

      // State-graph mode: poll PRE_ASSESS_STATE on its own and compare here.
      // It used to be called from inside PRE_MATCH_WAIT_FOR, but execInTab
      // serialises a single function, so that nested call threw in the page
      // and the loop swallowed the throw until the timeout.
      const waitGraph = waitStateGraph(step, run.payload?.stateGraph || null);
      const expectedState = expectedWaitState(step);
      if (expectedState && !waitGraph) throw new Error(`wait_for state "${expectedState}": no stateGraph in the step or payload`);
      if (waitGraph) {
        let lastState = 'unknown';
        while (Date.now() - start < timeout) {
          try {
            const r = await execInTab(tabId, PRE_ASSESS_STATE, assessArgs(waitGraph));
            lastState = r?.state || 'unknown';
            if (stateWaitMatched(step, lastState, r?.holds)) return { stepId: step.stepId, action: a, status: 'ok', state: lastState, states: r?.states || [], durationMs: Date.now() - t0 };
          } catch (_) {
            // executeScript throws while the page is mid-navigation; retry until the deadline.
          }
          await new Promise(r => setTimeout(r, 300));
        }
        if (softTimeout) return { stepId: step.stepId, action: a, status: 'ok', state: lastState, timedOut: true, durationMs: Date.now() - t0 };
        throw new Error(`wait_for timeout: state "${expectedState || '(any known state)'}" (last seen "${lastState}")`);
      }

      // Element / text / state.stable mode
      // Frame-scoped waits re-resolve the frameId inside the poll loop —
      // the iframe this wait targets (e.g. a dialog) may not exist yet when
      // the step starts, and may be torn down/recreated between polls.
      const framePat = step.frame ? interpolate(step.frame, { ...params, ...buffer }) : null;
      let waitFrameId: number | null = framePat ? await resolveFrameId(tabId, framePat) : null;
      // Interpolate `selector` and `text` the way every other action does.
      // Until 2026-09-15 the page function got the raw step, so
      // `text: "{{title}}"` searched the page for the literal "{{title}}"
      // unless the caller had substituted params first. yeshie_run and
      // POST /run do not substitute; scripts/run-async.mjs does. The
      // StepExecutor mirror (src/wait-for.ts) always interpolated, so CI
      // never saw the gap.
      const Iw = (s: string) => interpolate(s, { ...params, ...buffer });
      const pageStep = { ...step };
      if (step.text) pageStep.text = Iw(String(step.text));
      if (step.state?.text) pageStep.state = { ...step.state, text: Iw(String(step.state.text)) };
      let sel: string | null = step.selector ? Iw(step.selector) : null;
      if (!sel && step.target && abstractTargets?.[step.target]) {
        const res = framePat && waitFrameId == null
          ? null // frame not up yet — fall through to fallbackSelectors
          : await execInTab(tabId, PRE_RESOLVE_TARGET, [abstractTargets[step.target]], waitFrameId);
        sel = res?.selector || null;
        if (!sel) sel = abstractTargets[step.target].fallbackSelectors?.[0] || null;
      }
      const hasText = !!(step.text || step.state?.text);
      if (!sel && step.target && !stable && !hasText) {
        sel = interpolate(step.target || '', params); // last resort: literal
      }
      while (Date.now() - start < timeout) {
        if (framePat && waitFrameId == null) {
          waitFrameId = await resolveFrameId(tabId, framePat);
          if (waitFrameId == null) { await new Promise(r => setTimeout(r, 300)); continue; }
        }
        let match: any = null;
        try {
          match = await execInTab(tabId, PRE_MATCH_WAIT_FOR, [pageStep, sel as string, null], waitFrameId); // null: stateGraph causes PRE_ASSESS_STATE ref error in MAIN world
        } catch (e) {
          // Swallow and retry until the deadline: executeScript throws
          // transiently while the page is mid-navigation ("Cannot access
          // contents of the page…") — which is precisely the situation a
          // wait_for exists to ride out. Frame-scoped waits also re-resolve
          // the frame (dialog iframes get torn down and recreated).
          if (framePat) waitFrameId = null;
          await new Promise(r => setTimeout(r, 300));
          continue;
        }
        if (match?.matched) {
          if (stable && !tracker.observe(trackKey, match.contentHash || '', quietMs)) {
            await new Promise(r => setTimeout(r, 200));
            continue;
          }
          return { stepId: step.stepId, action: a, status: 'ok', selector: sel, state: match.state, durationMs: Date.now() - t0 };
        }
        await new Promise(r => setTimeout(r, 300));
      }
      if (softTimeout) return { stepId: step.stepId, action: a, status: 'ok', selector: sel, timedOut: true, durationMs: Date.now() - t0 };
      const label = hasText
        ? `text "${interpolate(String(step.text || step.state?.text || ''), { ...params, ...buffer })}"`
        : (sel || (stable ? 'state.stable' : '[state]'));
      throw new Error('wait_for timeout: ' + label);
    }

    if (a === 'assert') {
      // A guard: a failed assert throws, the step reports 'error', and the
      // chain loop halts (unless the recipe marked the step optional).
      const I = (s: string) => interpolate(s, { ...params, ...buffer });
      const selector = step.selector ? I(step.selector) : null;
      const snapshot = assertNeedsPage(step) ? await execInTab(tabId, PRE_ASSERT_SNAPSHOT, [selector], frameId) : {};
      const outcome = evaluateAssert(step, snapshot || {}, I, { features: RUNTIME_FEATURES });
      if (!outcome.ok) throw new Error(assertFailureMessage(step, outcome.reason));
      return { stepId: step.stepId, action: a, status: 'ok', durationMs: Date.now() - t0 };
    }

    if (a === 'read') {
      const candidates = step.candidates || (step.selector ? [step.selector] : []);
      if (candidates.length === 0) {
        // No selectors — do a full page snapshot
        const snapshot = await execInTab(tabId, PRE_PAGE_SNAPSHOT, [], frameId);
        if (step.store_as) buffer[step.store_as] = snapshot;
        return { stepId: step.stepId, action: a, status: 'ok', text: JSON.stringify(snapshot), snapshot, durationMs: Date.now() - t0 };
      }
      const r = await execInTab(tabId, PRE_GUARDED_READ, [candidates], frameId);
      if (step.store_as) buffer[step.store_as] = r?.text || null;
      return { stepId: step.stepId, action: a, status: 'ok', text: r?.text || null, selector: r?.selector, durationMs: Date.now() - t0 };
    }

    if (a === 'assess_state') {
      const sg = step.stateGraph || run.payload?.stateGraph || { nodes: {} };
      const r = await execInTab(tabId, PRE_ASSESS_STATE, assessArgs(sg));
      // The page is in the expected state when that node's own signals hold
      // (`expect.state`, or any node of `expect.state_any`). Until 2026-09-16
      // this compared the expected name with the first node that held, so
      // the answer depended on node order: on /access/grid an `access-grid`
      // node came first and an `authenticated` guard failed on a signed-in
      // page. `state_any` was not read at all, so such a step always matched.
      const expected: string[] = step.expect?.state ? [step.expect.state] : Array.isArray(step.expect?.state_any) ? step.expect.state_any : [];
      const matched = expected.length === 0 || expected.some((n: string) => r?.holds?.[n] === true);
      const states: string[] = Array.isArray(r?.states) ? r.states : [];
      const surpriseEvidence = matched ? undefined : [
        createSurpriseEvidence('state_mismatch', {
          stepId: step.stepId,
          expected: expected.join(' | '),
          observed: r?.state || 'unknown',
          details: 'assess_state did not match expected state',
        }),
      ];
      return { stepId: step.stepId, action: a, status: 'ok', state: r?.state, states, matched, surpriseEvidence, durationMs: Date.now() - t0 };
    }

    if (a === 'js') {
      // Execute pre-bundled function directly — avoids CSP unsafe-eval
      // The code is passed as a template; we use PRE_FIND_ROW_AND_CLICK for row ops
      // and PRE_FIND_AND_CLICK_TEXT for text clicks.
      // For arbitrary js steps, detect the pattern and dispatch to the right fn.
      const code = interpolate(step.code || '', { ...params, ...buffer });
      let r: any;
      if (code.includes('querySelector') || code.includes('querySelectorAll')) {
        // Run as a self-contained IIFE via pre-bundled wrapper
        // Pass code as string but execute in ISOLATED world via content script message
        // For now: use PRE_FIND_ROW_AND_CLICK if it looks like a row-find operation
        const identifier = params[Object.keys(params)[0]] || '';
        if (code.includes('find(r =>') || code.includes('find(row')) {
          r = await execInTab(tabId, PRE_FIND_ROW_AND_CLICK, [identifier]);
        } else {
          // Generic DOM query — wrap in a safe pre-bundled executor
          r = await execInTab(tabId, PRE_RUN_DOMQUERY, [code, { ...params, ...buffer }]);
        }
      } else {
        r = await execInTab(tabId, PRE_RUN_DOMQUERY, [code, { ...params, ...buffer }]);
      }
      if (r?.__error) throw new Error(r.__error);
      if (step.store_as) buffer[step.store_as] = r;
      return { stepId: step.stepId, action: a, status: 'ok', result: r, durationMs: Date.now() - t0 };
    }

    if (a === 'delay') {
      const ms = step.ms || step.timeout || 1000;
      await new Promise(r => setTimeout(r, ms));
      return { stepId: step.stepId, action: a, status: 'ok', delayMs: ms, durationMs: Date.now() - t0 };
    }

    if (a === 'perceive') {
      const r = await execInTab(tabId, PRE_PAGE_RECON, []);
      if (step.store_as) buffer[step.store_as] = r;
      return { stepId: step.stepId, action: a, status: 'ok', result: r, durationMs: Date.now() - t0 };
    }

    if (a === 'find_row') {
      const identifier = interpolate(step.identifier || step.value || '', { ...params, ...buffer });
      const r = await execInTab(tabId, PRE_FIND_ROW_AND_CLICK, [identifier]);
      if (!r?.found) throw new Error('Row not found: ' + identifier);
      return { stepId: step.stepId, action: a, status: 'ok', result: r, durationMs: Date.now() - t0 };
    }

    if (a === 'click_text') {
      const text = interpolate(step.text || '', { ...params, ...buffer });
      const exact = step.exact === true;
      if (step.trusted) {
        const r = await trustedCoordClick(tabId, { text, exact, frameId, framePattern: step.frame ? interpolate(step.frame, { ...params, ...buffer }) : null, timeoutMs: step.timeout || 5000 });
        if (!r.ok) throw new Error(r.error || ('Text not found: ' + text));
        return { stepId: step.stepId, action: a, status: 'ok', result: r, durationMs: Date.now() - t0 };
      }
      const r = await execInTab(tabId, PRE_FIND_AND_CLICK_TEXT, [text, 1500, exact], frameId);
      if (!r?.found) throw new Error('Text not found: ' + text);
      return { stepId: step.stepId, action: a, status: 'ok', result: r, durationMs: Date.now() - t0 };
    }

    if (a === 'select_entity') {
      const selector = step.selector || '';
      const search = interpolate(step.search || '', { ...params, ...buffer });
      const selectText = interpolate(step.select_text || '', { ...params, ...buffer });
      const dropdownSelector = step.dropdown_selector || '.dropdown-container';
      const delayMs = step.delay_ms || 2000;

      if (!selector) throw new Error('select_entity requires selector parameter');
      if (!search) throw new Error('select_entity requires search parameter');
      if (!selectText) throw new Error('select_entity requires select_text parameter');

      const r = await execInTab(tabId, PRE_SELECT_ENTITY, [selector, search, selectText, dropdownSelector, delayMs]);
      if (!r?.found) throw new Error(r?.error || 'Failed to select entity');
      return { stepId: step.stepId, action: a, status: 'ok', result: r, durationMs: Date.now() - t0 };
    }

    if (a === 'click_preset') {
      const tgt = step.target ? abstractTargets?.[step.target] : null;
      let resolvedSelector = step.selector || null;
      let buttonText: string | null = null;
      if (tgt) {
        const res = await execInTab(tabId, PRE_RESOLVE_TARGET, [tgt]);
        if (res?.found) {
          resolvedSelector = res.selector;
          buttonText = res.buttonText || null;
        } else {
          // Fall back to name_contains text matching
          const nameContains = tgt?.match?.name_contains;
          buttonText = Array.isArray(nameContains) ? nameContains[0] : (nameContains || null);
        }
      }
      const preset = interpolate(step.preset || step.defaultPreset || 'Immediately', { ...params, ...buffer }) || step.defaultPreset || 'Immediately';
      const r = await execInTab(tabId, PRE_CLICK_PRESET, [resolvedSelector, buttonText, preset]);
      if (!r?.ok) throw new Error(r?.error || 'click_preset failed');
      return { stepId: step.stepId, action: a, status: 'ok', selector: resolvedSelector, target: step.target, preset, clickDiag: r, durationMs: Date.now() - t0 };
    }

    if (a === 'notify') {
      // Case 1: chain-end notification — send to relay, relay runs osascript on host
      const message = interpolate(step.message || 'Step complete', { ...params, ...buffer });
      const title = interpolate(step.title || 'Yeshie', { ...params, ...buffer });
      // socket is captured from outer scope via closure
      socket.emit('notify', { message, title });
      return { stepId: step.stepId, action: a, status: 'ok', message, durationMs: Date.now() - t0 };
    }

    if (a === 'anchor_comment') {
      const values = { ...params, ...buffer };
      const rawOccurrence = interpolate(String(step.occurrence ?? ''), values);
      const result = await anchorComment(
        interpolate(step.target_phrase || step.text || '', values),
        rawOccurrence ? (/^\d+$/.test(rawOccurrence) ? Number(rawOccurrence) : NaN) : undefined,
        interpolate(step.comment_text || '', values), {
          cancelled: () => !!abortFlags.get(run.runId) || run.status === 'aborted',
          platform: async () => (await chrome.runtime.getPlatformInfo()).os,
          attach: async () => {
            await ensureInputDebugger(tabId, () => !!abortFlags.get(run.runId) || run.status === 'aborted');
          },
          send: (method, payload) => chrome.debugger.sendCommand({ tabId }, method, payload),
          bodyState: async () => {
            const state = await execInTab(tabId, H().docsCommentDOM, ['bodyState']);
            if (!state || typeof state !== 'object') throw new Error('Cannot inspect body state');
            return state as { clickPoint: { x: number; y: number } | null; focused: boolean };
          },
          modalText: async () => {
            const text = await execInTab(tabId, H().docsCommentDOM, ['blockingModalText']);
            if (text === null || typeof text === 'string') return text;
            throw new Error('Cannot inspect blocking modal');
          },
          findState: async () => {
            const state = await execInTab(tabId, H().docsCommentDOM, ['findBoxState']);
            if (!state || typeof state !== 'object') throw new Error('Cannot inspect find box');
            return state as { visible: boolean; focused: boolean; current: number; total: number };
          },
          composerState: async composerToken => {
            const state = await execInTab(tabId, H().docsCommentDOM, ['composerState', '', composerToken]);
            if (!state || typeof state !== 'object') throw new Error('Cannot inspect composer');
            return state as { visible: boolean; focused: boolean; text: string };
          },
          composerCommentButtonPoint: async composerToken => {
            const point = await execInTab(tabId, H().docsCommentDOM, ['composerCommentButtonPoint', '', composerToken]);
            if (point === null || typeof point === 'object') return point as { x: number; y: number } | null;
            throw new Error('Cannot inspect comment button');
          },
          composerCancelButtonPoint: async composerToken => {
            const point = await execInTab(tabId, H().docsCommentDOM, ['composerCancelButtonPoint', '', composerToken]);
            if (point === null || typeof point === 'object') return point as { x: number; y: number } | null;
            throw new Error('Cannot inspect cancel button');
          },
          cardExactTextCount: async text => {
            const count = await execInTab(tabId, H().docsCommentDOM, ['cardExactTextCount', text]);
            if (!Number.isSafeInteger(count) || count < 0) throw new Error('Cannot inspect comment card');
            return count;
          },
        });
      return { stepId: step.stepId, action: a, status: 'ok', result, durationMs: Date.now() - t0 };
    }

    if (a === 'drag_select') {
      await dragSelection(step.start, step.end, {
        attach: async () => {
          await ensureInputDebugger(tabId, () => !!abortFlags.get(run.runId) || run.status === 'aborted');
        },
        platform: async () => (await chrome.runtime.getPlatformInfo()).os,
        send: (method, event) => chrome.debugger.sendCommand({ tabId }, method, event),
        cancelled: () => !!abortFlags.get(run.runId) || run.status === 'aborted',
      });
      return { stepId: step.stepId, action: a, status: 'ok', durationMs: Date.now() - t0 };
    }

    if (a === 'key') {
      const spec = step.key || step.value || '';
      const specs: string[] = Array.isArray(step.keys) ? step.keys
        : (spec.includes(' ') ? spec.split(/\s+/).filter(Boolean) : [spec]);
      if (!specs.length || !specs[0]) throw new Error('key action requires key or value');
      const repeat = keyRepeatCount(
        step.repeat === undefined ? 1 : interpolate(String(step.repeat), { ...params, ...buffer }),
        step.repeatText === undefined ? undefined : interpolate(step.repeatText, { ...params, ...buffer }),
      );
      await repeatedKeys(specs, repeat, {
        attach: async () => {
          await ensureInputDebugger(tabId, () => !!abortFlags.get(run.runId) || run.status === 'aborted');
        },
        platform: async () => (await chrome.runtime.getPlatformInfo()).os,
        send: (method, event) => chrome.debugger.sendCommand({ tabId }, method, event),
        cancelled: () => !!abortFlags.get(run.runId) || run.status === 'aborted',
      });
      return { stepId: step.stepId, action: a, status: 'ok', value: spec, keys: specs, durationMs: Date.now() - t0 };
    }

    if (a === 'wait') {
      const ms = step.ms || 0;
      if (step.selector) {
        const sel = interpolate(step.selector, { ...params, ...buffer });
        const tout = (step.timeout as number) || ms || 5000;
        const start = Date.now();
        while (Date.now() - start < tout) {
          const found = await execInTab(tabId, (s: string) => !!document.querySelector(s), [sel]);
          if (found) return { stepId: step.stepId, action: a, status: 'ok', selector: sel, durationMs: Date.now() - t0 };
          await new Promise(r => setTimeout(r, 200));
        }
        throw new Error('wait timeout: ' + sel);
      }
      if (ms > 0) await new Promise(r => setTimeout(r, ms));
      return { stepId: step.stepId, action: a, status: 'ok', delayMs: ms, durationMs: Date.now() - t0 };
    }

    if (a === 'extract_text') {
      const sel = interpolate(step.selector || '', { ...params, ...buffer });
      if (!sel) throw new Error('extract_text requires selector');
      const text = await execInTab(tabId, (s: string) => {
        const el = document.querySelector(s);
        if (!el) return null;
        const tag = el.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea') return (el as HTMLInputElement).value?.trim() || null;
        return el.textContent?.trim() || null;
      }, [sel]);
      if (step.store_as) buffer[step.store_as] = text;
      return { stepId: step.stepId, action: a, status: 'ok', text, selector: sel, storedAs: step.store_as, durationMs: Date.now() - t0 };
    }

    if (a === 'select') {
      // Choose an option in a native <select>. src/select-option.ts decides
      // which option `value` means; PRE_SET_SELECT_INDEX sets it.
      const wanted = interpolate(String(step.value ?? ''), { ...params, ...buffer });
      const tgt = step.target ? abstractTargets?.[step.target] : null;
      let resolvedSelector = step.selector ? interpolate(step.selector, { ...params, ...buffer }) : null;
      let resolvedVia = 'direct';
      if (tgt) {
        const res = await execInTab(tabId, PRE_RESOLVE_TARGET, [tgt], frameId);
        if (!res?.found) throw new Error('Cannot resolve: ' + step.target);
        resolvedSelector = res.selector;
        resolvedVia = res.resolvedVia;
      }
      if (!resolvedSelector) throw new Error('No selector for: ' + (step.target || step.selector));
      const snap = await execInTab(tabId, PRE_SELECT_SNAPSHOT, [resolvedSelector], frameId);
      if (!snap?.found) throw new Error('Not found: ' + resolvedSelector);
      if (!snap.options) throw new Error(`select: ${resolvedSelector} is a <${snap.tag}>, not a <select>`);
      const index = pickOptionIndex(snap.options, wanted);
      if (index < 0) throw new Error(`select: no option "${wanted}" in ${resolvedSelector} (options: ${describeOptions(snap.options)})`);
      const chosen = snap.options[index];
      const set = await execInTab(tabId, PRE_SET_SELECT_INDEX, [resolvedSelector, index, chosen.value], frameId);
      if (!set?.ok) throw new Error('select: ' + (set?.error || 'could not set the value'));
      // Frameworks may replace the <select> on change (GoDaddy re-renders the
      // whole row), so confirm on whatever element the selector finds now.
      const confirmBy = Date.now() + (step.timeout || 2000);
      let now: string | null = null;
      for (;;) {
        now = (await execInTab(tabId, PRE_SELECT_SNAPSHOT, [resolvedSelector], frameId))?.value ?? null;
        if (now === chosen.value || Date.now() > confirmBy) break;
        await new Promise(r => setTimeout(r, 100));
      }
      if (now !== chosen.value) throw new Error(`select: ${resolvedSelector} reads "${now ?? ''}" after choosing "${chosen.value}"`);
      return { stepId: step.stepId, action: a, status: 'ok', value: chosen.value, text: chosen.text, selector: resolvedSelector, resolvedVia, target: step.target, durationMs: Date.now() - t0 };
    }

    if (a === 'paste_html') {
      // Paste rich text into an editor (PRE_PASTE_HTML). `html` (or `value`)
      // takes {{param}} interpolation. `text` is the text/plain flavor; it
      // defaults to the html with its tags stripped. `replace` defaults to
      // true, so a re-run replaces the body instead of adding a second copy.
      // The step fails unless the page handled the paste, because an element
      // with no editor behind it ignores a synthetic paste and keeps nothing.
      const I = (s: string) => interpolate(s, { ...params, ...buffer });
      const html = I(String(step.html ?? step.value ?? ''));
      if (!html) throw new Error('paste_html step needs html');
      const text = step.text !== undefined
        ? I(String(step.text))
        : html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const tgt = step.target ? abstractTargets?.[step.target] : null;
      let resolvedSelector = step.selector ? I(step.selector) : null;
      let resolvedVia = 'direct';
      if (tgt) {
        const res = await execInTab(tabId, PRE_RESOLVE_TARGET, [tgt], frameId);
        if (!res?.found) throw new Error('Cannot resolve: ' + step.target);
        resolvedSelector = res.selector;
        resolvedVia = res.resolvedVia;
      }
      if (!resolvedSelector) throw new Error('No selector for: ' + (step.target || step.selector));
      const r = await execInTab(tabId, PRE_PASTE_HTML, [resolvedSelector, html, text, step.replace !== false], frameId);
      if (!r?.ok) throw new Error(r?.error || 'paste_html failed');
      if (!r.handled && step.requireHandled !== false) {
        throw new Error(`paste_html: ${resolvedSelector} did not handle the paste (no rich-text editor listening), so nothing was inserted`);
      }
      return { stepId: step.stepId, action: a, status: 'ok', selector: resolvedSelector, resolvedVia, target: step.target, handled: r.handled, selectedBy: r.selectedBy, textLength: r.textLength, durationMs: Date.now() - t0 };
    }

    if (a === 'respond') {
      // Build a query recipe's answer from the buffer (src/respond-step.ts)
      // and store it as buffer.response, which the ChainResult carries back.
      // A field the buffer cannot fill fails the step, so a query never
      // answers with a silent null.
      const out = buildResponse(step, buffer, (s: string) => interpolate(s, { ...params, ...buffer }));
      if (!out.ok) throw new Error(out.error);
      buffer.response = out.response;
      return { stepId: step.stepId, action: a, status: 'ok', response: out.response, durationMs: Date.now() - t0 };
    }

    if (a === 'clear') {
      // Empty a text field (PRE_CLEAR_FIELD). The GitHub recipes clear a
      // field right before they type into it. `type` replaces the whole
      // value anyway, so there the step only makes the intent explicit.
      const tgt = step.target ? abstractTargets?.[step.target] : null;
      let resolvedSelector = step.selector ? interpolate(step.selector, { ...params, ...buffer }) : null;
      let resolvedVia = 'direct';
      if (tgt) {
        const res = await execInTab(tabId, PRE_RESOLVE_TARGET, [tgt], frameId);
        if (!res?.found) throw new Error('Cannot resolve: ' + step.target);
        resolvedSelector = res.selector;
        resolvedVia = res.resolvedVia;
      }
      if (!resolvedSelector) throw new Error('No selector for: ' + (step.target || step.selector));
      const r = await execInTab(tabId, PRE_CLEAR_FIELD, [resolvedSelector], frameId);
      if (!r?.found) throw new Error('Not found: ' + resolvedSelector);
      if (!r.ok) throw new Error(`clear: ${resolvedSelector} is a <${r.tag}>; clear empties a text <input> or a <textarea>`);
      if (r.value !== '') throw new Error(`clear: ${resolvedSelector} still reads "${r.value}"`);
      return { stepId: step.stepId, action: a, status: 'ok', selector: resolvedSelector, resolvedVia, target: step.target, previousLength: r.previousLength, durationMs: Date.now() - t0 };
    }

    if (a === 'scroll') {
      // With `target` or `selector`, scroll that element into view. With
      // neither, scroll the page `amount` px (default 600) in `direction`
      // (default down; up, left and right also work). PRE_SCROLL does it.
      let resolvedSelector: string | null = null;
      if (step.target || step.selector) {
        const tgt = step.target ? abstractTargets?.[step.target] : null;
        resolvedSelector = step.selector ? interpolate(step.selector, { ...params, ...buffer }) : null;
        if (tgt) {
          const res = await execInTab(tabId, PRE_RESOLVE_TARGET, [tgt], frameId);
          if (!res?.found) throw new Error('Cannot resolve: ' + step.target);
          resolvedSelector = res.selector;
        }
        if (!resolvedSelector) throw new Error('No selector for: ' + (step.target || step.selector));
      }
      const direction = String(step.direction || 'down');
      if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error(`scroll: direction "${direction}" is not up, down, left or right`);
      const amount = Number(step.amount ?? 600);
      if (!Number.isFinite(amount)) throw new Error(`scroll: amount "${step.amount}" is not a number`);
      const r = await execInTab(tabId, PRE_SCROLL, [resolvedSelector, direction, amount], frameId);
      if (!r?.found) throw new Error('Not found: ' + resolvedSelector);
      return { stepId: step.stepId, action: a, status: 'ok', selector: resolvedSelector, direction: resolvedSelector ? null : direction, amount: resolvedSelector ? null : amount, scrollX: r.scrollX, scrollY: r.scrollY, durationMs: Date.now() - t0 };
    }

    // No handler for this action here. The chain loop halts on 'unsupported'
    // unless the step is optional (haltsChain), so a step that did nothing
    // cannot pass as done. tests/unit/background-actions.test.ts fails when
    // a recipe uses an action that has no handler in this file.
    return { stepId: step.stepId, action: a, status: 'unsupported', error: `Unsupported action [${step.stepId}]: "${a}" has no handler in the extension runtime`, durationMs: Date.now() - t0 };

  } catch (err: any) {
    const message = err?.message || String(err);
    const postedStatus = typeof err?.postedStatus === 'string' ? err.postedStatus : undefined;
    let surpriseEvidence: any[] | undefined;
    if (message.includes('Cannot resolve') || message.includes('No selector for') || message.includes('Row not found') || message.includes('Text not found') || message.includes('Not found:')) {
      surpriseEvidence = [createSurpriseEvidence('target_not_found', {
        stepId: step.stepId,
        target: step.target || step.selector || step.text || step.identifier,
        details: message,
      })];
    } else if (message.includes('wait_for url timeout')) {
      surpriseEvidence = [createSurpriseEvidence('url_mismatch', {
        stepId: step.stepId,
        expected: interpolate(step.url_pattern || '', { ...params, ...buffer }),
        observed: await execInTab(tabId, () => window.location.href, []),
        details: message,
      })];
    } else if (message.includes('wait_for timeout')) {
      surpriseEvidence = [createSurpriseEvidence('guard_timeout', {
        stepId: step.stepId,
        target: step.selector || step.target,
        details: message,
      })];
    } else {
      surpriseEvidence = [createSurpriseEvidence('unexpected_ui', {
        stepId: step.stepId,
        details: message,
      })];
    }
    return { stepId: step.stepId, action: a, status: 'error', error: message, postedStatus, surpriseEvidence, durationMs: Date.now() - t0 };
  }
}

// Check if a URL indicates the user has been redirected to a login/auth page.
// Covers multiple patterns:
//   - YeshID: /login
//   - Okta: /oauth2/v1/authorize (OAuth2 PKCE redirect)
//   - Generic: /signin, /sign-in, /auth/*, /sso/*
export function isLoginUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const p = u.pathname;
    return (
      p === '/login' || p === '/login/' ||
      p === '/signin' || p === '/signin/' ||
      p === '/sign-in' || p === '/sign-in/' ||
      /^\/oauth2\/.*\/authorize\/?$/.test(p) ||  // Okta OAuth2 authorize
      /^\/oauth2\/v[12]\/authorize\/?$/.test(p) || // Okta /oauth2/v1/authorize
      /^\/auth\//.test(p) ||                       // Generic /auth/* paths
      /^\/sso\//.test(p)                           // Generic /sso/* paths
    );
  } catch { return false; }
}
