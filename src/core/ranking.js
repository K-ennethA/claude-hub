// Ranking by comparison, as in Beli: the owner says how a place was (liked it, it was fine, didn't
// like it), then answers a few "better or worse than X?" questions, found by binary search within
// that tier, so about log2(n) questions. Restaurants are one ranking (food); places are ranked
// within their category (museums with museums).
//
// The order and the 0-10 scores
//   Tiers: liked 7-10, fine 4-6.9, didn't like 0-3.9 (tierOf). A ranking is every place of the
//   kind with a score, best first:
//   - compared places (ranked by comparison) carry `rank_score`, and their `rating` is that score,
//     so every tool that reads ratings (food_recommend, search, favorites, recaps) sees the rank;
//   - places only rated by hand are anchors: their own rating is their score, and they sit in the
//     order by it. So hand ratings keep their meaning and seed the ranking: the first questions
//     compare with them, one per whole number ("Lotus Thai, like 6 others rated about 8").
//   A place ranked between two neighbours gets its score from the run of compared places it lands
//   in, spaced evenly between the anchors (or the tier's bounds) on either side: alone between a 9
//   and an 8 it is 8.5. Only that run is rescored, in the same write, so ranking one place never
//   touches a hand rating and usually rewrites a few records (all of a tier when nothing in it was
//   rated by hand, as in Beli).
//
// Storage: the compared places are on a list (src/core/lists.js), `li_rank-restaurants` or
// `li_rank-<category>`, in order (`in_list` links with fractional positions: a place goes between
// its neighbours with one link write; the list is renumbered when a gap runs out or the order was
// changed by hand). hub_lists shows it like any list. `rank_score` on the place is the truth: a
// link of a place without one is dropped on the next ranking write, a compared place without a
// link is put back on it.
//
// The conversation is stateless: each answer carries a `step` ("l.0.5.9.k2x9": tier, the search's
// bounds, how many places it searches and a hash of them and the place), passed back with the
// owner's answer. Nothing is written until the place lands, and that write (the place, its run and
// its link) is one change in the log, undone as one by hub_changes.
import { ToolError } from './tools.js';
import { LISTS } from './lists.js';

export const TIERS = ['liked', 'fine', 'disliked'];
const BOUNDS = { liked: [7, 10], fine: [4, 7], disliked: [0, 4] };
const MAX = { liked: 10, fine: 6.9, disliked: 3.9 }; // after rounding a score stays in its tier
const TIER_WORDS = { liked: 'liked', fine: 'fine', disliked: "didn't like" };
export const ANSWERS = ['better', 'worse', 'same', 'stop'];
const READ_LIMIT = 500;

export const tierOf = (s) => (s >= 7 ? 'liked' : s >= 4 ? 'fine' : 'disliked');
const r1 = (n) => Math.round(n * 10) / 10;
const scoreIn = (tier, s) => Math.min(MAX[tier], Math.max(BOUNDS[tier][0], r1(s)));
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));

/** The unlink that takes a place off its ranking list (for a tool that replaces its rank with a hand rating). */
export const unrankLink = (kind, id) => ({ from: [kind.domain, id], to: [LISTS, kind.list.id], rel: 'in_list' });

/** For a logging answer: a note when a rated visit puts a ranked place in another tier, else undefined. */
export function rerankNote(place, rating, tool) {
  if (typeof place?.rank_score !== 'number' || typeof rating !== 'number') return undefined;
  const was = tierOf(place.rank_score);
  if (tierOf(rating) === was) return undefined;
  return `Ranked ${place.rank_score} (${TIER_WORDS[was]}); this visit says ${TIER_WORDS[tierOf(rating)]}. To move it, ${tool} with rank.`;
}

// ---------------------------------------------------------------- reading

/**
 * The ranking of a kind: the catalog of the kind (only what ranking needs), the list's links (for
 * positions) and the list record. Three queries.
 * kind: { domain, list: { id, name, description }, noun, where, fields, scored(record, score) }
 */
async function load(store, kind, extraFields = []) {
  const fields = [...new Set(['name', 'rating', 'rank_score', 'visit_count', 'last_visited', 'status', ...kind.fields, ...extraFields])];
  const [places, links, list] = await Promise.all([
    store.list(kind.domain, { type: 'place', where: kind.where, fields, all: true }),
    store.related(LISTS, kind.list.id, { dir: 'in', rel: 'in_list', domains: [kind.domain], type: 'place', fields: [], limit: READ_LIMIT }),
    store.get(LISTS, kind.list.id),
  ]);
  return { places, links: new Map(links.map((l) => [l.id, l])), list };
}

