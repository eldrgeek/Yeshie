import { docsCommentDOM } from '../docs-comment-dom.js';
import { anchorComment } from '../anchor-comment.js';
import { keyRepeatCount, repeatedKeys, dragSelection } from '../../../../src/cdp-input.js';
import { io } from 'socket.io-client';
import { createResolvedTargetUpdate, createSurpriseEvidence } from '../../../../src/runtime-contract.js';
import { ContentStabilityTracker, expectedWaitState, quietMsOf, stateWaitMatched, waitStateGraph, wantsStable } from '../../../../src/wait-for.js';
import { assertFailureMessage, assertNeedsPage, evaluateAssert } from '../../../../src/assert-step.js';
import { buildResponse } from '../../../../src/respond-step.js';
import { describeOptions, pickOptionIndex } from '../../../../src/select-option.js';
import { attachFiles } from '../../../../src/attach-file.js';
import { pickRowIndex, rowScope } from '../../../../src/row-scope.js';
import { RUNTIME_FEATURES } from '../../../../src/runtime-features.js';
import { loadInstanceIdentity, captureInstanceState, watchInstanceState } from '../instance-state';
import { buildSplitRequest, isSplitTogether } from '../split-view';
import { startToolbarLogo } from '../toolbar-logo';
import { handleJared, handlePicked } from '../jared-bridge';

