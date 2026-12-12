import { docsCommentDOM } from '../docs-comment-dom.js';
import { anchorComment } from '../anchor-comment.js';
import { keyRepeatCount, repeatedKeys, dragSelection } from '../../../../src/cdp-input.js';
import { io } from 'socket.io-client';
import { createResolvedTargetUpdate, createSurpriseEvidence } from '../../../../src/runtime-contract.js';
import { ContentStabilityTracker, expectedWaitState, quietMsOf, stateWaitMatched, waitStateGraph, wantsStable } from '../../../../src/wait-for.js';
import { assertFailureMessage, assertNeedsPage, evaluateAssert } from '../../../../src/assert-step.js';
import { buildResponse } from '../../../../src/respond-step.js';
import { describeOptions, pickOptionIndex } from '../../../../src/select-option.js';
import { pickRowIndex, rowScope } from '../../../../src/row-scope.js';
import { RUNTIME_FEATURES } from '../../../../src/runtime-features.js';
import { loadInstanceIdentity, captureInstanceState, watchInstanceState } from '../instance-state';
import { buildSplitRequest, isSplitTogether } from '../split-view';
import { startToolbarLogo } from '../toolbar-logo';
import { handleJared, handlePicked } from '../jared-bridge';
import {
  PRE_FIND_BY_LABEL, PRE_RESOLVE_TARGET, PRE_GUARDED_CLICK, PRE_CAPTURE_SIGNATURE_BASELINE, PRE_MATCH_RESPONSE_SIGNATURES, PRE_GUARDED_READ, PRE_SELECT_SNAPSHOT, PRE_SET_SELECT_INDEX, PRE_CLEAR_FIELD, PRE_SCROLL, PRE_PASTE_HTML, PRE_ROW_SNAPSHOTS, PRE_CLICK_NTH, PRE_PAGE_SNAPSHOT, PRE_CHECK_AUTH, PRE_WAIT_FOR_AUTH, PRE_CLICK_SSO_BUTTON, PRE_CLICK_GOOGLE_ACCOUNT, PRE_ASSERT_SNAPSHOT, PRE_ASSESS_STATE, PRE_ARM_MUTATION_OBSERVER, PRE_READ_MUTATIONS, PRE_FLUSH_UI, PRE_CLICK_PRESET, PRE_MATCH_WAIT_FOR, PRE_FIND_ROW_AND_CLICK, PRE_FIND_AND_CLICK_TEXT, PRE_SELECT_ENTITY, PRE_PAGE_RECON, PRE_CAPTURE_ENTITIES, PRE_RUN_DOMQUERY,
} from '../../../../src/page-helpers.js';
import { setRuntimeHost, executeStep, haltsChain, routeAssessState, isLoginUrl } from '../../../../src/run-step.js';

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

  // The step runner (src/run-step.ts) reaches Chrome only through this host. The embeddable
  // SDK installs its own host that works inside the vendor's page (packages/sdk).
  setRuntimeHost({
    execInTab: (tabId, fn, args, frameId = null) => execInTab(tabId, fn, args, frameId),
    resolveFrameId: (tabId, s) => resolveFrameId(tabId, s),
    navigateAndWait: (tabId, url) => navigateAndWait(tabId, url),
    openTabAndWait: (url) => openTabAndWait(url),
    ensureInputDebugger: (tabId, cancelled) => ensureInputDebugger(tabId, cancelled),
    trustedCoordClick: (tabId, opts) => trustedCoordClick(tabId, opts),
    trustedType: (tabId, selector, text, submit, frameId) => trustedType(tabId, selector, text, submit, frameId),
    isAborted: (runId) => !!abortFlags.get(runId),
    // socket is assigned when the relay connects, so read it at call time.
    notify: (message, title) => { socket.emit('notify', { message, title }); },
    chrome,
    docsCommentDOM,
    anchorComment,
  });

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

  // Helpers, page functions and executeStep live in src/run-step.ts and src/page-helpers.ts.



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