/** Entries of each tier, best first: compared places by score (then position), anchors merged in by rating. */
function tiersOf(state, excludeId) {
  const compared = [];
  const anchors = [];
  for (const p of state.places) {
    if (p.id === excludeId) continue;
    if (typeof p.rank_score === 'number') compared.push({ p, score: p.rank_score, compared: true, pos: state.links.get(p.id)?.position, below: !!state.links.get(p.id)?.link?.below });
    else if (typeof p.rating === 'number') anchors.push({ p, score: p.rating, compared: false });
  }
  const byPos = (a, b) => (a.pos ?? Infinity) - (b.pos ?? Infinity);
  compared.sort((a, b) => b.score - a.score || byPos(a, b) || a.p.id.localeCompare(b.p.id));
  anchors.sort((a, b) => b.score - a.score || (b.p.visit_count || 0) - (a.p.visit_count || 0) || a.p.id.localeCompare(b.p.id));
  const tiers = { liked: [], fine: [], disliked: [] };
  let i = 0;
  let j = 0;
  while (i < compared.length || j < anchors.length) {
    // At an equal score a compared place comes first, unless it was ranked below that rating (link data `below`).
    const c = compared[i];
    const e = j >= anchors.length || (c && (c.score > anchors[j].score || (c.score === anchors[j].score && !c.below))) ? compared[i++] : anchors[j++];
    tiers[tierOf(e.score)].push(e);
  }
  return tiers;
}

/**
 * What a binary search steps over: each compared place, and each run of anchors rated about the
 * same (same whole number), asked about through its best known member.
 */
function unitsOf(entries) {
  const units = [];
  entries.forEach((e, i) => {
    const last = units.at(-1);
    if (!e.compared && last && !last.compared && Math.round(last.score) === Math.round(e.score)) {
      last.size++;
      const r = last.rep.p;
      if ((e.p.visit_count || 0) > (r.visit_count || 0) || ((e.p.visit_count || 0) === (r.visit_count || 0) && String(e.p.last_visited || '') > String(r.last_visited || ''))) last.rep = e;
    } else units.push({ compared: e.compared, start: i, size: 1, rep: e, score: e.score });
  });
  return units;
}

function hashOf(units, id) {
  let h = 0x811c9dc5;
  const s = `${id}|${units.map((u) => (u.compared ? u.rep.p.id : `${u.rep.p.id}+${u.size}`)).join(',')}`;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36).slice(-4);
}

const stepOf = (tier, lo, hi, units, id) => `${tier[0]}.${lo}.${hi}.${units.length}.${hashOf(units, id)}`;
const STEP = /^([lfd])\.(\d{1,4})\.(\d{1,4})\.(\d{1,4})\.([a-z0-9]{1,8})$/;
const TIER_OF_LETTER = { l: 'liked', f: 'fine', d: 'disliked' };

function parseStep(s) {
  const m = STEP.exec(String(s ?? '').trim());
  if (!m) return null;
  const [lo, hi, n] = [Number(m[2]), Number(m[3]), Number(m[4])];
  return lo < hi && hi <= n ? { tier: TIER_OF_LETTER[m[1]], lo, hi, n, hash: m[5] } : null; // a step always has someone left to ask about
}

const fmt = (n) => String(r1(n));

// ---------------------------------------------------------------- the conversation

/**
 * One turn of ranking place `x` (a record of kind.domain with at least id and name):
 *   { tier }                 start: 'liked' | 'fine' | 'disliked', or 'none' to take it out
 *   { step, answer }         the owner's answer to the last question (better, worse, same, stop)
 *   { step }                 the same question again
 * Returns { rank: { id, place, tier, ask, step, questions_left } } while there is something to ask,
 * else the place lands: { message, ranked: { id, score, tier, position, of }, rescored? }.
 * Three queries a question; two more to land (the records it rescores, then one write).
 */
