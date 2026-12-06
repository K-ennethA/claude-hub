// Small, dependency-free search over materialized records.
// Text scoring is token overlap over the chosen fields (prefix matches count half),
// combined with exact filters and a date range. Good enough for personal-scale data
// (thousands of rows); Claude does the "smart" part on top of the results.

// Letters that do not decompose into a base letter plus accents.
const FOLD_LETTERS = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };

/**
 * Text for matching: lowercase, without accents ("Phở" -> "pho", "Crème Brûlée" -> "creme brulee",
 * "Smørrebrød" -> "smorrebrod"). Used on both sides of every text comparison: the store's SQL
 * prefilter (see find() in store.js), search() below, and the domains' own matching.
 */
export function fold(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[ßæœøłđðþı]/g, (c) => FOLD_LETTERS[c]);
}

/** Does `text` contain `part`, ignoring case and accents? */
export const foldIncludes = (text, part) => fold(text).includes(fold(part));

/** Words of a text, folded: letters and digits of any script. */
export function tokenize(s) {
  return fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function fieldText(rec, fields) {
  return fields
    .map((f) => {
      const v = rec[f];
      return Array.isArray(v) ? v.join(' ') : typeof v === 'object' && v ? JSON.stringify(v) : v;
    })
    .join(' ');
}

/** The date a record is "about": explicit date field, else when it was written. */
export function recordDate(rec) {
  return String(rec.date || rec.created_at || '');
}

/**
 * @param {object[]} records
 * @param {object} opts
 *   query:   free text (optional)
 *   fields:  fields to match text against (default: all string-ish fields)
 *   filters: { field: value | [values] } exact, case-insensitive; array fields match if they contain it
 *   since/until: ISO date bounds on recordDate (inclusive, compared as strings)
 *   limit:   default 25
 *   sort:    'relevance' (default when query) | 'newest' | 'oldest'
 */
export function search(records, opts = {}) {
  const { query, filters = {}, since, until, limit = 25 } = opts;
  const qTokens = tokenize(query);
  const sort = opts.sort || (qTokens.length ? 'relevance' : 'newest');

  const scored = [];
  for (const rec of records) {
    const d = recordDate(rec);
    if (since && d < since) continue;
    if (until && d.slice(0, until.length) > until) continue;

    let ok = true;
    for (const [k, want] of Object.entries(filters)) {
      if (want === undefined || want === null || want === '') continue;
      const wants = (Array.isArray(want) ? want : [want]).map((w) => String(w).toLowerCase());
      const have = rec[k];
      const haves = (Array.isArray(have) ? have : [have]).map((h) => String(h ?? '').toLowerCase());
      if (!wants.some((w) => haves.includes(w))) { ok = false; break; }
    }
    if (!ok) continue;

    let score = 0;
    if (qTokens.length) {
      const fields = opts.fields || Object.keys(rec).filter((k) => !['id', 'device', 'created_at', 'updated_at'].includes(k));
      const toks = tokenize(fieldText(rec, fields));
      const set = new Set(toks);
      for (const q of qTokens) {
        if (set.has(q)) score += 1;
        else if (toks.some((t) => t.startsWith(q) || q.startsWith(t) && t.length >= 3)) score += 0.5;
      }
      if (score === 0) continue;
      score /= qTokens.length;
    }
    scored.push({ rec, score });
  }

  scored.sort((a, b) => {
    if (sort === 'relevance' && b.score !== a.score) return b.score - a.score;
    const cmp = recordDate(a.rec).localeCompare(recordDate(b.rec));
    return sort === 'oldest' ? cmp : -cmp;
  });
  return scored.slice(0, limit).map(({ rec, score }) => (qTokens.length ? { ...rec, _score: +score.toFixed(2) } : rec));
}
// For "today" in the owner's time zone, use localDate(ctx) from ./tools.js.
