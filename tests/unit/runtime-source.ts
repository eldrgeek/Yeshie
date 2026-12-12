/**
 * The runtime source that chain tests slice functions out of: background.ts followed by
 * src/run-step.ts and src/page-helpers.ts, re-indented two spaces with `export` removed so each PRE_* helper
 * reads exactly as it did when it lived inside background.ts's closure.
 *
 * executeStep moved to src/run-step.ts and the PRE_* helpers to src/page-helpers.ts on 2026-11-29 (embeddable SDK work), so
 * that the extension and the SDK share one copy. Tests that slice by header text
 * ('  function PRE_X(') keep working unchanged against this combined text.
 */
import { readFileSync } from 'fs';

export const BACKGROUND_FILE = readFileSync(new URL('../../packages/extension/src/entrypoints/background.ts', import.meta.url), 'utf8');
export const PAGE_HELPERS_FILE = readFileSync(new URL('../../src/page-helpers.ts', import.meta.url), 'utf8');
export const RUN_STEP_FILE = readFileSync(new URL('../../src/run-step.ts', import.meta.url), 'utf8');

/** A module's text as it read inside background.ts's closure: indented two spaces, no `export`. */
const asClosure = (file: string) => file
  .split('\n')
  .map((l) => (l.length ? '  ' + l.replace(/^export (async )?function /, (_m, a) => `${a || ''}function `) : l))
  .join('\n');

export const RUNTIME_SOURCE = `${BACKGROUND_FILE}\n${asClosure(RUN_STEP_FILE)}\n${asClosure(PAGE_HELPERS_FILE)}\n`;
