// The local planner: picks the recipe whose words best match the question.
// The hosted service replaces this with a model that also fills params; the contract is the same.
//
// Mike asked for the embeddable SDK; written by Claude Opus 5.5, 2026-11-29.

export interface Plan {
  recipe: any;
  params: Record<string, string>;
  /** 0 to 1: how sure the planner is. The ask box asks before running anything below 1. */
  confidence: number;
  why: string;
}

export interface ParamSpec { name: string; required: boolean; description?: string }

export function recipeId(p: any): string {
  return p?._meta?.id || p?._meta?.task || p?.runId || p?._meta?.title || 'recipe';
}

export function recipeTitle(p: any): string {
  return p?._meta?.title || p?._meta?.description || recipeId(p);
}

/** The params a recipe takes, from its params block and requiredParams list. */
export function recipeParams(p: any): ParamSpec[] {
  const block = p?.params || p?._meta?.params || {};
  const required = new Set<string>(p?._meta?.requiredParams || []);
  const names = new Set<string>([...Object.keys(block), ...required, ...(p?._meta?.optionalParams || [])]);
  return [...names]
    // A plain string that is not a {{template}} is a constant (base_url), not something to ask for.
    .filter((name) => !(typeof block[name] === 'string' && !/\{\{\w+\}\}/.test(block[name])))
    .map((name) => {
      const spec = block[name];
      const desc = typeof spec === 'string' ? undefined : spec?.description;
      return { name, required: required.has(name) || !!spec?.required, description: desc };
    });
}

const STOP = new Set(['how', 'do', 'i', 'a', 'an', 'the', 'to', 'can', 'you', 'please', 'my', 'for', 'in', 'of', 'and', 'me', 'with', 'new', 'is']);

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/[\s-]+/).filter((w) => w && !STOP.has(w));

export function planLocally(question: string, recipes: any[]): Plan | null {
  const q = new Set(words(question));
  if (!q.size) return null;
  let best: { p: any; score: number } | null = null;
  for (const p of recipes) {
    const hay = new Set(words(`${recipeId(p)} ${p?._meta?.title || ''} ${p?._meta?.description || ''}`));
    let score = 0;
    for (const w of q) if (hay.has(w) || [...hay].some((h) => h.startsWith(w) || w.startsWith(h))) score++;
    if (!best || score > best.score) best = { p, score };
  }
  if (!best || best.score === 0) return null;
  return {
    recipe: best.p,
    params: {},
    confidence: Math.min(1, best.score / q.size) * 0.9,
    why: `matched ${best.score} of ${q.size} words in "${recipeTitle(best.p)}"`,
  };
}