export async function rankPlace(ctx, kind, x, { tier, step, answer } = {}) {
  if (ctx.grant) throw new ToolError('Ranking is for the owner only.');
  if (tier === 'none') return unrank(ctx, kind, x);
  if (answer !== undefined && !ANSWERS.includes(answer)) throw new ToolError(`answer is one of ${ANSWERS.join(', ')}.`);
  const parsed = step !== undefined ? parseStep(step) : null;
  if (step !== undefined && !parsed) throw new ToolError('rank_step is not a step from a ranking answer: start again with rank (liked, fine or disliked).');
  if (!parsed && answer !== undefined) throw new ToolError('answer goes with rank_step, the step of the question it answers.');
  const t = parsed && !tier ? parsed.tier : tier;
  if (!TIERS.includes(t)) throw new ToolError('rank is liked, fine or disliked (how the owner found it), or none to take it out of the ranking.');
  const s = await search(ctx.store, kind, x, t, parsed);
  const { state, entries, units } = s;
  if (answer && s.same) {
    const mid = (s.lo + s.hi) >> 1;
    const u = units[mid];
    if (answer === 'better') s.hi = mid;
    else if (answer === 'worse') s.lo = mid + 1;
    else if (answer === 'same') return land(ctx, kind, x, t, state, entries, entries.indexOf(u.rep) + 1);
    else return land(ctx, kind, x, t, state, entries, u.start); // stop: here, above the last one asked about
  }
  if (s.lo >= s.hi) return land(ctx, kind, x, t, state, entries, s.lo < units.length ? units[s.lo].start : entries.length);
  const q = questionOf(s, x);
  return { rank: clean({ id: x.id, place: x.name, tier: t, ask: `Better or worse than ${q.vs.name} (${q.vs.score}${q.vs.about})?`, step: q.step, questions_left: q.questions_left, note: s.note }) };
}

/** Where a search stands: its tier's entries and units, and the bounds from the step when it still fits. */
async function search(store, kind, x, tier, parsed) {
  const state = await load(store, kind);
  const entries = tiersOf(state, x.id)[tier];
  const units = unitsOf(entries);
  const out = { tier, state, entries, units, lo: 0, hi: units.length, same: false };
  if (parsed && parsed.tier === tier) {
    if (parsed.n === units.length && parsed.hash === hashOf(units, x.id)) Object.assign(out, { lo: parsed.lo, hi: parsed.hi, same: true });
    else out.note = 'The ranking changed since that question: starting over.';
  }
  return out;
}

/** The next question of a search: the place to compare with, the step to answer it with, and about how many are left. */
function questionOf(s, x) {
  const u = s.units[(s.lo + s.hi) >> 1];
  const others = u.size - 1;
  return {
    tier: s.tier,
    vs: { id: u.rep.p.id, name: u.rep.p.name, score: fmt(u.rep.score), others, about: others ? `, like ${others} other${others === 1 ? '' : 's'} rated about ${Math.round(u.score)}` : '' },
    step: stepOf(s.tier, s.lo, s.hi, s.units, x.id),
    questions_left: Math.ceil(Math.log2(s.hi - s.lo + 1)),
    note: s.note,
  };
}

/**
 * For a page: the question a step asks (or the first of a tier), without answering or writing:
 * { tier, vs: { id, name, score, others }, step, questions_left, note? }, or null when there is
 * nothing to compare with (the first place of its tier lands at once). Three queries.
 */
export async function rankQuestion(store, kind, x, { tier, step } = {}) {
  const parsed = step ? parseStep(step) : null;
  const t = parsed?.tier ?? tier;
  if (!TIERS.includes(t)) return null;
  const s = await search(store, kind, x, t, parsed);
  return s.lo < s.hi ? questionOf(s, x) : null;
}

