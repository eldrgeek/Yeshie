/**
 * src/page-helpers.ts holds the functions Yeshie runs inside the page. The extension
 * serialises each one through chrome.scripting.executeScript, so a helper that calls
 * another helper fails in the page with a ReferenceError. The embeddable SDK calls them
 * directly, where the same call would work, so the two hosts would silently disagree.
 *
 * KNOWN_CROSS_CALLS lists the calls that predate the move (found 2026-11-29 while
 * extracting the helpers for the SDK). Each sits behind an earlier return, so it only
 * runs on a fallback path. Fix one by inlining what it needs, then delete its entry.
 */
import { PAGE_HELPERS_FILE } from './runtime-source';
import * as helpers from '../../src/page-helpers.js';

const KNOWN_CROSS_CALLS: Record<string, string[]> = {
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
    const calls = [...new Set([...bodies[name].matchAll(/\b(PRE_\w+)\s*\(/g)].map((m) => m[1]))].filter((n) => n !== name);
    expect(calls.sort()).toEqual((KNOWN_CROSS_CALLS[name] || []).slice().sort());
  });

  it.each(Object.keys(helperBodies()))('%s survives serialisation (its source text compiles on its own)', (name) => {
    const fn = (helpers as any)[name] as Function;
    expect(() => new Function(`return (${fn.toString()});`)).not.toThrow();
  });
});
