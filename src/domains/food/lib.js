// Food domain helpers: input parsing, name normalization/matching, rating aggregation, views.
// Pure functions except the `resolve*` helpers, which throw ToolError with candidates.
import { ToolError, localDate } from '../../core/tools.js';
import { fold } from '../../core/search.js';
import { perServingText } from './recipe-nutrition.js';
import { coordsText } from '../../core/maps.js';

export const DOMAIN = 'food';
export const STATUSES = ['visited', 'want_to_try', 'closed', 'avoid'];

// ---------- parsing (lenient: voice input) ----------

/** Array or "a, b; c" string -> trimmed, de-duplicated list. `lower` lowercases (cuisines, tags). */
export function toList(v, { lower = false, sep = /[,;\n]/ } = {}) {
  if (v === undefined || v === null || v === '') return [];
  const arr = Array.isArray(v) ? v : String(v).split(sep);
  const out = [];
  const seen = new Set();
  for (const x of arr) {
    if (x === null || x === undefined) continue;
    let s = String(x).trim();
    if (!s) continue;
    if (lower) s = s.toLowerCase();
    const k = s.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(s);
    }
  }
  return out;
}

export function union(a = [], b = []) {
  return toList([...(a || []), ...(b || [])], { lower: true });
}

/** 0-10 rating. Accepts 8, "8", "8/10", "4/5" (scaled to 8). */
export function parseRating(v, field = 'rating') {
  if (v === undefined || v === null || v === '') return undefined;
  let n;
  if (typeof v === 'number') n = v;
  else {
    const m = String(v).trim().match(/^(\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?))?/);
    if (!m) throw new ToolError(`${field} must be a number from 0 to 10 (got "${v}")`);
    n = Number(m[1]);
    if (m[2]) n = (n / Number(m[2])) * 10;
  }
  if (!Number.isFinite(n) || n < 0 || n > 10) {
    throw new ToolError(`${field} must be on a 0-10 scale (got ${v}). Convert other scales first, e.g. 4 out of 5 stars = 8.`);
  }
  return Math.round(n * 10) / 10;
}

/** Price level 1-4. Accepts 2, "2", "$$". */
export function parsePrice(v, field = 'price') {
  if (v === undefined || v === null || v === '') return undefined;
  let n = typeof v === 'number' ? v : /^\$+$/.test(String(v).trim()) ? String(v).trim().length : Number(String(v).trim());
  if (!Number.isInteger(n) || n < 1 || n > 4) throw new ToolError(`${field} must be a price level 1-4 ($ to $$$$), got "${v}"`);
  return n;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD in the owner's zone. Default today; accepts 'today', 'yesterday', ISO date-times. */
export function parseDate(v, ctx, field = 'date') {
  if (v === undefined || v === null || v === '') return localDate(ctx);
  const s = String(v).trim().toLowerCase();
  if (s === 'today' || s === 'tonight') return localDate(ctx);
  if (s === 'yesterday' || s === 'last night') return localDate(ctx, -1);
  if (DATE_RE.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}t/.test(s)) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) {
      return new Intl.DateTimeFormat('en-CA', { timeZone: ctx.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    }
  }
  throw new ToolError(`${field} must be YYYY-MM-DD (or "today"/"yesterday"), got "${v}"`);
}

/** Whole days between two YYYY-MM-DD dates (b - a). */
export function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

/** Shift a YYYY-MM-DD date by n days. */
export function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}

export function isHome(s) {
  return /^(home|at home|homemade|home ?cooked|my place|my house)$/i.test(String(s ?? '').trim());
}

// ---------- name normalization & matching ----------

// Words that carry no identity in a place/dish name ("the", "restaurant"...). Dropped on both sides.
const DROP = new Set(['the', 'a', 'an', 'and', 'n', 'at', 'of', 'restaurant', 'place', 'spot']);

function stem(t) {
  if (t.length <= 3 || !t.endsWith('s') || t.endsWith('ss')) return t;
  if (/(ches|shes|xes|sses)$/.test(t)) return t.slice(0, -2);
  if (t.endsWith('ies') && t.length > 4) return t.slice(0, -3) + 'y';
  return t.slice(0, -1);
}