/** Puts x at index k of its tier's entries (x not among them), rescoring its run; one write. */
async function land(ctx, kind, x, tier, state, entries, k) {
  const [low0, up0] = BOUNDS[tier];
  let a = k;
  while (a > 0 && entries[a - 1].compared) a--;
  let b = k;
  while (b < entries.length && entries[b].compared) b++;
  const up = a > 0 ? entries[a - 1].score : up0;
  const low = b < entries.length ? entries[b].score : low0;
  const run = [...entries.slice(a, k).map((e) => e.p), x, ...entries.slice(k, b).map((e) => e.p)];
  const scores = new Map(run.map((p, j) => [p.id, scoreIn(tier, up - ((up - low) * (j + 1)) / (run.length + 1))]));
  const rewrite = run.filter((p) => p.id === x.id || p.rank_score !== scores.get(p.id)).map((p) => p.id);
  // Squeezed down to the rating just above (say, worse than a 7 but still liked): marked `below`
  // on its link, so it stays after the places rated that by hand.
  const belowNow = new Map(run.map((p) => [p.id, a > 0 && scores.get(p.id) === up]));

  // Positions: the compared places of every tier, best first, with x in its place.
  const tiers = tiersOf(state, x.id);
  const order = [];
  for (const t of TIERS) {
    const es = t === tier ? [...entries.slice(0, k), { p: x, compared: true }, ...entries.slice(k)] : tiers[t];
    for (const e of es) if (e.compared) order.push(e.p.id);
  }
  const at = order.indexOf(x.id);
  const pos = (id) => state.links.get(id)?.position;
  const others = order.filter((id) => id !== x.id);
  const ordered = others.every((id, i) => typeof pos(id) === 'number' && (i === 0 || pos(id) > pos(others[i - 1])));
  const before = at > 0 ? pos(order[at - 1]) : undefined;
  const after = at < order.length - 1 ? pos(order[at + 1]) : undefined;
  let position;
  if (ordered) position = before === undefined ? (after === undefined ? 1 : after - 1) : after === undefined ? before + 1 : (before + after) / 2;
  const to = [LISTS, kind.list.id];
  const dataOf = (id) => {
    const { below, ...rest } = state.links.get(id)?.link || {};
    const now = belowNow.has(id) ? belowNow.get(id) : !!below;
    return now ? { ...rest, below: true } : rest;
  };
  const linkOf = (id, p) => ({ from: [kind.domain, id], rel: 'in_list', to, position: p, data: dataOf(id) });
  const link = [];
  if (position !== undefined && (before === undefined || position - before > 1e-6) && (after === undefined || after - position > 1e-6)) {
    link.push(linkOf(x.id, position));
    for (const p of run) if (p.id !== x.id && belowNow.get(p.id) !== !!state.links.get(p.id)?.link?.below) link.push(linkOf(p.id, pos(p.id)));
  } else order.forEach((id, i) => link.push(linkOf(id, i + 1))); // renumber: a gap ran out, or the order was changed by hand
  const ranked = new Set(order);
  const unlink = [...state.links.keys()].filter((id) => !ranked.has(id)).map((id) => unrankLink(kind, id));

  const full = await ctx.store.getMany(kind.domain, rewrite);
  const put = { [kind.domain]: full.map((r) => kind.scored(r, scores.get(r.id))) };
  if (!state.list) put[LISTS] = [{ id: kind.list.id, type: 'list', name: kind.list.name, aliases: [], description: kind.list.description }];
  await ctx.store.commit({ put, link, unlink });

  const score = scores.get(x.id);
  const near = (e) => e && `${e.p.name} ${fmt(scores.get(e.p.id) ?? e.score)}`;
  const between = [near(entries[k - 1]) && `after ${near(entries[k - 1])}`, near(entries[k]) && `before ${near(entries[k])}`].filter(Boolean).join(', ');
  return clean({
    message: `${x.name}: ${fmt(score)}, #${k + 1} of ${entries.length + 1} ${kind.noun} you ${TIER_WORDS[tier] === 'fine' ? 'found fine' : TIER_WORDS[tier]}${between ? ` (${between})` : ''}.`,
    ranked: { id: x.id, score, tier, position: k + 1, of: entries.length + 1 },
    rescored: rewrite.length > 1 ? rewrite.length - 1 : undefined,
  });
}

/** Takes x out of the ranking: its hand rating (or none) is its rating again. Two queries. */
async function unrank(ctx, kind, x) {
  const full = await ctx.store.get(kind.domain, x.id);
  if (!full || typeof full.rank_score !== 'number') return { message: `${x.name} is not ranked by comparison.` };
  const [saved] = (await ctx.store.commit({ put: { [kind.domain]: [kind.scored(full, undefined)] }, unlink: [unrankLink(kind, x.id)] })).put[kind.domain];
  return clean({ message: `${x.name} is out of the ${kind.noun} ranking${typeof saved.rating === 'number' ? `: rated ${saved.rating} again` : ''}.`, unranked: { id: x.id, rating: saved.rating } });
}

/**
 * A ranking for a page: every place of the kind with a score, by tier, best first, each
 * { ...fields, score, compared, position }, and `unscored`: the kind's places with no rating yet.
 * Three queries.
 */
export async function rankingView(store, kind, fields = []) {
  const state = await load(store, kind, fields);
  const tiers = tiersOf(state);
  const out = Object.fromEntries(TIERS.map((t) => [t, tiers[t].map((e, i) => ({ ...e.p, score: e.score, compared: e.compared, position: i + 1 }))]));
  out.unscored = state.places.filter((p) => typeof p.rank_score !== 'number' && typeof p.rating !== 'number');
  return out;
}

/** The tier words for pages and answers. */
export const tierWords = (t) => TIER_WORDS[t];
