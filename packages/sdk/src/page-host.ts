// The SDK's RuntimeHost: runs Yeshie's shared step code inside the vendor's own page.
//
// Differences from the extension host, each by design (see packages/sdk/README.md):
//   - Page functions are called directly. Same-origin iframes are reached by re-creating the
//     function in the frame's window from its source text; cross-origin frames are refused.
//   - Input is synthetic (isTrusted is false). Typing uses the native value setter plus
//     input/change events, which React, Vue and Vuetify controlled inputs accept.
//   - A navigation that leaves the document saves the run to sessionStorage first; the SDK
//     resumes it on the next page load (runner.ts). A vendor router hook avoids the reload.
//   - No tabs: open_tab and activate_tab fail with a clear message.
//
// Mike asked for the embeddable SDK; written by Claude Opus 5.5, 2026-11-29.
import type { RuntimeHost } from '../../../src/run-step.js';

/** Return true from a memory router (the URL never changes), false when the app has no such screen. */
export type NavigateHook = (url: string) => void | boolean | Promise<void | boolean>;

export interface PageHostOptions {
  /** Called for in-app navigations, e.g. (url) => router.push(url). Without it, navigate reloads the page. */
  navigate?: NavigateHook;
  /** Called just before a full-page navigation, so the runner can save the run. */
  beforeUnload?: (url: string) => void;
  /** How long to wait for the page to settle after an in-app navigation. Default 400 ms. */
  settleMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Frames this page can reach: same-origin only. Index 0 is the top document. */
function reachableFrames(): Window[] {
  const out: Window[] = [window];
  const walk = (w: Window) => {
    for (let i = 0; i < w.frames.length; i++) {
      const f = w.frames[i];
      try {
        void f.location.href; // throws for a cross-origin frame
        out.push(f);
        walk(f);
      } catch { /* cross-origin: not reachable from the page */ }
    }
  };
  walk(window);
  return out;
}

function inFrame(frameId: number | null | undefined): Window {
  if (frameId == null || frameId === 0) return window;
  const w = reachableFrames()[frameId];
  if (!w) throw new Error(`frame ${frameId} is gone or is not same-origin`);
  return w;
}

/** Set a form control's value the way a person typing would, so framework bindings see it. */
export function setFieldValue(el: Element, text: string): void {
  const h = el as HTMLElement;
  h.focus();
  if ((h as HTMLElement).isContentEditable) {
    h.textContent = text;
    h.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    return;
  }
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
    : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
    : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, text); else (el as HTMLInputElement).value = text;
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function keyEvent(type: string, key: string, init: KeyboardEventInit = {}) {
  const target = (document.activeElement as HTMLElement) || document.body;
  target.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...init }));
}

function findByText(doc: Document, text: string, exact: boolean): HTMLElement | null {
  const want = text.trim().toLowerCase();
  const els = Array.from(doc.querySelectorAll('button, a, [role="button"], [role="menuitem"], [role="tab"], input[type="submit"], label, li'));
  const visible = (e: Element) => !!((e as HTMLElement).offsetParent || (e as HTMLElement).getClientRects().length);
  for (const e of els) {
    const t = ((e as HTMLElement).innerText || e.textContent || (e as HTMLInputElement).value || '').trim().toLowerCase();
    if (visible(e) && (exact ? t === want : t.includes(want))) return e as HTMLElement;
  }
  return null;
}

/** A synthetic click with the pointer events a real click fires first. */
export function syntheticClick(el: HTMLElement): void {
  el.scrollIntoView?.({ block: 'center' });
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
    const Ctor = type.startsWith('pointer') && typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window }));
  }
  el.click();
}

