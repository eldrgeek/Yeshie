/**
 * src/page-helpers.ts holds the functions Yeshie runs inside the page. The extension
 * serialises each one through chrome.scripting.executeScript, so a helper that calls
 * another helper fails in the page with a ReferenceError. The embeddable SDK calls them
 * directly, where the same call would work, so the two hosts would silently disagree.
 *
 * KNOWN_CROSS_CALLS lists calls still waiting for a fix (none now). Two such calls, found
 * 2026-11-29 while extracting the helpers for the SDK, were fixed with local copies.
 */
import { PAGE_HELPERS_FILE } from './runtime-source';
import * as helpers from '../../src/page-helpers.js';

const KNOWN_CROSS_CALLS: Record<string, string[]> = {};

/**
 * A helper may call another helper only through a local copy declared inside its own body
 * (fixed 2026-11-29: PRE_RESOLVE_TARGET holds PRE_FIND_BY_LABEL, PRE_MATCH_RESPONSE_SIGNATURES
 * holds PRE_ASSESS_STATE). Each local copy must match the export, so the two cannot drift.
 */
const LOCAL_COPIES: Record<string, string[]> = {
  PRE_RESOLVE_TARGET: ['PRE_FIND_BY_LABEL'],
  PRE_MATCH_RESPONSE_SIGNATURES: ['PRE_ASSESS_STATE'],
};

/** Each exported helper's source text, with comments stripped. */
function helperBodies(): Record<string, string> {
  const parts = PAGE_HELPERS_FILE.split(/\n(?=export (?:async )?function PRE_)/).slice(1);
  return Object.fromEntries(parts.map((p) => {
    const name = /function (PRE_\w+)/.exec(p)![1];
    const code = p.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
    return [name, code];
  }));
}

describe('page helpers stay self-contained', () => {
  const bodies = helperBodies();

  it('exports all 31 helpers the extension injects', () => {
    expect(Object.keys(bodies)).toHaveLength(31);
    for (const name of Object.keys(bodies)) expect(typeof (helpers as any)[name]).toBe('function');
  });

  it.each(Object.keys(helperBodies()))('%s calls no other helper (except known pre-existing calls)', (name) => {
    const local = new Set([...bodies[name].matchAll(/^\s+function (PRE_\w+)\(/gm)].map((m) => m[1]));
    const calls = [...new Set([...bodies[name].matchAll(/\b(PRE_\w+)\s*\(/g)].map((m) => m[1]))].filter((n) => n !== name && !local.has(n));
    expect(calls.sort()).toEqual((KNOWN_CROSS_CALLS[name] || []).slice().sort());
  });

  it.each(Object.entries(LOCAL_COPIES).flatMap(([host, copies]) => copies.map((c) => [host, c])))('%s holds a local copy of %s identical to the export', (host, copy) => {
    const src = PAGE_HELPERS_FILE;
    const exported = new RegExp(`^export function ${copy}\\([\\s\\S]*?^}$`, 'm').exec(src)![0].replace('export function', 'function');
    const hostSrc = new RegExp(`^export (?:async )?function ${host}\\([\\s\\S]*?^}$`, 'm').exec(src)![0];
    const inner = new RegExp(`^  function ${copy}\\([\\s\\S]*?^  }$`, 'm').exec(hostSrc)![0].split('\n').map((l) => l.replace(/^  /, '')).join('\n');
    expect(inner).toBe(exported);
  });

  it('the local copies work when the helper runs alone, as executeScript runs it', () => {
    document.body.innerHTML = '<div class="v-input"><label class="v-label">Nickname</label><input id="nick"></div>';
    const resolve = new Function(`return (${(helpers as any).PRE_RESOLVE_TARGET.toString()});`)();
    expect(resolve({ anchors: { labelText: 'nickname' } })).toMatchObject({ found: true, selector: '#nick' });
    const match = new Function(`return (${(helpers as any).PRE_MATCH_RESPONSE_SIGNATURES.toString()});`)();
    const graph = { nodes: { home: { signals: [{ type: 'url_matches', pattern: '.' }] } } };
    expect(match([{ type: 'state_reached', state: 'home' }], location.href, {}, graph)).toMatchObject({ matched: true, state: 'home' });
  });

  it.each(Object.keys(helperBodies()))('%s survives serialisation (its source text compiles on its own)', (name) => {
    const fn = (helpers as any)[name] as Function;
    expect(() => new Function(`return (${fn.toString()});`)).not.toThrow();
  });
});
