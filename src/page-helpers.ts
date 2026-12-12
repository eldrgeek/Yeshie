// Page helpers: the functions Yeshie runs inside the page.
//
// Moved out of packages/extension/src/entrypoints/background.ts on 2026-11-29 so that two hosts
// can share them: the extension passes each one to chrome.scripting.executeScript (MAIN world),
// and the embeddable SDK (packages/sdk) calls them directly in the vendor's page.
//
// Rule: every PRE_* function must stay self-contained. executeScript serialises the function's
// source text, so a helper may not refer to anything outside its own body (no imports, no
// module-level constants, no other PRE_* helper). tests/unit/page-helpers.test.ts checks this.
//
// Mike asked for the embeddable SDK; extracted by Claude Opus 5.5, 2026-11-29.
/* eslint-disable */
// @ts-nocheck -- these bodies were type-loose inside background.ts; kept byte-for-byte.
// ── Pre-bundled functions ────────────────────────────────────────────────────
// Self-contained — passed as func to executeScript (MAIN world, no imports)

export function PRE_FIND_BY_LABEL(labelText: string) {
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

export function PRE_RESOLVE_TARGET(abstractTarget: any) {
  // Local copy of PRE_FIND_BY_LABEL: executeScript sends only this function's own text, so a
  // call to the exported helper fails in the page. tests/unit/page-helpers.test.ts keeps
  // this copy identical to the export.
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

export function PRE_GUARDED_CLICK(selector: string | null, buttonText: string | null) {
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

export function PRE_CAPTURE_SIGNATURE_BASELINE(signatures: any[] = []) {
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

export function PRE_MATCH_RESPONSE_SIGNATURES(signatures: any[] = [], initialUrl: string, baseline: Record<string, string | null> = {}, stateGraph: any = null) {
  // Local copy of PRE_ASSESS_STATE: executeScript sends only this function's own text, so a
  // call to the exported helper fails in the page. tests/unit/page-helpers.test.ts keeps
  // this copy identical to the export.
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

export function PRE_GUARDED_READ(candidates: string[]) {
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
export function PRE_SELECT_SNAPSHOT(selector: string) {
  const el = document.querySelector(selector) as HTMLSelectElement | null;
  if (!el) return { found: false };
  const tag = el.tagName.toLowerCase();
  if (tag !== 'select') return { found: true, tag };
  return { found: true, tag, value: el.value, options: Array.from(el.options).map((o) => ({ value: o.value, text: o.text })) };
}

export function PRE_SET_SELECT_INDEX(selector: string, index: number, expectedValue: string) {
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
export function PRE_CLEAR_FIELD(selector: string) {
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
export function PRE_SCROLL(selector: string | null, direction: string, amount: number) {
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
export async function PRE_PASTE_HTML(selector: string, html: string, text: string, replace: boolean) {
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
export function PRE_ROW_SNAPSHOTS(selector: string) {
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

export function PRE_CLICK_NTH(selector: string, index: number, scope: { mode: string; needles: string[] }) {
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

export function PRE_PAGE_SNAPSHOT() {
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

export function PRE_CHECK_AUTH() {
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

export async function PRE_WAIT_FOR_AUTH(timeoutMs: number = 120000) {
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

export function PRE_CLICK_SSO_BUTTON() {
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

export function PRE_CLICK_GOOGLE_ACCOUNT(email: string) {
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
export function PRE_ASSERT_SNAPSHOT(selector: string | null) {
  const href = window.location.href;
  if (!selector) return { href };
  const el = document.querySelector(selector);
  if (!el) return { href, elementFound: false, elementText: null };
  const tag = el.tagName.toLowerCase();
  const text = tag === 'input' || tag === 'textarea' ? (el as HTMLInputElement).value : el.textContent;
  return { href, elementFound: true, elementText: text ?? null };
}

export function PRE_ASSESS_STATE(stateGraph: any, order?: string[]) {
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

export function PRE_ARM_MUTATION_OBSERVER() {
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

export function PRE_READ_MUTATIONS(disconnect: boolean = true) {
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

export async function PRE_FLUSH_UI() {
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

export async function PRE_CLICK_PRESET(selector: string | null, buttonText: string | null, preset: string) {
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

export function PRE_MATCH_WAIT_FOR(step: any, selector: string | null, stateGraph: any) {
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

export function PRE_FIND_ROW_AND_CLICK(identifier: string) {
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

export async function PRE_FIND_AND_CLICK_TEXT(text: string, timeoutMs: number = 1500, exact: boolean = false) {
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

export async function PRE_SELECT_ENTITY(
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

export function PRE_PAGE_RECON() {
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

export function PRE_CAPTURE_ENTITIES(config: any = {}) {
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

export function PRE_RUN_DOMQUERY(code: string, params: Record<string, any>) {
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
