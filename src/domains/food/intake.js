// Many restaurants at once, for the /food/intake page: the records food_add_place and
// food_rate_dish write (the same builders from ./index.js), for a whole page of picks in one
// load and one write instead of a tool call per row.
import { ToolError, localDate } from '../../core/tools.js';
import { newId } from '../../core/store.js';
import { DOMAIN, parseRating, parsePrice, summarize, nameKey, areaFits, rankMatches, union } from './lib.js';
import { prep, newPlaceRecord, mergePlace } from './index.js';

/** Tag on places marked "been a while ago" on the intake page (like books' "read before hub"). */
export const BEEN_BEFORE_HUB = 'been before hub';

/** A record as text with its keys sorted, to tell whether anything changed. */
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${k}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));

/** The restaurant list with only the fields a page needs. One query. */
export const loadRestaurants = (ctx, fields) => ctx.store.list(DOMAIN, { type: 'place', all: true, fields });

/**
 * The place a name means on a page of picks: the same name (case, punctuation, "the" ignored) in
 * a fitting area, the most visited branch first. Never a partial name, so "Chili's" is not "Chili's Too".
 */
export function matchRestaurant(places, name, area) {
  const k = nameKey(name);
  return places.filter((p) => nameKey(p.name) === k && areaFits(area || '', p)).sort((a, b) => (b.visit_count || 0) - (a.visit_count || 0))[0];
}

/**
 * Add or update many restaurants in one write. Each item:
 * { name, area?, cuisine?, price?, status?: 'visited'|'want_to_try', when?: 'recent'|'earlier', rating?, dish? }
 * - visited: the place is visited (as food_add_place with a rating would make it); "earlier" also
 *   tags it BEEN_BEFORE_HUB. No visit is logged: the page does not know when they went.
 * - want_to_try: added to the wishlist; a place already there keeps its status.
 * - rating: a rating entry dated today, as food_add_place adds one (not on want-to-try places).
 * - dish: their usual order, as food_rate_dish with would_order_again: true would save it.
 * An existing place is updated, never duplicated, and only written when something changed.
 * Queries: the list, the places to change, their matching dishes, one write.
 * Returns { visited, want_to_try, rated, dishes, saved }.
 */
export async function addRestaurants(ctx, items) {
  if (items.length > 300) throw new ToolError('Too many places at once (300 at most).');
  const today = localDate(ctx);
  const catalog = await loadRestaurants(ctx, ['name', 'area', 'city', 'address', 'status', 'visit_count']);
  const picked = items
    .map((it) => ({ ...it, name: String(it.name ?? '').trim(), rating: parseRating(it.rating), price: parsePrice(it.price), dish: String(it.dish ?? '').trim() || undefined }))
    .filter((it) => it.name)
    .map((it) => ({ ...it, found: matchRestaurant(catalog, it.name, it.area) }));
  const ids = [...new Set(picked.filter((it) => it.found).map((it) => it.found.id))];
  const dishWords = picked.filter((it) => it.found && it.dish).map((it) => it.dish).join(' ');
  const [full, dishes] = await Promise.all([
    ctx.store.getMany(DOMAIN, ids),
    dishWords ? ctx.store.find(DOMAIN, { type: 'dish', text: dishWords, where: { parent: { in: ids } }, limit: 200 }) : [],
  ]);
  const places = new Map(full.map((p) => [p.id, p]));
  const changed = new Map();
  const changedDishes = new Map();
  const counts = { visited: 0, want_to_try: 0, rated: 0, dishes: 0 };
  for (const it of picked) {
    // Matched again here, so a name picked twice (a chain row and an own row) is one place.
    const hit = matchRestaurant(catalog, it.name, it.area);
    const found = hit && places.get(hit.id);
    const status = it.status || ((it.rating !== undefined || it.dish) && !found ? 'visited' : undefined);
    if (!found && !status) continue;
    const input = { name: it.name, area: it.area, cuisine: it.cuisine, price: it.price };
    let p = found ? mergePlace(changed.get(found.id) || prep(found), input, { overwrite: false }) : newPlaceRecord(input, ctx, status === 'visited' ? 'visited' : 'want_to_try');
    const before = found ? canon(prep(changed.get(found.id) || found)) : '';
    let counted = false;
    if (status === 'visited' && (!found || p.status === 'want_to_try')) {
      p.status = 'visited';
      delete p.wishlist_added;
      if (it.when !== 'recent') p.tags = union(p.tags, [BEEN_BEFORE_HUB]);
      counts.visited++;
      counted = true;
    } else if (status === 'want_to_try' && !found) {
      counts.want_to_try++;
      counted = true;
    }
    if (it.rating !== undefined && it.rating !== p.rating && p.status !== 'want_to_try') {
      p.history = [...(p.history || []), { date: today, rating: it.rating, explicit: true, via: 'add' }];
      delete p.rank_score; // a rating given by hand replaces a rank (its stale list link goes with the next ranking)
      if (!counted) counts.rated++;
    }
    p = prep(summarize(p));
    if (it.dish && p.status !== 'want_to_try') {
      const own = [...changedDishes.values(), ...dishes].filter((d) => d.parent === p.id);
      const match = rankMatches(own, it.dish, { reverse: false })[0];
      let d = match?.level >= 2 ? changedDishes.get(match.rec.id) || prep(match.rec) : null;
      if (!d) d = { id: newId('di_'), type: 'dish', name: it.dish, place_id: p.id, parent: p.id, place_name: p.name, source: 'place', cuisine: [], tags: [], history: [] };
      if (d.would_order_again !== true) {
        changedDishes.set(d.id, prep(summarize({ ...d, history: [...(d.history || []), { date: today, again: true, via: 'add' }] })));
        counts.dishes++;
      }
    }
    if (found && canon(p) === before) continue;
    changed.set(p.id, p);
    if (!found) {
      catalog.push(p);
      places.set(p.id, p);
    }
  }
  const saved = await ctx.store.putMany(DOMAIN, [...changed.values(), ...changedDishes.values()]);
  return { ...counts, saved: saved.filter((r) => r.type === 'place').map((p) => ({ id: p.id, name: p.name, status: p.status, rating: p.rating })) };
}