/** Lowercase, accent-free, punctuation-free, singularized tokens. "Phở Hòa's" -> ['pho','hoa'] */
export function tokens(s) {
  const raw = fold(s)
    .replace(/['’`]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const kept = raw.filter((t) => !DROP.has(t));
  return (kept.length ? kept : raw).map(stem);
}

/** Compact identity key: "The In-N-Out" and "in and out" both -> "inout". */
export const nameKey = (s) => tokens(s).join('');

export function lev(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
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

function closeEnough(a, b) {
  const min = Math.min(a.length, b.length);
  if (min < 4) return false;
  return lev(a, b) <= (min >= 8 ? 2 : 1);
}

/** q matches t exactly, as a prefix (>=3 chars), or (fuzzy) within a small edit distance. */
function tokMatch(q, t, fuzzy = false) {
  if (q === t) return true;
  if (q.length >= 3 && t.startsWith(q)) return true;
  return fuzzy && closeEnough(q, t);
}

/**
 * How well `query` names a record called `name` (with `extra` text such as its area).
 * level 3 = exact (normalized), 2 = partial (every query word is in the name/extra, e.g. "el gordo"),
 * 1 = fuzzy (typo-level differences, or the name is contained in a longer query), null = no match.
 */
export function matchName(query, name, extra = '', { reverse = true } = {}) {
  const qk = nameKey(query);
  const nk = nameKey(name);
  if (!qk || !nk) return null;
  if (qk === nk) return { level: 3, score: 1 };
  const qt = tokens(query);
  const nt = tokens(name);
  const et = tokens(extra);
  const coverage = (fuzzy) => nt.filter((t) => qt.some((q) => tokMatch(q, t, fuzzy))).length / nt.length;
  const all = (fuzzy) =>
    qt.every((q) => nt.some((t) => tokMatch(q, t, fuzzy)) || et.some((t) => tokMatch(q, t, fuzzy))) &&
    qt.some((q) => nt.some((t) => tokMatch(q, t, fuzzy)));
  if (all(false)) return { level: 2, score: coverage(false) };
  if (all(true) || closeEnough(qk, nk)) return { level: 1, score: coverage(true) };
  if (reverse && nk.length >= 4 && nt.every((t) => qt.includes(t))) return { level: 1, score: nt.length / qt.length };
  return null;
}

/** Does a requested area ("downtown") fit a place's area/city/address? Missing info on either side fits. */
export function areaFits(wanted, place) {
  const want = tokens(wanted);
  if (!want.length) return true;
  const have = tokens([place.area, place.city, place.address].filter(Boolean).join(' '));
  if (!have.length) return true;
  return want.every((w) => have.some((h) => tokMatch(w, h, true))) || have.every((h) => want.includes(h));
}

/** Like areaFits, but a place with no location info does NOT fit (for filtering searches). */
export function areaMatches(wanted, place) {
  const want = tokens(wanted);
  if (!want.length) return true;
  const have = tokens([place.area, place.city, place.address, place.neighborhood].filter(Boolean).join(' '));
  return have.length > 0 && want.every((w) => have.some((h) => tokMatch(w, h, true)));
}

/** Does any of `values` (cuisines/tags/names) contain the wanted term? Lenient token match. */
export function termMatches(wanted, values) {
  const want = tokens(wanted);
  if (!want.length) return true;
  const have = tokens([].concat(values || []).filter(Boolean).join(' '));
  return want.every((w) => have.some((h) => tokMatch(w, h, false)));
}

export function placeLabel(p) {
  const where = [p.area, p.city].filter(Boolean).join(', ');
  return `${p.name}${where ? ` (${where})` : ''}${p.status && p.status !== 'visited' ? ` [${p.status}]` : ''} id=${p.id}`;
}

export function dishLabel(d) {
  return `${d.name} @ ${d.place_name || (d.source === 'home' ? 'home' : '?')} id=${d.id}`;
}

/**
 * Rank records against a spoken name. Returns matches sorted best-first: [{ rec, level, score }].
 * opts.area filters places by areaFits; opts.extra(rec) gives extra matchable text.
 */
export function rankMatches(records, query, { area, extra, reverse = true } = {}) {
  const out = [];
  for (const rec of records) {
    const m = matchName(query, rec.name, extra ? extra(rec) : '', { reverse });
    if (!m) continue;
    if (area && !areaFits(area, rec)) continue;
    out.push({ rec, ...m });
  }
  out.sort((a, b) => b.level - a.level || b.score - a.score);
  return out;
}

/**
 * Decide on one match or explain. Returns { rec, level } | { rec: null } (nothing close).
 * Throws ToolError listing candidates when ambiguous, or when only fuzzy matches exist and
 * `allowFuzzy` is false.
 *   what: 'place' | 'dish' | 'recipe'  label: (rec) => string  createHint: text appended when create is possible
 */
export function pickMatch(matches, query, { what, label, allowFuzzy = true, createHint = '' }) {
  if (!matches.length) return { rec: null };
  const top = matches[0].level;
  const same = matches.filter((m) => m.level === top);
  if (same.length === 1 && (top >= 2 || allowFuzzy)) return { rec: same[0].rec, level: top };
  const list = (same.length > 1 ? same : matches).slice(0, 8).map((m) => label(m.rec)).join('; ');
  if (same.length > 1) {
    throw new ToolError(
      `"${query}" matches several ${what === 'dish' ? 'dishes' : what + 's'}: ${list}. Ask the owner which one, then call again with the id${what === 'place' ? ' (or add area)' : ''}.${createHint}`
    );
  }
  throw new ToolError(`No exact ${what} named "${query}". Did you mean: ${list}? Call again with that id if so.${createHint}`);
}

// ---------- rating aggregation ----------
//
// Places, dishes and recipes keep a `history` of occasions: { date, rating?, explicit?, again?,
// visit_id? | cook_id?, via: 'visit'|'rate'|'cook'|'add'|'update', notes? }.
// Summary fields are recomputed from it after every change:
//   rating      = the LATEST rating by date (taste and kitchens change). For places, an overall
//                 rating the owner said out loud (explicit) wins over one derived from dish ratings.
//   avg_rating  = mean of all ratings; ratings_count = how many.
//   would_order_again (dish) / would_make_again (recipe) = latest stated value.
//   visit_count/last_visited, times_had/last_had, times_cooked/last_cooked = counts/latest dates.

const round1 = (n) => Math.round(n * 10) / 10;

export function mean(nums) {
  const xs = nums.filter((n) => typeof n === 'number');
  return xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : undefined;
}

function byDate(h) {
  return (h || []).map((e, i) => ({ e, i })).sort((a, b) => String(a.e.date).localeCompare(String(b.e.date)) || a.i - b.i).map((x) => x.e);
}

export function summarize(rec) {
  const h = byDate(rec.history);
  const out = { ...rec };
  for (const k of ['rating', 'avg_rating', 'ratings_count', 'would_order_again', 'would_make_again', 'visit_count', 'last_visited', 'first_visited', 'times_had', 'last_had', 'times_cooked', 'last_cooked']) delete out[k];
  const rated = h.filter((e) => typeof e.rating === 'number');
  const explicit = rated.filter((e) => e.explicit !== false);
  const pool = rec.type === 'place' && explicit.length ? explicit : rated;
  if (pool.length) {
    out.rating = pool.at(-1).rating;
    out.avg_rating = mean(rated.map((e) => e.rating));
    out.ratings_count = rated.length;
  }
  // A place ranked by comparison (src/core/ranking.js): its score from the ranking is its rating.
  if (rec.type === 'place' && typeof out.rank_score === 'number') out.rating = out.rank_score;
  const again = h.filter((e) => typeof e.again === 'boolean');
  if (rec.type === 'place') {
    const visits = h.filter((e) => e.visit_id);
    if (visits.length) {
      out.visit_count = visits.length;
      out.first_visited = visits[0].date;
      out.last_visited = visits.at(-1).date;
    }
  } else if (rec.type === 'dish') {
    const had = h.filter((e) => e.via === 'visit' || e.via === 'rate');
    if (had.length) {
      out.times_had = had.length;
      out.last_had = had.at(-1).date;
    }
    if (again.length) out.would_order_again = again.at(-1).again;
  } else if (rec.type === 'recipe') {
    const cooks = h.filter((e) => e.cook_id);
    out.times_cooked = cooks.length;
    if (cooks.length) out.last_cooked = cooks.at(-1).date;
    if (again.length) out.would_make_again = again.at(-1).again;
  }
  return out;
}

/** Correct the most recent rating (food_update), or add one if there is none. */
export function correctLatest(rec, field, value, day) {
  const h = (rec.history || []).map((e) => ({ ...e }));
  const ordered = byDate(h); // same entry objects, date order
  const pool = field === 'rating' ? ordered.filter((e) => typeof e.rating === 'number') : ordered;
  const patch = field === 'rating' ? { rating: value, explicit: true } : { [field]: value };
  const target = pool.at(-1);
  if (target) Object.assign(target, patch);
  else h.push({ date: day, via: 'update', ...patch });
  return { ...rec, history: h };
}

/** Fraction (0-1) of the words in `text` found in `values` (names, cuisines, tags, notes...). */
export function textHit(text, values) {
  const want = tokens(text).filter((t) => !FILLER.has(t));
  if (!want.length) return 0;
  const have = tokens([].concat(values || []).flat().filter(Boolean).join(' '));
  return want.filter((w) => have.some((h) => tokMatch(w, h, false))).length / want.length;
}

// Conversational filler stripped from search queries ("that good Thai place I liked").
export const FILLER = new Set(
  'i me my we our that this those good great best nice favorite favourite liked like loved love where what did do have had ate eat eating was were with some food something somewhere really very pretty one'.split(' ')
);

export function cleanQuery(q) {
  const words = String(q ?? '').split(/\s+/).filter((w) => w && !FILLER.has(w.toLowerCase().replace(/[^a-z]/g, '')) && !DROP.has(w.toLowerCase()));
  return words.join(' ');
}

// ---------- compact views (what tools return) ----------

function clean(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v) && !v.length) continue;
    out[k] = v;
  }
  return out;
}