export default defineBackground(() => {
  console.log('[Yeshie] Background worker started');
  startToolbarLogo();
  const DEFAULT_BASE_URL = 'https://app.yeshid.com';
  // The store flavor (wxt --mode store, see wxt.config.ts) talks only to the
  // relay on this computer and ignores .env; the personal flavor may point
  // somewhere else and polls the build watcher for hot reload.
  const STORE_BUILD = import.meta.env.MODE === 'store';
  const RELAY_URL = STORE_BUILD ? 'http://localhost:3333' : (import.meta.env.WXT_RELAY_URL || 'http://localhost:3333');
  const CHAT_URL = `${RELAY_URL}/chat`;
  const CHAT_FEEDBACK_URL = `${RELAY_URL}/chat/feedback`;
  const CHAT_STATUS_URL = `${RELAY_URL}/chat/status`;

  // ── Relay socket connection ──────────────────────────────────────────────────
  // Delay initial connection slightly — after a hot-reload, the relay needs
  // a moment to clean up the previous socket before accepting a new one.
  // Without this, the first connect attempt fails with a WebSocket error
  // (Chrome logs it even though Socket.IO auto-retries and succeeds).
  let socket: ReturnType<typeof io>;
  setTimeout(async () => {
    const buildVersion = chrome.runtime.getManifest().version;
    // Identify this instance (stable per Chrome profile) so the relay can keep
    // every profile connected at once and route each job to the right account.
    // docs/design/multi-connection-relay.md
    const identity = await loadInstanceIdentity().catch((err) => {
      console.warn('[Yeshie] instance identity unavailable', err?.message || err);
      return null;
    });
    socket = io(RELAY_URL, {
      auth: { role: 'extension', buildVersion, instanceId: identity?.instanceId, profile: identity?.profile },
      transports: ['websocket'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 400,
      reconnectionDelayMax: 8000,
      randomizationFactor: 0.5,
      timeout: 10000,
      forceNew: true,
    });

    // Report this profile's windows and tabs on connect and on every change.
    const reportState = watchInstanceState(async () => {
      if (!socket?.connected) return;
      try { socket.emit('instance_state', await captureInstanceState()); } catch { /* ignore */ }
    });

    socket.on('connect', () => {
      console.log('[Yeshie] Connected to relay', socket.id, 'build', buildVersion,
        'instance', identity?.instanceId, identity?.profile?.email || '(no email)');
      reportState();
    });

    socket.on('disconnect', (reason: string) => {
      console.log('[Yeshie] Disconnected from relay', reason);
      // Do not reconnect on server-initiated disconnect: the relay only kicks a
      // socket when the same instance (same profile) has reconnected on a newer
      // socket ('superseded'). Other profiles never displace this one.
    });

    // When the relay did not name a tab, this instance picks one inside its own
    // profile and must hold the relay's lease on it before running. An older
    // relay does not answer lease_tab; then the run proceeds unleased.
    async function requestTabLease(commandId: string, tabId: number): Promise<{ ok: boolean; error?: string }> {
      try { return await socket.timeout(3000).emitWithAck('lease_tab', { commandId, tabId }); }
      catch { return { ok: true }; }
    }

    socket.on('connect_error', (err: Error) => {
      console.warn('[Yeshie] relay connect_error', err?.message || err);
    });

    socket.io.on('reconnect_attempt', (n: number) => {
      console.log('[Yeshie] relay reconnect attempt', n);
    });

    socket.io.on('reconnect', () => {
      console.log('[Yeshie] relay reconnected', socket.id);
    });

    // Relay sends skill_run commands
    socket.on('skill_run', async ({ commandId, payload, params, tabId }: any) => {
      console.log('[Yeshie] skill_run from relay', commandId, tabId ? `tab ${tabId}` : '(tab not named)');
      const runId = crypto.randomUUID();
      await rememberRunId(runId);
      try {
        let runTabId = tabId;
        if (!runTabId) {
          runTabId = await autoDiscoverRunTab(params || {});
          const lease = await requestTabLease(commandId, runTabId);
          if (!lease.ok) {
            socket.emit('chain_error', { commandId, error: lease.error || `Tab ${runTabId} is leased by another job` });
            return;
          }
        }
        await startRun(runId, payload, params || {}, runTabId);
        const run = runs.get(runId);
        const result = run?.result;
        // Always send full result (includes stepResults for diagnostics)
        socket.emit('chain_result', { commandId, result: result || { success: false, error: 'no result' } });
      } catch (err: any) {
        socket.emit('chain_error', { commandId, error: err.message });
      }
    });

    // Relay asks for all open tabs
    socket.on('list_tabs', (ack: (result: any) => void) => {
      chrome.tabs.query({}, (tabs) => {
        ack(tabs.map(t => ({ tabId: t.id, url: t.url, title: t.title })));
      });
    });

    // Relay asks to open a new tab
    socket.on('open_tab', async ({ url }: { url: string }, ack: (result: any) => void) => {
      try {
        const result = await openTabAndWait(url);
        let title = '';
        try { const tab = await chrome.tabs.get(result.tabId); title = tab.title || ''; } catch { /* ignore */ }
        ack({ ok: true, tabId: result.tabId, url: result.url, title });
      } catch (err: any) {
        ack({ ok: false, error: err.message });
      }
    });

    // Relay asks to refresh a tab
    socket.on('refresh_tab', ({ tabId }: { tabId: number }, ack: (result: any) => void) => {
      chrome.tabs.reload(tabId, {}, () => {
        if (chrome.runtime.lastError) { ack({ ok: false, error: chrome.runtime.lastError.message }); return; }
        ack({ ok: true, tabId });
      });
    });

    // Relay asks to navigate a tab to a URL
    socket.on('navigate_tab', async ({ tabId, url }: { tabId: number; url: string }, ack: (result: any) => void) => {
      try {
        await navigateAndWait(tabId, url);
        ack({ ok: true, tabId, url });
      } catch (err: any) {
        ack({ ok: false, error: err.message });
      }
    });

    // Relay asks to close a tab
    socket.on('close_tab', ({ tabId }: { tabId: number }, ack: (result: any) => void) => {
      chrome.tabs.remove(tabId, () => {
        if (chrome.runtime.lastError) { ack({ ok: false, error: chrome.runtime.lastError.message }); return; }
        ack({ ok: true, tabId });
      });
    });

    // Relay asks to activate (focus) a tab
    socket.on('activate_tab', async ({ tabId }: { tabId: number }, ack: (result: any) => void) => {
      try {
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
        ack({ ok: true, tabId });
      } catch (err: any) {
        ack({ ok: false, error: err.message });
      }
    });

    // Relay asks to toggle Do-It-Once recording (programmatic, headless-friendly)
    socket.on('record_toggle', async (ack: (result: any) => void) => {
      await toggleRecording();
      ack({ active: recordingState.active, episodeId: recordingState.episodeId });
    });

    // Pulse asks Yeshie to place the human at an exact approval control.
    // Reuse the same handler as side-panel teach mode; this only highlights
    // and observes the target. It never clicks the control.
    // A guide (url and/or guide set) is the same overlay plus an identity: the
    // extension opens the page, reports teach_done when the human finishes,
    // skips or closes it, and closes the tab when asked.
    socket.on('teach_start', async ({ steps, tabId, url, guide }: any, ack: (result: any) => void) => {
      try {
        ack(await handleTeachMessage({ type: 'teach_start', steps, targetTabId: tabId, url, guide }));
      } catch (err: any) {
        ack({ ok: false, error: err.message });
      }
    });

    socket.on('teach_reply', async (payload: any) => {
      const guideId = payload?.guideId;
      if (!guideId) return;
      for (const [tabId, session] of teachSessions) {
        if (session.guide?.guideId !== guideId) continue;
        try {
          await chrome.tabs.sendMessage(tabId, { type: 'teach_reply', ...payload });
        } catch { /* tab gone or overlay not ready */ }
        break;
      }
    });

    // Relay injects a chat message into a specific tab's side-panel conversation.
    // The message appears as if the user typed it, then flows through the normal
    // chat path so the listener receives it just like any user-initiated message.
    socket.on('inject_chat', async ({ tabId, message }: any) => {
      console.log('[Yeshie] inject_chat for tab', tabId, message);

      // Step 1: ask the side panel for the current history of this tab
      let history: any[] = [];
      try {
        const histResp: any = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ type: 'get_tab_history', tabId }, (r) => resolve(r));
        });
        if (Array.isArray(histResp?.history)) history = histResp.history;
      } catch { /* proceed with empty history */ }

      // Step 2: tell the side panel to display the user message immediately
      try { chrome.runtime.sendMessage({ type: 'show_user_message', tabId, message }); } catch { /* ignore */ }

      // Step 3: resolve tab URL for context
      let currentUrl = '';
      try {
        const tab = await chrome.tabs.get(tabId);
        currentUrl = tab.url || '';
      } catch { /* ignore */ }

      // Step 4: forward to relay /chat (same path as user-initiated messages)
      try {
        const resp = await fetch(CHAT_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message, currentUrl, tabId, history })
        });
        const data = await resp.json();
        const chatId = data?.chatId || data?.id || null;
        // Step 5: push the response back to the side panel for that tab
        try { chrome.runtime.sendMessage({ type: 'show_response', tabId, response: data, chatId }); } catch { /* ignore */ }
      } catch (e: any) {
        try { chrome.runtime.sendMessage({ type: 'show_response', tabId, response: { type: 'error', text: e.message }, chatId: null }); } catch { /* ignore */ }
      }
    });
  }, 800);

  // ── Tab activation: broadcast to side panel so conversations switch ──────────
  chrome.tabs.onActivated.addListener(async ({ tabId }) => {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.url && !tab.url.startsWith('chrome://') && !tab.url.startsWith('chrome-extension://')) {
        chrome.runtime.sendMessage({ type: 'tab_activated', tabId, url: tab.url }).catch(() => {});
      }
    } catch { /* ignore */ }
  });

  // Window focus changes also change the active tab visible to the side panel
  chrome.windows.onFocusChanged.addListener(async (windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    try {
      const tabs = await chrome.tabs.query({ active: true, windowId });
      const tab = tabs[0];
      if (tab?.id && tab.url && !tab.url.startsWith('chrome://') && !tab.url.startsWith('chrome-extension://')) {
        chrome.runtime.sendMessage({ type: 'tab_activated', tabId: tab.id, url: tab.url }).catch(() => {});
      }
    } catch { /* ignore */ }
  });

  // Clean up conversation memory when a tab is closed
  chrome.tabs.onRemoved.addListener(async (tabId) => {
    chrome.runtime.sendMessage({ type: 'tab_removed', tabId }).catch(() => {});
    const session = await getTeachSession(tabId);
    if (session) finishTeachSession(tabId, session, 'closed');
  });

  // Restore teach session after tab navigation (SPA or full reload)
  // Fire on status==='complete' (hard nav) OR when changeInfo.url is set (SPA pushState nav)
  chrome.tabs.onUpdated.addListener(async (tabId, info) => {
    if (info.status !== 'complete' && !info.url) return;
    const session = await getTeachSession(tabId);
    if (!session) return;

    // First, ping the content script to see if it survived (SPA navigation)
    // If alive, trust its current step — don't override with potentially stale session state
    try {
      const ping = await chrome.tabs.sendMessage(tabId, { type: 'teach_query_step' });
      if (ping?.active) {
        // Content script is alive — update our record from it and skip restoration
        if (ping.stepIndex > session.currentStepIndex) {
          session.currentStepIndex = ping.stepIndex;
        }
        console.log('[Yeshie] SPA nav: content script alive at step', ping.stepIndex, '— skipping restoration');
        return;
      }
    } catch {
      // Content script not responding — full page navigation, fall through to restore
    }

    // Full navigation: content script is dead, restore the session
    console.log('[Yeshie] Tab navigation complete, restoring teach session at step', session.currentStepIndex, 'for tab', tabId);
    const teachMsg = { type: 'teach_start', steps: session.steps, startIndex: session.currentStepIndex };
    // Only the overlay answers {ok:true}. Another content script on the page
    // (the Do-It-Once observer) also receives the message and resolves it with
    // undefined, which must not count as delivered.
    const trySend = async (): Promise<boolean> => {
      try { return (await chrome.tabs.sendMessage(tabId, teachMsg))?.ok === true; } catch { return false; }
    };
    let ok = await trySend();
    if (!ok) {
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['content-overlay.js'], injectImmediately: true });
        // Poll for readiness instead of fixed delay (content script may take >300ms to init)
        for (let i = 0; i < 5 && !ok; i++) {
          await new Promise(r => setTimeout(r, 200));
          ok = await trySend();
        }
        if (!ok) console.warn('[Yeshie] Failed to restore teach session after navigation: content script not responding');
      } catch (e: any) {
        console.warn('[Yeshie] Failed to restore teach session after navigation:', e.message);
      }
    }
  });




  // Run results go to chrome.storage.session under their runId and were never
  // removed, so a day of runs filled the 10 MB quota and every new run failed
  // with "Session storage quota bytes exceeded" (2026-11-04). Keep the last
  // RUN_RESULTS_KEPT run ids in an index and drop older results.
  const RUN_RESULTS_KEPT = 10;
  async function rememberRunId(runId: string) {
    try {
      const got = await chrome.storage.session.get('__yeshieRunIndex');
      const index: string[] = Array.isArray(got.__yeshieRunIndex) ? got.__yeshieRunIndex : [];
      index.push(runId);
      const drop = index.splice(0, Math.max(0, index.length - RUN_RESULTS_KEPT));
      if (drop.length) await chrome.storage.session.remove(drop);
      await chrome.storage.session.set({ __yeshieRunIndex: index, __yeshieLastRunId: runId });
    } catch (err) {
      console.warn('[Yeshie] could not prune run results', err);
    }
  }

  // ── Hot reload: poll watcher server, reload extension when build changes ──────
  // Personal flavor only. The store build updates through the store.
  let _lastBuild = -1;
  async function checkForReload(watcherUrl: string) {
    try {
      const r = await fetch(`${watcherUrl}/`);
      const { build, ready } = await r.json();
      if (_lastBuild === -1) { _lastBuild = build; return; }
      // Only reload when build number changed AND watcher confirms build is complete
      if (build !== _lastBuild && ready) {
        // Defer reload if a chain is actively running — reloading mid-chain kills the run
        if (abortFlags.size > 0) {
          console.log('[Yeshie] New build ready but chain is running — deferring reload');
          return; // Don't update _lastBuild so next poll catches it after chain completes
        }
        _lastBuild = build;
        console.log('[Yeshie] New build detected (ready), reloading extension...');
        chrome.runtime.reload();
      }
    } catch (_) {}
  }
  if (!STORE_BUILD) {
    const watcherUrl = import.meta.env.WXT_WATCHER_URL || 'http://localhost:27182';
    setInterval(() => checkForReload(watcherUrl), 2000);
  }


  // onInstalled: no tab reload (kills sessions). Content scripts inject naturally on next page load.

  // ── Run state ────────────────────────────────────────────────────────────────
  const runs = new Map<string, any>();
  const abortFlags = new Map<string, boolean>();

  // ── Teach session state (survives SPA navigation) ────────────────────────────
  // Guides can wait minutes for the human, longer than an idle MV3 worker
  // lives, so sessions are mirrored to chrome.storage.session and reloaded.
  type TeachGuide = { guideId: string; title?: string | null; closeOnDone?: boolean };
  type StepOutcomeRecord = { index: number; outcome: 'done' | 'skipped' | 'already'; reason?: string };
  type TeachSession = { steps: any[]; currentStepIndex: number; guide?: TeachGuide; stepOutcomes?: StepOutcomeRecord[] };
  const teachSessions = new Map<number, TeachSession>();
  const TEACH_STORE_KEY = 'yeshie_teach_sessions';

  async function persistTeachSessions() {
    try {
      await chrome.storage.session.set({ [TEACH_STORE_KEY]: Object.fromEntries(teachSessions) });
    } catch { /* storage.session unavailable: in-memory only */ }
  }

  async function getTeachSession(tabId: number): Promise<TeachSession | undefined> {
    if (teachSessions.has(tabId)) return teachSessions.get(tabId);
    try {
      const stored = (await chrome.storage.session.get(TEACH_STORE_KEY))?.[TEACH_STORE_KEY] || {};
      for (const [id, session] of Object.entries(stored)) {
        if (!teachSessions.has(Number(id))) teachSessions.set(Number(id), session as TeachSession);
      }
    } catch { /* ignore */ }
    return teachSessions.get(tabId);
  }

  function setTeachSession(tabId: number, session: TeachSession) {
    teachSessions.set(tabId, session);
    persistTeachSessions();
  }

  // End a tab's teach session. For a guide, tell the relay how it ended and,
  // when the human finished it and the caller asked, close the tab.
  function finishTeachSession(tabId: number, session: TeachSession, outcome: 'done' | 'skipped' | 'closed') {
    teachSessions.delete(tabId);
    persistTeachSessions();
    if (!session.guide) return;
    console.log('[Yeshie] guide', session.guide.guideId, outcome, 'in tab', tabId);
    const stepsCompleted = outcome === 'done' ? session.steps.length : Math.min(session.currentStepIndex, session.steps.length);
    try {
      socket?.emit('teach_done', {
        guideId: session.guide.guideId,
        outcome,
        stepsCompleted,
        tabId,
        stepOutcomes: session.stepOutcomes || [],
      });
    } catch { /* relay offline: the guide stays active there */ }
    if (outcome === 'done' && session.guide.closeOnDone) {
      // A short pause lets the human see the page react before it goes away.
      setTimeout(() => { chrome.tabs.remove(tabId).catch(() => {}); }, 1500);
    }
  }

  async function handleTeachMessage(msg: any): Promise<{ ok: boolean; tabId?: number; error?: string }> {
    // Preference order: (0) a page opened for this guide, (1) explicitly
    // requested HTTPS tab, (2) active HTTPS tab, (3) YeshID, (4) any HTTPS tab.
    // Chrome-internal and HTTP pages are intentionally excluded from this
    // human-approval control plane.
    let targetTabId: number | undefined;
    if (msg.type === 'teach_start' && typeof msg.url === 'string') {
      if (!msg.url.startsWith('https://')) {
        return { ok: false, error: 'Guide url must be an https:// page' };
      }
      targetTabId = (await openTabAndWait(msg.url)).tabId;
    } else if (msg.targetTabId !== undefined) {
      try {
        const requested = await chrome.tabs.get(msg.targetTabId);
        if (!requested.url?.startsWith('https://')) {
          return { ok: false, error: `Tab ${msg.targetTabId} is not an HTTPS page` };
        }
        targetTabId = requested.id;
      } catch (err: any) {
        return { ok: false, error: `Could not resolve tab ${msg.targetTabId}: ${err.message}` };
      }
    } else {
      const focused = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const activeHttpsTab = focused.find(tab => tab.url?.startsWith('https://'));
      if (activeHttpsTab?.id) {
        targetTabId = activeHttpsTab.id;
      } else {
        const yeshidTabs = await chrome.tabs.query({ url: 'https://app.yeshid.com/*' });
        if (yeshidTabs[0]?.id) {
          targetTabId = yeshidTabs[0].id;
        } else {
          const allHttpsTabs = await chrome.tabs.query({ url: 'https://*/*' });
          if (allHttpsTabs[0]?.id) targetTabId = allHttpsTabs[0].id;
        }
      }
    }

    if (!targetTabId) {
      return { ok: false, error: 'No suitable HTTPS tab found' };
    }

    const teachMsg: any = { type: msg.type };
    if (msg.type === 'teach_start') teachMsg.steps = msg.steps;
    if (msg.type === 'teach_goto') teachMsg.stepIndex = msg.stepIndex;

    const trySend = async (): Promise<boolean> => {
      try {
        // {ok:true} comes only from the overlay; see the restore path above.
        return (await chrome.tabs.sendMessage(targetTabId!, teachMsg))?.ok === true;
      } catch {
        return false;
      }
    };

    let delivered = await trySend();
    if (!delivered) {
      console.log('[Yeshie] Content overlay not loaded in tab', targetTabId, '— injecting');
      try {
        await chrome.scripting.executeScript({
          target: { tabId: targetTabId },
          files: ['content-overlay.js'],
          // Some pages (ChatGPT) never leave readyState "loading"; without this
          // executeScript waits for document_idle forever and the ack times out.
          injectImmediately: true,
        });
        for (let i = 0; i < 5 && !delivered; i++) {
          await new Promise(resolve => setTimeout(resolve, 200));
          delivered = await trySend();
        }
      } catch (err: any) {
        console.warn('[Yeshie] Failed to inject content overlay:', err.message);
        return { ok: false, error: `Could not inject overlay into tab ${targetTabId}: ${err.message}` };
      }
    }

    if (!delivered) {
      return {
        ok: false,
        error: `Content overlay loaded but message delivery to tab ${targetTabId} still failed`,
      };
    }

    if (msg.type === 'teach_start') {
      const previous = await getTeachSession(targetTabId);
      if (previous?.guide && previous.guide.guideId !== msg.guide?.guideId) {
        finishTeachSession(targetTabId, previous, 'skipped');
      }
      setTeachSession(targetTabId, { steps: msg.steps, currentStepIndex: 0, stepOutcomes: [], ...(msg.guide ? { guide: msg.guide } : {}) });
    } else if (msg.type === 'teach_end') {
      const previous = await getTeachSession(targetTabId);
      if (previous) finishTeachSession(targetTabId, previous, 'skipped');
    }
    return { ok: true, tabId: targetTabId };
  }

  function collectSurpriseEvidence(stepResults: any[] = [], topLevelError?: string) {
    const collected = stepResults.flatMap((r: any) => Array.isArray(r?.surpriseEvidence) ? r.surpriseEvidence : []);
    if (topLevelError && collected.length === 0) {
      collected.push(createSurpriseEvidence('unexpected_ui', { details: topLevelError }));
    }
    return collected;
  }

  function collectObservedSignatures(stepResults: any[] = []) {
    const observed: Record<string, any[]> = {};
    for (const result of stepResults) {
      const stepId = result?.stepId;
      if (!stepId) continue;
      const matches = [result?.failureSignature, result?.responseSignature]
        .filter((sig: any) => sig?.matched)
        .map((sig: any) => ({
          kind: sig.type,
          selector: sig.selector,
          text: sig.text,
          attribute: sig.attribute,
          value: sig.value,
          url: sig.url,
          outcome: result?.outcome,
        }));
      if (matches.length > 0) observed[stepId] = matches;
    }
    return observed;
  }

  function normalizeResolvedTargets(resolvedTargets: any[] = []) {
    const normalized: Record<string, any> = {};
    for (const target of resolvedTargets) {
      if (!target?.abstractName) continue;
      normalized[target.abstractName] = createResolvedTargetUpdate(
        target.selector ?? null,
        target.confidence ?? 0,
        target.resolvedVia ?? 'escalate',
        target.resolvedAt || target.resolvedOn || new Date().toISOString()
      );
    }
    return normalized;
  }

  function buildChainResult(run: any, startedAt: number, success: boolean, error?: string) {
    const surpriseEvidence = collectSurpriseEvidence(run.stepResults, error);
    const resolvedTargets = normalizeResolvedTargets(run.resolvedTargets);
    const modelUpdates = {
      resolvedTargets,
      newTargetsDiscovered: [],
      statesObserved: run.stepResults
        .map((r: any) => r?.state)
        .filter(Boolean),
      signaturesObserved: collectObservedSignatures(run.stepResults),
      surpriseEvidence,
    };
    return {
      event: 'chain_complete',
      goalReached: success,
      success,
      error,
      payloadName: run.payload?._meta?.task || run.payload?.runId || 'unknown',
      site: run.payload?.site || run.params?.base_url || 'unknown',
      stepsExecuted: run.stepResults.length,
      stepResults: run.stepResults,
      buffer: run.buffer,
      durationMs: Date.now() - startedAt,
      resolvedTargets: run.resolvedTargets,
      modelUpdates,
      surpriseEvidence,
    };
  }

  // Keep-alive: prevent service worker suspension ALWAYS (relay needs persistent connection)
  // MV3 workers sleep after ~30s idle. Chrome runs a packed (store) extension's
  // alarms at most every 30s, so 0.5 min is the shortest period that holds in
  // both flavors; the open relay WebSocket also keeps the worker awake.
  chrome.alarms.create('yeshie-keepalive', { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'yeshie-keepalive') {
      // Accessing any chrome API keeps the service worker awake
      chrome.storage.session.get('__yeshiePing');
    }
  });

  // Register side panel behavior
  chrome.sidePanel.setOptions({ enabled: true });
  chrome.sidePanel.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

  function startKeepalive() { /* no-op: always-on keepalive handles this */ }
  function stopKeepalive() { /* no-op: keep alive even when idle for relay connection */ }

  // ── Do-It-Once recording state ───────────────────────────────────────────────
  const BRIDGE_URL = import.meta.env.WXT_DIO_BRIDGE_URL || 'http://127.0.0.1:27184';

  const recordingState = {
    active: false,
    episodeId: null as string | null,
  };

  async function forwardToBridge(envelope: object) {
    const line = JSON.stringify(envelope) + '\n';
    try {
      await fetch(`${BRIDGE_URL}/yeshie`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-ndjson' },
        body: line,
      });
    } catch (_) {
      // Bridge not running — fail silently (fail-closed means recording proceeds locally)
    }
    // The relay keeps the trace so scripts/learn-task.mjs can turn it into a guide.
    try {
      await fetch(`${RELAY_URL}/trace`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(envelope),
      });
    } catch (_) { /* relay down: the trace has a gap, recording carries on */ }
  }

  async function broadcastRecordState(active: boolean, episodeId: string | null) {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    for (const tab of tabs) {
      if (!tab.id) continue;
      try {
        await chrome.tabs.sendMessage(tab.id, active
          ? { type: 'record_start', episodeId }
          : { type: 'record_stop' }
        );
      } catch (_) { /* tab may not have content script */ }
    }
    // Notify side panel
    chrome.runtime.sendMessage({ type: 'recording_state_changed', active, episodeId }).catch(() => {});
  }

  async function toggleRecording() {
    if (recordingState.active) {
      recordingState.active = false;
      await broadcastRecordState(false, null);
      const prevId = recordingState.episodeId;
      recordingState.episodeId = null;
      console.log('[Yeshie] Recording stopped, episode:', prevId);
    } else {
      const id = crypto.randomUUID();
      recordingState.active = true;
      recordingState.episodeId = id;
      await broadcastRecordState(true, id);
      console.log('[Yeshie] Recording started, episode:', id);
    }
    await chrome.storage.session.set({ __yeshieRecording: recordingState });
  }

  // Keyboard shortcut: ⌃⇧R on a Mac, Ctrl+Shift+Y elsewhere (wxt.config.ts)
  chrome.commands.onCommand.addListener((command) => {
    if (command === 'toggle-recording') {
      toggleRecording();
    }
  });

  // ── Helpers ──────────────────────────────────────────────────────────────────
  function interpolate(str: string, params: Record<string, any>): string {
    if (typeof str !== 'string') return str;
    return str.replace(/\{\{(\w+)\}\}/g, (_, k) => params[k] ?? '');
  }

  // What a step result does to the chain. 'error' halts it, and so does
  // 'unsupported' (this runtime has no handler for the step's action), unless
  // the recipe marked the step `optional: true`. An optional failure stays in
  // the result as 'skipped_error' and the chain goes on. Before 2026-09-15
  // only 'error' halted, so an unsupported step was skipped silently: until
  // #66 `select` did nothing and recipes ran on with the dropdown unset.
  function haltsChain(step: any, res: any): boolean {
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
  function assessArgs(graph: any): [any, string[]] {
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
  function routeAssessState(step: any, res: any): { kind: string; name?: string; message?: string } {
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

  // ── Pre-bundled functions ────────────────────────────────────────────────────
  // Self-contained — passed as func to executeScript (MAIN world, no imports)

  function PRE_FIND_BY_LABEL(labelText: string) {
    const lower = labelText.toLowerCase();
    for (const lb of document.querySelectorAll('.v-label')) {
      if (lb.textContent?.trim().toLowerCase().includes(lower)) {
        const inp = lb.closest('.v-input')?.querySelector('input,textarea') as HTMLInputElement | null;
        if (inp) return { id: inp.id, selector: inp.id ? '#' + inp.id : null, found: true };
      }
    }
    for (const div of document.querySelectorAll('.mb-2,.text-body-2')) {
      if (div.textContent?.trim().toLowerCase().includes(lower) && !div.querySelector('input')) {
        let sib = div.nextElementSibling;
        while (sib) {
          const inp = sib.querySelector('input,textarea') as HTMLInputElement | null;
          if (inp) return { id: inp.id, selector: inp.id ? '#' + inp.id : null, found: true };
          sib = sib.nextElementSibling;
        }
        const inp = div.parentElement?.nextElementSibling?.querySelector('input,textarea') as HTMLInputElement | null;
        if (inp) return { id: inp.id, selector: inp.id ? '#' + inp.id : null, found: true };
      }
    }
    const el = document.querySelector(`input[aria-label*="${labelText}" i],input[placeholder*="${labelText}" i]`) as HTMLInputElement | null;
    if (el) return { id: el.id, selector: el.id ? '#' + el.id : null, found: true };
    return { found: false, selector: null };
  }

  function PRE_RESOLVE_TARGET(abstractTarget: any) {
    const CACHE_MS = 30 * 24 * 60 * 60 * 1000;

    // Produce a reload-stable selector — prefers test/a11y attributes over generated IDs
    function stableSelector(el: Element): string | null {
      const tag = el.tagName.toLowerCase();
      // Prefer data-cy (Cypress test attributes) — highest stability, explicit dev intent
      const dataCy = el.getAttribute('data-cy');
      if (dataCy) return `[data-cy="${dataCy}"]`;
      // If the element itself has no data-cy, check if it lives inside a data-cy wrapper
      const cyParent = el.closest('[data-cy]');
      if (cyParent) {
        const parentCy = cyParent.getAttribute('data-cy')!;
        return `[data-cy="${parentCy}"] ${tag}`;
      }
      const testid = el.getAttribute('data-testid');
      if (testid) return `[data-testid="${testid}"]`;
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel) return `[aria-label="${ariaLabel}"]`;
      const placeholder = (el as HTMLInputElement).placeholder;
      if (placeholder) return `${tag}[placeholder="${placeholder}"]`;
      const name = el.getAttribute('name');
      if (name) return `${tag}[name="${name}"]`;
      // Only use ID if it looks stable (not a generated Vuetify/React ID)
      if (el.id && !/^(input-v-|_react_|:r)/.test(el.id)) return '#' + el.id;
      return null;
    }

    function resolveFromAnchors(anchors: any) {
      if (!anchors) return null;

      const selectorCandidates = [
        anchors.dataCy ? `[data-cy="${anchors.dataCy}"]` : null,
        anchors.dataTestId ? `[data-testid="${anchors.dataTestId}"]` : null,
        anchors.ariaLabel ? `[aria-label="${anchors.ariaLabel}"]` : null,
        anchors.placeholder ? `input[placeholder="${anchors.placeholder}"], textarea[placeholder="${anchors.placeholder}"], [placeholder="${anchors.placeholder}"], [data-placeholder="${anchors.placeholder}"]` : null,
        anchors.name ? `input[name="${anchors.name}"], textarea[name="${anchors.name}"], select[name="${anchors.name}"]` : null,
        anchors.id && !/^(input-v-\d+|checkbox-v-\d+|_react_|react-\d+|:r)/.test(anchors.id) ? `#${anchors.id}` : null,
      ];

      for (const selector of selectorCandidates) {
        if (!selector) continue;
        const el = document.querySelector(selector);
        if (el) {
          return {
            selector: stableSelector(el) || selector,
            confidence: 0.89,
            resolvedVia: 'auto_heal',
            found: true,
          };
        }
      }

      if (anchors.labelText) {
        const res = PRE_FIND_BY_LABEL(anchors.labelText);
        if (res?.found) {
          return {
            selector: res.selector,
            confidence: 0.87,
            resolvedVia: 'auto_heal',
            found: true,
          };
        }
      }

      if (anchors.text) {
        const lowered = String(anchors.text).toLowerCase();
        const el = Array.from(document.querySelectorAll('a[href],a,button,[role="button"],[role="menuitem"],[role="option"]'))
          .find((candidate: any) =>
            candidate.textContent?.trim().toLowerCase().includes(lowered) ||
            candidate.getAttribute('aria-label')?.toLowerCase().includes(lowered)
          ) as HTMLElement | undefined;
        if (el) {
          return {
            selector: stableSelector(el) || null,
            confidence: 0.86,
            resolvedVia: 'auto_heal',
            found: true,
            buttonText: el.textContent?.trim() || null,
          };
        }
      }

      return null;
    }

    // Step 0: data-cy / data-testid resolution — explicit test attributes, most stable
    // Try to match match keys against [data-cy] or [data-testid] attributes in the DOM
    {
      const labelKeys0: string[] = abstractTarget.match?.vuetify_label || abstractTarget.semanticKeys || [];
      const nameKeys0: string[] = abstractTarget.match?.name_contains || [];
      const allKeys0 = [...new Set([...labelKeys0, ...nameKeys0])];
      for (const key of allKeys0) {
        // Normalize: "first name" → "first-name", try both forms
        const variants = [key, key.replace(/\s+/g, '-'), key.replace(/\s+/g, '_')];
        for (const v of variants) {
          for (const attr of ['data-cy', 'data-testid']) {
            const wrapper = document.querySelector(`[${attr}="${v}"]`);
            if (wrapper) {
              const inp = wrapper.querySelector('input,textarea,select') as HTMLElement | null;
              if (inp) {
                const innerTag = inp.tagName.toLowerCase();
                return { selector: `[${attr}="${v}"] ${innerTag}`, confidence: 1.0, resolvedVia: attr, found: true };
              }
              // Element itself is the target (button, etc.)
              return { selector: `[${attr}="${v}"]`, confidence: 1.0, resolvedVia: attr, found: true };
            }
          }
        }
      }
    }

    // Step 1: cached selector (verify still valid in DOM)
    if (abstractTarget.cachedSelector && (abstractTarget.cachedConfidence || 0) >= 0.85 && abstractTarget.resolvedOn) {
      const age = Date.now() - new Date(abstractTarget.resolvedOn).getTime();
      if (age < CACHE_MS) {
        const el = document.querySelector(abstractTarget.cachedSelector);
        if (el) return { selector: abstractTarget.cachedSelector, confidence: abstractTarget.cachedConfidence, resolvedVia: 'cached', found: true };
      }
    }

    const healed = resolveFromAnchors(abstractTarget.anchors);
    if (healed) return healed;

    const labelKeys: string[] = abstractTarget.match?.vuetify_label || abstractTarget.semanticKeys || [];
    const nameKeys: string[] = abstractTarget.match?.name_contains || [];
    const allKeys = [...new Set([...labelKeys, ...nameKeys])];

    // Step 2: A11y tree resolution — framework-agnostic, stable across page reloads
    // Resolution order mirrors how browsers compute accessible names (ARIA spec)
    for (const key of allKeys) {
      const k = key.toLowerCase();
      // 2a: aria-label attribute
      const byAria = document.querySelector(`[aria-label*="${key}" i]`) as HTMLElement | null;
      if (byAria) {
        const sel = stableSelector(byAria) || `[aria-label*="${key}" i]`;
        return { selector: sel, confidence: 0.92, resolvedVia: 'a11y_aria_label', found: true };
      }
      // 2b: aria-labelledby → follow reference to label text
      for (const el of Array.from(document.querySelectorAll('[aria-labelledby]'))) {
        const labelId = el.getAttribute('aria-labelledby')!;
        const label = document.getElementById(labelId);
        if (label?.textContent?.toLowerCase().includes(k)) {
          const sel = stableSelector(el) || `[aria-labelledby="${labelId}"]`;
          return { selector: sel, confidence: 0.92, resolvedVia: 'a11y_labelledby', found: true };
        }
      }
      // 2c: <label for="X"> text contains key → resolve to target input
      for (const label of Array.from(document.querySelectorAll('label[for]'))) {
        if (label.textContent?.toLowerCase().includes(k)) {
          const target = document.getElementById((label as HTMLLabelElement).htmlFor);
          if (target) {
            const sel = stableSelector(target) || `#${(label as HTMLLabelElement).htmlFor}`;
            return { selector: sel, confidence: 0.90, resolvedVia: 'a11y_label_for', found: true };
          }
        }
      }
      // 2d: placeholder text
      const byPlaceholder = document.querySelector(`[placeholder*="${key}" i]`) as HTMLElement | null;
      if (byPlaceholder) {
        const sel = stableSelector(byPlaceholder) || `[placeholder*="${key}" i]`;
        return { selector: sel, confidence: 0.88, resolvedVia: 'a11y_placeholder', found: true };
      }
    }

    // Step 3: Vuetify-specific patterns (framework fallback — uses stableSelector now)
    for (const labelText of labelKeys) {
      const l = labelText.toLowerCase();
      for (const lb of document.querySelectorAll('.v-label')) {
        if (lb.textContent?.trim().toLowerCase().includes(l)) {
          const inp = lb.closest('.v-input')?.querySelector('input,textarea') as HTMLInputElement | null;
          if (inp) { const sel = stableSelector(inp); if (sel) return { selector: sel, confidence: 0.85, resolvedVia: 'vuetify_label_match', found: true }; }
        }
      }
      for (const div of document.querySelectorAll('.mb-2,.text-body-2')) {
        if (div.textContent?.trim().toLowerCase().includes(l) && !div.querySelector('input')) {
          let sib = div.nextElementSibling;
          while (sib) {
            const inp = sib.querySelector('input,textarea') as HTMLInputElement | null;
            if (inp) { const sel = stableSelector(inp); if (sel) return { selector: sel, confidence: 0.85, resolvedVia: 'vuetify_label_match', found: true }; }
            sib = sib.nextElementSibling;
          }
        }
      }
    }

    // Step 3b: table-row label pattern (YeshID edit form uses <td> labels next to inputs)
    for (const labelText of allKeys) {
      const l = labelText.toLowerCase();
      for (const row of document.querySelectorAll('tr, [role="row"]')) {
        const cells = row.querySelectorAll('td, th, [role="cell"]');
        for (let ci = 0; ci < cells.length; ci++) {
          if (cells[ci].textContent?.trim().toLowerCase().includes(l) && !cells[ci].querySelector('input')) {
            // Check subsequent cells in this row for an input
            for (let cj = ci + 1; cj < cells.length; cj++) {
              const inp = cells[cj].querySelector('input,textarea') as HTMLInputElement | null;
              if (inp) {
                const sel = stableSelector(inp);
                if (sel) return { selector: sel, confidence: 0.82, resolvedVia: 'table_row_label', found: true };
                // If no stable selector, use the generated ID as last resort
                if (inp.id) return { selector: '#' + inp.id, confidence: 0.70, resolvedVia: 'table_row_label_id', found: true };
              }
            }
          }
        }
      }
    }

    // Step 4: clickable targets by text/aria (buttons, links, menu items)
    for (const nm of nameKeys) {
      const btn = Array.from(document.querySelectorAll('a[href],[role="button"],button,[role="menuitem"]')).find((b: any) =>
        b.textContent?.trim().toLowerCase().includes(nm.toLowerCase()) ||
        b.getAttribute('aria-label')?.toLowerCase().includes(nm.toLowerCase())
      ) as HTMLElement | undefined;
      if (btn) {
        const sel = stableSelector(btn) || null;
        return { selector: sel, confidence: 0.85, resolvedVia: 'text_match', found: true, buttonText: btn.textContent?.trim() };
      }
    }

    // Step 5: explicit fallback CSS selectors (last resort)
    for (const sel of (abstractTarget.fallbackSelectors || [])) {
      const el = document.querySelector(sel);
      if (el) return { selector: sel, confidence: 0.6, resolvedVia: 'css_cascade', found: true };
    }

    return { found: false, selector: null, confidence: 0, resolvedVia: 'escalate' };
  }

  function PRE_GUARDED_CLICK(selector: string | null, buttonText: string | null) {
    let el: Element | null = selector ? document.querySelector(selector) : null;
    if (!el && buttonText) {
      el = Array.from(document.querySelectorAll('button,[role="button"],a,[role="menuitem"]'))
        .find((b: any) => b.textContent?.trim().toLowerCase().includes(buttonText.toLowerCase())) || null;
    }
    if (!el) return { ok: false, error: 'Not found: ' + (selector || buttonText) };
    // Dispatch full pointer/mouse event sequence (Vuetify menus need this, not just .click())
    const rect = (el as HTMLElement).getBoundingClientRect();
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const eventInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, screenX: cx, screenY: cy };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...eventInit, pointerId: 1, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mousedown', eventInit));
    el.dispatchEvent(new PointerEvent('pointerup', { ...eventInit, pointerId: 1, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mouseup', eventInit));
    el.dispatchEvent(new MouseEvent('click', eventInit));
    return { ok: true, tag: el.tagName, text: (el as HTMLElement).textContent?.trim() };
  }

  function PRE_CAPTURE_SIGNATURE_BASELINE(signatures: any[] = []) {
    const expanded: any[] = [];
    function flatten(sig: any) {
      if (!sig) return;
      if (Array.isArray(sig.any_of) && sig.any_of.length > 0) {
        sig.any_of.forEach(flatten);
      } else {
        expanded.push(sig);
      }
    }
    signatures.forEach(flatten);

    const baseline: Record<string, string | null> = {};
    for (const sig of expanded) {
      if ((sig.type === 'attribute_change' || sig.type === 'attr_change') && sig.selector && sig.attribute) {
        const el = document.querySelector(sig.selector);
        baseline[`${sig.selector}::${sig.attribute}`] = el?.getAttribute(sig.attribute) ?? null;
      }
    }
    return baseline;
  }

  function PRE_MATCH_RESPONSE_SIGNATURES(signatures: any[] = [], initialUrl: string, baseline: Record<string, string | null> = {}, stateGraph: any = null) {
    const expanded: any[] = [];
    function flatten(sig: any) {
      if (!sig) return;
      if (Array.isArray(sig.any_of) && sig.any_of.length > 0) {
        sig.any_of.forEach(flatten);
      } else {
        expanded.push(sig);
      }
    }
    signatures.forEach(flatten);

    for (const sig of expanded) {
      if (sig.type === 'url_change' && window.location.href !== initialUrl) {
        return { matched: true, type: sig.type, url: window.location.href };
      }

      if (sig.type === 'url_matches' && sig.pattern && new RegExp(sig.pattern).test(window.location.href)) {
        return { matched: true, type: sig.type, url: window.location.href };
      }

      if (sig.type === 'url_not_matches' && sig.pattern && !new RegExp(sig.pattern).test(window.location.href)) {
        return { matched: true, type: sig.type, url: window.location.href };
      }

      if (sig.type === 'element_absent' && sig.selector && !document.querySelector(sig.selector)) {
        return { matched: true, type: sig.type, selector: sig.selector };
      }

      if (sig.type === 'element_visible' && sig.selector) {
        const el = document.querySelector(sig.selector) as HTMLElement | null;
        if (el) {
          const text = el.textContent?.trim() || '';
          // If textMatch specified, only match when text satisfies the regex
          if (sig.textMatch && !new RegExp(sig.textMatch, 'i').test(text)) {
            // element present but text doesn't match yet — keep polling
          } else {
            return {
              matched: true,
              type: sig.type,
              selector: sig.selector,
              text: text || undefined,
            };
          }
        }
      }

      if (sig.type === 'element_text' && sig.selector) {
        const el = document.querySelector(sig.selector);
        const text = el?.textContent?.trim() || '';
        // Support textPattern (regex) in addition to plain text.includes
        const isMatch = sig.textPattern
          ? new RegExp(sig.textPattern, 'i').test(text)
          : sig.text ? text.includes(sig.text) : false;
        if (isMatch) {
          return { matched: true, type: sig.type, selector: sig.selector, text };
        }
      }

      if (sig.type === 'state_reached' && sig.state && stateGraph?.nodes) {
        const state = PRE_ASSESS_STATE(stateGraph).state;
        if (state === sig.state) {
          return { matched: true, type: sig.type, state };
        }
      }

      if ((sig.type === 'attribute_change' || sig.type === 'attr_change') && sig.selector && sig.attribute) {
        const el = document.querySelector(sig.selector);
        if (!el) continue;
        const value = el.getAttribute(sig.attribute);
        const prev = baseline[`${sig.selector}::${sig.attribute}`] ?? null;
        const matches =
          sig.value !== undefined ? value === String(sig.value)
          : sig.pattern ? new RegExp(sig.pattern).test(value ?? '')
          : value !== prev;
        if (matches) {
          return {
            matched: true,
            type: sig.type,
            selector: sig.selector,
            attribute: sig.attribute,
            value,
          };
        }
      }
    }

    const snackbar = document.querySelector('.v-snackbar__content');
    const alert = document.querySelector('.v-alert');
    return {
      matched: false,
      timeout: true,
      snackbarText: snackbar?.textContent?.trim() || undefined,
      alertText: alert?.textContent?.trim() || undefined,
      urlNow: window.location.href,
    };
  }

  function PRE_GUARDED_READ(candidates: string[]) {
    for (const sel of (candidates || [])) {
      const el = document.querySelector(sel);
      if (!el) continue;
      // Use .value for native inputs/textareas; textContent for contenteditable.
      const tag = el.tagName.toLowerCase();
      let text: string | null;
      if (tag === 'input' || tag === 'textarea') {
        text = (el as HTMLInputElement).value?.trim() || null;
      } else {
        text = el.textContent?.trim() || null;
      }
      return { text, selector: sel, found: true };
    }
    return { text: null, found: false };
  }

  // `select`: read the <select>'s options here; the worker picks one with
  // src/select-option.ts and sets it with PRE_SET_SELECT_INDEX.
  function PRE_SELECT_SNAPSHOT(selector: string) {
    const el = document.querySelector(selector) as HTMLSelectElement | null;
    if (!el) return { found: false };
    const tag = el.tagName.toLowerCase();
    if (tag !== 'select') return { found: true, tag };
    return { found: true, tag, value: el.value, options: Array.from(el.options).map((o) => ({ value: o.value, text: o.text })) };
  }

  function PRE_SET_SELECT_INDEX(selector: string, index: number, expectedValue: string) {
    const el = document.querySelector(selector) as HTMLSelectElement | null;
    if (!el || el.tagName.toLowerCase() !== 'select') return { ok: false, error: 'select not found: ' + selector };
    const opt = el.options[index];
    if (!opt || opt.value !== expectedValue) return { ok: false, error: 'the options changed before the value was set' };
    // React tracks a control's value: set it through the prototype setter and
    // fire input + change so the framework's onChange runs (trustedType does
    // the same for text inputs).
    const prev = el.value;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    if (setter) setter.call(el, opt.value); else el.value = opt.value;
    const tracker = (el as any)._valueTracker;
    if (tracker) tracker.setValue(prev);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  }

  // `clear`: empty a text <input> or <textarea> the way trustedType fills one,
  // through the prototype value setter and then input + change events, so
  // React and Vue see the edit.
  function PRE_CLEAR_FIELD(selector: string) {
    const el = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null;
    if (!el) return { found: false };
    const tag = el.tagName.toLowerCase();
    if (tag !== 'input' && tag !== 'textarea') return { found: true, tag };
    if (tag === 'input' && /^(checkbox|radio)$/i.test((el as HTMLInputElement).type)) return { found: true, tag: `input type=${(el as HTMLInputElement).type}` };
    const prev = el.value;
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    el.focus();
    if (setter) setter.call(el, ''); else el.value = '';
    const tracker = (el as any)._valueTracker;
    if (tracker) tracker.setValue(prev);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { found: true, tag, ok: true, value: el.value, previousLength: prev.length };
  }

  // `scroll`: bring an element into view, or scroll the page by a distance.
  function PRE_SCROLL(selector: string | null, direction: string, amount: number) {
    if (selector) {
      const el = document.querySelector(selector);
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
    } else {
      const dx = direction === 'right' ? amount : direction === 'left' ? -amount : 0;
      const dy = direction === 'down' ? amount : direction === 'up' ? -amount : 0;
      window.scrollBy(dx, dy);
    }
    return { found: true, scrollX: window.scrollX, scrollY: window.scrollY };
  }

  // `paste_html`: hand rich text to an editor the way a user's paste does. The
  // element receives a paste event whose clipboardData carries text/html and
  // text/plain, so ProseMirror/TipTap editors (Substack's, for one) build
  // headings, bold, italics, links, quotes and lists through their own paste
  // rules. `type` cannot: Input.insertText delivers plain text only.
  // With `replace`, the element's whole content is selected first, so the
  // paste replaces it instead of adding to it.
  async function PRE_PASTE_HTML(selector: string, html: string, text: string, replace: boolean) {
    const el = document.querySelector(selector) as HTMLElement | null;
    if (!el) return { ok: false, error: 'paste_html: not found: ' + selector };
    el.focus();
    let selectedBy = 'none';
    if (replace) {
      // Select everything the way a person does: Cmd-A (Ctrl-A off the Mac).
      // A ProseMirror editor answers with an AllSelection, and a paste over an
      // AllSelection replaces the whole document. A DOM selection of the
      // element's contents becomes a TextSelection instead, and the paste then
      // merges its first paragraph into the first old block: on 2026-09-15 a
      // credit line pasted over a Substack draft that began with a heading came
      // out as a heading.
      const mac = /Mac|iPhone|iPad/.test(navigator.platform || '');
      const keydown = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true });
      if (!el.dispatchEvent(keydown)) {
        selectedBy = 'editor';
      } else {
        // No editor answered the key; select the contents through the DOM.
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        selectedBy = 'dom';
      }
      // Editors copy the DOM selection into their own state on selectionchange,
      // which fires asynchronously. Let it land before the paste reads it.
      await new Promise((r) => setTimeout(r, 60));
      // Mark the HTML as a closed slice (ProseMirror's data-pm-slice, open
      // start 0, open end 0), so the editor inserts the pasted blocks whole
      // instead of opening the first and last ones into their neighbours.
      if (!/data-pm-slice=/.test(html)) html = html.replace(/^(\s*<[a-zA-Z][\w-]*)/, '$1 data-pm-slice="0 0 []"');
    }
    let data: any;
    try {
      data = new DataTransfer();
      data.setData('text/html', html);
      data.setData('text/plain', text);
    } catch (_) {
      // No DataTransfer constructor (jsdom). Editors only call getData.
      const store: Record<string, string> = { 'text/html': html, 'text/plain': text };
      data = { types: Object.keys(store), getData: (t: string) => store[t] ?? '', setData: (t: string, v: string) => { store[t] = v; } };
    }
    let ev: Event;
    try {
      ev = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
      if (!(ev as ClipboardEvent).clipboardData) throw new Error('no clipboardData');
    } catch (_) {
      ev = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: data });
    }
    // An editor that handles the paste cancels the event. If nothing cancels
    // it, nothing was inserted: a plain contenteditable ignores synthetic paste.
    const handled = !el.dispatchEvent(ev);
    return { ok: true, handled, selectedBy, textLength: (el.textContent || '').length };
  }

  // `click` + `within_row`: the row around each match of the selector, as its
  // text and its cells' texts (null when the match is not in a row). The worker
  // picks the single matching row with src/row-scope.ts. innerText is the text
  // a person sees. textContent also holds hidden labels, so it is only the
  // fallback for a DOM without layout (jsdom in the unit tests).
  function PRE_ROW_SNAPSHOTS(selector: string) {
    const read = (n: Element) => String(typeof (n as HTMLElement).innerText === 'string' ? (n as HTMLElement).innerText : n.textContent || '');
    return Array.from(document.querySelectorAll(selector)).map((el) => {
      const row = el.closest('tr, [role="row"]') as HTMLElement | null;
      if (!row) return null;
      const cells = row instanceof HTMLTableRowElement
        ? Array.from(row.cells)
        : Array.from(row.querySelectorAll('[role="cell"], [role="gridcell"], [role="rowheader"]'));
      return { text: read(row), cells: cells.map(read) };
    });
  }

  function PRE_CLICK_NTH(selector: string, index: number, scope: { mode: string; needles: string[] }) {
    const read = (n: Element) => String(typeof (n as HTMLElement).innerText === 'string' ? (n as HTMLElement).innerText : n.textContent || '');
    const el = document.querySelectorAll(selector)[index] as HTMLElement | undefined;
    const row = el ? (el.closest('tr, [role="row"]') as HTMLElement | null) : null;
    const rowText = row ? read(row) : '';
    const cells = !row ? [] : (row instanceof HTMLTableRowElement
      ? Array.from(row.cells)
      : Array.from(row.querySelectorAll('[role="cell"], [role="gridcell"], [role="rowheader"]'))
    ).map((c) => read(c).replace(/\s+/g, ' ').trim());
    // The table may have re-rendered since PRE_ROW_SNAPSHOTS ran, so check the
    // row again right before what is usually a destructive click. This is
    // rowMatches from src/row-scope.ts, repeated because a page function cannot
    // import it.
    let from = 0;
    const still = scope.mode === 'cells'
      ? scope.needles.every((n) => { const at = cells.indexOf(n, from); from = at + 1; return at >= 0; })
      : scope.needles.every((n) => rowText.includes(n));
    if (!el || !row || !still) return { ok: false, error: 'the row changed before the click' };
    const rect = el.getBoundingClientRect();
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const eventInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, screenX: cx, screenY: cy };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...eventInit, pointerId: 1, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mousedown', eventInit));
    el.dispatchEvent(new PointerEvent('pointerup', { ...eventInit, pointerId: 1, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mouseup', eventInit));
    el.dispatchEvent(new MouseEvent('click', eventInit));
    return { ok: true, tag: el.tagName, rowText: rowText.replace(/\s+/g, ' ').trim().slice(0, 200) };
  }

  function PRE_PAGE_SNAPSHOT() {
    const pageUrl = window.location.pathname;
    function getLabel(input: Element) {
      const c = input.closest('.v-input, .v-field, .v-text-field');
      if (!c) return null;
      const l = c.querySelector('.v-label, .v-field-label');
      if (l) return l.textContent?.trim() || null;
      const prev = c.previousElementSibling;
      if (prev && prev.classList.contains('mb-2')) return prev.textContent?.trim() || null;
      return null;
    }
    const headings = [...document.querySelectorAll('main h1, main h2, main h3, .v-toolbar-title')]
      .map(h => ({ level: h.tagName, text: h.textContent?.trim() }));
    const inputs = [...document.querySelectorAll('input, textarea, select, [contenteditable="true"], [contenteditable="plaintext-only"]')]
      .filter(el => (el as HTMLElement).offsetParent !== null)
      .map(el => {
        const inp = el as HTMLInputElement;
        const isContentEditable = el.getAttribute('contenteditable') != null;
        return {
          tag: el.tagName, type: isContentEditable ? 'contenteditable' : inp.type,
          id: inp.id, placeholder: inp.placeholder || el.getAttribute('data-placeholder') || null,
          label: getLabel(el), ariaLabel: el.getAttribute('aria-label'),
          role: el.getAttribute('role') || null,
          dataTestId: el.getAttribute('data-testid') || null,
        };
      });
    const buttons = [...document.querySelectorAll('button, [role=button], a.v-btn')]
      .filter(el => (el as HTMLElement).offsetParent !== null)
      .map(el => ({ tag: el.tagName, text: (el.textContent || '').trim().slice(0, 60), ariaLabel: el.getAttribute('aria-label'), href: el.getAttribute('href'), disabled: (el as HTMLButtonElement).disabled, classes: [...el.classList].slice(0, 5).join(' ') }))
      .filter((b, i, arr) => arr.findIndex(x => x.text === b.text && x.href === b.href) === i)
      .slice(0, 50);
    const links = [...document.querySelectorAll('a[href]')]
      .filter(el => (el as HTMLElement).offsetParent !== null && el.textContent?.trim())
      .map(el => ({ text: el.textContent?.trim()?.slice(0, 60), href: el.getAttribute('href') }))
      .filter((l, i, arr) => arr.findIndex(x => x.text === l.text && x.href === l.href) === i)
      .slice(0, 30);
    const tables = [...document.querySelectorAll('table, .v-data-table')].map(table => ({
      headers: [...table.querySelectorAll('thead th')].map(th => th.textContent?.trim()),
      rowCount: table.querySelectorAll('tbody tr').length,
      sampleRows: [...table.querySelectorAll('tbody tr')].slice(0, 3).map(tr =>
        [...tr.querySelectorAll('td')].map(td => td.textContent?.trim()?.slice(0, 50))
      )
    }));
    const navLinks = [...document.querySelectorAll('.v-navigation-drawer a[href]')]
      .map(a => ({ text: a.textContent?.trim(), href: a.getAttribute('href'), active: a.classList.contains('v-list-item--active') }));
    return { pageUrl, headings, inputs, buttons, links, tables, navLinks };
  }

  // ── Auth detection functions ─────────────────────────────────────────────────

  function PRE_CHECK_AUTH() {
    // Quick check: is the user authenticated?
    // YeshID shows /login when unauthenticated, and a navigation drawer when authenticated
    const onLoginPage = /\/login/.test(window.location.pathname);
    const hasNavDrawer = !!document.querySelector('.v-navigation-drawer a[href="/overview"]');
    return {
      authenticated: !onLoginPage && hasNavDrawer,
      onLoginPage,
      hasNavDrawer,
      currentUrl: window.location.href
    };
  }

  async function PRE_WAIT_FOR_AUTH(timeoutMs: number = 120000) {
    // Poll for authentication — waits for the nav drawer to appear
    // Returns when authenticated or when timeout expires
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const onLogin = /\/login/.test(window.location.pathname);
      const hasNav = !!document.querySelector('.v-navigation-drawer a[href="/overview"]');
      if (!onLogin && hasNav) {
        return { authenticated: true, waitMs: Date.now() - t0 };
      }
      await new Promise(r => setTimeout(r, 2000));
    }
    return { authenticated: false, waitMs: Date.now() - t0, timedOut: true };
  }

  function PRE_CLICK_SSO_BUTTON() {
    // Click "Sign in with Google" on the YeshID login page
    const btns = Array.from(document.querySelectorAll('button, a, [role="button"]'));
    const googleBtn = btns.find(b =>
      b.textContent?.toLowerCase().includes('sign in with google') ||
      b.textContent?.toLowerCase().includes('google')
    ) as HTMLElement | undefined;
    if (googleBtn) {
      googleBtn.click();
      googleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return { clicked: true, text: googleBtn.textContent?.trim() };
    }
    return { clicked: false, available: btns.map(b => b.textContent?.trim()).filter(Boolean).slice(0, 10) };
  }

  function PRE_CLICK_GOOGLE_ACCOUNT(email: string) {
    // On the Google account chooser (accounts.google.com), click the account matching email
    // Google uses data-email on the email text div (primary), data-identifier on account rows (fallback)
    const byEmail = document.querySelector(`[data-email="${email}"]`) as HTMLElement | null;
    if (byEmail) {
      byEmail.click();
      return { clicked: true, method: 'data-email', email };
    }
    const byIdentifier = document.querySelector(`[data-identifier="${email}"]`) as HTMLElement | null;
    if (byIdentifier) {
      byIdentifier.click();
      return { clicked: true, method: 'data-identifier', email };
    }
    // Fallback: find by visible email text in list items
    const items = Array.from(document.querySelectorAll('li, div[role="link"], div[data-email]'));
    const match = items.find(el => el.textContent?.includes(email)) as HTMLElement | undefined;
    if (match) {
      match.click();
      return { clicked: true, method: 'text-match', email };
    }
    return { clicked: false, available: items.map(el => el.textContent?.trim()).filter(Boolean).slice(0, 10) };
  }

  // Page half of `assert`: the URL, and what the step's selector sees.
  // Self-contained, because execInTab serialises only this function.
  function PRE_ASSERT_SNAPSHOT(selector: string | null) {
    const href = window.location.href;
    if (!selector) return { href };
    const el = document.querySelector(selector);
    if (!el) return { href, elementFound: false, elementText: null };
    const tag = el.tagName.toLowerCase();
    const text = tag === 'input' || tag === 'textarea' ? (el as HTMLInputElement).value : el.textContent;
    return { href, elementFound: true, elementText: text ?? null };
  }

  function PRE_ASSESS_STATE(stateGraph: any, order?: string[]) {
    function matchesSignal(sig: any) {
      if (sig.type === 'url_matches') return !!sig.pattern && new RegExp(sig.pattern).test(window.location.href);
      if (sig.type === 'url_not_matches') return !!sig.pattern && !new RegExp(sig.pattern).test(window.location.href);
      if (sig.type === 'element_visible') return !!sig.selector && !!document.querySelector(sig.selector);
      if (sig.type === 'element_absent') return !!sig.selector && !document.querySelector(sig.selector);
      if (sig.type === 'element_text') return !!sig.selector && (document.querySelector(sig.selector)?.textContent?.includes(sig.text) ?? false);
      if ((sig.type === 'attribute_change' || sig.type === 'attr_change') && sig.selector && sig.attribute) {
        const el = document.querySelector(sig.selector);
        return !!el && el.getAttribute(sig.attribute) === String(sig.value ?? '');
      }
      return false;
    }
    if (!stateGraph?.nodes) return { state: 'unknown', holds: {}, states: [] };
    // Judge the nodes in the order the recipe wrote them. That order arrives
    // as `order`, an array, because executeScript passes an object argument
    // through Chromium's base::Value, whose dictionaries sort their keys: the
    // page receives stateGraph.nodes in alphabetical order (measured inside
    // the extension 2026-09-16). Without `order`, nodes are judged in the order
    // they arrive. `state` is the first node that holds, `states` lists every
    // node that holds in judging order, and `holds` gives each node's result.
    const names: string[] = Array.isArray(order) ? order.filter((n) => !!stateGraph.nodes[n]) : Object.keys(stateGraph.nodes);
    const holds: Record<string, boolean> = {};
    const states: string[] = [];
    for (const name of names) {
      const node = stateGraph.nodes[name];
      holds[name] = !!node.signals?.length && node.signals.every((sig: any) => matchesSignal(sig));
      if (holds[name]) states.push(name);
    }
    return { state: states[0] || 'unknown', holds, states };
  }

  function PRE_ARM_MUTATION_OBSERVER() {
    const w = window as any;
    try {
      w.__yeshieObserver?.disconnect?.();
    } catch (_) {}

    w.__yeshieMutations = [];

    function summarizeNode(node: Node | null) {
      if (!node) return null;
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent?.trim();
        return text ? { type: 'text', text: text.slice(0, 120) } : { type: 'text', text: '' };
      }
      if (!(node instanceof Element)) return { type: 'node', tag: node.nodeName };
      return {
        type: 'element',
        tag: node.tagName.toLowerCase(),
        id: node.id || null,
        className: node.className || null,
        text: node.textContent?.trim().slice(0, 120) || null,
      };
    }

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : null;
        w.__yeshieMutations.push({
          type: record.type,
          tag: target?.tagName?.toLowerCase() || null,
          id: target?.id || null,
          className: target?.className || null,
          text: target?.textContent?.trim().slice(0, 120) || null,
          attribute: record.attributeName || null,
          oldValue: record.oldValue || null,
          added: Array.from(record.addedNodes || []).slice(0, 5).map(summarizeNode),
          removed: Array.from(record.removedNodes || []).slice(0, 5).map(summarizeNode),
          timestamp: Date.now(),
        });
      }
      if (w.__yeshieMutations.length > 250) {
        w.__yeshieMutations = w.__yeshieMutations.slice(-250);
      }
    });

    const root = document.body || document.documentElement;
    if (!root) return { armed: false, reason: 'no_root' };

    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeOldValue: false,   // removed: storing old attr values is expensive on Vue SPAs
      characterData: true,
      characterDataOldValue: false, // removed: storing old char data values is expensive on Vue SPAs
    });

    w.__yeshieObserver = observer;
    return { armed: true, startedAt: Date.now() };
  }

  function PRE_READ_MUTATIONS(disconnect: boolean = true) {
    const w = window as any;
    const records = Array.isArray(w.__yeshieMutations) ? w.__yeshieMutations.slice() : [];
    if (disconnect) {
      try {
        w.__yeshieObserver?.disconnect?.();
      } catch (_) {}
      w.__yeshieObserver = null;
    }
    return {
      count: records.length,
      records,
    };
  }

  async function PRE_FLUSH_UI() {
    await Promise.resolve();
    // Timeout fallback: if rAF is starved by a Vue/Vuetify reactive cascade
    // (e.g. CDP debugger attach causes viewport shift → ResizeObserver → many mutations),
    // resolve after 1000ms so the chain doesn't hang indefinitely.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 1000);
      requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
    });
    return { flushed: true };
  }

  async function PRE_CLICK_PRESET(selector: string | null, buttonText: string | null, preset: string) {
    // Step 1: find and click the picker trigger button
    let el: Element | null = selector ? document.querySelector(selector) : null;
    if (!el && buttonText) {
      el = Array.from(document.querySelectorAll('button,[role="button"],[data-testid]'))
        .find((b: any) => b.textContent?.trim().toLowerCase().includes(buttonText.toLowerCase())) || null;
    }
    if (!el) return { ok: false, error: 'Picker trigger not found: ' + (selector || buttonText) };
    const triggerEl = el as HTMLElement;
    const rect = triggerEl.getBoundingClientRect();
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const eventInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, screenX: cx, screenY: cy };
    triggerEl.dispatchEvent(new PointerEvent('pointerdown', { ...eventInit, pointerId: 1, pointerType: 'mouse' }));
    triggerEl.dispatchEvent(new MouseEvent('mousedown', eventInit));
    triggerEl.dispatchEvent(new PointerEvent('pointerup', { ...eventInit, pointerId: 1, pointerType: 'mouse' }));
    triggerEl.dispatchEvent(new MouseEvent('mouseup', eventInit));
    triggerEl.dispatchEvent(new MouseEvent('click', eventInit));

    // Step 2: wait for overlay/picker to appear
    const t0 = Date.now();
    while (Date.now() - t0 < 3000) {
      if (document.querySelector('.v-overlay--active.v-menu .v-list-item, .v-overlay--active [role="option"], .v-overlay--active [role="menuitem"]')) break;
      await new Promise(r => setTimeout(r, 100));
    }

    // Step 3: find the preset option by text
    const lowerPreset = preset.toLowerCase();
    const optionSel = '.v-overlay--active.v-menu .v-list-item, .v-overlay--active .v-list-item, [role="option"], [role="menuitem"]';
    const option = Array.from(document.querySelectorAll(optionSel))
      .find((e: any) => e.textContent?.trim().toLowerCase().startsWith(lowerPreset)) as HTMLElement | undefined;
    if (!option) {
      // Collect available options for better error messages
      const available = Array.from(document.querySelectorAll(optionSel))
        .map((e: any) => e.textContent?.trim()).filter(Boolean).join(', ');
      return { ok: false, error: `Preset option "${preset}" not found. Available: ${available || '(none visible)'}` };
    }

    // Step 4: click the option
    const oRect = option.getBoundingClientRect();
    const ox = oRect.x + oRect.width / 2;
    const oy = oRect.y + oRect.height / 2;
    const oInit = { bubbles: true, cancelable: true, view: window, clientX: ox, clientY: oy, screenX: ox, screenY: oy };
    option.dispatchEvent(new PointerEvent('pointerdown', { ...oInit, pointerId: 1, pointerType: 'mouse' }));
    option.dispatchEvent(new MouseEvent('mousedown', oInit));
    option.dispatchEvent(new PointerEvent('pointerup', { ...oInit, pointerId: 1, pointerType: 'mouse' }));
    option.dispatchEvent(new MouseEvent('mouseup', oInit));
    option.dispatchEvent(new MouseEvent('click', oInit));

    // Step 5: wait for overlay to close
    const t1 = Date.now();
    while (Date.now() - t1 < 3000) {
      if (!document.querySelector('.v-overlay--active')) break;
      await new Promise(r => setTimeout(r, 100));
    }

    return { ok: true, preset, optionText: option.textContent?.trim() };
  }

  function PRE_MATCH_WAIT_FOR(step: any, selector: string | null, stateGraph: any) {
    const readText = (node: Element | null) => {
      if (!node) return '';
      const tag = (node as HTMLElement).tagName?.toLowerCase?.() || '';
      if (tag === 'input' || tag === 'textarea') return (node as HTMLInputElement).value || '';
      return String((node as HTMLElement).innerText || node.textContent || '');
    };
    const fp = (t: string) => `${t.length}:${t.slice(-280)}`;

    if (step.url_pattern) {
      return {
        matched: new RegExp(step.url_pattern).test(window.location.href),
        url: window.location.href,
        contentHash: '',
      };
    }

    // State-graph waits are handled by the caller (see wait_for in
    // executeStep). This function runs alone in the page, so it cannot call
    // PRE_ASSESS_STATE.

    const el = selector ? document.querySelector(selector) as HTMLElement | null : null;
    const scope = (el || document.body) as Element | null;
    const pageText = readText(scope);
    const contentHash = fp(pageText);
    const needle = step.text || step.state?.text;
    if (needle && !pageText.includes(String(needle))) {
      return { matched: false, contentHash, text: pageText };
    }
    if (step.state) {
      if (step.state.visible !== undefined) return { matched: step.state.visible ? !!el : !el, contentHash, text: pageText };
      if (step.state.enabled !== undefined) {
        const enabled = !!el && !(el as HTMLInputElement | HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true';
        return { matched: step.state.enabled ? enabled : !enabled, contentHash, text: pageText };
      }
      if (step.state.attribute) {
        const matched = !!el && Object.entries(step.state.attribute).every(([key, expected]) => el?.getAttribute(key) === String(expected));
        return { matched, contentHash, text: pageText };
      }
    }
    if (selector && !el && step.state?.visible !== false && !needle) {
      return { matched: false, contentHash, text: pageText };
    }
    return { matched: true, contentHash, text: pageText };
  }

  function PRE_FIND_ROW_AND_CLICK(identifier: string) {
    const rows = Array.from(document.querySelectorAll('.v-data-table__tr,tbody tr'));
    const match = rows.find(r => r.textContent?.toLowerCase().includes(identifier.toLowerCase()));
    if (!match) return { found: false, rowCount: rows.length };
    // Try link with href first, then any <a> tag (Vue/SPA apps use <a> without href)
    const link = match.querySelector('a[href]') as HTMLAnchorElement | null;
    if (link) { link.click(); return { found: true, href: link.href }; }
    const anyLink = match.querySelector('a') as HTMLAnchorElement | null;
    if (anyLink) { anyLink.click(); return { found: true, clickedLink: true, text: anyLink.textContent?.trim() }; }
    (match as HTMLElement).click();
    return { found: true, clicked: true };
  }

  async function PRE_FIND_AND_CLICK_TEXT(text: string, timeoutMs: number = 1500, exact: boolean = false) {
    const lower = text.toLowerCase();
    const sel = 'a,button,[role="button"],[role="menuitem"],.v-list-item,[role="option"],[role="link"]';
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const els = Array.from(document.querySelectorAll(sel));
      const match = els.find((e: any) => {
        if (e.offsetParent === null) return false;
        const elText = e.textContent?.trim().toLowerCase() || '';
        return exact ? elText === lower : elText.includes(lower);
      }) as HTMLElement | undefined;
      if (match) {
        const rect = match.getBoundingClientRect();
        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;
        const eventInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, screenX: cx, screenY: cy };
        match.dispatchEvent(new PointerEvent('pointerdown', { ...eventInit, pointerId: 1, pointerType: 'mouse' }));
        match.dispatchEvent(new MouseEvent('mousedown', eventInit));
        match.dispatchEvent(new PointerEvent('pointerup', { ...eventInit, pointerId: 1, pointerType: 'mouse' }));
        match.dispatchEvent(new MouseEvent('mouseup', eventInit));
        match.dispatchEvent(new MouseEvent('click', eventInit));
        return { found: true, tag: match.tagName, text: match.textContent?.trim(), waitMs: Date.now() - t0 };
      }
      await new Promise(r => setTimeout(r, 100));
    }
    return { found: false, waitMs: Date.now() - t0 };
  }

  async function PRE_SELECT_ENTITY(
    selector: string,
    search: string,
    selectText: string,
    dropdownSelector: string = '.dropdown-container',
    delayMs: number = 2000
  ) {
    try {
      const input = document.querySelector(selector) as HTMLInputElement | null;
      if (!input) {
        return { found: false, error: `Input not found: ${selector}` };
      }

      // Focus and clear the input
      input.focus();
      input.click();
      input.select();
      input.value = '';

      // Type the search text character by character, simulating real input with events
      for (const char of search) {
        input.value += char;
        input.dispatchEvent(new InputEvent('input', { bubbles: true, data: char }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 50));
      }

      // Wait for dropdown to appear and populate
      const startWait = Date.now();
      let dropdown: HTMLElement | null = null;
      while (Date.now() - startWait < delayMs) {
        dropdown = document.querySelector(dropdownSelector) as HTMLElement | null;
        // offsetParent is null for position:fixed elements, so also check dimensions
        if (dropdown && (dropdown.offsetParent !== null || dropdown.getBoundingClientRect().width > 0)) {
          // Wait extra for content to load (dropdown may show "Loading..." initially)
          await new Promise(r => setTimeout(r, 800));
          break;
        }
        await new Promise(r => setTimeout(r, 100));
      }

      if (!dropdown) {
        return { found: false, error: `Dropdown not found after ${delayMs}ms: ${dropdownSelector}` };
      }
      const dRect = dropdown.getBoundingClientRect();
      if (dRect.width === 0 && dRect.height === 0) {
        return { found: false, error: `Dropdown found but hidden (0x0): ${dropdownSelector}` };
      }

      // Find the matching option in the dropdown
      const selectLower = selectText.toLowerCase();
      const options = Array.from(dropdown.querySelectorAll('*')).filter((el: any) => {
        // Look for elements with text content that could be clickable
        return el.offsetParent !== null && el.textContent?.trim().toLowerCase().includes(selectLower);
      });

      if (options.length === 0) {
        return { found: false, error: `No matching option found in dropdown for: ${selectText}` };
      }

      // Find the best match (smallest element that contains the text to avoid parent wrappers)
      const targetOption = options.reduce((best, current) => {
        const currentText = (current as HTMLElement).textContent?.trim().toLowerCase() || '';
        const bestText = (best as HTMLElement).textContent?.trim().toLowerCase() || '';
        if (currentText.length < bestText.length && currentText.includes(selectLower)) {
          return current;
        }
        return best;
      });

      // Click the matched option with proper event simulation
      const rect = (targetOption as HTMLElement).getBoundingClientRect();
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      const eventInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, screenX: cx, screenY: cy };

      targetOption.dispatchEvent(new PointerEvent('pointerdown', { ...eventInit, pointerId: 1, pointerType: 'mouse' }));
      targetOption.dispatchEvent(new MouseEvent('mousedown', eventInit));
      targetOption.dispatchEvent(new PointerEvent('pointerup', { ...eventInit, pointerId: 1, pointerType: 'mouse' }));
      targetOption.dispatchEvent(new MouseEvent('mouseup', eventInit));
      targetOption.dispatchEvent(new MouseEvent('click', eventInit));

      return {
        found: true,
        selectedText: (targetOption as HTMLElement).textContent?.trim(),
        tag: (targetOption as HTMLElement).tagName,
        searchQuery: search,
      };
    } catch (error: any) {
      return { found: false, error: error.message || 'Unknown error in PRE_SELECT_ENTITY' };
    }
  }

  function PRE_PAGE_RECON() {
    // Perceive the current page: collect navigation, affordances, inputs, tables, actions
    const seen: Record<string, boolean> = {};

    // Navigation links from sidebar/nav
    const navEls = document.querySelectorAll('nav a[href], [role="navigation"] a[href], .v-navigation-drawer a[href], aside a[href]');
    const navLinks: any[] = [];
    for (let i = 0; i < navEls.length && i < 30; i++) {
      const a = navEls[i] as HTMLAnchorElement;
      const text = a.textContent?.trim().split('\n')[0]?.trim();
      const href = a.getAttribute('href');
      if (text && text.length < 50 && href && !seen[href]) {
        seen[href] = true;
        navLinks.push({ text, href, active: a.classList.contains('v-list-item--active') || a.getAttribute('aria-current') === 'page' });
      }
    }

    // Visible buttons
    const btnEls = document.querySelectorAll('button, [role="button"], [role="menuitem"]');
    const buttons: any[] = [];
    for (let j = 0; j < btnEls.length && buttons.length < 20; j++) {
      const b = btnEls[j] as HTMLElement;
      const text = b.textContent?.trim().split('\n')[0]?.trim();
      if (text && text.length < 50 && b.offsetParent !== null) {
        buttons.push({ text, ariaLabel: b.getAttribute('aria-label'), tag: b.tagName });
      }
    }

    // Input fields
    const inputEls = document.querySelectorAll('input, textarea, select');
    const fields: any[] = [];
    for (let k = 0; k < inputEls.length && fields.length < 15; k++) {
      const inp = inputEls[k] as HTMLInputElement;
      if (inp.offsetParent !== null) {
        fields.push({
          tag: inp.tagName, type: inp.type,
          placeholder: inp.placeholder || null,
          ariaLabel: inp.getAttribute('aria-label') || null,
          name: inp.getAttribute('name') || null
        });
      }
    }

    // Tables
    const tableEls = document.querySelectorAll('table');
    const tables: any[] = [];
    for (let t = 0; t < tableEls.length; t++) {
      const hdrs = tableEls[t].querySelectorAll('thead th');
      const hdrTexts: string[] = [];
      for (let h = 0; h < hdrs.length; h++) hdrTexts.push(hdrs[h].textContent?.trim() || '');
      tables.push({ headers: hdrTexts, rowCount: tableEls[t].querySelectorAll('tbody tr').length });
    }

    // Action links in main content area
    const mainEls = document.querySelectorAll('main a, [role="main"] a');
    const mainActions: any[] = [];
    const seenActions: Record<string, boolean> = {};
    for (let m = 0; m < mainEls.length && mainActions.length < 20; m++) {
      const al = mainEls[m] as HTMLAnchorElement;
      const text = al.textContent?.trim();
      if (text && text.length > 2 && text.length < 60 && al.offsetParent !== null && !seenActions[text]) {
        seenActions[text] = true;
        mainActions.push({ text, href: al.getAttribute('href') });
      }
    }

    // Page headings
    const headingEls = document.querySelectorAll('h1, h2, h3, [role="heading"]');
    const headings: any[] = [];
    for (let p = 0; p < headingEls.length && headings.length < 10; p++) {
      const text = headingEls[p].textContent?.trim();
      if (text) headings.push({ level: headingEls[p].tagName, text: text.slice(0, 80) });
    }

    return {
      url: window.location.href,
      title: document.title,
      headings,
      navLinks,
      buttons,
      fields,
      tables,
      mainActions
    };
  }

  function PRE_CAPTURE_ENTITIES(config: any = {}) {
    const rowSelector = String(config.rowSelector || '.v-data-table__tr, tbody tr, [role="row"]');
    const linkSelector = String(config.linkSelector || 'a[href], a');
    const idPattern = config.idPattern ? new RegExp(String(config.idPattern)) : null;
    const rows = Array.from(document.querySelectorAll(rowSelector));
    const entities: Record<string, { id: string | null; href: string | null; text: string }> = {};

    function firstMatchingAttr(el: Element | null) {
      if (!el) return { href: null, id: null, attrs: {} as Record<string, string | null> };
      const attrNames = ['href', 'to', 'data-href', 'data-to', 'data-route', 'router-link', 'aria-label', 'title'];
      const attrs: Record<string, string | null> = {};
      for (const name of attrNames) attrs[name] = el.getAttribute(name);
      const values = Object.values(attrs).filter(Boolean) as string[];
      const href = values.find(v => v.startsWith('/')) || attrs.href || attrs['data-href'] || attrs['data-to'] || attrs['data-route'] || attrs.to || null;
      const id = href
        ? (idPattern ? (href.match(idPattern)?.[1] ?? null) : (href.match(/\/([A-Za-z0-9-]+)(?:\/details)?\/?$/)?.[1] ?? null))
        : null;
      return { href, id, attrs };
    }

    for (const row of rows) {
      const link = row.querySelector(linkSelector) as HTMLAnchorElement | null;
      const cell = row.querySelector('td, th, [role="cell"]');
      const text = link?.textContent?.trim() || cell?.textContent?.trim() || '';
      if (!text) continue;
      const clickable = row.querySelector('a[href], a, button, [role="button"], [tabindex], [aria-label], [title]') as HTMLElement | null;
      const match = firstMatchingAttr(link || clickable || row);
      entities[text] = {
        id: match.id,
        href: match.href,
        text,
      };
      if (config.debug) {
        (entities[text] as any).debug = {
          rowClass: (row as HTMLElement).className || null,
          rowRole: row.getAttribute('role'),
          rowAttrs: firstMatchingAttr(row).attrs,
          clickableTag: clickable?.tagName || null,
          clickableText: clickable?.textContent?.trim() || null,
          clickableAttrs: clickable ? firstMatchingAttr(clickable).attrs : {},
          clickableKeys: clickable ? Object.keys(clickable).filter((k) => k.startsWith('__v') || k.startsWith('_vei')).slice(0, 20) : [],
          clickableVueProps: clickable && (clickable as any).__vnode?.props
            ? Object.fromEntries(Object.entries((clickable as any).__vnode.props).filter(([k, v]) => typeof v !== 'function').slice(0, 20))
            : null,
          rowHtml: (row as HTMLElement).outerHTML.slice(0, 1200),
        };
      }
    }

    return entities;
  }

  function PRE_RUN_DOMQUERY(code: string, params: Record<string, any>) {
    // This function runs in MAIN world via executeScript (pre-bundled, not eval)
    // It handles common DOM query patterns from payload js steps
    // Pattern: find row containing identifier and click it
    try {
      const identifier = params.user_identifier || params[Object.keys(params)[0]] || '';
      
      // Row find + click pattern
      if (code.includes('find(r =>') || code.includes('find(row') || code.includes('rows.find')) {
        const rows = Array.from(document.querySelectorAll('.v-data-table__tr,tbody tr'));
        const match = rows.find((r: any) => r.textContent?.toLowerCase().includes(identifier.toLowerCase()));
        if (!match) return { found: false, rowCount: rows.length };
        const link = (match as HTMLElement).querySelector('a[href]') as HTMLAnchorElement | null;
        if (link) { link.click(); return { found: true, href: link.href }; }
        const anyLink = (match as HTMLElement).querySelector('a') as HTMLAnchorElement | null;
        if (anyLink) { anyLink.click(); return { found: true, clickedLink: true, text: anyLink.textContent?.trim() }; }
        (match as HTMLElement).click();
        return { found: true, clicked: true };
      }
      
      // Button find + click pattern (Manage, Offboard, Confirm etc)
      if (code.includes('btns') || code.includes('button')) {
        const btns = Array.from(document.querySelectorAll('button,[role="menuitem"],[role="option"]'));
        const keywords = ['offboard', 'deactivate', 'remove', 'confirm', 'yes', 'manage'];
        for (const kw of keywords) {
          if (!code.toLowerCase().includes(kw)) continue;
          const btn = btns.find((b: any) => b.textContent?.trim().toLowerCase().includes(kw)) as HTMLElement | undefined;
          if (btn) { btn.click(); return { clicked: true, text: btn.textContent?.trim(), keyword: kw }; }
        }
        return { found: false, available: btns.map((b: any) => b.textContent?.trim()).filter(Boolean).slice(0, 15) };
      }
      
      // Checkbox select pattern
      if (code.includes('checkbox') || code.includes('input[type')) {
        const rows = Array.from(document.querySelectorAll('.v-data-table__tr,tbody tr,[class*="row"]'));
        const match = rows.find((r: any) => r.textContent?.toLowerCase().includes(identifier.toLowerCase()));
        if (!match) return { found: false };
        const cb = (match as HTMLElement).querySelector('input[type="checkbox"]') as HTMLInputElement | null;
        if (cb) { cb.click(); return { found: true, selectedCheckbox: true }; }
        (match as HTMLElement).click();
        return { found: true, clicked: true };
      }
      
      // Field modification pattern (clearAndType, findVuetifyInput, nativeInputValueSetter)
      if (code.includes('clearAndType') || code.includes('findVuetifyInput') || code.includes('nativeInputValueSetter')) {
        // Inline field modification — can't call external functions from executeScript context
        function _findInput(labelTerms: string[]): HTMLInputElement | null {
          for (const c of Array.from(document.querySelectorAll('.v-input, .v-field'))) {
            const l = c.querySelector('.v-label, .v-field-label');
            const inp = c.querySelector('input, textarea') as HTMLInputElement | null;
            if (!l || !inp) continue;
            const t = l.textContent?.trim().toLowerCase() || '';
            if (labelTerms.some(term => t.includes(term.toLowerCase()))) return inp;
          }
          for (const div of Array.from(document.querySelectorAll('.mb-2, .text-body-2'))) {
            const t = div.textContent?.trim().toLowerCase() || '';
            if (!labelTerms.some(term => t.includes(term.toLowerCase()))) continue;
            let sib = div.nextElementSibling;
            while (sib) {
              const inp = sib.querySelector('input, textarea') as HTMLInputElement | null;
              if (inp) return inp;
              sib = sib.nextElementSibling;
            }
          }
          return null;
        }
        function _setVal(input: HTMLInputElement, value: string) {
          input.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(input, value); else input.value = value;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const updates: Record<string, boolean> = {};
        const fieldMap: [string, string[]][] = [
          ['new_first_name', ['first name']],
          ['new_last_name', ['last name']],
          ['new_personal_email', ['personal', 'recovery']],
          ['new_company_email', ['company email']],
          ['new_phone', ['phone']],
          ['new_title', ['title', 'job title']],
          ['new_department', ['department']],
        ];
        for (const [paramKey, labels] of fieldMap) {
          const value = params[paramKey];
          if (!value) continue;
          const input = _findInput(labels);
          if (input) { _setVal(input, value); updates[paramKey] = true; }
          else { updates[paramKey + '_not_found'] = true; }
        }
        return { updated: updates, fieldsModified: Object.keys(updates).filter(k => !k.includes('_not_found')).length };
      }

      // Text-anchored stat read: statByLabel('Active people in YeshID')
      // Finds the element with that exact label text, then returns its nearest numeric sibling.
      // Stable across style/class changes — anchors on visible text, not CSS class names.
      if (code.includes('statByLabel') || code.includes('labelNeighbor')) {
        const labelMatch = code.match(/(?:statByLabel|labelNeighbor)\(['"](.+?)['"]\)/);
        const labelText = labelMatch?.[1] || '';
        if (!labelText) return { __error: 'statByLabel: no label text found in code' };

        // Find element whose text exactly matches the label (case-insensitive)
        // Try leaf first (no children), then any element with exactly that text
        const allEls = Array.from(document.querySelectorAll('*'));
        const labelEl = (
          allEls.find(el => el.children.length === 0 && el.textContent?.trim().toLowerCase() === labelText.toLowerCase()) ||
          allEls.find(el => el.textContent?.trim().toLowerCase() === labelText.toLowerCase() && (el as HTMLElement).offsetHeight > 0)
        ) as HTMLElement | null;
        if (!labelEl) {
          // Diagnostic: return elements containing the label substring
          const containing = allEls
            .filter(el => el.children.length === 0 && el.textContent?.trim().toLowerCase().includes(labelText.toLowerCase().split(' ')[0]))
            .map(el => el.textContent?.trim().substring(0, 60))
            .slice(0, 10);
          return { found: false, label: labelText, reason: 'label element not found', diagnostic_contains: containing };
        }

        // Walk next siblings looking for a pure numeric text node
        let sib = labelEl.nextElementSibling;
        while (sib) {
          const t = sib.textContent?.trim() || '';
          if (/^\d+$/.test(t)) {
            return { found: true, value: t, numericValue: parseInt(t, 10), label: labelText, resolvedVia: 'next-sibling' };
          }
          sib = sib.nextElementSibling;
        }

        // Walk PREVIOUS siblings (count might appear before label in DOM)
        let prevSib = labelEl.previousElementSibling;
        while (prevSib) {
          const t = prevSib.textContent?.trim() || '';
          if (/^\d+$/.test(t)) {
            return { found: true, value: t, numericValue: parseInt(t, 10), label: labelText, resolvedVia: 'prev-sibling' };
          }
          prevSib = prevSib.previousElementSibling;
        }

        // Walk parent and grandparent siblings (count might be in adjacent element of ancestor)
        let ancestor: HTMLElement | null = labelEl.parentElement;
        for (let depth = 0; depth < 3 && ancestor; depth++) {
          for (const child of Array.from(ancestor.children)) {
            if (child === labelEl || ancestor.contains(child) && child.contains(labelEl)) continue;
            const t = child.textContent?.trim() || '';
            if (/^\d+$/.test(t)) {
              return { found: true, value: t, numericValue: parseInt(t, 10), label: labelText, resolvedVia: 'ancestor-depth-' + depth };
            }
          }
          ancestor = ancestor.parentElement;
        }

        return { found: false, label: labelText, reason: 'no numeric neighbor found' };
      }

      // Pagination total: paginationTotal() reads a Vuetify data-table footer like
      // "1-10 of 37" and returns the trailing total. More reliable than counting
      // rendered <tr> rows when the table paginates (rendered row count caps at
      // the page size and stops moving once the list is bigger than one page —
      // confirmed live 2026-07-10 on /organization/people, which showed 10
      // rendered rows both before and after a successful add once the org
      // passed 10 people; the footer read correctly as "1-10 of 37" -> 37).
      if (code.includes('paginationTotal')) {
        const footer = document.querySelector('.v-data-table-footer__info, .v-data-table-footer, [class*="footer"]');
        const text = footer?.textContent?.trim() || '';
        const m = text.match(/of\s+(\d+)/i);
        if (!m) return { found: false, text, reason: 'no "of N" pattern found in footer text' };
        return { found: true, text, numericValue: parseInt(m[1], 10) };
      }

      // Table row count: tableRowCount('table') or tableRowCount() defaults to first <table>.
      // Used for bookend verification counts (e.g. people-list row count before/after a mutation)
      // that don't have a labeled stat on the page — anchors on the actual data table, not a
      // decorative dashboard number.
      if (code.includes('tableRowCount')) {
        const selMatch = code.match(/tableRowCount\(\s*['"]?(.*?)['"]?\s*\)/);
        const sel = selMatch?.[1] || 'table';
        const table = document.querySelector(sel || 'table');
        if (!table) return { __error: `tableRowCount: no element matched selector "${sel}"` };
        const rows = table.querySelectorAll('tbody tr');
        return { found: true, selector: sel, rowCount: rows.length, numericValue: rows.length };
      }

      // Page survey scan: pageScan() — returns everything needed to survey a page
      // One call per page: data-cy targets, buttons, labels+inputs, nav links, page type hint.
      // Used by the site-survey skill so it only needs the Yeshie relay, not a separate browser tool.
      if (code.includes('pageScan')) {
        const dataCyEls = Array.from(document.querySelectorAll('[data-cy],[data-testid]')).map((el: any) => ({
          attr: el.getAttribute('data-cy') ? 'data-cy' : 'data-testid',
          value: el.getAttribute('data-cy') || el.getAttribute('data-testid'),
          tag: el.tagName.toLowerCase(),
          innerTag: el.querySelector('input,textarea,select') ? el.querySelector('input,textarea,select')!.tagName.toLowerCase() : null,
          text: el.textContent?.trim().substring(0, 50) || null,
        }));

        const buttons = Array.from(new Set(
          Array.from(document.querySelectorAll('button,[role="button"]'))
            .map((el: any) => el.textContent?.trim())
            .filter((t: any) => t && t.length > 0 && t.length < 60)
        ));

        // Labels paired with their nearest input
        const fields: any[] = [];
        for (const label of Array.from(document.querySelectorAll('label, [class*="label"], .mb-2'))) {
          const text = (label as HTMLElement).textContent?.trim();
          if (!text || text.length > 60) continue;
          // Find associated input
          const forId = (label as HTMLLabelElement).htmlFor;
          const inputById = forId ? document.getElementById(forId) : null;
          const inputSibling = label.nextElementSibling?.querySelector?.('input,textarea,select') ||
                               label.nextElementSibling as HTMLElement | null;
          const input = inputById || (inputSibling?.tagName && ['INPUT','TEXTAREA','SELECT'].includes(inputSibling.tagName) ? inputSibling : null);
          const dataCy = input?.closest('[data-cy]')?.getAttribute('data-cy') ||
                         label.closest('[data-cy]')?.getAttribute('data-cy');
          fields.push({
            label: text,
            inputType: input ? (input as HTMLInputElement).type || input.tagName.toLowerCase() : null,
            dataCy: dataCy || null,
            placeholder: (input as HTMLInputElement)?.placeholder || null,
          });
        }

        // Nav links (top-level only)
        const navLinks = Array.from(document.querySelectorAll('nav a, [role="navigation"] a, aside a'))
          .map((a: any) => ({ text: a.textContent?.trim(), href: a.getAttribute('href') }))
          .filter((l: any) => l.text && l.href && !l.href.startsWith('http'));

        // Page type hint
        const url = location.href;
        const pageType = url.includes('/onboard') || url.includes('/create') ? 'form'
          : url.includes('/overview') || url.includes('/dashboard') ? 'dashboard'
          : document.querySelector('table, .v-data-table') ? 'list'
          : document.querySelector('form') ? 'form'
          : 'detail';

        return {
          url,
          title: document.title,
          pageType,
          dataCy: dataCyEls,
          buttons,
          fields,
          navLinks: navLinks.slice(0, 30),
        };
      }

      // Dump all visible leaf text — diagnostic tool to find label text
      if (code.includes('dumpText')) {
        const keyword = code.match(/dumpText\(['"](.+?)['"]\)/)?.[1] || '';
        const leaves = Array.from(document.querySelectorAll('*'))
          .filter(el => {
            if (el.children.length > 0) return false;
            const t = el.textContent?.trim() || '';
            if (!t || t.length < 2 || t.length > 100) return false;
            if (keyword && !t.toLowerCase().includes(keyword.toLowerCase())) return false;
            return true;
          })
          .map(el => el.textContent?.trim())
          .filter((v, i, a) => a.indexOf(v) === i) // dedupe
          .slice(0, 50);
        return { leaves, keyword };
      }

      // Read window variable: window.__frontrow_state__ or any window.__xxx__ var
      // Pattern: code contains 'window.__' followed by identifier
      if (code.includes('window.__') || code.includes('__frontrow_state__') || code.includes('readWindowVar')) {
        const varMatch = code.match(/window\.__(\w+)__/);
        const varName = varMatch ? `__${varMatch[1]}__` : '__frontrow_state__';
        const val = (window as any)[varName];
        if (val === undefined) return { __error: `window.${varName} is not defined` };
        return typeof val === 'object' ? val : { value: val };
      }

      return { __error: 'No matching pattern for js step' };
    } catch(e: any) {
      return { __error: e.message };
    }
  }



  // ── Trusted type via chrome.debugger ─────────────────────────────────────────
  // submit=true: sends Enter after text (for chat UIs) instead of Tab (for form fields)
  // For native <textarea> elements React uses controlled inputs — Input.insertText writes to
  // the DOM but bypasses React's synthetic event system (state stays empty, Enter is ignored).
  // We detect textarea vs contenteditable and use nativeInputValueSetter for textarea so React
  // sees the value before we press Enter.
  async function trustedType(tabId: number, selector: string, text: string, submit: boolean = false, frameId: number | null = null) {
    await ensureDebugger(tabId);
    const target = { tabId };

    if (frameId != null) {
      // Frame-scoped typing: chrome.debugger Runtime.evaluate runs in the top
      // frame only, so the DOM side (find/focus/select) goes through
      // executeScript in the target frame, and the text lands via trusted
      // Input.insertText — CDP input follows the focused element across
      // frames. No trailing Tab in frame mode: focus is preserved so recipes
      // can commit with an explicit `key` step (matching hand-driven flows on
      // widgets like the Google share combobox, where Tab/Enter each have
      // their own meaning).
      const focused = await execInTab(tabId, (sel: string) => {
        const el = document.querySelector(sel) as any;
        if (!el) return false;
        el.focus(); el.click();
        if (typeof el.select === 'function') { el.select(); }
        else if (el.isContentEditable) {
          const r = document.createRange(); r.selectNodeContents(el);
          const s = window.getSelection(); if (s) { s.removeAllRanges(); s.addRange(r); }
        }
        return true;
      }, [selector], frameId);
      if (!focused) throw new Error('trustedType(frame): selector not found: ' + selector);
      await new Promise(r => setTimeout(r, 80));
      await chrome.debugger.sendCommand(target, 'Input.insertText', { text });
      if (submit) {
        await new Promise(r => setTimeout(r, 80));
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      }
      return { ok: true };
    }

    // Detect whether the target is a native textarea (React-controlled) or contenteditable
    const { result: tagResult } = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      expression: `(function(){const el=document.querySelector(${JSON.stringify(selector)});return el?el.tagName.toLowerCase():null;})()`,
      returnByValue: true
    }) as { result: { value: string | null } };
    const isTextarea = tagResult?.value === 'textarea';
    const isNativeInput = tagResult?.value === 'input';

    // Focus + select-all. For <input>/<textarea> el.select() selects the value. For
    // contenteditable (ProseMirror/Lexical) there is no el.select(); we must select the node
    // contents via the Selection API so the upcoming Input.insertText REPLACES existing text.
    // (The old Ctrl+A keystroke approach is unreliable on macOS, where Ctrl+A moves the caret
    // to line-start in contenteditable instead of selecting all — leaving stale draft text that
    // accumulates on every type. ChatGPT persists the composer draft to localStorage, so a
    // re-type without a real select-all silently appends.)
    await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      expression: `(function(){
        const el=document.querySelector(${JSON.stringify(selector)});
        if(!el)return false;
        el.focus();el.click();
        if(typeof el.select==='function'){el.select();}
        else if(el.isContentEditable){
          const r=document.createRange();r.selectNodeContents(el);
          const s=window.getSelection();s.removeAllRanges();s.addRange(r);
        }
        return true;
      })()`,
      returnByValue: true
    });
    await new Promise(r => setTimeout(r, 80));

    if (isTextarea || isNativeInput) {
      // For textarea (React) and native input (Vue 3): use prototype value setter so the
      // framework's reactivity system sees the change. Input.insertText doesn't trigger
      // Vue 3 v-model because Vue listens to the native input event on the real element.
      const protoGetter = isTextarea ? 'HTMLTextAreaElement' : 'HTMLInputElement';
      await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
        expression: `(function(){
          const el=document.querySelector(${JSON.stringify(selector)});
          if(!el)return false;
          const nativeSetter=Object.getOwnPropertyDescriptor(window.${protoGetter}.prototype,'value')?.set;
          const prev=el.value;
          if(nativeSetter){nativeSetter.call(el,${JSON.stringify(text)});}else{el.value=${JSON.stringify(text)};}
          if(el._valueTracker){el._valueTracker.setValue(prev);}
          el.dispatchEvent(new Event('input',{bubbles:true}));
          el.dispatchEvent(new Event('change',{bubbles:true}));
          return true;
        })()`,
        returnByValue: true
      });
    } else {
      // contenteditable (ProseMirror/Lexical): the node contents are already selected above,
      // so Input.insertText replaces them. CDP insertText fires trusted beforeinput/input
      // events with inputType 'insertText', which is exactly what ProseMirror and Lexical
      // listen for to update their internal document state (and enable the send button).
      await chrome.debugger.sendCommand(target, 'Input.insertText', { text });
    }

    if (submit) {
      await new Promise(r => setTimeout(r, 80));
      if (isTextarea) {
        // For textarea-based chat UIs (DeepSeek, Grok): the send button is a div[role="button"]
        // with no stable aria-label or ID. Find the rightmost visible clickable element near the
        // textarea and click it. Falls back to Enter key if no button found.
        const { result: clickResult } = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
          expression: `(function(){
            const ta=document.querySelector(${JSON.stringify(selector)});
            if(!ta)return false;
            const tr=ta.getBoundingClientRect();
            const candidates=[...document.querySelectorAll('div[role="button"],button')]
              .filter(el=>{
                const r=el.getBoundingClientRect();
                return r.right>tr.right-120 && Math.abs(r.top-tr.top)<120 && r.width>10 && r.width<80;
              })
              .sort((a,b)=>b.getBoundingClientRect().left-a.getBoundingClientRect().left);
            if(candidates[0]){candidates[0].click();return true;}
            return false;
          })()`,
          returnByValue: true
        }) as { result: { value: boolean } };
        if (!clickResult?.value) {
          // Fallback: Enter key if no send button found. key must be 'Enter' — that's the DOM
          // KeyboardEvent.key value editors check (key:'Return' silently fails the e.key==='Enter' test).
          await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
          await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        }
      } else {
        // contenteditable chat UIs (Claude.ai, ChatGPT, Gemini): Enter key submits. key must be
        // 'Enter' (the DOM KeyboardEvent.key); 'Return' does not match e.key==='Enter' handlers.
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      }
    } else {
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
    }
    return { ok: true };
  }

  // ── Debugger session management ─────────────────────────────────────────────
  // Keep debugger attached for the duration of a chain to avoid viewport resize
  // flicker from attach/detach (the info bar causes layout shifts that can close menus).
  let _debuggerTabId: number | null = null;

  async function ensureDebugger(tabId: number) {
    if (_debuggerTabId === tabId) return; // already attached in this service-worker session
    // Force-detach any stale CDP session on the target tab. After an MV3 service worker
    // sleep/restart _debuggerTabId resets to null, but the old session can still be live.
    // Without this, attach() returns "already attached" (swallowed), then sendCommand
    // routes to the broken old session and hangs indefinitely.
    try { await chrome.debugger.detach({ tabId }); } catch (_) {}
    if (_debuggerTabId !== null && _debuggerTabId !== tabId) {
      try { await chrome.debugger.detach({ tabId: _debuggerTabId }); } catch (_) {}
    }
    try { await chrome.debugger.attach({ tabId }, '1.3'); } catch (e: any) {
      if (!e.message?.includes('already attached')) throw e;
    }
    _debuggerTabId = tabId;
  }

  // Bounded input attachment recovery
  async function ensureInputDebugger(tabId: number, cancelled: () => boolean) {
    const check = () => { if (cancelled()) throw new Error('Input cancelled'); };
    // Three operations fit inside the callers' 2s attachment deadline. Each
    // operation races separately, so a late result cannot start the next one.
    const bounded = async (operation: () => Promise<unknown>) => {
      check();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let poll: ReturnType<typeof setInterval> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => { check(); return operation(); }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Debugger operation timed out')), 500);
            poll = setInterval(() => {
              if (cancelled()) reject(new Error('Input cancelled'));
            }, 10);
          }),
        ]);
        check();
      } finally { clearTimeout(timer); clearInterval(poll); }
    };
    check();
    if (_debuggerTabId === tabId) return;
    try {
      await bounded(() => chrome.debugger.attach({ tabId }, '1.3'));
    } catch (error: any) {
      check();
      if (!/already attached/i.test(error?.message || '')) throw error;
      await bounded(() => chrome.debugger.detach({ tabId }));
      check();
      await bounded(() => chrome.debugger.attach({ tabId }, '1.3'));
    }
    check();
    _debuggerTabId = tabId;
  }

  async function releaseDebugger() {
    if (_debuggerTabId !== null) {
      try { await chrome.debugger.detach({ tabId: _debuggerTabId }); } catch (_) {}
      _debuggerTabId = null;
    }
  }

  // ── Trusted click via chrome.debugger Runtime.evaluate ───────────────────────
  // CDP Runtime.evaluate click events work with Vuetify menus (chrome.scripting.executeScript doesn't).
  // Debugger stays attached across the chain to prevent viewport resize closing menus.
  async function trustedClick(tabId: number, selector: string, buttonText: string | null = null) {
    await ensureDebugger(tabId);
    const expr = `(function(){
      let el = ${JSON.stringify(selector)} ? document.querySelector(${JSON.stringify(selector)}) : null;
      if (!el && ${JSON.stringify(buttonText)}) {
        el = Array.from(document.querySelectorAll('button,[role="button"],a,[role="menuitem"]'))
          .find(b => b.textContent?.trim().toLowerCase().includes(${JSON.stringify(buttonText?.toLowerCase() || '')})) || null;
      }
      if (!el) return { ok: false, error: 'Not found: ' + (${JSON.stringify(selector)} || ${JSON.stringify(buttonText)}) };
      el.click();
      return { ok: true, tag: el.tagName, text: el.textContent?.trim() };
    })()`;
    const result: any = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: expr,
      returnByValue: true
    });
    return result?.result?.value || { ok: false, error: 'No result from Runtime.evaluate' };
  }

  // ── Trusted mouse click via Input.dispatchMouseEvent (isTrusted:true) ────────
  // Unlike el.click() via Runtime.evaluate, this produces real browser events
  // Required for OAuth buttons and Google account chooser
  async function trustedMouseClick(tabId: number, findElementExpr: string): Promise<{ clicked: boolean; x?: number; y?: number; reason?: string }> {
    const debuggerTarget = { tabId };
    try {
      try {
        await chrome.debugger.attach(debuggerTarget, '1.3');
      } catch (attachErr: any) {
        if (!attachErr?.message?.includes('Already attached')) throw attachErr;
      }

      // Find element and get its bounding rect center
      const evalResult = await chrome.debugger.sendCommand(debuggerTarget, 'Runtime.evaluate', {
        expression: findElementExpr,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true
      });
      const rect = (evalResult as any)?.result?.value;
      if (!rect || !rect.x) {
        return { clicked: false, reason: rect?.reason || 'element not found' };
      }

      const x = Math.round(rect.x);
      const y = Math.round(rect.y);

      // Dispatch real mouse events
      await chrome.debugger.sendCommand(debuggerTarget, 'Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button: 'left', clickCount: 1
      });
      await chrome.debugger.sendCommand(debuggerTarget, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button: 'left', clickCount: 1
      });

      return { clicked: true, x, y };
    } catch (err: any) {
      return { clicked: false, reason: err?.message || 'trustedMouseClick failed' };
    } finally {
      try { await chrome.debugger.detach(debuggerTarget); } catch (_) {}
    }
  }

  // ── Trusted coordinate click, frame-aware ────────────────────────────────────
  // Real Input.dispatchMouseEvent at the element's viewport coordinates. Some
  // Google closure widgets (seen live 2026-07-24: the Docs share dialog's role
  // menu) flip their ARIA state on a synthetic PointerEvent/MouseEvent sequence
  // but only RENDER the popup contents on trusted events — PRE_GUARDED_CLICK
  // "succeeds" while the menu stays empty. Recipes opt in with `trusted: true`
  // on click / click_text steps. For frame-scoped steps the element rect (frame
  // viewport) is offset by the iframe element's rect (top document, found by
  // the step's `frame` URL substring). Element visibility is judged by rect
  // size, not offsetParent — position:fixed menu items have offsetParent null.
  async function trustedCoordClick(
    tabId: number,
    opts: { selector?: string | null; text?: string | null; exact?: boolean; frameId?: number | null; framePattern?: string | null; timeoutMs?: number }
  ): Promise<{ ok: boolean; x?: number; y?: number; text?: string; error?: string }> {
    await ensureDebugger(tabId);
    const findRect = (sel: string | null, text: string | null, exact: boolean) => {
      let el: any = sel ? document.querySelector(sel) : null;
      if (!el && text) {
        const lower = text.toLowerCase();
        const candidates = Array.from(document.querySelectorAll('a,button,[role="button"],[role="menuitem"],[role="menuitemradio"],[role="option"],li'))
          .filter((e: any) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
          .filter((e: any) => {
            const t = (e.textContent || '').trim().toLowerCase();
            return exact ? t === lower : t.includes(lower);
          });
        // Deepest-first: a WRAPPER whose textContent merely contains the target
        // matches too, and it precedes its children in document order — its
        // center can land on a sibling item (live bug: 'Viewer' matched the
        // role-menu container, center hit 'Commenter'). Exact own-text match
        // wins outright; otherwise take the smallest-area candidate.
        const own = (e: any) => Array.from(e.childNodes).filter((n: any) => n.nodeType === 3).map((n: any) => n.textContent).join('').trim().toLowerCase();
        el = candidates.find((e: any) => own(e) === lower)
          || candidates.sort((a: any, b: any) => {
               const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
               return (ra.width * ra.height) - (rb.width * rb.height);
             })[0]
          || null;
      }
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (el.textContent || '').trim().slice(0, 60) };
    };
    const frameOffset = (pattern: string) => {
      const f = Array.from(document.querySelectorAll('iframe')).find((fr: any) => (fr.src || '').includes(pattern)) as HTMLIFrameElement | undefined;
      if (!f) return null;
      const r = f.getBoundingClientRect();
      return { x: r.x, y: r.y };
    };

    const deadline = Date.now() + (opts.timeoutMs ?? 5000);
    while (Date.now() < deadline) {
      let rect: any = await execInTab(tabId, findRect, [opts.selector || null, opts.text || null, !!opts.exact], opts.frameId ?? null);
      if (rect) {
        // Menus/dialogs animate into place — clicking coordinates measured
        // mid-animation hits a neighbor. Re-measure until two consecutive
        // reads agree within 2px (bounded by the deadline).
        while (Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 150));
          const again: any = await execInTab(tabId, findRect, [opts.selector || null, opts.text || null, !!opts.exact], opts.frameId ?? null);
          if (!again) break;
          const settled = Math.abs(again.x - rect.x) < 2 && Math.abs(again.y - rect.y) < 2;
          rect = again;
          if (settled) break;
        }
      }
      if (rect) {
        let ox = 0, oy = 0;
        if (opts.frameId != null && opts.framePattern) {
          const off: any = await execInTab(tabId, frameOffset, [opts.framePattern]);
          if (!off) return { ok: false, error: 'iframe element not found for offset: ' + opts.framePattern };
          ox = off.x; oy = off.y;
        }
        const x = Math.round(ox + rect.x);
        const y = Math.round(oy + rect.y);
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        return { ok: true, x, y, text: rect.text };
      }
      await new Promise(r => setTimeout(r, 200));
    }
    return { ok: false, error: 'Element not found for trusted click: ' + (opts.selector || opts.text) };
  }

  // ── Observability: log auth flow events to relay ─────────────────────────────
  async function logToRelay(event: string, data: any) {
    try {
      await fetch(`${RELAY_URL}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event, ts: new Date().toISOString(), ...data })
      });
    } catch (_) {} // fire and forget
  }

  // ── Navigation ────────────────────────────────────────────────────────────────
  async function navigateAndWait(tabId: number, url: string): Promise<{ ok: boolean; url: string }> {
    await chrome.tabs.update(tabId, { url });
    if (chrome.runtime.lastError) throw new Error(chrome.runtime.lastError.message);
    return new Promise((resolve) => {
      function listener(updatedTabId: number, info: chrome.tabs.TabChangeInfo) {
        if (updatedTabId === tabId && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          setTimeout(() => resolve({ ok: true, url }), 600);
        }
      }
      chrome.tabs.onUpdated.addListener(listener);
      setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve({ ok: true, url }); }, 15000);
    });
  }

  function openTabAndWait(url: string): Promise<{ ok: boolean; tabId: number; url: string }> {
    return new Promise((resolve) => {
      chrome.tabs.create({ url, active: true }, (tab) => {
        const newTabId = tab.id!;
        function listener(updatedTabId: number, info: chrome.tabs.TabChangeInfo) {
          if (updatedTabId === newTabId && info.status === 'complete') {
            chrome.tabs.onUpdated.removeListener(listener);
            setTimeout(() => resolve({ ok: true, tabId: newTabId, url }), 600);
          }
        }
        chrome.tabs.onUpdated.addListener(listener);
        setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve({ ok: true, tabId: newTabId, url }); }, 15000);
      });
    });
  }

  // ── executeScript helper ──────────────────────────────────────────────────────
  async function execInTab(tabId: number, func: Function, args: any[], frameId: number | null = null) {
    const results = await chrome.scripting.executeScript({
      target: frameId != null ? { tabId, frameIds: [frameId] } : { tabId },
      func: func as any,
      args,
      world: 'MAIN'
    });
    return results?.[0]?.result;
  }

  // Resolve a step's `frame` (URL substring) to a frameId via an allFrames
  // sweep — no chrome.webNavigation permission needed, and it works for both
  // same-origin and OOPIF frames since host_permissions is <all_urls>.
  // Returns null when no frame matches; callers decide whether that's fatal
  // (wait_for polls instead, because dialog iframes load asynchronously).
  async function resolveFrameId(tabId: number, urlSubstring: string): Promise<number | null> {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => location.href,
        world: 'MAIN'
      });
      const hit = (results || []).find(r => r.frameId !== 0 && typeof r.result === 'string' && (r.result as string).includes(urlSubstring));
      return hit ? hit.frameId : null;
    } catch (_) {
      return null;
    }
  }

  function getSignatureTimeout(signatures: any[] = [], fallback = 2000) {
    const values: number[] = [];
    function visit(sig: any) {
      if (!sig) return;
      if (typeof sig.timeout === 'number') values.push(sig.timeout);
      if (Array.isArray(sig.any_of)) sig.any_of.forEach(visit);
    }
    signatures.forEach(visit);
    return values.length > 0 ? Math.max(...values) : fallback;
  }

  function resolveEntityNavigation(step: any, buffer: Record<string, any>) {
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

  async function evaluateActionOutcome(tabId: number, step: any, initialUrl: string, failureBaseline: Record<string, string | null>, responseBaseline: Record<string, string | null>, stateGraph: any = null, frameId: number | null = null) {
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
  async function executeStep(step: any, run: any) {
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
              const state = await execInTab(tabId, docsCommentDOM, ['bodyState']);
              if (!state || typeof state !== 'object') throw new Error('Cannot inspect body state');
              return state as { clickPoint: { x: number; y: number } | null; focused: boolean };
            },
            modalText: async () => {
              const text = await execInTab(tabId, docsCommentDOM, ['blockingModalText']);
              if (text === null || typeof text === 'string') return text;
              throw new Error('Cannot inspect blocking modal');
            },
            findState: async () => {
              const state = await execInTab(tabId, docsCommentDOM, ['findBoxState']);
              if (!state || typeof state !== 'object') throw new Error('Cannot inspect find box');
              return state as { visible: boolean; focused: boolean; current: number; total: number };
            },
            composerState: async composerToken => {
              const state = await execInTab(tabId, docsCommentDOM, ['composerState', '', composerToken]);
              if (!state || typeof state !== 'object') throw new Error('Cannot inspect composer');
              return state as { visible: boolean; focused: boolean; text: string };
            },
            composerCommentButtonPoint: async composerToken => {
              const point = await execInTab(tabId, docsCommentDOM, ['composerCommentButtonPoint', '', composerToken]);
              if (point === null || typeof point === 'object') return point as { x: number; y: number } | null;
              throw new Error('Cannot inspect comment button');
            },
            composerCancelButtonPoint: async composerToken => {
              const point = await execInTab(tabId, docsCommentDOM, ['composerCancelButtonPoint', '', composerToken]);
              if (point === null || typeof point === 'object') return point as { x: number; y: number } | null;
              throw new Error('Cannot inspect cancel button');
            },
            cardExactTextCount: async text => {
              const count = await execInTab(tabId, docsCommentDOM, ['cardExactTextCount', text]);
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

      if (a === 'attach_file') {
        // Put a local file into an <input type="file"> by its path (CDP DOM.setFileInputFiles),
        // so a 15 MB video never travels through the relay. src/attach-file.ts explains why.
        if (step.frame) throw new Error('attach_file does not support frame yet');
        const vars = { ...params, ...buffer };
        const selector = interpolate(step.selector || 'input[type="file"]', vars);
        const raw = step.files ?? step.file ?? step.value;
        const files = (Array.isArray(raw) ? raw : [raw]).map((f: any) => interpolate(String(f ?? ''), vars));
        await ensureDebugger(tabId);
        const r = await attachFiles((method, p) => chrome.debugger.sendCommand({ tabId }, method, p), selector, files.length === 1 ? files[0] : files, { timeoutMs: step.timeout || 10000 });
        return { stepId: step.stepId, action: a, status: 'ok', selector: r.selector, files: r.files, durationMs: Date.now() - t0 };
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

  // ── Overlay messaging helper ────────────────────────────────────────────────
  function sendOverlay(tabId: number, msg: any) {
    try { chrome.tabs.sendMessage(tabId, msg); } catch (_) {}
  }

  // Auth types:
  //   'sso_automatable' — Google/GitHub SSO, extension can click through (YeshID, many SaaS apps)
  //   'manual_required' — MFA/phone push, user must complete login (Okta, Azure AD, Duo-protected)
  //   'none'            — no auth needed or auth handled externally
  function getAuthConfig(payload: any, params: Record<string, any>) {
    return {
      baseUrl: params?.base_url || payload?.defaults?.base_url || DEFAULT_BASE_URL,
      // Auth type from site model, payload, or params — defaults to sso_automatable for backward compat
      authType:
        params?.auth_type ||
        payload?._meta?.auth?.type ||
        'sso_automatable',
      googleAccountEmail:
        params?.google_account_email ||
        params?.sso_email ||
        payload?._meta?.auth?.googleAccountEmail ||
        payload?.auth?.googleAccountEmail ||
        null,
    };
  }

  // ── Auth recovery ─────────────────────────────────────────────────────────────
  // Pauses chain execution, clicks SSO, selects Google account, waits for redirect back
  async function waitForAuth(tabId: number, runId: string, authConfig: { baseUrl?: string; googleAccountEmail?: string | null } = {}, authTimeoutMs: number = 120000): Promise<{ authenticated: boolean; waitMs: number }> {
    console.log('[Yeshie] Auth required — entering auth wait flow');
    const baseUrl = authConfig.baseUrl || DEFAULT_BASE_URL;
    const loginUrl = new URL('/login', baseUrl).toString();
    const googleAccountEmail = authConfig.googleAccountEmail || null;

    // Show overlay to user
    sendOverlay(tabId, {
      type: 'overlay_show',
      runId,
      taskName: '🔐 Session expired — logging in…',
      steps: [
        { stepId: 'auth-detect', label: 'Session expired detected', status: 'ok' },
        { stepId: 'auth-sso', label: 'Clicking Sign in with Google…', status: 'running' },
        { stepId: 'auth-account', label: 'Selecting Google account…', status: 'pending' },
        { stepId: 'auth-wait', label: 'Waiting for redirect back…', status: 'pending' }
      ]
    });

    // Step 1: Get to the YeshID login page and click Google SSO
    const authCheck = await execInTab(tabId, PRE_CHECK_AUTH, []);
    logToRelay('auth_check', { tabId, authCheck });
    if (!authCheck?.onLoginPage) {
      logToRelay('auth_navigate_to_login', { tabId, loginUrl });
      await navigateAndWait(tabId, loginUrl);
      await new Promise(r => setTimeout(r, 1000));
    }
    // Use Input.dispatchMouseEvent for isTrusted:true click (required for OAuth redirect)
    const findSsoExpr = `(function(){
      const btns = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      const b = btns.find(b => b.textContent?.toLowerCase().includes('sign in with google') || b.textContent?.toLowerCase().includes('google'));
      if (!b) return { reason: 'no google button', available: btns.map(b => b.textContent?.trim()).filter(Boolean).slice(0, 10) };
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: b.textContent?.trim(), tag: b.tagName };
    })()`;
    const ssoResult = await trustedMouseClick(tabId, findSsoExpr);
    logToRelay('auth_sso_click', { tabId, ssoResult, method: 'trustedMouseClick' });
    console.log('[Yeshie] SSO trusted click result:', ssoResult);
    if (!ssoResult.clicked) {
      // Fallback to el.click() via Runtime.evaluate
      const fallback = await execInTab(tabId, PRE_CLICK_SSO_BUTTON, []);
      logToRelay('auth_sso_click_fallback', { tabId, fallback });
      console.log('[Yeshie] SSO fallback result:', fallback);
    }
    sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: 'auth-sso', status: 'ok' });

    // Step 2: Wait for Google account chooser page to load, then click the right account
    sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: 'auth-account', status: 'running' });
    const t0 = Date.now();
    let googleAccountClicked = false;

    // Poll for Google OAuth page — SSO button click redirects the tab to accounts.google.com
    logToRelay('auth_poll_start', { tabId, googleAccountEmail });
    while (Date.now() - t0 < 30000 && !googleAccountClicked) {
      await new Promise(r => setTimeout(r, 1000));
      try {
        // Check current tab URL via chrome.tabs API
        const tab = await chrome.tabs.get(tabId);
        const tabUrl = tab?.url || '';
        logToRelay('auth_poll_url', { tabId, tabUrl: tabUrl.substring(0, 100), elapsed: Date.now() - t0 });
        console.log('[Yeshie] Auth polling, tab URL:', tabUrl);

        if (tabUrl.includes('accounts.google.com')) {
          logToRelay('auth_google_detected', { tabId, tabUrl });
          if (googleAccountEmail) {
            await new Promise(r => setTimeout(r, 1500)); // let the page render
            // Use trustedMouseClick for Google account selection (isTrusted required, cross-origin)
            const findAccountExpr = `(function(){
              let el = document.querySelector('[data-email="${googleAccountEmail}"]');
              if (!el) el = document.querySelector('[data-identifier="${googleAccountEmail}"]');
              if (!el) {
                const all = Array.from(document.querySelectorAll('div, span, li'));
                el = all.find(e => e.textContent?.includes('${googleAccountEmail}'));
              }
              if (!el) return { reason: 'account not found for ${googleAccountEmail}' };
              const r = el.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2, method: el.dataset?.email ? 'data-email' : el.dataset?.identifier ? 'data-identifier' : 'text-match' };
            })()`;
            logToRelay('auth_click_attempt', { tabId, email: googleAccountEmail, method: 'trustedMouseClick' });
            const clickResult = await trustedMouseClick(tabId, findAccountExpr);
            logToRelay('auth_click_result', { tabId, clickResult });
            console.log('[Yeshie] Google account trusted click result:', clickResult);
            googleAccountClicked = clickResult?.clicked || false;
            if (!googleAccountClicked) {
              // Fallback to CDP Runtime.evaluate el.click()
              logToRelay('auth_click_fallback', { tabId, email: googleAccountEmail });
              const fallback = await execViaCDP(tabId, PRE_CLICK_GOOGLE_ACCOUNT, [googleAccountEmail]);
              logToRelay('auth_click_fallback_result', { tabId, fallback });
              googleAccountClicked = fallback?.clicked || false;
            }
            if (googleAccountClicked) {
              sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: 'auth-account', status: 'ok' });
            }
          } else {
            console.log('[Yeshie] No google_account_email configured — waiting for manual account selection');
            sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: 'auth-account', status: 'pending', detail: 'Select your Google account manually' });
          }
        } else if (tabUrl.startsWith(baseUrl) && !isLoginUrl(tabUrl)) {
          // Already redirected back — SSO was auto-completed (cached session)
          googleAccountClicked = true;
          sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: 'auth-account', status: 'ok', detail: 'Auto-login' });
        }
      } catch (e: any) {
        console.log('[Yeshie] Auth poll error:', e.message);
      }
    }

    if (!googleAccountClicked) {
      console.log('[Yeshie] Could not click Google account — waiting for manual login');
    }

    // Step 3: Wait for the tab to return to YeshID authenticated
    sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: 'auth-wait', status: 'running' });
    while (Date.now() - t0 < authTimeoutMs) {
      try {
        const tab = await chrome.tabs.get(tabId);
        const tabUrl = tab?.url || '';
        // Check if we're back on the configured app (not login page)
        if (tabUrl.startsWith(baseUrl) && !isLoginUrl(tabUrl)) {
          // Verify DOM is ready with nav drawer
          const check = await execInTab(tabId, PRE_CHECK_AUTH, []);
          if (check?.authenticated) {
            console.log('[Yeshie] Auth recovered after', Date.now() - t0, 'ms');
            sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: 'auth-wait', status: 'ok' });
            await new Promise(r => setTimeout(r, 1500));
            return { authenticated: true, waitMs: Date.now() - t0 };
          }
        }
      } catch (e: any) {
        console.log('[Yeshie] Auth wait poll error:', e.message);
      }
      await new Promise(r => setTimeout(r, 2000));
    }

    console.log('[Yeshie] Auth timeout after', authTimeoutMs, 'ms');
    sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: 'auth-wait', status: 'error', detail: 'Login timed out' });
    return { authenticated: false, waitMs: Date.now() - t0 };
  }

  // Check if a URL indicates the user has been redirected to a login/auth page.
  // Covers multiple patterns:
  //   - YeshID: /login
  //   - Okta: /oauth2/v1/authorize (OAuth2 PKCE redirect)
  //   - Generic: /signin, /sign-in, /auth/*, /sso/*
  function isLoginUrl(url: string): boolean {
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

  // ── Chain runner ──────────────────────────────────────────────────────────────
  // Auto-discover the target tab if none provided.
  // Prefer a tab whose host matches params.base_url over the arbitrary active tab.
  // The active tab of the last-focused window is very often NOT the site the recipe
  // targets — grabbing it silently ran the whole chain against the wrong page (the
  // 2026-07 chatgpt.com silent-failure class). We only fall back to the active tab
  // when base_url isn't set or no matching tab exists.
  async function autoDiscoverRunTab(params: Record<string, any>): Promise<number> {
    let tabId = 0;
    const baseUrl = params?.base_url;
    // Normalize: chrome.tabs.query match patterns need `https://host/*` — a
    // trailing slash on base_url (e.g. "https://chatgpt.com/") would produce
    // an invalid "https://chatgpt.com//*" that matches nothing.
    const baseUrlForMatch = baseUrl ? String(baseUrl).replace(/\/+$/, '') : baseUrl;
    let baseHost: string | null = null;
    try { if (baseUrl) baseHost = new URL(baseUrl).hostname; } catch { /* malformed */ }
    const hostMatches = (u?: string) => {
      if (!u || !baseHost) return false;
      let h: string;
      try { h = new URL(u).hostname; } catch { return false; }
      if (h === baseHost) return true;
      // github.com recipes also run on subdomains (gist.github.com, etc.)
      if ((baseHost === 'github.com' || baseHost.endsWith('.github.com')) && (h === 'github.com' || h.endsWith('.github.com'))) return true;
      return false;
    };

    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });

    if (baseHost && !hostMatches(activeTab?.url)) {
      // Active tab is on the wrong site (or there's none) — look for a base_url-host tab.
      const queryUrl = (baseHost === 'github.com' || baseHost.endsWith('.github.com')) ? 'https://*.github.com/*' : `${baseUrlForMatch}/*`;
      const matching = await chrome.tabs.query({ url: queryUrl });
      // Prefer an active/focused matching tab, else the first matching tab.
      const chosen = matching.find(t => t.active) || matching[0];
      if (chosen?.id) {
        tabId = chosen.id;
        console.log('[Yeshie] Selected base_url-matching tab over active tab:', tabId, chosen.url);
      } else if (activeTab?.id) {
        tabId = activeTab.id;
        console.warn('[Yeshie] No tab on base_url host', baseHost, '— falling back to active tab:', tabId, activeTab.url);
      } else {
        throw new Error('No active tab found. Open a browser tab first.');
      }
    } else if (activeTab?.id) {
      tabId = activeTab.id;
      console.log('[Yeshie] Auto-discovered active tab:', tabId, activeTab.url);
    } else {
      // No active tab at all — last resort: any http tab (or base_url host tab).
      const allTabs = await chrome.tabs.query({ url: baseUrlForMatch ? `${baseUrlForMatch}/*` : 'https://*/*' });
      if (allTabs[0]?.id) {
        tabId = allTabs[0].id;
        console.log('[Yeshie] Found matching tab:', tabId, allTabs[0].url);
      } else {
        throw new Error('No active tab found. Open a browser tab first.');
      }
    }
    return tabId;
  }

  async function startRun(runId: string, payload: any, params: Record<string, any>, tabId: number) {
    if (!tabId) tabId = await autoDiscoverRunTab(params);
    const chain = payload.chain || [];
    const abstractTargets = JSON.parse(JSON.stringify(payload.abstractTargets || {}));
    const run = { runId, payload, params, tabId, abstractTargets, buffer: {} as any, stepIndex: 0, status: 'running', result: null as any, stepResults: [] as any[], resolvedTargets: [] as any[] };
    runs.set(runId, run);
    abortFlags.set(runId, false);
    const t0 = Date.now();
    logToRelay('chain_start', { runId, tabId, chainLength: chain.length, hasTrustedClick: typeof trustedClick === 'function', buildVersion: chrome.runtime.getManifest().version });

    // ── Pre-chain auth check ──────────────────────────────────────────────────
    // Before executing any steps, verify the user is authenticated.
    // Skip this check if:
    //   - the first step is already an assess_state (payload handles it)
    //   - the payload sets _meta.skipAuthCheck
    //   - authType is 'none' or 'manual_required' (no pre-chain auto-auth)
    //   - the current tab URL is on a different domain than the auth baseUrl
    //     (the chain's first navigate step will take us to the right site)
    const firstStepIsAssess = chain[0]?.action === 'assess_state';
    const skipAuthCheck = payload._meta?.skipAuthCheck === true;
    const authConfig = getAuthConfig(payload, params);

    // Site-aware auth: only run automated pre-chain auth for sso_automatable sites
    // where the current tab is on the auth domain
    const canAutoAuth = authConfig.authType === 'sso_automatable';
    let tabOnAuthDomain = true;
    try {
      const tab = await chrome.tabs.get(tabId);
      const tabHost = tab.url ? new URL(tab.url).hostname : '';
      const authHost = new URL(authConfig.baseUrl || DEFAULT_BASE_URL).hostname;
      tabOnAuthDomain = tabHost === authHost;
      if (!tabOnAuthDomain) {
        console.log(`[Yeshie] Tab domain (${tabHost}) differs from auth domain (${authHost}) — skipping pre-chain auth check`);
      }
    } catch (e) {
      console.log('[Yeshie] Could not determine tab URL for auth check, skipping:', e);
      tabOnAuthDomain = false;
    }

    if (!canAutoAuth && !firstStepIsAssess) {
      console.log(`[Yeshie] Auth type is '${authConfig.authType}' — skipping pre-chain automated auth (mid-chain detection still active)`);
    }

    if (!firstStepIsAssess && !skipAuthCheck && canAutoAuth && tabOnAuthDomain) {
      const preAuth = await execInTab(tabId, PRE_CHECK_AUTH, []);
      if (preAuth && !preAuth.authenticated) {
        const authResult = await waitForAuth(tabId, runId, authConfig);
        if (!authResult.authenticated) {
          run.status = 'failed';
          run.result = buildChainResult(run, t0, false, 'Authentication failed — user did not complete login within timeout');
          await chrome.storage.session.set({ [runId]: run.result });
          return;
        }
        // After auth recovery, we may need to navigate back to the right page
        // The first navigate step in the chain will handle this
      }
    }

    // Send overlay_show with step list
    sendOverlay(tabId, {
      type: 'overlay_show',
      runId,
      taskName: payload._meta?.description || 'Running task',
      steps: chain.map((s: any) => ({
        stepId: s.stepId,
        label: s.note || s.action + ' ' + (s.target || s.selector || s.text || ''),
        status: 'pending'
      }))
    });

    try {
      for (let i = 0; i < chain.length; i++) {
        // Abort check
        if (abortFlags.get(runId)) {
          // Mark remaining steps as skipped
          for (let j = i; j < chain.length; j++) {
            sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: chain[j].stepId, status: 'skipped' });
          }
          run.status = 'aborted';
          run.result = buildChainResult(run, t0, false, 'Aborted by user');
          await chrome.storage.session.set({ [runId]: run.result });
          break;
        }

        run.stepIndex = i;
        const step = chain[i];

        // Overlay: step running
        sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: step.stepId, status: 'running' });

        let res = await executeStep(step, run);

        // Mid-chain auth recovery: if a step reports auth_required, pause, recover, and retry
        // Only attempt auth recovery if the tab is on the auth domain (e.g. YeshID).
        // On non-YeshID sites, report the failure and let the caller handle it.
        if (res.status === 'auth_required') {
          let midChainAuthDomainMatch = false;
          try {
            const midTab = await chrome.tabs.get(tabId);
            const midTabHost = midTab.url ? new URL(midTab.url).hostname : '';
            const midAuthHost = new URL(authConfig.baseUrl || DEFAULT_BASE_URL).hostname;
            midChainAuthDomainMatch = midTabHost === midAuthHost;
          } catch { midChainAuthDomainMatch = false; }

          if (!midChainAuthDomainMatch) {
            // Non-YeshID-domain auth required — wait for user to manually authenticate
            // instead of running the YeshID SSO flow
            const requestedUrl = res.requestedUrl || res.url || '';
            let expectedHost = '';
            try { expectedHost = new URL(requestedUrl).hostname; } catch {}
            console.log(`[Yeshie] Mid-chain auth_required on non-auth domain (${expectedHost}) — waiting for manual login`);
            run.stepResults.push({ ...res, note: 'auth_required_manual_wait' });
            sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: step.stepId, status: 'running', detail: 'Session expired — please log in to continue…' });

            // Poll for user to complete login: tab should return to the expected domain
            const manualAuthTimeout = 120000;
            const manualAuthStart = Date.now();
            let manualAuthSuccess = false;
            while (Date.now() - manualAuthStart < manualAuthTimeout) {
              if (abortFlags.get(runId)) break;
              await new Promise(r => setTimeout(r, 2000));
              try {
                const pollTab = await chrome.tabs.get(tabId);
                const pollHost = pollTab.url ? new URL(pollTab.url).hostname : '';
                // User has logged in and returned to the expected domain (not on auth/login page)
                if (expectedHost && pollHost === expectedHost && !isLoginUrl(pollTab.url || '')) {
                  manualAuthSuccess = true;
                  break;
                }
              } catch { /* tab might be navigating */ }
            }

            if (!manualAuthSuccess) {
              run.status = 'failed';
              run.result = buildChainResult(run, t0, false, 'Manual authentication timed out — please log in and retry');
              await chrome.storage.session.set({ [runId]: run.result });
              sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: step.stepId, status: 'error', detail: 'Login timed out' });
              return;
            }

            console.log(`[Yeshie] Manual auth completed — resuming chain`);
            // Re-show the task overlay and retry the step
            sendOverlay(tabId, {
              type: 'overlay_show',
              runId,
              taskName: (payload._meta?.description || 'Running task') + ' (resumed after login)',
              steps: chain.map((s: any, idx: number) => ({
                stepId: s.stepId,
                label: s.note || s.action + ' ' + (s.target || s.selector || s.text || ''),
                status: idx < i ? 'ok' : idx === i ? 'running' : 'pending'
              }))
            });
            res = await executeStep(step, run);
            // Fall through to normal result handling below
          } else {
            // YeshID-domain auth recovery — use automated SSO flow
            run.stepResults.push({ ...res, note: 'auth_recovery_triggered' });
            sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: step.stepId, status: 'running', detail: 'Session expired — waiting for login…' });

            const authResult = await waitForAuth(tabId, runId, authConfig);
            if (!authResult.authenticated) {
              run.status = 'failed';
              run.result = buildChainResult(run, t0, false, 'Authentication failed mid-chain — login timed out');
              await chrome.storage.session.set({ [runId]: run.result });
              sendOverlay(tabId, { type: 'overlay_step_update', runId, stepId: step.stepId, status: 'error', detail: 'Login timed out' });
              return;
            }

            // Re-show the task overlay (auth overlay replaced it)
            sendOverlay(tabId, {
              type: 'overlay_show',
              runId,
              taskName: (payload._meta?.description || 'Running task') + ' (resumed)',
              steps: chain.map((s: any, idx: number) => ({
                stepId: s.stepId,
                label: s.note || s.action + ' ' + (s.target || s.selector || s.text || ''),
                status: idx < i ? 'ok' : idx === i ? 'running' : 'pending'
              }))
            });

            // Retry the step after auth recovery
            res = await executeStep(step, run);
          }
        }

        run.stepResults.push(res);

        // Overlay: step result
        sendOverlay(tabId, {
          type: 'overlay_step_update',
          runId,
          stepId: step.stepId,
          status: res.status === 'ok' || res.status === 'skipped' ? res.status : 'error',
          detail: res.error || null,
          durationMs: res.durationMs
        });

        if (res.selector && res.resolvedVia && step.target) {
          run.resolvedTargets.push({ abstractName: step.target, selector: res.selector, confidence: res.confidence || 0, resolvedVia: res.resolvedVia, resolvedAt: new Date().toISOString() });
        }

        const route = step.action === 'assess_state' && res.status === 'ok' ? routeAssessState(step, res) : { kind: 'continue' };
        if (route.kind === 'exit_success') {
          run.status = 'complete';
          run.result = buildChainResult(run, t0, true);
          await chrome.storage.session.set({ [runId]: run.result });
          return;
        }
        if (route.kind === 'fail') {
          res.status = 'error';
          res.error = route.message;
        }

        if (route.kind === 'branch') {
          const branchName = route.name as string;
          const branchSteps = payload.branches?.[branchName]?.steps || payload.branches?.[branchName] || [];
          for (const bStep of branchSteps) {
            const bRes = await executeStep(bStep, run);
            run.stepResults.push(bRes);
            if (haltsChain(bStep, bRes)) {
              run.status = 'failed';
              run.result = buildChainResult(run, t0, false, bRes.error);
              await chrome.storage.session.set({ [runId]: run.result });
              return;
            }
          }
        }

        if (haltsChain(step, res)) {
          run.status = 'failed';
          run.result = buildChainResult(run, t0, false, res.error);
          await chrome.storage.session.set({ [runId]: run.result });
          return;
        }
      }

      if (run.status !== 'aborted') {
        run.status = 'complete';
        run.result = buildChainResult(run, t0, true);
        await chrome.storage.session.set({ [runId]: run.result });
      }

    } catch (err: any) {
      run.status = 'failed';
      run.result = buildChainResult(run, t0, false, err.message);
      await chrome.storage.session.set({ [runId]: run.result });
    } finally {
      // Release debugger at end of chain (info bar disappears)
      await releaseDebugger();
      // Hide overlay after 3s delay
      abortFlags.delete(runId);
      setTimeout(() => sendOverlay(tabId, { type: 'overlay_hide', runId }), 3000);
    }
  }

  // ── Message handler ───────────────────────────────────────────────────────────

  // ── Split View ("Make split" in the side panel) ─────────────────────────────
  // The side panel closes itself first, so this runs in the worker. The split
  // is made on the Mac by the local relay (macOS Accessibility presses Chrome's
  // "New Split View with Current Tab"), so it always calls localhost, even in a
  // build whose RELAY_URL points elsewhere. Success is judged by splitViewId,
  // not by the relay's reply. A failure is kept in storage and shown the next
  // time the side panel opens, because the panel is closed by then.
  const LOCAL_RELAY_URL = 'http://localhost:3333';
  const SPLIT_ERROR_KEY = 'yeshie_split_error';

  async function makeSplit(windowId: number, tabIds: [number, number]) {
    const fail = async (error: string) => {
      await chrome.storage.local.set({ [SPLIT_ERROR_KEY]: { error, at: Date.now() } });
      chrome.action.setBadgeText({ text: '!', windowId }).catch(() => {});
      return { ok: false, error };
    };
    try {
      await chrome.sidePanel.close({ windowId });
    } catch { /* panel may already be closed */ }
    const windowTabs = await chrome.tabs.query({ windowId });
    const request = buildSplitRequest(windowTabs as any, tabIds);
    if (!request) return fail('Split cancelled: the two tabs are no longer selected with one of them active.');
    let relayResult: any = null;
    try {
      const resp = await fetch(`${LOCAL_RELAY_URL}/chrome/split`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      relayResult = await resp.json().catch(() => null);
    } catch (e: any) {
      return fail(`Split failed: the local relay is unreachable (${e?.message || e}).`);
    }
    for (let i = 0; i < 20; i++) {
      const tabs = await Promise.all(tabIds.map(id => chrome.tabs.get(id)));
      if (isSplitTogether(tabs as any)) {
        await chrome.storage.local.remove(SPLIT_ERROR_KEY);
        return { ok: true, splitViewId: (tabs[0] as any).splitViewId };
      }
      await new Promise(r => setTimeout(r, 150));
    }
    return fail(`Split failed: ${relayResult?.error || 'Chrome did not report a split view.'}`);
  }

  // Messages that start work, read results or reach the relay come only from
  // Yeshie's own pages (the side panel), never from a content script running
  // inside a web page. Content scripts may send only overlay, teach-progress
  // and recording events. Before 2026-11-17 any page could reach skill_run and
  // get_status through a postMessage bridge in content.ts.
  const EXTENSION_PAGE_ONLY = new Set([
    'skill_run', 'get_active_runs', 'get_status', 'abort',
    'chat_message', 'chat_feedback', 'chat_status', 'make_split',
    'teach_start', 'teach_goto', 'teach_end', 'record_toggle', 'record_status',
  ]);

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    // An extension page (side panel, or sidepanel.html opened in a tab) has a
    // chrome-extension:// sender URL; a content script has the web page's URL.
    const fromExtensionPage = typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
    // Jared bridge (src/jared-bridge.ts): requests from Jared's own pages, and the picker's answer.
    if (msg?.jared && typeof msg.jared === 'object') {
      handleJared(msg.jared, sender).then(sendResponse, (e) => sendResponse({ ok: false, why: String(e?.message || e) }));
      return true;
    }
    if (msg?.type === 'jared_picked') {
      if (!fromExtensionPage) { sendResponse({ error: 'jared_picked is not accepted from a web page' }); return false; }
      handlePicked(msg).then(sendResponse, () => sendResponse({ ok: false }));
      return true;
    }
    if (EXTENSION_PAGE_ONLY.has(msg?.type) && !fromExtensionPage) {
      sendResponse({ error: `${msg.type} is not accepted from a web page` });
      return false;
    }
    if (msg.type === 'skill_run') {
      const runId = crypto.randomUUID();
      const tabId = msg.tabId || sender.tab?.id;
      if (!tabId) { sendResponse({ error: 'No tabId' }); return true; }
      // Store lastRunId so page can recover it after navigation
      void rememberRunId(runId);
      startKeepalive();
      startRun(runId, msg.payload, msg.params || {}, tabId);
      sendResponse({ runId, status: 'started' });
      return true;
    }
    if (msg.type === 'get_active_runs') {
      const active = Array.from(runs.entries()).map(([id, r]) => ({ runId: id, status: r.status, stepIndex: r.stepIndex, totalSteps: r.payload?.chain?.length || 0 }));
      (async () => {
        const data = await chrome.storage.session.get('__yeshieLastRunId');
        sendResponse({ active, lastRunId: data.__yeshieLastRunId || null });
      })();
      return true;  // keep port open for async sendResponse
    }
    if (msg.type === 'get_status') {
      const run = runs.get(msg.runId);
      if (run) {
        sendResponse({ status: run.status, stepIndex: run.stepIndex, totalSteps: run.payload?.chain?.length || 0, result: run.result });
      } else {
        (async () => {
          const data = await chrome.storage.session.get(msg.runId);
          const result = data[msg.runId];
          sendResponse(result ? { status: 'complete', result } : { status: 'not_found' });
        })();
      }
      return true;
    }
    if (msg.type === 'abort') {
      const run = runs.get(msg.runId);
      if (run) { run.status = 'aborted'; runs.delete(msg.runId); }
      sendResponse({ aborted: true });
      return true;
    }
    if (msg.type === 'cancel_run') {
      const runId = msg.runId;
      if (runId && abortFlags.has(runId)) {
        abortFlags.set(runId, true);
      }
      sendResponse({ cancelled: true });
      return true;
    }
    if (msg.type === 'user_suggestion') {
      // Forward suggestion to relay for Claude to see
      if (socket && msg.runId && msg.suggestion) {
        socket.emit('user_suggestion', { runId: msg.runId, suggestion: msg.suggestion });
      }
      sendResponse({ received: true });
      return true;
    }
    if (msg.type === 'chat_message') {
      const { message, currentUrl, tabId, history } = msg;
      (async () => {
        try {
          const resp = await fetch(CHAT_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message, currentUrl, tabId, history: history || [] })
          });
          const data = await resp.json();
          sendResponse(data);
        } catch (e: any) {
          sendResponse({ type: 'error', error: e.message });
        }
      })();
      return true;
    }
    if (msg.type === 'chat_feedback') {
      (async () => {
        try {
          const resp = await fetch(CHAT_FEEDBACK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chatId: msg.chatId, rating: msg.rating, comment: msg.comment })
          });
          sendResponse(await resp.json());
        } catch (e: any) {
          sendResponse({ error: e.message });
        }
      })();
      return true;
    }
    if (msg.type === 'make_split') {
      makeSplit(msg.windowId, msg.tabIds)
        .then(sendResponse)
        .catch((err: any) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }
    if (msg.type === 'chat_status') {
      (async () => {
        try {
          const resp = await fetch(CHAT_STATUS_URL);
          sendResponse(await resp.json());
        } catch (e: any) {
          sendResponse({ listenerConnected: false, error: e.message });
        }
      })();
      return true;
    }
    if (msg.type === 'teach_start' || msg.type === 'teach_goto' || msg.type === 'teach_end') {
      handleTeachMessage(msg)
        .then(sendResponse)
        .catch((err: any) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    // Teach progress tracking — sent by content script, used to maintain restore point
    if (msg.type === 'teach_step_complete') {
      const tabId = sender.tab?.id;
      if (tabId !== undefined) {
        getTeachSession(tabId).then(session => {
          if (!session) return;
          const idx = msg.stepIndex ?? 0;
          session.currentStepIndex = Math.max(session.currentStepIndex, idx + 1);
          if (!session.stepOutcomes) session.stepOutcomes = [];
          session.stepOutcomes.push({
            index: idx,
            outcome: msg.outcome || 'done',
            ...(msg.reason ? { reason: msg.reason } : {}),
          });
          setTeachSession(tabId, session);
          if (session.guide?.guideId) {
            try {
              socket?.emit('teach_step', {
                guideId: session.guide.guideId,
                index: idx,
                outcome: msg.outcome || 'done',
                reason: msg.reason || null,
              });
            } catch { /* relay offline */ }
          }
        });
      }
      return false;
    }
    if (msg.type === 'teach_explain') {
      const tabId = sender.tab?.id;
      if (tabId !== undefined) {
        getTeachSession(tabId).then(session => {
          if (!session?.guide?.guideId) return;
          try {
            socket?.emit('teach_explain', {
              guideId: session.guide.guideId,
              stepIndex: msg.stepIndex,
              text: msg.text,
              url: msg.url,
              snapshot: msg.snapshot,
              at: new Date().toISOString(),
            });
          } catch { /* relay offline */ }
        });
      }
      return false;
    }
    if (msg.type === 'teach_exit' || msg.type === 'teach_skip') {
      const tabId = sender.tab?.id;
      if (tabId !== undefined) {
        getTeachSession(tabId).then(session => {
          if (session) finishTeachSession(tabId, session, msg.type === 'teach_exit' ? 'done' : 'skipped');
        });
      }
      return false;
    }
    if (msg.type === 'content_ready') return false; // sent by content scripts in builds before 1.0.0
    if (msg.type === 'observer_ready') {
      // A full page load restarts the content script with recording off. Keep a
      // recording going across it, and log the load as a navigation.
      const tabId = sender.tab?.id;
      if (recordingState.active && recordingState.episodeId && tabId != null) {
        const episodeId = recordingState.episodeId;
        chrome.tabs.sendMessage(tabId, { type: 'record_start', episodeId, resumed: true }).catch(() => {});
        let host = '';
        try { host = new URL(msg.url).hostname; } catch (_) { /* non-URL page */ }
        forwardToBridge({
          type: 'navigate', ts: new Date().toISOString(), surface: 'browser', app: 'Chrome',
          origin_or_bundle: host, event_type: 'navigate', episode_id: episodeId, url: msg.url, page_load: true,
        });
      }
      return false;
    }

    // ── Do-It-Once recording ────────────────────────────────────────────────────
    if (msg.type === 'record_toggle') {
      // Programmatic toggle (from relay or test)
      (async () => {
        await toggleRecording();
        sendResponse({ active: recordingState.active, episodeId: recordingState.episodeId });
      })();
      return true;
    }
    if (msg.type === 'record_status') {
      sendResponse({ active: recordingState.active, episodeId: recordingState.episodeId });
      return true;
    }
    if (msg.type === 'record_event') {
      // Content script forwards a captured DOM event
      if (msg.envelope) {
        forwardToBridge(msg.envelope);
      }
      return false;
    }
  });
});
