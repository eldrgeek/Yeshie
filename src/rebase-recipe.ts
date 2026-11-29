// Point a recipe written for the real app at a copy of it: a Jared copy, a staging site, or a
// vendor's own dev server. Recipes name the live host in two places: absolute URLs
// ("https://app.yeshid.com/organization/people") and state-graph patterns
// ("app\\.yeshid\\.com"), plus the payload's `site` label. rebaseRecipe rewrites those, and nothing else, so the recipe runs
// unchanged in meaning on the copy.
//
// Mike asked for the embeddable SDK; written by Claude Opus 5.5, 2026-11-29.

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Returns a deep copy of `payload` with each origin in `from` replaced by `to`. */
export function rebaseRecipe<T>(payload: T, from: string[], to: string): T {
  const target = new URL(to);
  const pairs = from
    .map((f) => new URL(f))
    .filter((f) => f.origin !== target.origin)
    .map((f) => ({
      origin: f.origin,
      host: f.host,
      // How the host appears inside a regex string written in the recipe: app\.yeshid\.com
      hostRe: escapeRe(f.host),
      toHostRe: escapeRe(target.host),
    }));
  if (!pairs.length) return JSON.parse(JSON.stringify(payload));
  const fix = (s: string, key: string | null): string => {
    let out = s;
    for (const p of pairs) {
      out = out.split(p.origin).join(target.origin);
      if (key === 'pattern' || key === 'matches' || key === 'url_pattern') out = out.split(p.hostRe).join(p.toHostRe);
      if (key === 'site' && out === p.host) out = target.host;
    }
    return out;
  };
  const walk = (v: any, key: string | null): any => {
    if (typeof v === 'string') return fix(v, key);
    if (Array.isArray(v)) return v.map((x) => walk(x, null));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return walk(payload, null);
}
