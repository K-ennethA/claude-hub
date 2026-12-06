// What the domains' `recap` hooks share: the period they get and a few ways of writing numbers
// in few words. See docs/DOMAINS.md ("A month or year in review") and src/domains/hub/recap.js.
//
// A hook is `recap: async (ctx, period) => ({ headline, highlights? }) | null` on a domain's
// default export. `period` is
//   { since, until, days, label, unit: 'year' | 'month' | 'range', partial, today,
//     prev: { since, until, label } }
// `until` is never after today (a year still going stops at today, and `partial` is true);
// `prev` is the period before, cut to the same number of days, for comparisons. `ctx.store` is
// read-only and sends the reads of every hook together (src/core/batch.js), so a hook starts all
// its reads at once (Promise.all) and only reads again for what it could not know before (names
// of its top records). Every number comes from SQL totals (group, runs, linkCounts) or short
// lists with a limit; never load a log.

/** 2140 -> "2,140"; 3.25 -> "3.3". */
export const num = (n, digits = 0) => (n === undefined || n === null || Number.isNaN(n) ? '?' : Number(n).toLocaleString('en-US', { maximumFractionDigits: digits }));

/** "3 workouts", "1 workout". */
export const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

/**
 * " (2025: 175)": the same number for the period before. "" when it had none, since nothing
 * logged then usually means the hub was not used yet, not a real zero.
 */
export const before = (p, n, digits = 0) => (n ? ` (${p.prev.label}: ${num(n, digits)})` : '');

/**
 * Counts from group() rows whose key may be an array field's JSON text ('["mexican","tacos"]'):
 * each element gets the row's count. `weight(row)` replaces the count (e.g. distinct titles).
 * Returns [[key, count], ...], biggest first.
 */
export function tally(rows, weight = (r) => r.count) {
  const out = new Map();
  for (const r of rows) {
    let keys = [r.key];
    if (typeof r.key === 'string' && r.key.startsWith('[')) {
      try {
        keys = JSON.parse(r.key);
      } catch {
        /* a plain value that starts with [ */
      }
    }
    for (const k of new Set(keys)) if (k !== null && k !== undefined && k !== '') out.set(k, (out.get(k) || 0) + weight(r));
  }
  return [...out].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
}

/** [[name, n], ...] -> "mexican 34, japanese 22, thai 10" (the first `n`). */
export const listTop = (pairs, n = 3, unit = '') => pairs.slice(0, n).map(([k, v]) => `${k} ${num(v)}${unit}`).join(', ');

/** A record's live name from getMany() results, by id. */
export const namesById = (recs, field = 'name') => new Map(recs.map((r) => [r.id, r[field]]));