export function placeView(p) {
  return clean({
    id: p.id, kind: 'place', name: p.name, area: p.area, city: p.city, address: p.address, coords: coordsText(p), cuisine: p.cuisine, price: p.price,
    status: p.status, rating: p.rating, ranked: typeof p.rank_score === 'number' || undefined, avg_rating: p.avg_rating, visit_count: p.visit_count, last_visited: p.last_visited,
    tags: p.tags, notes: p.notes, recommended_by: p.recommended_by, url: p.url, wishlist_added: p.status === 'want_to_try' ? p.wishlist_added : undefined,
  });
}

export function dishView(d, place) {
  return clean({
    id: d.id, kind: 'dish', name: d.name, place_id: d.place_id, place_name: place?.name ?? d.place_name, place_area: place?.area,
    source: d.source === 'home' ? 'home' : undefined, cuisine: d.cuisine, rating: d.rating, avg_rating: d.avg_rating, ratings_count: d.ratings_count,
    would_order_again: d.would_order_again, times_had: d.times_had, last_had: d.last_had, price: d.price, tags: d.tags, notes: d.notes,
  });
}

export function recipeView(r, { full = false } = {}) {
  return clean({
    id: r.id, kind: 'recipe', name: r.name, cuisine: r.cuisine, time_min: r.time_min, servings: r.servings, rating: r.rating,
    avg_rating: r.avg_rating, would_make_again: r.would_make_again, times_cooked: r.times_cooked, last_cooked: r.last_cooked,
    tags: r.tags, source_url: r.source_url, notes: r.notes, last_tweaks: r.last_tweaks,
    ingredients: full ? r.ingredients : undefined, steps: full ? r.steps : undefined,
    ingredient_count: !full && r.ingredients?.length ? r.ingredients.length : undefined,
    per_serving: full ? perServingText(r.nutrition) : undefined,
    nutrition_missing: full && r.nutrition?.per_serving ? r.nutrition.missing : undefined,
  });
}

