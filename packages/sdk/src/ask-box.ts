// The "how do I..." box: a small panel in the corner of the vendor's app.
// The user types a question; the planner picks a recipe; the box shows what it will do and the
// params it needs; nothing runs until the user presses Do it. Shadow DOM keeps the app's CSS out.
//
// Mike asked for the embeddable SDK; written by Claude Opus 5.5, 2026-11-29.
import { recipeParams, recipeTitle, type Plan } from './planner.js';
import type { ChainResult } from './runner.js';

export interface AskBox {
  open(): void;
  progress(stepResult: any, index: number, total: number): void;
  done(result: ChainResult): void;
  element: HTMLElement;
}

const CSS = `
:host { all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; font: 14px/1.4 system-ui, -apple-system, Segoe UI, sans-serif; color: #1f2328; }
.fab { border: 0; border-radius: 22px; padding: 10px 16px; background: #1f6feb; color: #fff; font: inherit; cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,.2); }
.panel { width: min(340px, calc(100vw - 32px)); background: #fff; border: 1px solid #d0d7de; border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,.18); padding: 12px; }
.panel[hidden], .fab[hidden] { display: none; }
.row { display: flex; gap: 8px; }
input { flex: 1; font: inherit; padding: 7px 9px; border: 1px solid #d0d7de; border-radius: 8px; min-width: 0; }
button.go { font: inherit; padding: 7px 12px; border: 0; border-radius: 8px; background: #1f6feb; color: #fff; cursor: pointer; }
button.ghost { font: inherit; padding: 7px 12px; border: 1px solid #d0d7de; border-radius: 8px; background: #fff; cursor: pointer; }
.head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-weight: 600; }
.x { border: 0; background: none; font-size: 18px; cursor: pointer; color: #57606a; }
.out { margin-top: 10px; }
label { display: block; font-size: 12px; color: #57606a; margin: 8px 0 2px; }
.muted { color: #57606a; font-size: 12px; }
ol { padding-left: 18px; margin: 6px 0; max-height: 160px; overflow: auto; font-size: 12px; }
.ok { color: #1a7f37; } .bad { color: #cf222e; }
@media (prefers-color-scheme: dark) {
  :host { color: #e6edf3; } .panel { background: #161b22; border-color: #30363d; }
  input, button.ghost { background: #0d1117; color: #e6edf3; border-color: #30363d; } .muted, label, .x { color: #8b949e; }
}`;

export function mountAskBox(deps: {
  plan: (q: string) => Promise<Plan | null>;
  run: (recipe: any, params: Record<string, string>) => Promise<ChainResult>;
}): AskBox {
  const hostEl = document.createElement('yeshie-ask');
  const root = hostEl.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${CSS}</style>
    <button class="fab" part="fab">Ask how</button>
    <div class="panel" hidden role="dialog" aria-label="Ask this app">
      <div class="head"><span>Ask this app</span><button class="x" aria-label="Close">×</button></div>
      <form class="row"><input name="q" placeholder="How do I…" autocomplete="off" aria-label="Question"><button class="go">Ask</button></form>
      <div class="out" aria-live="polite"></div>
    </div>`;
  document.body.appendChild(hostEl);
  const $ = (s: string) => root.querySelector(s) as HTMLElement;
  const fab = $('.fab'), panel = $('.panel'), out = $('.out'), form = $('form') as HTMLFormElement;
  let list: HTMLOListElement | null = null;

  const open = () => { fab.hidden = true; panel.hidden = false; (form.elements.namedItem('q') as HTMLInputElement).focus(); };
  fab.onclick = open;
  $('.x').onclick = () => { panel.hidden = true; fab.hidden = false; };

  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

  form.onsubmit = async (e) => {
    e.preventDefault();
    const q = (form.elements.namedItem('q') as HTMLInputElement).value.trim();
    if (!q) return;
    out.innerHTML = '<span class="muted">Thinking…</span>';
    const plan = await deps.plan(q);
    if (!plan) { out.innerHTML = `<span class="muted">I don't know how to do that here yet.</span>`; return; }
    const params = recipeParams(plan.recipe);
    out.innerHTML = `<div><b>${esc(recipeTitle(plan.recipe))}</b></div>
      <div class="muted">${esc(plan.why)}</div>
      <form class="params">${params.map((p) => `<label>${esc(p.name.replace(/_/g, ' '))}${p.required ? ' *' : ''}</label>
        <input name="${esc(p.name)}" value="${esc(plan.params[p.name] || '')}" ${p.required ? 'required' : ''} placeholder="${esc(p.description || '')}">`).join('')}
        <div class="row" style="margin-top:10px"><button class="go" type="submit">Do it</button><button class="ghost" type="button" data-cancel>Cancel</button></div>
      </form>`;
    const pf = out.querySelector('form.params') as HTMLFormElement;
    (out.querySelector('[data-cancel]') as HTMLElement).onclick = () => { out.innerHTML = ''; };
    pf.onsubmit = (ev) => {
      ev.preventDefault();
      const values: Record<string, string> = {};
      for (const p of params) values[p.name] = (pf.elements.namedItem(p.name) as HTMLInputElement).value;
      out.innerHTML = `<div class="muted">Working…</div><ol></ol>`;
      list = out.querySelector('ol');
      deps.run(plan.recipe, values);
    };
  };

  return {
    element: hostEl,
    open,
    progress(r, i, n) {
      if (panel.hidden) open();
      if (!list) { out.innerHTML = `<div class="muted">Working…</div><ol></ol>`; list = out.querySelector('ol')!; }
      const li = document.createElement('li');
      const good = r.status === 'ok' || r.status === 'skipped';
      li.className = good ? 'ok' : 'bad';
      li.textContent = `${r.stepId} ${r.action || ''} — ${r.status}${r.error ? ': ' + r.error : ''}`;
      list!.appendChild(li);
      li.scrollIntoView({ block: 'nearest' });
      void i; void n;
    },
    done(result) {
      if (panel.hidden) open();
      const msg = document.createElement('div');
      msg.className = result.success ? 'ok' : 'bad';
      msg.textContent = result.success ? `Done: all ${result.stepsExecuted} steps finished.` : `Stopped: ${result.error}`;
      out.querySelector('.muted')?.remove();
      out.appendChild(msg);
      list = null;
    },
  };
}