/** A minimal stand-in for the chrome.* calls the runner makes for keys and platform. */
function chromeShim() {
  return {
    runtime: {
      getPlatformInfo: async () => ({ os: /Mac|iPhone|iPad/.test(navigator.platform) ? 'mac' : 'win' }),
    },
    debugger: {
      sendCommand: async (_target: unknown, method: string, p: any = {}) => {
        if (method === 'Input.dispatchKeyEvent') {
          const type = p.type === 'keyUp' ? 'keyup' : 'keydown';
          keyEvent(type, p.key || '', { code: p.code, shiftKey: !!(p.modifiers & 8), metaKey: !!(p.modifiers & 4), ctrlKey: !!(p.modifiers & 2), altKey: !!(p.modifiers & 1) });
          if (type === 'keydown' && p.text && document.activeElement) {
            const el = document.activeElement as HTMLInputElement;
            if ('value' in el) setFieldValue(el, (el.value || '') + p.text);
          }
          return {};
        }
        if (method === 'Input.insertText') {
          const el = document.activeElement as HTMLInputElement;
          if (el && 'value' in el) setFieldValue(el, (el.value || '') + (p.text || ''));
          return {};
        }
        throw new Error(`${method} needs the Yeshie extension (it is a browser-level command)`);
      },
    },
    tabs: new Proxy({}, { get: () => { throw new Error('tabs need the Yeshie extension; the SDK runs inside one page'); } }),
    windows: new Proxy({}, { get: () => { throw new Error('windows need the Yeshie extension; the SDK runs inside one page'); } }),
  };
}

export function createPageHost(opts: PageHostOptions = {}, aborted: Set<string> = new Set()): RuntimeHost {
  const settleMs = opts.settleMs ?? 400;
  return {
    async execInTab(_tabId, fn, args = [], frameId = null) {
      const w = inFrame(frameId);
      if (w === window) return await (fn as any)(...args);
      // Re-create the function in the frame's realm so `document` and `window` mean the frame.
      const local = (w as any).Function(`return (${fn.toString()});`)();
      return await local(...JSON.parse(JSON.stringify(args)));
    },

    async resolveFrameId(_tabId, urlSubstring) {
      const frames = reachableFrames();
      const i = frames.findIndex((f, idx) => idx > 0 && f.location.href.includes(urlSubstring));
      return i > 0 ? i : null;
    },

    async navigateAndWait(_tabId, url) {
      const target = new URL(url, location.href);
      if (target.origin !== location.origin) {
        throw new Error(`navigate to another origin (${target.origin}) needs the Yeshie extension`);
      }
      if (opts.navigate) {
        const handled = await opts.navigate(target.pathname + target.search + target.hash);
        // A memory router (the URL never changes) returns true: it has routed, so don't wait on the URL.
        if (handled === true) { await sleep(settleMs); return { ok: true, url: target.href }; }
        if (handled === false) throw new Error(`the app has no screen for ${target.pathname}`);
        const t0 = Date.now();
        while (location.href !== target.href && Date.now() - t0 < 5000) await sleep(50);
        await sleep(settleMs);
        return { ok: location.href === target.href, url: location.href };
      }
      if (target.href === location.href) return { ok: true, url: location.href };
      // Full page load: the runner saves the run, then the next page resumes it.
      opts.beforeUnload?.(target.href);
      location.assign(target.href);
      return new Promise(() => { /* this document is going away */ });
    },

    async openTabAndWait() {
      throw new Error('open_tab needs the Yeshie extension; the SDK runs inside one page');
    },

    async ensureInputDebugger() { return { ok: true }; },

    async trustedCoordClick(_tabId, o: any) {
      const w = inFrame(o?.frameId);
      const doc = w.document;
      const t0 = Date.now();
      let el: HTMLElement | null = null;
      while (!el && Date.now() - t0 < (o?.timeoutMs ?? 5000)) {
        el = o?.selector ? (doc.querySelector(o.selector) as HTMLElement | null) : null;
        if (!el && o?.text) el = findByText(doc, o.text, !!o.exact);
        if (!el) await sleep(100);
      }
      if (!el) return { ok: false, error: `nothing to click for ${o?.selector || JSON.stringify(o?.text)}` };
      syntheticClick(el);
      return { ok: true, synthetic: true, tag: el.tagName.toLowerCase() };
    },

    async trustedType(_tabId, selector, text, submit = false, frameId = null) {
      const doc = inFrame(frameId).document;
      const el = doc.querySelector(selector);
      if (!el) throw new Error(`type: no element for ${selector}`);
      setFieldValue(el, text);
      if (submit) { keyEvent('keydown', 'Enter'); keyEvent('keyup', 'Enter'); }
      else (el as HTMLElement).dispatchEvent(new FocusEvent('blur', { bubbles: false }));
      return { ok: true, synthetic: true };
    },

    isAborted: (runId) => aborted.has(runId),
    notify: (message, title) => { console.info('[Yeshie]', title || '', message); },
    chrome: chromeShim(),
  };
}