// place_name / recipe_name on visits, dishes and cooks are a snapshot from when they were logged;
// views take the live place or recipe (when the caller has it) so a rename shows everywhere.

export function visitView(v, place) {
  return clean({
    id: v.id, kind: 'visit', date: v.date, place_id: v.place_id, place_name: place?.name ?? v.place_name, place_area: place ? place.area : v.place_area,
    dishes: (v.dishes || []).map((d) => clean({ name: d.name, said_as: d.said_as, rating: d.rating, would_order_again: d.would_order_again, notes: d.notes, dish_id: d.dish_id })),
    rating: v.rating, companions: v.companions, occasion: v.occasion, how: v.how, spend: v.spend, notes: v.notes,
  });
}

export function cookView(c, recipe) {
  return clean({
    id: c.id, kind: 'cooked', date: c.date, recipe_id: c.recipe_id, recipe_name: recipe?.name ?? c.recipe_name, rating: c.rating,
    would_make_again: c.would_make_again, tweaks: c.tweaks, notes: c.notes, companions: c.companions,
  });
}

export function viewOf(rec, opts) {
  if (rec.type === 'place') return placeView(rec);
  if (rec.type === 'dish') return dishView(rec, opts?.place);
  if (rec.type === 'recipe') return recipeView(rec, opts);
  if (rec.type === 'visit') return visitView(rec, opts?.place);
  if (rec.type === 'cook') return cookView(rec, opts?.recipe);
  return rec;
}

export { clean };
