// Helpers for the media domain: name normalization and fuzzy title resolution (voice input is
// messy), genre/platform canonicalization, dates in the owner's time zone, and compact views.
import { ToolError, localDate } from '../../core/tools.js';
import { fold } from '../../core/search.js';

// ---------------------------------------------------------------- names

const NUMBER_WORDS = {
  one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
  eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17',
  eighteen: '18', nineteen: '19', twenty: '20',
  // Roman numerals common in sequel titles. "i" and "x" are left alone ("I, Tonya", "X-Men").
  ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9',
};
const TOKEN_ALIASES = { pt: 'part', vs: 'versus', '&': 'and', chap: 'chapter' };
const ARTICLES = new Set(['the', 'a', 'an']);
const STOPWORDS = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to']);

/** Lowercase, no accents/punctuation, number words as digits, leading article dropped. */
export function normalizeName(s) {
  const toks = fold(s)
    .replace(/&/g, ' and ')
    .replace(/\+/g, ' plus ')
    .replace(/['’`]/g, '') // "Grey's" -> "greys"
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((t) => NUMBER_WORDS[t] ?? TOKEN_ALIASES[t] ?? t);
  if (toks.length > 1 && ARTICLES.has(toks[0])) toks.shift();
  return toks.join(' ');
}

const compact = (norm) => norm.replace(/ /g, '');
const digitsOf = (norm) => norm.split(' ').filter((t) => /^\d+$/.test(t)).sort().join(',');

function levenshtein(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * How well a spoken/typed reference matches a stored title name, 0..1.
 * 1 = same name after normalization. Abbreviations ("office" for "The Office (US)") score high,
 * a more specific reference ("dune part two" vs stored "dune") scores low, typos score by edit
 * distance, and differing numbers (sequels, seasons) cap the score.
 */
export function nameScore(ref, name) {
  const rn = normalizeName(ref);
  const nn = normalizeName(name);
  const rc = compact(rn);
  const nc = compact(nn);
  if (!rc || !nc) return 0;
  if (rc === nc) return 1;
  let score = 0;
  if (rc.length >= 3 && nc.includes(rc)) score = Math.max(score, 0.6 + 0.35 * (rc.length / nc.length));
  if (nc.length >= 3 && rc.includes(nc)) score = Math.max(score, 0.4 + 0.3 * (nc.length / rc.length));
  if (Math.min(rc.length, nc.length) >= 4) score = Math.max(score, 1 - levenshtein(rc, nc) / Math.max(rc.length, nc.length));
  const rt = new Set(rn.split(' ').filter((t) => !STOPWORDS.has(t)));
  const nt = new Set(nn.split(' ').filter((t) => !STOPWORDS.has(t)));
  if (rt.size && nt.size) {
    const common = [...rt].filter((t) => nt.has(t)).length;
    score = Math.max(score, 0.85 * (common / Math.max(rt.size, nt.size)));
  }
  const rd = digitsOf(rn);
  const nd = digitsOf(nn);
  if (rd && nd && rd !== nd) score = Math.min(score, 0.3); // "John Wick 3" vs "John Wick 4"
  else if (rd && !nd) score = Math.min(score, 0.45); // asked for a numbered sequel of a stored title
  else if (!rd && nd) score = Math.min(score, 0.75); // "John Wick" for stored "John Wick: Chapter 4"
  return +score.toFixed(3);
}

export const AUTO_MATCH = 0.88; // fuzzy score that is accepted without asking, when unique
const UPSERT_ASK = 0.8; // add/log: between this and AUTO_MATCH, ask instead of creating a duplicate
const EXISTING_MIN = 0.5; // rate/update/remove: weakest match still considered

function describe(t) {
  const bits = [t.kind, t.year, t.status].filter(Boolean).join(', ');
  return `[${t.id}] ${t.name}${bits ? ` (${bits})` : ''}`;
}

function ambiguous(ref, cands, mode) {
  const list = cands.slice(0, 6).map(describe).join('; ');
  const extra = mode === 'upsert' ? ', or set new_title: true if it is a different title' : '';
  return new ToolError(`"${ref}" matches more than one title: ${list}. Ask the owner which one and pass its id as \`title\`${extra}.`);
}

/**
 * Find the title a reference points at.
 * @param {object[]} titles
 * @param {string} ref        a title name (any casing/punctuation) or a title id
 * @param {object} opts
 *   mode: 'existing' (must find one: throws if not found/ambiguous) or 'upsert' (returns null when it
 *         looks like a new title; throws when it is too close to call)
 *   kind, year: hints; titles whose known kind/year differ are not matches
 *   newTitle: upsert only; skip fuzzy matching (only an exact same name+year/kind still matches)
 */
export function resolveTitle(titles, ref, { mode = 'existing', kind, year, newTitle = false } = {}) {
  const raw = String(ref ?? '').trim();
  if (!raw) throw new ToolError('title is required (a name or an id)');
  const byId = titles.find((t) => t.id === raw);
  if (byId) return byId;

  // "Dune (2021)" -> year hint
  let name = raw;
  const m = raw.match(/^(.*\S)\s*\((\d{4})\)$/);
  if (m) {
    name = m[1];
    year = year ?? Number(m[2]);
  }
  const compatible = titles.filter((t) => (!kind || !t.kind || t.kind === kind) && (!year || !t.year || t.year === year));

  const key = compact(normalizeName(name));
  const exact = compatible.filter((t) => compact(normalizeName(t.name)) === key);
  if (exact.length > 1 && year) {
    const sameYear = exact.filter((t) => t.year === year);
    if (sameYear.length === 1) return sameYear[0];
  }
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw ambiguous(raw, exact, mode);
  if (mode === 'upsert' && newTitle) return null;

  const scored = compatible
    .map((t) => ({ t, s: nameScore(name, t.name) }))
    .filter((x) => x.s >= (mode === 'upsert' ? UPSERT_ASK : EXISTING_MIN))
    .sort((a, b) => b.s - a.s);
  const [first, second] = scored;
  if (mode === 'upsert') {
    if (!first) return null;
    if (first.s >= AUTO_MATCH && (!second || first.s - second.s >= 0.1)) return first.t;
    throw ambiguous(raw, scored.map((x) => x.t), mode);
  }
  if (first && (!second || (first.s >= AUTO_MATCH && first.s - second.s >= 0.1))) return first.t;
  if (scored.length > 1) throw ambiguous(raw, scored.map((x) => x.t), mode);
  const near = titles
    .map((t) => ({ t, s: nameScore(name, t.name) }))
    .filter((x) => x.s >= 0.3)
    .sort((a, b) => b.s - a.s)
    .slice(0, 4);
  const hint = near.length ? ` Closest: ${near.map((x) => describe(x.t)).join('; ')}.` : '';
  throw new ToolError(`No title matching "${raw}" in the media library.${hint} Use media_search to look it up, or media_add_title / media_log_watch to add it.`);
}

// ---------------------------------------------------------------- genres, platforms, lists

// The genre vocabulary is shared with books (src/core/genres.js).
export { canonGenre, genreMatches } from '../../core/genres.js';

/** Accept an array or a comma/slash separated string; trims, dedupes, drops empties. */
export function toList(v, canon = (x) => String(x).trim()) {
  if (v === undefined || v === null) return undefined;
  const arr = Array.isArray(v) ? v : String(v).split(/[,/;]/);
  const out = [];
  for (const x of arr) {
    const c = canon(x);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

export const platformKey = (p) => normalizeName(p).replace(/ /g, '');

// ---------------------------------------------------------------- owned media

// Formats a title can be owned in: 4k, blu-ray, dvd, digital, vhs; `owned` alone when the format is not known.
const FORMAT_SYNONYMS = [
  [/^(4k|uhd|4kuhd|uhd4k|4kbluray|4kuhdbluray|uhdbluray|ultrahd|ultrahdbluray)$/, '4k'],
  [/^(bluray|blueray|bd|blurays)$/, 'blu-ray'],
  [/^(dvd|dvds)$/, 'dvd'],
  [/^(digital|digitalcopy|digitally|moviesanywhere|itunes|vudu|fandango|fandangoathome|kaleidescape|googleplay|amazon|primevideo|appletv|apple|download|digitalhd|digital4k)$/, 'digital'],
  [/^(vhs|tape|videotape)$/, 'vhs'],
  [/^(owned|own|yes|true|physical|disc|disk)$/, 'owned'],
];
/** One owned format, synonyms mapped ("Blu ray", "UHD", "Movies Anywhere"); other words kept, lowercase. */
export function ownedFormat(v) {
  const s = String(v ?? '').trim().toLowerCase();
  const k = s.replace(/[^a-z0-9]+/g, '');
  if (!k) return undefined;
  return FORMAT_SYNONYMS.find(([re]) => re.test(k))?.[1] ?? s;
}
/** A title's `owned` list from an argument: formats, true (format unknown), or null/false/[]/"none" to clear (null). */
export function ownedList(v) {
  if (v === true) return ['owned'];
  if (v === null || v === false || /^\s*(none|no|false|not owned)?\s*$/i.test(Array.isArray(v) ? v.join('') : String(v))) return null;
  const list = toList(Array.isArray(v) ? v : String(v).split(/,|\/|;|&|\+|\band\b/i), ownedFormat);
  return list.length > 1 ? list.filter((f) => f !== 'owned') : list;
}
/** Whether a title passes an `owned` filter: true or "any" (owned at all), false (not owned), or a format. */
export function ownedMatches(t, want) {
  const have = t.owned || [];
  if (want === false || /^(no|none|false|not owned)$/i.test(String(want).trim())) return !have.length;
  if (want === true || /^(any|all|yes|true|owned)$/i.test(String(want).trim())) return have.length > 0;
  return have.includes(ownedFormat(want));
}

// ---------------------------------------------------------------- dates

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A day (YYYY-MM-DD) from user input; defaults to today in the owner's time zone. */
export function parseDay(input, ctx, field = 'date') {
  if (input === undefined || input === null || input === '') return localDate(ctx);
  const s = String(input).trim().toLowerCase();
  if (s === 'today' || s === 'tonight') return localDate(ctx);
  if (s === 'yesterday' || s === 'last night') return localDate(ctx, -1);
  const ago = s.match(/^(\d+)\s*days?\s*ago$/);
  if (ago) return localDate(ctx, -Number(ago[1]));
  if (DAY_RE.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'))) return s;
  const t = Date.parse(String(input));
  if (/^\d{4}-\d{2}-\d{2}t/.test(s) && !Number.isNaN(t)) return localDate({ ...ctx, now: () => new Date(t) });
  throw new ToolError(`${field} must be YYYY-MM-DD (or "today", "yesterday", "N days ago"); got "${input}"`);
}

export function addDays(day, n) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);

// ---------------------------------------------------------------- validation

export function checkRating(r, field = 'rating') {
  if (r === undefined || r === null) return r;
  if (r < 0 || r > 10) throw new ToolError(`${field} must be on a 0-10 scale (convert 5-star ratings by doubling); got ${r}`);
  return Math.round(r * 10) / 10;
}

export function checkYear(y) {
  if (y === undefined || y === null) return y;
  if (!Number.isInteger(y) || y < 1870 || y > 2100) throw new ToolError(`year must be a 4-digit release year; got ${y}`);
  return y;
}

export function prune(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) continue;
    out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------- progress

/** Sort key for a tv progress point; finishing a season sorts after all its episodes. */
export function progressKey(p) {
  if (!p || !p.season) return 0;
  return p.season * 1000 + (p.season_done ? 999 : p.episode ?? 0);
}

export function progressLabel(p) {
  if (!p || !p.season) return undefined;
  if (p.season_done) return `finished S${p.season}`;
  return p.episode ? `S${p.season}E${p.episode}` : `S${p.season}`;
}

/** Where to pick up next, e.g. "S3E1". */
export function nextUp(t) {
  const p = t.progress;
  if (t.kind !== 'tv' || !p || !p.season || t.status === 'finished') return undefined;
  if (p.season_done) {
    if (t.seasons && p.season >= t.seasons) return 'caught up (no newer season known)';
    return `S${p.season + 1}E1`;
  }
  return p.episode ? `S${p.season}E${p.episode + 1}` : undefined;
}
