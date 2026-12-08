// Food: a taste tracker and recommender for restaurants, dishes and home cooking.
//
// Record types (domain 'food'):
//   place   { name, area?, city?, address?, cuisine[], price 1-4?, tags[], status, notes?, recommended_by?, url?,
//             wishlist_added?, history[] }                       + summary: rating, avg_rating, visit_count, last_visited
//   dish    { name, place_id? + parent? | source:'home', place_name, cuisine[], price?, tags[], notes?, history[] }
//                                                              + summary: rating, avg_rating, would_order_again, times_had
//   visit   { date, place_id, parent, place_name, place_area?, dishes:[{dish_id,name,rating?,would_order_again?,notes?}],
//             rating?, companions[], occasion?, how?, spend?, notes? }
//   recipe  { name, cuisine[], ingredients[], keys[], steps[], time_min?, servings?, tags[], source_url?, notes?, last_tweaks?, history[] }
//                                                              + summary: rating, avg_rating, would_make_again, times_cooked
//   cook    { date, recipe_id, parent, recipe_name, rating?, would_make_again?, tweaks?, notes?, companions[] }
//   food    what the owner eats, for calorie memory: see memory.js (written by fitness_log_meal)
//   preferences  id 'preferences': the household's diet, allergies and dislikes (preferences.js)
// A recipe also keeps `nutrition`, derived from its ingredients when saved (recipe-nutrition.js).
// Ratings are 0-10. See summarize() in lib.js for how history becomes rating/avg_rating.
// Calories and macros are NOT tracked here; that's the fitness domain (fitness_log_meal).
//
// Reads (docs/DATA-MODEL.md, section 3): places and recipes are catalogs, loaded whole with only
// the fields a tool needs. Visits, dishes and cooks grow with history, so they are read as
// children of their place or recipe (`parent`), by date window, by a text prefilter, or as totals
// in SQL, always with a limit. A recipe's ingredient `keys` (for deal matching) are written with
// it. place_name / recipe_name on children are a snapshot from when they were logged: views look
// up the live name, so renaming a place writes one record.
//
// People (src/core/people.js): visits and cooks are linked `with` who was there (companions keeps
// their names too), and a place `recommended_by` who suggested it, when that is a person.
import { parentBackfill, foldBackfill } from '../../core/backfill.js';
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { search } from '../../core/search.js';
import { newId } from '../../core/store.js';
import { withInput, withPeople, recommendedBy, putWithPeople, newPeople, recordsWith, peopleBackfill, splitNames } from '../../core/people.js';
import { tripInput, onTrip, listInput, onLists, addedTo } from '../../core/lists.js';
import { goalsFor } from '../../core/goals.js';
import {
  DOMAIN, STATUSES, toList, union, parseRating, parsePrice, parseDate, daysBetween, addDays, isHome,
  rankMatches, pickMatch, areaMatches, termMatches, textHit, cleanQuery, placeLabel, dishLabel, mean,
  summarize, correctLatest, placeView, dishView, recipeView, visitView, cookView, viewOf, clean,
} from './lib.js';
import { currentDeals, recipeOnSale, sharedIngredients, recipeKeys } from '../kitchen/deals.js';
import { ingredientKeys } from '../kitchen/lib.js';
import { stockKeys, useSoon, usesSoon } from '../kitchen/pantry.js';
import { batchedReads } from '../../core/batch.js';
import { foodKey, usdaFor } from './memory.js';
import { recap } from './recap.js';
import { withNutrition, recipeNutritionBackfill, NUTRITION_V } from './recipe-nutrition.js';
import { plural } from '../../core/recap.js';
import { PREFS_ID, PREFS_TYPE, getPrefs, prefsOf, prefsLine, changePrefs, conflicts, conflictText, isHard, recipeTexts, recipesWithPrefs } from './preferences.js';
import { parseCoords, withCoords, COORDS_INPUT, ADDRESS_INPUT } from '../../core/maps.js';
import { rerankNote } from '../../core/ranking.js';
import { highlight, isMilestone, ordinal } from '../../core/highlight.js';
import { RANK_INPUTS, rankPlace, rankStep, unrankChange, RESTAURANTS } from './ranking.js';

// ---------- reads ----------

// Fields to load for each purpose: never the rating `history` unless it is needed.
const PLACE_MATCH = ['name', 'area', 'city', 'address', 'status'];
const PLACE_VIEW = [...PLACE_MATCH, 'cuisine', 'price', 'rating', 'avg_rating', 'visit_count', 'last_visited', 'tags', 'notes', 'recommended_by', 'url', 'wishlist_added', 'rank_score', 'lat', 'lng'];
const RECIPE_VIEW = ['name', 'cuisine', 'time_min', 'servings', 'rating', 'avg_rating', 'would_make_again', 'times_cooked', 'last_cooked', 'tags', 'source_url', 'notes', 'last_tweaks', 'keys'];
const DISH_VIEW = ['name', 'place_id', 'place_name', 'source', 'cuisine', 'rating', 'avg_rating', 'ratings_count', 'would_order_again', 'times_had', 'last_had', 'price', 'tags', 'notes'];
const MAX_DISHES = 200; // dishes of one place: its menu, not its history

const placeCatalog = (ctx, fields = PLACE_VIEW, where) => ctx.store.list(DOMAIN, { type: 'place', where, fields, all: true });
const recipeCatalog = (ctx, fields = RECIPE_VIEW) => ctx.store.list(DOMAIN, { type: 'recipe', fields, all: true });
const dishesOf = (ctx, placeId, fields) => ctx.store.children(DOMAIN, placeId, { type: 'dish', fields, limit: MAX_DISHES });
const byId = (recs) => new Map(recs.map((r) => [r.id, r]));

/** Places or recipes by id, as a Map: live names and cuisines for log rows. One query. */
async function lookup(ctx, ids, fields) {
  return byId(await ctx.store.getMany(DOMAIN, [...new Set(ids.filter(Boolean))], { fields }));
}

async function getById(ctx, s) {
  const id = String(s ?? '').trim();
  if (!id || /\s/.test(id)) return null;
  return ctx.store.get(DOMAIN, id);
}

export function prep(rec) {
  const { created_at, updated_at, device, _score, ...r } = rec;
  for (const k of Object.keys(r)) if (r[k] === undefined || r[k] === null) delete r[k];
  return r;
}

const save = (ctx, rec) => ctx.store.put(DOMAIN, prep(rec));
/** Several records in one batch (one query): a log entry and the summaries it changes. */
const saveMany = (ctx, recs) => ctx.store.putMany(DOMAIN, recs.map(prep));

const placeExtra = (p) => [p.area, p.city].filter(Boolean).join(' ');

/**
 * Find a place by id or spoken name. create=true: used before creating one (fuzzy-only matches
 * become a "did you mean" error unless newPlace). full=true returns the whole record (to write
 * it); otherwise the matched catalog row. Returns { rec|null, level }.
 */
async function findPlace(ctx, query, { area, create = false, newPlace = false, places, allowFuzzy = !create, full = true } = {}) {
  const hit = await getById(ctx, query);
  if (hit?.type === 'place') return { rec: hit, level: 4 };
  if (newPlace) return { rec: null };
  places = places || (await placeCatalog(ctx, PLACE_MATCH));
  const matches = rankMatches(places, query, { area, extra: placeExtra });
  const hint = create ? ` Or set new_place: true to add "${query}" as a new place.` : '';
  const found = pickMatch(matches, query, { what: 'place', label: placeLabel, allowFuzzy, createHint: hint });
  if (found.rec && full) found.rec = await ctx.store.get(DOMAIN, found.rec.id);
  return found;
}

/** A place for reading (its catalog fields), or an error suggesting what to do. */
async function requirePlace(ctx, query, { area } = {}) {
  const places = await placeCatalog(ctx, PLACE_VIEW);
  const { rec } = await findPlace(ctx, query, { area, places, full: false });
  if (rec) return rec;
  const elsewhere = area ? rankMatches(places, query, { extra: placeExtra }).slice(0, 5).map((m) => placeLabel(m.rec)) : [];
  throw new ToolError(
    `No place matching "${query}"${area ? ` in ${area}` : ''}.` +
      (elsewhere.length ? ` Same name elsewhere: ${elsewhere.join('; ')}.` : ' Use food_search to look it up, or food_add_place to add it.')
  );
}

/** Match a dish name among a place's dishes (no "contained in longer name" matches). */
function findDish(dishes, name, { allowFuzzy = true, createHint = '' } = {}) {
  const exact = dishes.find((d) => d.id === name);
  if (exact) return exact;
  const matches = rankMatches(dishes, name, { reverse: false });
  return pickMatch(matches, name, { what: 'dish', label: dishLabel, allowFuzzy, createHint }).rec;
}

export function newPlaceRecord(input, ctx, status) {
  return withCoords({
    id: newId('pl_'),
    type: 'place',
    name: input.name.trim(),
    area: input.area || undefined,
    city: input.city || undefined,
    address: input.address || undefined,
    cuisine: toList(input.cuisine, { lower: true }),
    price: input.price,
    tags: toList(input.tags, { lower: true }),
    status,
    notes: input.notes || undefined,
    recommended_by: input.recommended_by || undefined,
    url: input.url || undefined,
    wishlist_added: status === 'want_to_try' ? localDate(ctx) : undefined,
    history: [],
  }, parseCoords(input.coords) || undefined);
}

/** Fill in / update place fields from input. overwrite=false only fills blanks (visit logging). */
export function mergePlace(p, input, { overwrite }) {
  const out = { ...p };
  for (const k of ['area', 'city', 'address', 'url', 'recommended_by']) {
    if (input[k] && (overwrite || !out[k])) out[k] = input[k];
  }
  if (input.price !== undefined && (overwrite || out.price === undefined)) out.price = input.price;
  const coords = parseCoords(input.coords);
  if (coords !== undefined && (overwrite || out.lat === undefined)) {
    delete out.lat;
    delete out.lng;
    if (coords) Object.assign(out, coords);
  }
  if (input.cuisine !== undefined) out.cuisine = union(out.cuisine, toList(input.cuisine, { lower: true }));
  if (input.tags !== undefined) out.tags = union(out.tags, toList(input.tags, { lower: true }));
  if (input.notes) {
    if (!out.notes) out.notes = input.notes;
    else if (!out.notes.includes(input.notes)) out.notes = `${out.notes}\n${input.notes}`;
  }
  return out;
}

function parseDishes(dishes) {
  const arr = Array.isArray(dishes) ? dishes : toList(dishes);
  return arr.map((d, i) => {
    if (typeof d === 'string') {
      if (!d.trim()) throw new ToolError(`dishes[${i}] is empty`);
      return { name: d.trim() };
    }
    if (!d || typeof d !== 'object' || !String(d.name ?? '').trim()) throw new ToolError(`dishes[${i}] needs a name`);
    const again = d.would_order_again;
    if (again !== undefined && typeof again !== 'boolean') throw new ToolError(`dishes[${i}].would_order_again must be true or false`);
    return clean({
      name: String(d.name).trim(),
      rating: parseRating(d.rating, `dishes[${i}].rating`),
      would_order_again: again,
      notes: d.notes ? String(d.notes) : undefined,
      price: typeof d.price === 'number' ? d.price : undefined,
      tags: toList(d.tags, { lower: true }),
      new_dish: d.new_dish === true ? true : undefined,
    });
  });
}

/** Apply one occasion to a dish record (create if needed). */
function dishWithEntry(d, entry, extra = {}) {
  const out = { ...d, history: [...(d.history || []), clean(entry)] };
  if (extra.price !== undefined) out.price = extra.price;
  if (extra.tags?.length) out.tags = union(out.tags, extra.tags);
  if (extra.notes) out.notes = extra.notes;
  return summarize(out);
}

// ---------- short rows for lists (search, history, favorites, recommend) ----------

const dishList = (ds) => (ds || []).map((d) => (d.rating !== undefined ? `${d.name} ${d.rating}` : d.name)).join(', ') || undefined;
const homeOr = (d, place) => place?.name ?? (d.source === 'home' ? 'home' : d.place_name);

const rows = {
  place: (p) => clean({ id: p.id, kind: 'place', name: p.name, area: p.area, cuisine: p.cuisine, price: p.price, status: p.status, rating: p.rating, visits: p.visit_count, last: p.last_visited }),
  dish: (d, place) => clean({ id: d.id, kind: 'dish', name: d.name, place: homeOr(d, place), rating: d.rating, again: d.would_order_again, times: d.times_had }),
  recipe: (r) => clean({ id: r.id, kind: 'recipe', name: r.name, cuisine: r.cuisine, time_min: r.time_min, rating: r.rating, cooked: r.times_cooked || undefined }),
  visit: (v, place) => clean({ id: v.id, kind: 'visit', date: v.date, place: place?.name ?? v.place_name, rating: v.rating, dishes: dishList(v.dishes) }),
  cooked: (c, recipe) => clean({ id: c.id, kind: 'cooked', date: c.date, recipe: recipe?.name ?? c.recipe_name, rating: c.rating }),
};

/** A dish at a known place: no need to repeat the place. */
const dishAtPlace = (d) => clean({ id: d.id, name: d.name, rating: d.rating, avg_rating: d.avg_rating, times_had: d.times_had, would_order_again: d.would_order_again, price: d.price, notes: d.notes });

// ---------- schema fragments ----------

const RATING = (d) => ({ type: ['number', 'string'], description: `${d} 0-10 (convert other scales: 4/5 stars = 8; "8/10" is accepted).` });
const LIST = (d) => ({ type: ['array', 'string'], items: { type: 'string' }, description: `${d} (array, or a comma-separated string)` });
const DATE = (d = 'Day it happened') => ({ type: 'string', description: `${d}: YYYY-MM-DD in the owner's time zone, or "today"/"yesterday". Default today.` });
const PRICE = { type: ['integer', 'string'], description: 'Price level 1-4 ($ to $$$$); "$$" accepted.' };
const KIND3 = { type: 'string', enum: ['place', 'dish', 'recipe'], description: 'What the name refers to (optional; helps when names collide)' };

// ---------- tools ----------

const logVisit = defineTool({
  name: 'food_log_visit',
  echo: ['visit', 'place', 'dishes'],
  description:
    'Log that the owner ate at a restaurant, café, food truck etc. (dine-in, takeout or delivery), with what they had and how it was. ' +
    'Use for "the birria tacos at Tacos El Gordo were a 9, get them again" or "lunch at Pho Hoa, pho was a 6". ' +
    'The place is created if new and de-duplicated by normalized name + area ("El Gordo" finds "Tacos El Gordo"; same name in a different area = a different branch). ' +
    'A want_to_try place becomes visited. Ratings: place/dish `rating` = the latest rating, `avg_rating` = mean of all; with no overall rating the visit counts as the average of its dish ratings. ' +
    'When the name is ambiguous the error lists candidate places with ids: ask the owner, then retry with the id. ' +
    'Home cooking goes to food_log_cooked. Calories are not tracked here: if the owner wants them logged, also call fitness_log_meal. ' +
    'Returns a message (the visit, dish ratings, anything notable) and the visit id.',
  input: {
    place: { type: 'string', description: 'Place name as spoken (partial is fine), or a place id' },
    area: { type: 'string', description: 'Neighborhood/area, e.g. "downtown", "North Park". Helps pick the right branch' },
    city: { type: 'string' },
    address: { type: 'string' },
    cuisine: LIST('Cuisine(s), e.g. ["mexican"]'),
    price: PRICE,
    dishes: {
      type: ['array', 'string'],
      description:
        'What they ate. Items are {name, rating?, would_order_again? (true for "get it again", false for "skip it"), notes?, price? (amount paid), new_dish? (true = new dish even if a similar name exists)} or plain dish names. A comma-separated string also works.',
      items: {
        type: ['object', 'string'],
        properties: {
          name: { type: 'string' },
          rating: { type: ['number', 'string'] },
          would_order_again: { type: 'boolean' },
          notes: { type: 'string' },
          price: { type: 'number' },
          tags: { type: 'array', items: { type: 'string' } },
          new_dish: { type: 'boolean' },
        },
      },
    },
    rating: RATING('Overall rating of the visit/place, only if they gave one:'),
    date: DATE(),
    with: withInput('they ate with'),
    companions: LIST('Older name for with'),
    trip: tripInput(),
    occasion: { type: 'string', description: 'A label, e.g. "date night", "birthday", "work lunch" (a named trip or occasion to group things under goes in trip)' },
    how: { type: 'string', enum: ['dine_in', 'takeout', 'delivery'] },
    spend: { type: 'number', description: 'Total spent, in the owner\'s currency' },
    notes: { type: 'string', description: 'Notes about this visit (service, vibe, wait...)' },
    tags: LIST('Tags for the place, e.g. "date night", "quick lunch", "patio"'),
    status: { type: 'string', enum: STATUSES, description: 'Override the place status, e.g. "avoid" for "never going back"' },
    new_place: { type: 'boolean', description: 'true = create a new place even if a similar name exists' },
  },
  required: ['place'],
  handler: async (args, ctx) => {
    if (isHome(args.place)) throw new ToolError('That was home cooking: use food_log_cooked (with the recipe or dish name) instead.');
    const day = parseDate(args.date, ctx);
    const visitRating = parseRating(args.rating);
    const price = parsePrice(args.price);
    const dishIn = parseDishes(args.dishes);

    // Resolve everything before writing, so an ambiguity error leaves no partial writes.
    const found = await findPlace(ctx, args.place, { area: args.area, create: true, newPlace: args.new_place });
    let place = found.rec;
    const created = !place;
    const input = { name: args.place, area: args.area, city: args.city, address: args.address, cuisine: args.cuisine, tags: args.tags, price };
    place = created ? newPlaceRecord(input, ctx, 'visited') : mergePlace(place, input, { overwrite: false });
    const prevStatus = created ? 'new' : found.rec.status;

    const pool = created ? [] : await dishesOf(ctx, place.id);
    const visitId = newId('vi_');
    const people = await withPeople(ctx.store, [DOMAIN, visitId], [...splitNames(args.with), ...splitNames(args.companions)]);
    const trip = await onTrip(ctx.store, [DOMAIN, visitId], args.trip, { day });
    const resolved = dishIn.map((di) => {
      let d = di.new_dish ? null : findDish(pool, di.name, { createHint: ` Or set new_dish: true on "${di.name}" to add it as a separate dish.` });
      const matched = d && d.name !== di.name ? d.name : undefined;
      if (!d) {
        d = { id: newId('di_'), type: 'dish', name: di.name, place_id: place.id, source: 'place', cuisine: [], tags: [], history: [], first_visit_id: visitId };
        pool.push(d);
      }
      return { di, d, matched };
    });

    // The place, its dishes and the visit, written in one batch.
    const updatedDishes = new Map();
    const visitDishes = [];
    for (const { di, d, matched } of resolved) {
      const base = updatedDishes.get(d.id) || d;
      const next = dishWithEntry(base, { date: day, rating: di.rating, again: di.would_order_again, visit_id: visitId, via: 'visit', notes: di.notes }, di);
      updatedDishes.set(d.id, { ...next, parent: place.id, place_name: place.name });
      visitDishes.push(clean({ dish_id: d.id, name: d.name, said_as: matched ? di.name : undefined, rating: di.rating, would_order_again: di.would_order_again, notes: di.notes, price: di.price }));
    }
    const dishMean = mean(dishIn.map((d) => d.rating));
    const effective = visitRating ?? dishMean;
    place.history = [...(place.history || []), clean({ date: day, rating: effective, explicit: effective === undefined ? undefined : visitRating !== undefined, visit_id: visitId, via: 'visit' })];
    if (args.status) place.status = args.status;
    else if (place.status === 'want_to_try') place.status = 'visited';
    if (place.status !== 'want_to_try') delete place.wishlist_added;
    if (prevStatus === 'want_to_try' && place.status === 'visited') place.tried_from_wishlist = day;
    const visitRec = {
      id: visitId, type: 'visit', date: day, place_id: place.id, parent: place.id, place_name: place.name, place_area: place.area,
      dishes: visitDishes, rating: visitRating, companions: people.names, occasion: args.occasion,
      how: args.how, spend: args.spend, notes: args.notes,
    };
    const saved = await putWithPeople(ctx.store, DOMAIN, [summarize(place), ...updatedDishes.values(), visitRec].map(prep), people, trip);
    place = saved[0];
    const visit = saved.at(-1);
    const savedDishes = saved.slice(1, -1);

    const prevLast = created ? undefined : found.rec.last_visited;
    const away = prevLast && prevLast < day ? Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${prevLast}T00:00:00Z`)) / 86400000) : 0;
    const out = clean({
      visit: visitView(visit),
      place: placeView(place),
      place_created: created || undefined,
      place_matched_from: !created && found.level < 3 ? args.place : undefined,
      status_change: prevStatus !== place.status ? `${prevStatus} -> ${place.status}` : undefined,
      back_after_days: away >= 180 ? away : undefined,
      dishes: savedDishes.map((d) => dishView(d, place)),
      new_people: newPeople(people),
      added_to: addedTo(trip),
      rank_note: rerankNote(place, visitRating, 'food_add_place'),
    });
    const ate = visitDishes.map((d) => (d.rating !== undefined ? `${d.name} ${d.rating}/10` : d.name)).join(', ');
    out.message = [
      `Logged a visit to ${place.name}${people.names.length ? ` with ${people.names.join(', ')}` : ''}${ate ? `: ${ate}` : ''}${visitRating !== undefined ? `. Rated ${visitRating}/10` : ''}.`,
      created ? 'New place added.' : '',
      visitHighlight(out),
    ].filter(Boolean).join(' ');
    return out;
  },
});

/** The visit's notable thing, for its message and a meal logged there: tried from the list, a round number of visits, back after months. */
export function visitHighlight(r) {
  const n = r.place?.visit_count;
  return highlight(
    r.status_change === 'want_to_try -> visited' ? 'First visit, off your want-to-try list' : '',
    n > 1 && isMilestone(n) ? `Your ${ordinal(n)} visit` : '',
    r.back_after_days ? `First visit in ${r.back_after_days >= 365 ? `over ${Math.floor(r.back_after_days / 365) > 1 ? `${Math.floor(r.back_after_days / 365)} years` : 'a year'}` : `${Math.round(r.back_after_days / 30)} months`}` : '',
  );
}

const addPlace = defineTool({
  name: 'food_add_place',
  description:
    'Add a restaurant/café/bar to the owner\'s list, or update one they already have (matched by name + area). ' +
    'Use for wishlist entries: "I want to try that ramen place downtown" (status want_to_try; if they don\'t know the name, use a descriptive one like "ramen place downtown" and rename later with food_update). ' +
    'Also for "add Tacos El Gordo, it\'s a 9" (rating given => visited) or "mark X as closed". New places default to want_to_try unless a rating is given. ' +
    'To log an actual meal there, use food_log_visit instead. Returns the place and whether it was created. ' +
    'rank ranks it among the places they have been to by a few "better or worse than X?" questions (after a visit, when they want to).',
  input: {
    name: { type: 'string', description: 'Place name (or a place id to update)' },
    area: { type: 'string', description: 'Neighborhood/area, e.g. "downtown"' },
    city: { type: 'string' },
    address: ADDRESS_INPUT,
    coords: COORDS_INPUT,
    cuisine: LIST('Cuisine(s), e.g. ["japanese", "ramen"]'),
    price: PRICE,
    tags: LIST('e.g. "date night", "quick lunch", "patio", "late night"'),
    status: { type: 'string', enum: STATUSES, description: 'visited | want_to_try | closed | avoid' },
    rating: RATING('Overall rating, if they have been there:'),
    notes: { type: 'string', description: 'What to order, why it is on the list, etc.' },
    recommended_by: { type: 'string', description: 'Who or what recommended it ("Sam", "Eater list", "TikTok")' },
    url: { type: 'string' },
    new_place: { type: 'boolean', description: 'true = create a new place even if a similar name exists' },
    list: listInput(),
    ...RANK_INPUTS,
  },
  required: ['name'],
  handler: async (args, ctx) => {
    if (args.rank !== undefined || args.rank_step !== undefined || args.answer !== undefined) return rankFromAdd(args, ctx);
    return addOrUpdatePlace(args, ctx);
  },
});

/** food_add_place with rank: a ranking step, or a start (after adding or changing the place, when asked to). */
async function rankFromAdd(args, ctx) {
  if (ctx.grant) throw new ToolError('Ranking is for the owner only.');
  if (args.rank_step !== undefined || args.answer !== undefined) {
    const place = (await getById(ctx, args.name)) ?? (await findPlace(ctx, args.name, { area: args.area })).rec;
    return rankStep(ctx, place, args);
  }
  const found = await findPlace(ctx, args.name, { area: args.area, create: true, newPlace: args.new_place });
  let place = found.rec;
  let out = {};
  const changes = Object.keys(args).filter((k) => !['name', 'area', 'rank', 'new_place'].includes(k) && args[k] !== undefined);
  const been = args.rank !== 'none' && (!place || place.status === 'want_to_try') && !args.status;
  if (!place || changes.length || been) {
    // A new place, other details, or a want-to-try place: saved first (ranking one means they have been).
    out = await addOrUpdatePlace({ ...args, rank: undefined, name: place ? place.id : args.name, new_place: place ? undefined : true, status: been ? 'visited' : args.status }, ctx);
    place = await ctx.store.get(DOMAIN, out.place.id);
  }
  return clean({ ...out, ...(await rankPlace(ctx, RESTAURANTS, place, { tier: args.rank })) });
}

async function addOrUpdatePlace(args, ctx) {
  const rating = parseRating(args.rating);
  const price = parsePrice(args.price);
  const found = await findPlace(ctx, args.name, { area: args.area, create: true, newPlace: args.new_place });
  const input = { ...args, price };
  let place;
  let created = false;
  const prev = found.rec?.status;
  if (found.rec && ctx.grant) {
    // Through a share link, an add only puts the owner's place on the list or trip: its own fields stay theirs.
    const lists = await onLists(ctx.store, [DOMAIN, found.rec.id], args.list);
    if (lists.link.length) await putWithPeople(ctx.store, DOMAIN, [], lists);
    return clean({ place: placeView(found.rec), added_to: addedTo(lists), created: false });
  }
  if (found.rec) {
    place = mergePlace(found.rec, input, { overwrite: true });
    if (args.status) place.status = args.status;
  } else {
    created = true;
    place = newPlaceRecord(input, ctx, args.status || (rating !== undefined ? 'visited' : 'want_to_try'));
  }
  if (place.status === 'want_to_try' && !place.wishlist_added) place.wishlist_added = localDate(ctx);
  if (place.status !== 'want_to_try') delete place.wishlist_added;
  if (rating !== undefined) place.history = [...(place.history || []), { date: localDate(ctx), rating, explicit: true, via: 'add' }];
  // A rating given by hand replaces a rank from comparisons: the place leaves the ranking and sits in it by that rating.
  const unranked = rating !== undefined && typeof place.rank_score === 'number';
  if (unranked) delete place.rank_score;
  const rb = await recommendedBy(ctx.store, [DOMAIN, place.id], args.recommended_by);
  const lists = await onLists(ctx.store, [DOMAIN, place.id], args.list);
  [place] = await putWithPeople(ctx.store, DOMAIN, [prep(summarize(place))], rb, lists, unranked ? unrankChange(place.id) : undefined);
  return clean({
    place: placeView(place),
    new_people: newPeople(rb),
    added_to: addedTo(lists),
    created,
    matched_from: !created && found.level < 3 ? args.name : undefined,
    status_change: prev && prev !== place.status ? `${prev} -> ${place.status}` : undefined,
    note: !created && !args.status && prev === 'visited' && rating === undefined ? 'Already on the list as visited; details were merged in.' : undefined,
    unranked: unranked ? 'Out of the restaurant ranking: the rating given replaces its rank.' : undefined,
  });
}

const rateDish = defineTool({
  name: 'food_rate_dish',
  description:
    'Rate (or re-rate) one dish without logging a whole visit: "the carnitas at El Gordo are a 9", "never order the pad see ew at Thai Basil again", "my mom\'s lasagna is a 10" (place "home"). ' +
    'Creates the dish (and the place) if new. If the owner ate there today, prefer food_log_visit, which also records the visit. ' +
    'Dish `rating` becomes this latest rating; `avg_rating` keeps the mean of all ratings. If no place is given and the dish name exists at several places, the error lists them. Returns the dish with updated stats.',
  input: {
    dish: { type: 'string', description: 'Dish name as spoken (partial is fine), or a dish id' },
    place: { type: 'string', description: 'Place name/id, or "home" for home-made food that is not a saved recipe' },
    area: { type: 'string', description: 'Area of the place, if several branches' },
    rating: RATING('Dish rating:'),
    would_order_again: { type: 'boolean', description: 'true = "get it again", false = "skip it next time"' },
    notes: { type: 'string' },
    price: { type: 'number', description: 'Price paid for the dish' },
    tags: LIST('e.g. "spicy", "vegetarian", "shareable"'),
    date: DATE('When they had it'),
    new_dish: { type: 'boolean', description: 'true = create a separate dish even if a similar name exists at that place' },
  },
  required: ['dish'],
  handler: async (args, ctx) => {
    const rating = parseRating(args.rating);
    if (rating === undefined && args.would_order_again === undefined && !args.notes) {
      throw new ToolError('Give at least one of rating, would_order_again or notes.');
    }
    const day = parseDate(args.date, ctx);
    let dish = await getById(ctx, args.dish);
    if (dish && dish.type !== 'dish') dish = null;
    let place = null;
    let placeCreated = false;
    const home = isHome(args.place);
    if (!dish && args.place && !home) {
      const found = await findPlace(ctx, args.place, { area: args.area, create: true });
      place = found.rec || newPlaceRecord({ name: args.place, area: args.area }, ctx, 'visited');
      placeCreated = !found.rec;
    }
    if (!dish) {
      // Candidates: the place's dishes, home dishes, or (no place given) dishes whose text has a word of the name.
      let scope;
      if (home) scope = await ctx.store.list(DOMAIN, { type: 'dish', where: { source: 'home' }, limit: MAX_DISHES });
      else if (place) scope = placeCreated ? [] : await dishesOf(ctx, place.id);
      else scope = await ctx.store.find(DOMAIN, { type: 'dish', text: args.dish, limit: MAX_DISHES });
      if (!args.new_dish) dish = findDish(scope, args.dish, { allowFuzzy: Boolean(place || home) });
      if (!dish && !place && !home) {
        throw new ToolError(`No dish named "${args.dish}" yet. Which place was it at? Call again with place (or place "home").`);
      }
      if (!dish) {
        dish = home
          ? { id: newId('di_'), type: 'dish', name: args.dish.trim(), source: 'home', place_name: 'home', cuisine: [], tags: [], history: [] }
          : { id: newId('di_'), type: 'dish', name: args.dish.trim(), place_id: place.id, source: 'place', cuisine: [], tags: [], history: [] };
      }
    }
    if (!place && dish.place_id) place = await ctx.store.get(DOMAIN, dish.place_id);
    dish = dishWithEntry(dish, { date: day, rating, again: args.would_order_again, via: 'rate', notes: args.notes }, { price: args.price, tags: toList(args.tags, { lower: true }), notes: args.notes });
    if (place) dish = { ...dish, parent: place.id, place_name: place.name };
    let statusChange;
    const writes = [];
    if (place && (placeCreated || place.status === 'want_to_try')) {
      if (place.status === 'want_to_try') statusChange = 'want_to_try -> visited';
      writes.push(summarize({ ...place, status: 'visited', wishlist_added: null }));
    }
    const saved = await saveMany(ctx, [...writes, dish]);
    if (writes.length) place = saved[0];
    dish = saved.at(-1);
    return clean({ dish: dishView(dish, place), place: place ? placeView(place) : undefined, place_created: placeCreated || undefined, status_change: statusChange });
  },
});

const saveRecipe = defineTool({
  name: 'food_save_recipe',
  description:
    'Save a recipe (or update one with the same name): "save this recipe", a pasted recipe, or one from a URL Claude has read. ' +
    'Ingredients/steps can be arrays or newline-separated text; giving them replaces the old lists. Tags/cuisine are merged. ' +
    'To record cooking it, use food_log_cooked. Returns the full recipe, with nutrition per serving estimated from the ingredients (unmatched ones listed) and preferences_flag if it goes against the household\'s diet, allergies or dislikes.',
  input: {
    name: { type: 'string', description: 'Recipe name (or a recipe id to update)' },
    cuisine: LIST('Cuisine(s)'),
    ingredients: { type: ['array', 'string'], items: { type: 'string' }, description: 'One ingredient per item/line, with amounts' },
    steps: { type: ['array', 'string'], items: { type: 'string' }, description: 'One step per item/line' },
    time_min: { type: 'number', description: 'Total time in minutes' },
    servings: { type: 'number' },
    tags: LIST('e.g. "weeknight", "vegetarian", "meal prep", "date night"'),
    source_url: { type: 'string' },
    notes: { type: 'string' },
    rating: RATING('Rating, if they have made it before:'),
    new_recipe: { type: 'boolean', description: 'true = save as a new recipe even if one with the same name exists' },
    list: listInput(),
  },
  required: ['name'],
  handler: async (args, ctx) => {
    const rating = parseRating(args.rating);
    let rec = await getById(ctx, args.name);
    if (rec && rec.type !== 'recipe') rec = null;
    const { recipes: names, prefs } = await recipesWithPrefs(ctx.store, { fields: ['name'] });
    if (!rec && !args.new_recipe) {
      const same = rankMatches(names, args.name).find((m) => m.level === 3)?.rec;
      if (same) rec = await ctx.store.get(DOMAIN, same.id);
    }
    const created = !rec;
    const similar = created ? rankMatches(names, args.name).slice(0, 5).map((m) => `${m.rec.name} id=${m.rec.id}`) : [];
    rec = rec ? { ...rec } : { id: newId('rc_'), type: 'recipe', name: args.name.trim(), cuisine: [], tags: [], ingredients: [], steps: [], history: [] };
    if (args.cuisine !== undefined) rec.cuisine = union(rec.cuisine, toList(args.cuisine, { lower: true }));
    if (args.tags !== undefined) rec.tags = union(rec.tags, toList(args.tags, { lower: true }));
    if (args.ingredients !== undefined) rec.ingredients = toList(args.ingredients, { sep: /\n/ });
    if (args.ingredients !== undefined || !Array.isArray(rec.keys)) rec.keys = ingredientKeys(rec.ingredients);
    if (args.steps !== undefined) rec.steps = toList(args.steps, { sep: /\n/ }).map((s) => s.replace(/^\d+[.)]\s*/, ''));
    for (const k of ['time_min', 'servings', 'source_url', 'notes']) if (args[k] !== undefined && args[k] !== '') rec[k] = args[k];
    if (rating !== undefined) rec.history = [...(rec.history || []), { date: localDate(ctx), rating, via: 'add' }];
    // Nutrition per serving is derived from the ingredients (food memory, then the USDA table).
    if (args.ingredients !== undefined || args.servings !== undefined || (rec.ingredients?.length && rec.nutrition?.v !== NUTRITION_V)) rec = await withNutrition(ctx.store, rec);
    const lists = await onLists(ctx.store, [DOMAIN, rec.id], args.list);
    [rec] = await putWithPeople(ctx.store, DOMAIN, [prep(summarize(rec))], lists);
    const against = conflictText(conflicts(prefs, recipeTexts(rec)));
    return clean({
      recipe: recipeView(rec, { full: true }), created, added_to: addedTo(lists), similar_existing: similar.length ? similar : undefined,
      preferences_flag: against ? `${against} (the household's preferences)` : undefined,
    });
  },
});

const logCooked = defineTool({
  name: 'food_log_cooked',
  description:
    'Log that the owner cooked something at home: "made the chicken tikka tonight, an 8, used less cream". ' +
    'Matches a saved recipe by name (partial ok) or id; if none matches, a minimal recipe is created so it shows up in history and recommendations (fill in details later with food_save_recipe). ' +
    'Updates the recipe\'s times_cooked, last_cooked, rating (latest) and avg_rating. If the owner wants calories/macros logged too, also call fitness_log_meal. Returns the cook entry and the recipe.',
  input: {
    recipe: { type: 'string', description: 'Recipe or dish name as spoken, or a recipe id' },
    date: DATE(),
    rating: RATING('How it turned out:'),
    would_make_again: { type: 'boolean' },
    tweaks: { type: 'string', description: 'What they changed this time ("less cream, added spinach")' },
    notes: { type: 'string' },
    with: withInput('they cooked or ate with'),
    companions: LIST('Older name for with'),
    trip: tripInput(),
    cuisine: LIST('Cuisine, used only when a new recipe is created'),
    new_recipe: { type: 'boolean', description: 'true = create a new recipe even if a similar name exists' },
  },
  required: ['recipe'],
  handler: async (args, ctx) => {
    const day = parseDate(args.date, ctx);
    const rating = parseRating(args.rating);
    let rec = await getById(ctx, args.recipe);
    if (rec && rec.type !== 'recipe') rec = null;
    if (!rec && !args.new_recipe) {
      const names = await recipeCatalog(ctx, ['name']);
      const hit = pickMatch(rankMatches(names, args.recipe, { reverse: false }), args.recipe, {
        what: 'recipe', label: (r) => `${r.name} id=${r.id}`, allowFuzzy: true, createHint: ` Or set new_recipe: true to add "${args.recipe}" as a new recipe.`,
      }).rec;
      if (hit) rec = await ctx.store.get(DOMAIN, hit.id);
    }
    const created = !rec;
    if (!rec) rec = { id: newId('rc_'), type: 'recipe', name: args.recipe.trim(), cuisine: toList(args.cuisine, { lower: true }), tags: [], ingredients: [], keys: [], steps: [], history: [] };
    if (!Array.isArray(rec.keys)) rec.keys = ingredientKeys(rec.ingredients);
    const cookId = newId('ck_');
    const people = await withPeople(ctx.store, [DOMAIN, cookId], [...splitNames(args.with), ...splitNames(args.companions)]);
    const trip = await onTrip(ctx.store, [DOMAIN, cookId], args.trip, { day });
    rec = { ...rec, history: [...(rec.history || []), clean({ date: day, rating, again: args.would_make_again, cook_id: cookId, via: 'cook', notes: args.tweaks })] };
    if (args.tweaks) rec.last_tweaks = args.tweaks;
    // The recipe's totals and the cook entry in one batch.
    const [recipe, cook] = await putWithPeople(ctx.store, DOMAIN, [
      summarize(rec),
      {
        id: cookId, type: 'cook', date: day, recipe_id: rec.id, parent: rec.id, recipe_name: rec.name, rating, would_make_again: args.would_make_again,
        tweaks: args.tweaks, notes: args.notes, companions: people.names,
      },
    ].map(prep), people, trip);
    return clean({ cooked: cookView(cook), recipe: recipeView(recipe), recipe_created: created || undefined, new_people: newPeople(people), added_to: addedTo(trip) });
  },
});

// ---------- search / favorites / history / get ----------

function inRange(date, since, until) {
  if (!date) return false;
  const d = String(date).slice(0, 10);
  return (!since || d >= since) && (!until || d <= until);
}

function hadInRange(rec, since, until) {
  return (rec.history || []).some((e) => (e.visit_id || e.cook_id || e.via === 'rate') && inRange(e.date, since, until));
}

function dateRange(args, ctx) {
  const since = args.since ? parseDate(args.since, ctx, 'since') : undefined;
  const until = args.until ? parseDate(args.until, ctx, 'until') : undefined;
  if (since && until && since > until) throw new ToolError(`since (${since}) is after until (${until})`);
  return { since, until };
}

// How many records of each kind food_search ranks at most (the newest or best-rated first).
const SEARCH_CAP = { place: 200, dish: 150, recipe: 100, visit: 100, cooked: 100 };

const foodSearch = defineTool({
  name: 'food_search',
  description:
    'Search the owner\'s food history: places, dishes, recipes, visits and home-cooked meals. ' +
    'Use for "where did I have good pho", "that Thai place I liked", "recipes with chickpeas", "places on my want-to-try list downtown". ' +
    'Text matches names, cuisines, tags, notes, dish names at a place and ingredients; filters narrow it down. Date range keeps items eaten/cooked in that period. ' +
    'Results are short rows, best-first (relevance, then rating; visits and cooked meals newest first), with `count` of all matches; use food_get with an id for full details (e.g. recipe steps).',
  input: {
    query: { type: 'string', description: 'Free text, e.g. "pho", "spicy noodles", "birthday"' },
    kind: { type: 'string', enum: ['any', 'place', 'dish', 'recipe', 'visit', 'cooked'], description: 'Default any' },
    cuisine: { type: 'string', description: 'e.g. "thai" (matches cuisine and tags)' },
    area: { type: 'string', description: 'Neighborhood/city, e.g. "downtown"' },
    status: { type: 'string', enum: STATUSES, description: 'Place status (limits results to places)' },
    min_rating: { type: 'number', minimum: 0, maximum: 10 },
    would_order_again: { type: 'boolean', description: 'Only dishes/recipes they would (true) or would not (false) have again' },
    tags: LIST('Any of these tags'),
    place: { type: 'string', description: 'Only dishes/visits at this place (name or id)' },
    since: { type: 'string', description: 'YYYY-MM-DD, inclusive' },
    until: { type: 'string', description: 'YYYY-MM-DD, inclusive' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 25' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const { since, until } = dateRange(args, ctx);
    const limit = Math.min(args.limit ?? 25, 100);
    let kinds = args.kind && args.kind !== 'any' ? [args.kind] : ['place', 'dish', 'recipe', 'visit', 'cooked'];
    if (args.status) kinds = kinds.filter((k) => k === 'place');
    if (args.area) kinds = kinds.filter((k) => k !== 'recipe' && k !== 'cooked');
    if (args.place) kinds = kinds.filter((k) => k === 'dish' || k === 'visit' || k === 'place');
    const has = (k) => kinds.includes(k);
    const placeId = args.place ? (await requirePlace(ctx, args.place, { area: args.area })).id : undefined;
    const tags = toList(args.tags, { lower: true });
    const hasTag = (vals) => !tags.length || tags.some((t) => termMatches(t, vals));
    const minR = args.min_rating;
    const range = Boolean(since || until);
    const q = cleanQuery(args.query);
    const withHistory = (f) => (range ? [...f, 'history'] : f);

    // SQL does the first pass: a word prefilter for text, filters that are plain fields, a limit.
    // Each kind is capped (SEARCH_CAP); `more` says when a cap was hit.
    const capped = [];
    const read = async (kind, query) => {
      const n = SEARCH_CAP[kind];
      const recs = await (q ? ctx.store.find(DOMAIN, { ...query, text: q, limit: n }) : ctx.store.list(DOMAIN, { ...query, limit: n }));
      if (recs.length >= n) capped.push(kind);
      return recs;
    };
    // Dish names count toward a place's text, so a text search for places also reads dishes.
    const dishesForText = has('dish') || (q && has('place'));
    const dishWhere = has('place') ? undefined : clean({
      rating: minR !== undefined ? { gte: minR } : undefined,
      would_order_again: args.would_order_again === undefined ? undefined : args.would_order_again ? 1 : 0,
    });
    const [placeHits, dishes, recipes, visits, cooks] = await Promise.all([
      !has('place') ? [] : q ? read('place', { type: 'place', fields: withHistory(PLACE_VIEW) }) : placeCatalog(ctx, withHistory(PLACE_VIEW), args.status ? { status: args.status } : undefined),
      !dishesForText ? [] : read('dish', { type: 'dish', parent: placeId, where: dishWhere, fields: withHistory(DISH_VIEW), order: q ? undefined : { by: 'rating' } }),
      !has('recipe') ? [] : q ? read('recipe', { type: 'recipe', fields: withHistory([...RECIPE_VIEW, 'ingredients']) }) : recipeCatalog(ctx, withHistory(RECIPE_VIEW)),
      !has('visit') ? [] : read('visit', { type: 'visit', since, until, parent: placeId }),
      !has('cooked') ? [] : read('cooked', { type: 'cook', since, until, where: minR !== undefined ? { rating: { gte: minR } } : undefined }),
    ]);

    // Places for labels and filters: the hits, plus the places of dishes and visits found.
    const placeById = byId(placeHits);
    const missing = [...dishes, ...visits].map((r) => r.place_id).filter((id) => id && !placeById.has(id));
    if (missing.length) for (const [id, p] of await lookup(ctx, missing, withHistory(PLACE_VIEW))) placeById.set(id, p);
    const recipeById = byId(recipes);
    const missingR = cooks.map((c) => c.recipe_id).filter((id) => id && !recipeById.has(id));
    if (missingR.length) for (const [id, r] of await lookup(ctx, missingR, ['name', 'cuisine', 'tags'])) recipeById.set(id, r);
    const dishNames = new Map();
    for (const d of dishes) if (d.place_id) dishNames.set(d.place_id, [...(dishNames.get(d.place_id) || []), d.name]);

    const docs = [];
    const add = (rec, view, text, sortRating, sortDate) => docs.push({ id: rec.id, view, text: text.flat().filter(Boolean).join(' '), sortRating, date: sortDate || rec.date || rec.created_at });

    if (has('place')) {
      // With text, a place is a candidate when its own text or one of its dishes matched.
      const candidates = q ? [...new Set([...placeHits, ...[...dishNames.keys()].map((id) => placeById.get(id)).filter(Boolean)])] : placeHits;
      for (const p of candidates) {
        if (placeId && p.id !== placeId) continue;
        if (args.status && p.status !== args.status) continue;
        if (args.cuisine && !termMatches(args.cuisine, [p.cuisine, p.tags, p.name])) continue;
        if (args.area && !areaMatches(args.area, p)) continue;
        if (minR !== undefined && !(p.rating >= minR)) continue;
        if (!hasTag([p.tags])) continue;
        if (range && !hadInRange(p, since, until)) continue;
        add(p, rows.place(p), [p.name, p.cuisine, p.area, p.city, p.tags, p.notes, p.recommended_by, dishNames.get(p.id)], p.rating, p.last_visited);
      }
    }
    if (has('dish')) {
      for (const d of dishes) {
        const p = placeById.get(d.place_id);
        if (placeId && d.place_id !== placeId) continue;
        if (args.cuisine && !termMatches(args.cuisine, [d.cuisine, d.tags, p?.cuisine, d.name])) continue;
        if (args.area && !(p && areaMatches(args.area, p))) continue;
        if (minR !== undefined && !(d.rating >= minR)) continue;
        if (args.would_order_again !== undefined && d.would_order_again !== args.would_order_again) continue;
        if (!hasTag([d.tags])) continue;
        if (range && !hadInRange(d, since, until)) continue;
        add(d, rows.dish(d, p), [d.name, homeOr(d, p), p?.cuisine, d.cuisine, d.tags, d.notes], d.rating, d.last_had);
      }
    }
    if (has('recipe')) {
      for (const r of recipes) {
        if (args.cuisine && !termMatches(args.cuisine, [r.cuisine, r.tags, r.name])) continue;
        if (minR !== undefined && !(r.rating >= minR)) continue;
        if (args.would_order_again !== undefined && r.would_make_again !== args.would_order_again) continue;
        if (!hasTag([r.tags])) continue;
        if (range && !hadInRange(r, since, until)) continue;
        add(r, rows.recipe(r), [r.name, r.cuisine, r.tags, r.ingredients, r.notes, r.last_tweaks], r.rating, r.last_cooked);
      }
    }
    if (has('visit')) {
      for (const v of visits) {
        const p = placeById.get(v.place_id);
        if (args.cuisine && !termMatches(args.cuisine, [p?.cuisine, p?.tags, v.place_name])) continue;
        if (args.area && !areaMatches(args.area, p || { area: v.place_area })) continue;
        const best = Math.max(v.rating ?? -1, ...(v.dishes || []).map((d) => d.rating ?? -1));
        if (minR !== undefined && !(best >= minR)) continue;
        if (!hasTag([p?.tags, v.occasion])) continue;
        add(v, rows.visit(v, p), [p?.name ?? v.place_name, p?.cuisine, (v.dishes || []).map((d) => [d.name, d.notes]), v.notes, v.occasion, v.companions], best >= 0 ? best : undefined);
      }
    }
    if (has('cooked')) {
      for (const c of cooks) {
        const r = recipeById.get(c.recipe_id);
        if (args.cuisine && !termMatches(args.cuisine, [r?.cuisine, r?.tags, c.recipe_name])) continue;
        if (!hasTag([r?.tags])) continue;
        add(c, rows.cooked(c, r), [r?.name ?? c.recipe_name, r?.cuisine, c.tweaks, c.notes, c.companions], c.rating);
      }
    }

    let hits = q ? search(docs, { query: q, fields: ['text'], limit: 100000 }) : docs;
    const onlyEvents = kinds.every((k) => k === 'visit' || k === 'cooked');
    hits = [...hits].sort((a, b) => {
      if (q && b._score !== a._score) return b._score - a._score;
      if (!onlyEvents && (b.sortRating ?? -1) !== (a.sortRating ?? -1)) return (b.sortRating ?? -1) - (a.sortRating ?? -1);
      return String(b.date || '').localeCompare(String(a.date || ''));
    });
    return clean({
      count: hits.length,
      results: hits.slice(0, limit).map((h) => (q ? { ...h.view, match: h._score } : h.view)),
      searched_for: q !== String(args.query ?? '').trim() && args.query ? q || '(filters only)' : undefined,
      more: capped.length ? `Only the newest or best ${capped.join(', ')} matches were ranked: add kind, place, since/until or min_rating to narrow it.` : undefined,
    });
  },
});

const favScore = (rating, count) => rating + 0.5 * Math.log2(1 + (count || 0));

function goToDishes(dishes) {
  const goTo = [];
  const skip = [];
  const other = [];
  for (const d of dishes) {
    if (d.would_order_again === false || (d.rating !== undefined && d.rating < 5)) skip.push(d);
    else if (d.would_order_again === true || d.rating >= 7 || (d.rating === undefined && (d.times_had || 0) >= 2)) goTo.push(d);
    else other.push(d);
  }
  const order = (a, b) => (b.rating ?? 0) - (a.rating ?? 0) || (b.times_had || 0) - (a.times_had || 0);
  return { goTo: goTo.sort(order), skip: skip.sort(order), other: other.sort(order) };
}

/** Dishes of several places in one query, grouped by place id. */
async function dishesByPlace(ctx, placeIds, fields = ['name', 'place_id', 'rating', 'times_had', 'would_order_again']) {
  const out = new Map();
  if (!placeIds.length) return out;
  const recs = await ctx.store.list(DOMAIN, { type: 'dish', where: { place_id: { in: placeIds } }, fields, limit: 400 });
  for (const d of recs) out.set(d.place_id, [...(out.get(d.place_id) || []), d]);
  return out;
}

const favorites = defineTool({
  name: 'food_favorites',
  description:
    'The owner\'s favorites: top places, dishes and recipes overall, or by cuisine/area. ' +
    'With `place` it answers "what do I usually get at X?": go-to dishes (would order again / highly rated, most ordered first), dishes to skip, and the last few visits. ' +
    'Ranking = rating, plus a small boost for how often they had it (rating + 0.5*log2(1+times)). Closed and avoided places are left out.',
  input: {
    place: { type: 'string', description: 'Name or id: switch to "what do I usually get here" mode' },
    area: { type: 'string', description: 'Neighborhood/city filter, or to pick the right branch of `place`' },
    kind: { type: 'string', enum: ['all', 'place', 'dish', 'recipe'], description: 'Default all' },
    cuisine: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Per kind, default 10' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const limit = args.limit ?? 10;
    if (args.place) {
      const p = await requirePlace(ctx, args.place, { area: args.area });
      const [dishes, visits] = await Promise.all([dishesOf(ctx, p.id, DISH_VIEW), ctx.store.children(DOMAIN, p.id, { type: 'visit', limit: 3 })]);
      const { goTo, skip, other } = goToDishes(dishes);
      return clean({
        place: placeView(p),
        go_to: goTo.slice(0, limit).map(dishAtPlace),
        skip: skip.slice(0, limit).map(dishAtPlace),
        also_had: other.slice(0, limit).map(dishAtPlace),
        dish_count: dishes.length > 2 * limit ? dishes.length : undefined,
        recent_visits: visits.map((v) => rows.visit(v, p)),
        note: dishes.length ? undefined : 'No dishes recorded here yet.',
      });
    }
    const kind = args.kind || 'all';
    const wantPlaces = kind === 'all' || kind === 'place';
    const wantDishes = kind === 'all' || kind === 'dish';
    const wantRecipes = (kind === 'all' && !args.area) || kind === 'recipe';
    const [places, dishes, recipes] = await Promise.all([
      wantPlaces || wantDishes ? placeCatalog(ctx, PLACE_VIEW) : [],
      // The best-rated dishes; how often they were had adds at most a little, so 100 is plenty.
      wantDishes ? ctx.store.list(DOMAIN, { type: 'dish', where: { rating: { exists: true } }, order: { by: 'rating' }, fields: DISH_VIEW, limit: 100 }) : [],
      wantRecipes ? recipeCatalog(ctx, RECIPE_VIEW) : [],
    ]);
    const placeById = byId(places);
    const out = {};
    if (wantPlaces) {
      const top = places
        .filter((p) => p.status === 'visited' && p.rating !== undefined)
        .filter((p) => !args.cuisine || termMatches(args.cuisine, [p.cuisine, p.tags, p.name]))
        .filter((p) => !args.area || areaMatches(args.area, p))
        .sort((a, b) => favScore(b.rating, b.visit_count) - favScore(a.rating, a.visit_count))
        .slice(0, limit);
      const dishMap = await dishesByPlace(ctx, top.map((p) => p.id));
      out.places = top.map((p) => clean({ ...rows.place(p), kind: undefined, status: undefined, go_to_dishes: goToDishes(dishMap.get(p.id) || []).goTo.slice(0, 3).map((d) => d.name) }));
    }
    if (wantDishes) {
      out.dishes = dishes
        .filter((d) => d.would_order_again !== false)
        .filter((d) => {
          const p = placeById.get(d.place_id);
          if (p && (p.status === 'closed' || p.status === 'avoid')) return false;
          if (args.cuisine && !termMatches(args.cuisine, [d.cuisine, d.tags, d.name, p?.cuisine])) return false;
          return !args.area || (p && areaMatches(args.area, p));
        })
        .sort((a, b) => favScore(b.rating, b.times_had) - favScore(a.rating, a.times_had))
        .slice(0, limit)
        .map((d) => clean({ ...rows.dish(d, placeById.get(d.place_id)), kind: undefined }));
    }
    if (wantRecipes) {
      out.recipes = recipes
        .filter((r) => r.rating !== undefined && r.would_make_again !== false)
        .filter((r) => !args.cuisine || termMatches(args.cuisine, [r.cuisine, r.tags, r.name]))
        .sort((a, b) => favScore(b.rating, b.times_cooked) - favScore(a.rating, a.times_cooked))
        .slice(0, limit)
        .map((r) => clean({ ...rows.recipe(r), kind: undefined }));
    }
    return out;
  },
});

const history = defineTool({
  name: 'food_history',
  description:
    'What and where the owner ate in a period: restaurant visits and home-cooked meals, newest first, with a summary over the whole period (meals out vs home, places, top cuisines, average of the ratings given). ' +
    'Use for "what did I eat this week", "where did we go out in October", "how often did I cook last month". Default: the last 30 days up to today (owner\'s time zone). ' +
    'entries are short rows (kind visit or cooked); `count` is the total in the period and `limit` (default 30, up to 500) shows more. `goals`: cooking and eating-out goals (hub_goals) with their pace, when set. Full details of one entry: food_get with its id.',
  input: {
    since: { type: 'string', description: 'YYYY-MM-DD, inclusive' },
    until: { type: 'string', description: 'YYYY-MM-DD, inclusive. Default today' },
    days: { type: 'integer', minimum: 1, maximum: 3660, description: 'Instead of since: the last N days including today (default 30)' },
    kind: { type: 'string', enum: ['all', 'out', 'home'], description: 'out = restaurant visits, home = cooked. Default all' },
    place: { type: 'string', description: 'Only visits to this place (name or id)' },
    limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Entries listed, default 30' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const until = args.until ? parseDate(args.until, ctx, 'until') : localDate(ctx);
    const since = args.since ? parseDate(args.since, ctx, 'since') : addDays(until, -((args.days ?? 30) - 1));
    if (since > until) throw new ToolError(`since (${since}) is after until (${until})`);
    const kind = args.kind || (args.place ? 'out' : 'all');
    const limit = Math.min(args.limit ?? 30, 500);
    const place = args.place ? await requirePlace(ctx, args.place) : null;
    const vq = { type: 'visit', since, until, parent: place?.id };
    const cq = { type: 'cook', since, until };
    const wantV = kind !== 'home';
    const wantC = kind !== 'out' && !place;
    // Totals are computed in SQL; only the listed entries are read as rows.
    const rated = { where: { rating: { exists: true } }, sum: ['rating'] };
    const [vByPlace, cByRecipe, vRated, cRated, visits, cooks] = await Promise.all([
      wantV ? ctx.store.group(DOMAIN, { ...vq, by: 'place_id' }) : [],
      wantC ? ctx.store.group(DOMAIN, { ...cq, by: 'recipe_id' }) : [],
      wantV ? ctx.store.group(DOMAIN, { ...vq, ...rated }) : [],
      wantC ? ctx.store.group(DOMAIN, { ...cq, ...rated }) : [],
      wantV ? ctx.store.list(DOMAIN, { ...vq, limit }) : [],
      wantC ? ctx.store.list(DOMAIN, { ...cq, limit }) : [],
    ]);
    const [placeById, recipeById] = await Promise.all([
      lookup(ctx, vByPlace.map((g) => g.key), ['name', 'area', 'cuisine']),
      lookup(ctx, cByRecipe.map((g) => g.key), ['name', 'cuisine']),
    ]);
    const cuisineCount = new Map();
    const bump = (list, n) => toList(list, { lower: true }).forEach((c) => cuisineCount.set(c, (cuisineCount.get(c) || 0) + n));
    vByPlace.forEach((g) => bump(placeById.get(g.key)?.cuisine, g.count));
    cByRecipe.forEach((g) => bump(recipeById.get(g.key)?.cuisine, g.count));
    const out = vByPlace.reduce((n, g) => n + g.count, 0);
    const home = cByRecipe.reduce((n, g) => n + g.count, 0);
    const ratedN = (vRated[0]?.count || 0) + (cRated[0]?.count || 0);
    const ratedSum = (vRated[0]?.sum?.rating || 0) + (cRated[0]?.sum?.rating || 0);
    const entries = [...visits.map((v) => rows.visit(v, placeById.get(v.place_id))), ...cooks.map((c) => rows.cooked(c, recipeById.get(c.recipe_id)))]
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, limit);
    return clean({
      since,
      until,
      place: place ? rows.place(place) : undefined,
      summary: clean({
        meals_out: out,
        meals_home: home,
        places: vByPlace.filter((g) => g.key).length,
        top_cuisines: [...cuisineCount].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([cuisine, times]) => ({ cuisine, times })),
        avg_rating: ratedN ? Math.round((ratedSum / ratedN) * 10) / 10 : undefined,
      }),
      count: out + home,
      goals: await goalsFor(ctx, DOMAIN, timelineEntries),
      entries,
      more: out + home > entries.length ? `showing ${entries.length} of ${out + home}; pass limit (up to 500) or a shorter period for more` : undefined,
    });
  },
});

/** Resolve id, or name (+kind/place/area), to one whole place/dish/recipe record. */
async function resolveTarget(ctx, args, { allowFuzzy = true } = {}) {
  if (args.id) {
    const r = await getById(ctx, args.id);
    if (!r) throw new ToolError(`No food record with id "${args.id}". Find ids with food_search or food_history.`);
    return r;
  }
  if (!args.name) throw new ToolError('Pass id, or name (with kind if it could be a place, dish or recipe).');
  if (args.kind === 'visit' || args.kind === 'cooked') throw new ToolError('Visits and cooked meals are found by id: look them up with food_history or food_search.');
  if (args.kind === 'place') {
    const places = await placeCatalog(ctx, PLACE_MATCH);
    const { rec } = await findPlace(ctx, args.name, { area: args.area, places, allowFuzzy, full: true });
    if (rec) return rec;
    const near = await requirePlace(ctx, args.name, { area: args.area }); // throws with suggestions when nothing fits
    return ctx.store.get(DOMAIN, near.id);
  }
  // Candidates: names only; the match is read whole afterwards.
  const DISH_MATCH = ['name', 'place_id', 'place_name', 'source'];
  let pool;
  if (args.kind === 'dish' || (args.place && !args.kind)) {
    if (!args.place) pool = await ctx.store.find(DOMAIN, { type: 'dish', text: args.name, fields: DISH_MATCH, limit: MAX_DISHES });
    else if (isHome(args.place)) pool = await ctx.store.list(DOMAIN, { type: 'dish', where: { source: 'home' }, fields: DISH_MATCH, limit: MAX_DISHES });
    else pool = await dishesOf(ctx, (await requirePlace(ctx, args.place, { area: args.area })).id, DISH_MATCH);
  } else if (args.kind === 'recipe') pool = await recipeCatalog(ctx, ['name']);
  else {
    const [places, dishes, recipes] = await Promise.all([
      placeCatalog(ctx, PLACE_MATCH),
      ctx.store.find(DOMAIN, { type: 'dish', text: args.name, fields: DISH_MATCH, limit: MAX_DISHES }),
      recipeCatalog(ctx, ['name']),
    ]);
    pool = [...places, ...dishes, ...recipes];
  }
  const label = (r) => (r.type === 'dish' ? dishLabel(r) : r.type === 'place' ? placeLabel(r) : `${r.name} (recipe) id=${r.id}`);
  const matches = rankMatches(pool, args.name, { extra: (r) => (r.type === 'place' ? placeExtra(r) : '') });
  const { rec } = pickMatch(matches, args.name, { what: args.kind || 'item', label, allowFuzzy });
  if (!rec) throw new ToolError(`Nothing named "${args.name}"${args.kind ? ` (${args.kind})` : ''}. Try food_search.`);
  return ctx.store.get(DOMAIN, rec.id);
}

const TARGET = {
  id: { type: 'string', description: 'Record id (from any food tool result). Preferred' },
  name: { type: 'string', description: 'Or a name, when no id is at hand' },
  kind: { type: 'string', enum: ['place', 'dish', 'recipe', 'visit', 'cooked'], description: 'What the name refers to' },
  place: { type: 'string', description: 'For a dish name: the place it is at (name/id, or "home")' },
  area: { type: 'string', description: 'For a place name: its area, to pick the right branch' },
};

const GET_DISHES = 30;
const GET_HISTORY = 10;

const getTool = defineTool({
  name: 'food_get',
  description:
    'Full details of one place, dish, recipe, visit or cooked meal by id or name. A recipe includes ingredients and steps (use for "how do I make my chili"), estimated nutrition per serving, any clash with the household\'s preferences, and its last 5 cooks; ' +
    `a place includes its dishes (best first, up to ${GET_DISHES}, with dish_count) and last 5 visits; a dish includes its last ${GET_HISTORY} ratings (history_count says how many in all).`,
  input: { ...TARGET, kind: KIND3 },
  readOnly: true,
  handler: async (args, ctx) => {
    const rec = await resolveTarget(ctx, args);
    if (rec.type === 'place') {
      const [dishes, visits] = await Promise.all([dishesOf(ctx, rec.id, DISH_VIEW), ctx.store.children(DOMAIN, rec.id, { type: 'visit', limit: 5 })]);
      const { goTo, skip, other } = goToDishes(dishes);
      return clean({
        place: placeView(rec),
        dishes: [...goTo, ...other, ...skip].slice(0, GET_DISHES).map(dishAtPlace),
        dish_count: dishes.length > GET_DISHES ? dishes.length : undefined,
        recent_visits: visits.map((v) => visitView(v, rec)),
      });
    }
    if (rec.type === 'dish') {
      const place = rec.place_id ? await ctx.store.get(DOMAIN, rec.place_id) : null;
      const h = [...(rec.history || [])].sort((a, b) => String(b.date).localeCompare(String(a.date)));
      return clean({ dish: dishView(rec, place), history: h.slice(0, GET_HISTORY).map(clean), history_count: h.length > GET_HISTORY ? h.length : undefined });
    }
    if (rec.type === 'recipe') {
      const [cooks, prefs] = await Promise.all([ctx.store.children(DOMAIN, rec.id, { type: 'cook', limit: 5 }), getPrefs(ctx.store)]);
      const against = conflictText(conflicts(prefs, recipeTexts(rec)));
      return clean({ recipe: recipeView(rec, { full: true }), preferences_flag: against, recent_cooks: cooks.map((c) => cookView(c, rec)) });
    }
    if (rec.type === 'visit') return { visit: visitView(rec, rec.place_id ? await ctx.store.get(DOMAIN, rec.place_id) : null) };
    if (rec.type === 'cook') return { cooked: cookView(rec, rec.recipe_id ? await ctx.store.get(DOMAIN, rec.recipe_id) : null) };
    return { [rec.type]: viewOf(rec) };
  },
});

// Fields food_update accepts, per record type.
const UPDATABLE = {
  place: ['name', 'area', 'city', 'address', 'coords', 'cuisine', 'price', 'tags', 'add_tags', 'remove_tags', 'status', 'rating', 'notes', 'recommended_by', 'url'],
  dish: ['name', 'cuisine', 'price', 'tags', 'add_tags', 'remove_tags', 'rating', 'would_order_again', 'notes'],
  recipe: ['name', 'cuisine', 'tags', 'add_tags', 'remove_tags', 'rating', 'would_make_again', 'would_order_again', 'notes', 'ingredients', 'steps', 'time_min', 'servings', 'source_url'],
  visit: ['date', 'rating', 'with', 'companions', 'occasion', 'how', 'spend', 'notes'],
  cook: ['date', 'rating', 'would_make_again', 'would_order_again', 'tweaks', 'notes', 'with', 'companions'],
};
const TARGET_KEYS = new Set(['id', 'name', 'kind', 'place', 'area']);

/** Places, dishes or a recipe whose history has an entry for this visit/cook. */
function logParents(rec) {
  return rec.type === 'visit' ? [rec.place_id, ...(rec.dishes || []).map((d) => d.dish_id)] : [rec.recipe_id];
}

/** food_update {preferences}: the household's diet, allergies and dislikes, one record (preferences.js). */
async function setPreferences(args, ctx) {
  if (ctx.grant) throw new ToolError('Only the owner can change food preferences.');
  const others = Object.keys(args).filter((k) => k !== 'preferences' && args[k] !== undefined);
  if (others.length) throw new ToolError(`Pass preferences alone, without ${others.join(', ')}: they belong to no place or recipe.`);
  const input = args.preferences;
  if (!input || typeof input !== 'object' || !['diet', 'allergies', 'dislikes'].some((k) => input[k] !== undefined)) {
    throw new ToolError('preferences needs diet, allergies or dislikes, e.g. { allergies: ["peanuts"] } (mode "remove" takes them off).');
  }
  let next;
  try {
    next = changePrefs(prefsOf(await ctx.store.get(DOMAIN, PREFS_ID)), input);
  } catch (err) {
    throw new ToolError(err.message);
  }
  const p = prefsOf(await ctx.store.put(DOMAIN, { id: PREFS_ID, type: PREFS_TYPE, ...next }));
  return { preferences: p ?? {}, message: p ? `Saved. ${prefsLine(p)} Allergies and the diet are hard rules in suggestions and plans; dislikes are avoided when there is a choice.` : 'No food preferences are set now.' };
}

const update = defineTool({
  name: 'food_update',
  description:
    'Correct or change a place, dish, recipe, visit or cooked meal: rename, fix area/cuisine/price/tags, change status (e.g. "Thai Basil closed", "I tried it" -> visited, "never again" -> avoid), fix a rating or date. ' +
    'Identify it by id (best) or name (+kind). For a place/dish/recipe: `new_name` renames (visits and cooks show the new name); `rating` corrects the most recent rating (use food_rate_dish/food_log_visit to record a new opinion over time). ' +
    'For a visit: date/rating changes also update the place and dish stats; `with` replaces who was there. To change the dishes of a visit, remove it and log it again. Returns the updated record. ' +
    'preferences (alone, no id or name): the household\'s diet, allergies and dislikes ("I\'m allergic to peanuts", "Sam doesn\'t eat pork": "pork (Sam)"), used by food_recommend and meal planning.',
  input: {
    ...TARGET,
    preferences: {
      type: 'object',
      properties: {
        diet: LIST('e.g. vegetarian, vegan, pescatarian, gluten free, halal'),
        allergies: LIST('Hard rule: e.g. peanuts, tree nuts, shellfish, dairy, gluten'),
        dislikes: LIST('Soft: e.g. cilantro, olives'),
        mode: { type: 'string', enum: ['add', 'remove', 'replace'], description: 'Default add' },
      },
      description: 'Change the household\'s food preferences; returns them all',
    },
    new_name: { type: 'string', description: 'Rename to this' },
    new_area: { type: 'string', description: 'Set the place area (use instead of `area`, which identifies the place)' },
    city: { type: 'string' },
    address: ADDRESS_INPUT,
    coords: COORDS_INPUT,
    cuisine: LIST('Replace cuisines'),
    price: { type: ['integer', 'number', 'string'], description: 'Place: level 1-4 / "$$". Dish: amount paid' },
    tags: LIST('Replace tags'),
    add_tags: LIST('Tags to add'),
    remove_tags: LIST('Tags to remove'),
    status: { type: 'string', enum: STATUSES },
    rating: RATING('Corrected rating:'),
    would_order_again: { type: 'boolean' },
    would_make_again: { type: 'boolean' },
    notes: { type: 'string', description: 'Replaces notes ("" clears)' },
    recommended_by: { type: 'string' },
    url: { type: 'string' },
    ingredients: { type: ['array', 'string'], items: { type: 'string' } },
    steps: { type: ['array', 'string'], items: { type: 'string' } },
    time_min: { type: 'number' },
    servings: { type: 'number' },
    source_url: { type: 'string' },
    date: { type: 'string', description: 'Visit/cook date YYYY-MM-DD' },
    with: { ...withInput('was there (replaces the list)'), description: 'Visit/cook: who was there, replacing the list, e.g. ["Sam"]' },
    companions: LIST('Older name for with'),
    occasion: { type: 'string' },
    how: { type: 'string', enum: ['dine_in', 'takeout', 'delivery'] },
    spend: { type: 'number' },
    tweaks: { type: 'string' },
  },
  handler: async (args, ctx) => {
    if (args.preferences !== undefined) return setPreferences(args, ctx);
    // id/name/kind/place/area identify the record; new_name/new_area change it.
    const changes = {};
    for (const [k, v] of Object.entries(args)) if (!TARGET_KEYS.has(k) && v !== undefined) changes[k] = v;
    if (changes.new_name !== undefined) { changes.name = changes.new_name; delete changes.new_name; }
    if (changes.new_area !== undefined) { changes.area = changes.new_area; delete changes.new_area; }
    if (!Object.keys(changes).length) throw new ToolError('Nothing to change: pass the fields to update (e.g. status, rating, new_name).');

    const rec = await resolveTarget(ctx, args, { allowFuzzy: false });
    const allowed = UPDATABLE[rec.type] || [];
    const bad = Object.keys(changes).filter((k) => !allowed.includes(k));
    if (bad.length) throw new ToolError(`Can't set ${bad.join(', ')} on a ${rec.type}. Allowed: ${allowed.join(', ')}.`);
    const today = localDate(ctx);
    let next = { ...rec };
    const setText = (k) => { if (changes[k] !== undefined) next[k] = changes[k] === '' ? undefined : String(changes[k]); };

    if (rec.type === 'place' || rec.type === 'dish' || rec.type === 'recipe') {
      if (changes.name !== undefined) {
        if (!String(changes.name).trim()) throw new ToolError('new_name cannot be empty');
        next.name = String(changes.name).trim();
      }
      ['area', 'city', 'address', 'notes', 'recommended_by', 'url', 'source_url'].forEach(setText);
      if (changes.cuisine !== undefined) next.cuisine = toList(changes.cuisine, { lower: true });
      if (changes.tags !== undefined) next.tags = toList(changes.tags, { lower: true });
      if (changes.add_tags !== undefined) next.tags = union(next.tags, toList(changes.add_tags, { lower: true }));
      if (changes.remove_tags !== undefined) {
        const rm = new Set(toList(changes.remove_tags, { lower: true }));
        next.tags = (next.tags || []).filter((t) => !rm.has(t));
      }
      if (changes.price !== undefined) {
        if (rec.type === 'place') next.price = parsePrice(changes.price);
        else if (typeof changes.price === 'number') next.price = changes.price;
        else throw new ToolError('Dish price must be a number (amount paid)');
      }
      if (changes.status !== undefined) {
        next.status = changes.status;
        next.wishlist_added = changes.status === 'want_to_try' ? rec.wishlist_added || today : undefined;
      }
      if (changes.ingredients !== undefined) {
        next.ingredients = toList(changes.ingredients, { sep: /\n/ });
        next.keys = ingredientKeys(next.ingredients);
      }
      if (changes.steps !== undefined) next.steps = toList(changes.steps, { sep: /\n/ });
      if (changes.time_min !== undefined) next.time_min = changes.time_min;
      if (changes.servings !== undefined) next.servings = changes.servings;
      if (rec.type === 'recipe' && (changes.ingredients !== undefined || changes.servings !== undefined)) next = await withNutrition(ctx.store, next);
      if (changes.coords !== undefined) next = withCoords(next, parseCoords(changes.coords));
      if (changes.rating !== undefined) next = correctLatest(next, 'rating', parseRating(changes.rating), today);
      // A place's rating corrected by hand replaces its rank from comparisons (src/core/ranking.js).
      const unranked = rec.type === 'place' && changes.rating !== undefined && typeof next.rank_score === 'number';
      if (unranked) delete next.rank_score;
      const again = changes.would_order_again ?? changes.would_make_again;
      if (again !== undefined) next = correctLatest(next, 'again', again, today);
      // A rename writes only this record: visits, dishes and cooks look up the live name.
      const rb = rec.type === 'place' ? await recommendedBy(ctx.store, [DOMAIN, rec.id], changes.recommended_by) : undefined;
      const [saved] = await putWithPeople(ctx.store, DOMAIN, [prep(summarize(next))], rb, unranked ? unrankChange(rec.id) : undefined);
      return clean({ updated: viewOf(saved), changed: Object.keys(changes), new_people: newPeople(rb), unranked: unranked ? 'Out of the restaurant ranking: the rating given replaces its rank.' : undefined });
    }

    // visit / cook: the entry and the summaries of its place, dishes or recipe, in one batch.
    const date = changes.date !== undefined ? parseDate(changes.date, ctx) : undefined;
    const rating = parseRating(changes.rating);
    if (date) next.date = date;
    if (rating !== undefined) next.rating = rating;
    const people = changes.with !== undefined || changes.companions !== undefined
      ? await withPeople(ctx.store, [DOMAIN, rec.id], [...splitNames(changes.with), ...splitNames(changes.companions)], { replace: true })
      : undefined;
    if (people) next.companions = people.names;
    ['occasion', 'how', 'notes', 'tweaks'].forEach(setText);
    if (changes.spend !== undefined) next.spend = changes.spend;
    const again = changes.would_make_again ?? changes.would_order_again;
    if (again !== undefined) next.would_make_again = again;
    const link = rec.type === 'visit' ? 'visit_id' : 'cook_id';
    const parents = await ctx.store.getMany(DOMAIN, logParents(rec));
    const updatedParents = parents.map((parent) => {
      const h = (parent.history || []).map((e) => {
        if (e[link] !== rec.id) return e;
        const out = { ...e };
        if (date) out.date = date;
        // A visit's rating is the place's overall rating, so only the place entry takes it.
        if (parent.type === 'place' && rating !== undefined) Object.assign(out, { rating, explicit: true });
        if (parent.type === 'recipe') {
          if (rating !== undefined) out.rating = rating;
          if (again !== undefined) out.again = again;
          if (changes.tweaks !== undefined) out.notes = changes.tweaks || undefined;
        }
        return out;
      });
      return summarize({ ...parent, history: h });
    });
    const [saved] = await putWithPeople(ctx.store, DOMAIN, [next, ...updatedParents].map(prep), people);
    return clean({ updated: viewOf(saved, { place: parents.find((p) => p.id === rec.place_id), recipe: parents.find((p) => p.id === rec.recipe_id) }), changed: Object.keys(changes), new_people: newPeople(people) });
  },
});

const remove = defineTool({
  name: 'food_remove',
  description:
    'Delete a place, dish, recipe, visit or cooked meal (by id, or name + kind). Removing a visit or cooked meal also takes its ratings out of the place/dish/recipe stats. ' +
    'A place with dishes/visits, or a recipe with cook logs, needs cascade: true (deletes those too); for a place that just shut down, prefer food_update status "closed". ' +
    'Confirm with the owner before deleting anything with history. Returns what was removed.',
  input: { ...TARGET, cascade: { type: 'boolean', description: 'Also delete the dishes/visits of a place, or the cook logs of a recipe' } },
  handler: async (args, ctx) => {
    const rec = await resolveTarget(ctx, args, { allowFuzzy: false });
    const removed = { kind: rec.type === 'cook' ? 'cooked' : rec.type, id: rec.id, name: rec.name || rec.place_name || rec.recipe_name, date: rec.date };
    const also = {};
    const label = { dish: 'dishes', visit: 'visits', cook: 'cooked' };
    if (rec.type === 'place' || rec.type === 'recipe') {
      const childTypes = rec.type === 'place' ? ['dish', 'visit'] : ['cook'];
      const counts = await ctx.store.group(DOMAIN, { type: childTypes, parent: rec.id, by: 'type' });
      if (counts.length && !args.cascade) {
        const n = (t) => counts.find((c) => c.key === t)?.count || 0;
        const text = childTypes.map((t) => `${n(t)} ${t === 'cook' ? 'cook log' : t}(s)`).join(' and ');
        throw new ToolError(
          `${rec.name} has ${text}. Call again with cascade: true to delete them too${rec.type === 'place' ? ', or use food_update with status "closed" or "avoid" to keep the history' : ''}.`
        );
      }
      // Ids only (no data), a page at a time.
      for (;;) {
        const kids = await ctx.store.children(DOMAIN, rec.id, { type: childTypes, fields: [], limit: 400 });
        if (!kids.length) break;
        await ctx.store.removeMany(DOMAIN, kids.map((k) => k.id));
        for (const k of kids) also[label[k.type]] = (also[label[k.type]] || 0) + 1;
        if (kids.length < 400) break;
      }
      await ctx.store.remove(DOMAIN, rec.id);
    } else if (rec.type === 'visit' || rec.type === 'cook') {
      const link = rec.type === 'visit' ? 'visit_id' : 'cook_id';
      const drop = [rec.id];
      const keep = [];
      for (const parent of await ctx.store.getMany(DOMAIN, logParents(rec))) {
        const h = (parent.history || []).filter((e) => e[link] !== rec.id);
        if (parent.type === 'dish' && !h.length && parent.first_visit_id === rec.id) {
          drop.push(parent.id); // the dish only existed because of this visit
          also.dishes = (also.dishes || 0) + 1;
        } else keep.push(summarize({ ...parent, history: h }));
      }
      await saveMany(ctx, keep);
      await ctx.store.removeMany(DOMAIN, drop);
    } else {
      await ctx.store.remove(DOMAIN, rec.id);
    }
    return clean({ removed: clean(removed), also_removed: Object.keys(also).length ? also : undefined });
  },
});

// ---------- recommend ----------

/** Top cuisines from the place and recipe catalogs (their visit and cook counts). */
function topCuisines(places, recipes) {
  const cuisines = new Map();
  const addC = (list, times, rating) => {
    for (const c of toList(list, { lower: true })) {
      const e = cuisines.get(c) || { cuisine: c, times: 0, rsum: 0, rn: 0 };
      e.times += times;
      if (rating !== undefined) {
        e.rsum += rating * times;
        e.rn += times;
      }
      cuisines.set(c, e);
    }
  };
  for (const p of places) if (p.status !== 'want_to_try' && (p.visit_count || p.rating !== undefined)) addC(p.cuisine, p.visit_count || 1, p.rating);
  for (const r of recipes) if (r.times_cooked) addC(r.cuisine, r.times_cooked, r.rating);
  return [...cuisines.values()].map((e) => {
    const avg = e.rn ? Math.round((e.rsum / e.rn) * 10) / 10 : undefined;
    return { cuisine: e.cuisine, times: e.times, avg_rating: avg, score: (avg ?? 6) * Math.log2(1 + e.times) };
  });
}

const AVOID_SHOWN = 8;

/**
 * A compact taste profile: top cuisines, loved dishes and recipes, and a short avoid list
 * (most recent first, with totals), never the whole library.
 */
function tasteProfile({ places, recipes, loved, bad, placeById }) {
  const ranked = topCuisines(places, recipes);
  const top = ranked
    .filter((c) => c.avg_rating === undefined || c.avg_rating >= 5)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map(({ score, ...c }) => clean(c));
  const placeName = (d) => homeOr(d, placeById.get(d.place_id));
  const lovedDishes = loved
    .filter((d) => d.rating >= 8 || (d.would_order_again === true && d.rating >= 7))
    .sort((a, b) => favScore(b.rating, b.times_had) - favScore(a.rating, a.times_had))
    .slice(0, 10)
    .map((d) => clean({ name: d.name, place: placeName(d), rating: d.rating, times_had: d.times_had }));
  const lovedRecipes = recipes.filter((r) => r.rating >= 8).sort((a, b) => b.rating - a.rating).slice(0, 5).map((r) => clean({ name: r.name, rating: r.rating, times_cooked: r.times_cooked }));
  const avoidPlaces = places.filter((p) => p.status === 'avoid' || p.rating <= 4).sort((a, b) => String(b.last_visited || '').localeCompare(String(a.last_visited || '')));
  const avoidRecipes = recipes.filter((r) => r.would_make_again === false || r.rating <= 4);
  const avoid = clean({
    places: avoidPlaces.slice(0, AVOID_SHOWN).map((p) => p.name),
    dishes: bad.slice(0, AVOID_SHOWN).map((d) => `${d.name} @ ${placeName(d)}`),
    recipes: avoidRecipes.slice(0, AVOID_SHOWN).map((r) => r.name),
    cuisines: ranked.filter((c) => c.avg_rating !== undefined && c.avg_rating < 5 && c.times >= 2).map((c) => c.cuisine),
    more: avoidPlaces.length > AVOID_SHOWN || avoidRecipes.length > AVOID_SHOWN ? 'only the most recent are listed; candidates below already leave out avoided places and dishes' : undefined,
  });
  return clean({ top_cuisines: top, loved_dishes: lovedDishes, loved_recipes: lovedRecipes, avoid });
}

const DISH_BRIEF = ['name', 'place_id', 'place_name', 'source', 'rating', 'times_had', 'would_order_again'];
// Cooking only needs places for the taste profile (cuisines, avoid list, names), not the wishlist.
const PLACE_TASTE = ['name', 'status', 'cuisine', 'rating', 'visit_count', 'last_visited'];

/**
 * Dishes the owner eats often (food memory: 3+ times, eaten in the last 90 days) that have no
 * saved recipe: not restaurant dishes, not plain foods from the USDA table (a banana is not a
 * recipe), not linked to or named like a recipe. Two queries: { name, times, last }.
 */
async function eatenWithoutRecipe(ctx, today, recipes, limit) {
  const often = await ctx.store.listFoodStats({ since: addDays(today, -90), minTimes: 3, limit: 40 });
  if (!often.length) return [];
  const foods = byId(await ctx.store.getMany(DOMAIN, often.map((s) => s.food_id), { fields: ['name', 'key', 'kind', 'recipe_id'] }));
  const saved = new Set(recipes.map((r) => foodKey(r.name)));
  const out = [];
  for (const s of often) {
    const f = foods.get(s.food_id);
    if (!f || f.type !== 'food' || f.kind === 'restaurant' || f.recipe_id || saved.has(f.key) || usdaFor(f.name)) continue;
    out.push({ name: f.name, times: s.times, last: s.last_eaten });
    if (out.length >= limit) break;
  }
  return out;
}

const recommend = defineTool({
  name: 'food_recommend',
  description:
    'Gather what Claude needs to suggest where to eat or what to cook ("where should we eat tonight?", "I\'m craving noodles", "something quick to cook", "date night spot downtown under $$$"). ' +
    'Returns the owner\'s taste profile (top cuisines weighted by rating, loved dishes, a short list of things to avoid), matching places (trusted favorites with their go-to dishes, and want-to-try wishlist), ' +
    'what they ate recently (to avoid repeats), matching recipes when cooking is an option, and `guidance`. YOU make the picks: give 3 options (a trusted favorite, something from their wishlist or an untried recipe, and a new idea from your own knowledge) with one-line reasons. ' +
    'Hard filters: cuisine, area, price_max, time_available_min (recipes), and the household\'s allergies and diet (food_update preferences). Soft boosts: craving, occasion, with_whom; dislikes lower a recipe.',
  input: {
    craving: { type: 'string', description: 'What they feel like, e.g. "noodles", "something spicy", "pho"' },
    cuisine: { type: 'string', description: 'Restrict to a cuisine, e.g. "thai"' },
    area: { type: 'string', description: 'Where, e.g. "downtown"' },
    price_max: PRICE,
    mode: { type: 'string', enum: ['eat_out', 'cook', 'either'], description: 'Default either' },
    time_available_min: { type: 'number', description: 'Minutes available to cook (filters recipes)' },
    occasion: { type: 'string', description: 'e.g. "date night", "quick lunch", "birthday"' },
    with_whom: { type: 'string', description: 'Who is coming (matches past companions)' },
    avoid_recent_days: { type: 'integer', minimum: 0, maximum: 60, description: 'Treat things eaten in the last N days as repeats. Default 7' },
    limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Max candidates per list, default 5' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const today = localDate(ctx);
    const mode = args.mode || 'either';
    const limit = args.limit ?? 5;
    const priceMax = parsePrice(args.price_max, 'price_max');
    const recentDays = args.avoid_recent_days ?? 7;
    const recentSince = addDays(today, -recentDays);
    const isRecent = (d) => Boolean(d) && d >= recentSince && d <= today;
    const wantPlaces = mode !== 'cook';
    const wantRecipes = mode !== 'eat_out';
    const craving = args.craving ? cleanQuery(args.craving) : '';
    const findText = (type, text, fields) => (text ? ctx.store.find(DOMAIN, { type, text, fields, limit: 100 }) : []);

    // Reads are bounded by what each part of the answer needs (docs/DATA-MODEL.md, section 3): the
    // place and recipe catalogs, the newest or best few log rows, and text prefilters in SQL.
    // The household's preferences come with the recipe catalog (one query for both).
    const [places, { recipes, prefs }, recentVisits, recentCooks, loved, low, skipped, cravingDishes, cuisineDishes, withVisits, occasionVisits] = await Promise.all([
      wantPlaces ? placeCatalog(ctx, PLACE_VIEW) : placeCatalog(ctx, PLACE_TASTE, { status: { ne: 'want_to_try' } }),
      recipesWithPrefs(ctx.store, { fields: RECIPE_VIEW }),
      ctx.store.list(DOMAIN, { type: 'visit', since: recentSince, until: today, fields: ['place_id', 'place_name', 'dishes'], limit: 15 }),
      ctx.store.list(DOMAIN, { type: 'cook', since: recentSince, until: today, fields: ['recipe_id', 'recipe_name'], limit: 15 }),
      ctx.store.list(DOMAIN, { type: 'dish', where: { rating: { gte: 7 } }, order: { by: 'rating' }, fields: DISH_BRIEF, limit: 25 }),
      ctx.store.list(DOMAIN, { type: 'dish', where: { rating: { lte: 4 } }, order: { by: 'updated_at' }, fields: DISH_BRIEF, limit: AVOID_SHOWN }),
      ctx.store.list(DOMAIN, { type: 'dish', where: { would_order_again: 0 }, order: { by: 'updated_at' }, fields: DISH_BRIEF, limit: AVOID_SHOWN }),
      wantPlaces ? findText('dish', craving, ['name', 'place_id']) : [],
      wantPlaces ? findText('dish', args.cuisine, ['name', 'place_id']) : [],
      wantPlaces ? visitsWith(ctx, args.with_whom) : [],
      wantPlaces ? findText('visit', args.occasion, ['place_id', 'occasion']) : [],
    ]);
    const placeById = byId(places);
    const recipeById = byId(recipes);
    const bad = [...new Map([...skipped, ...low].map((d) => [d.id, d])).values()];

    const recently = [
      ...recentVisits.map((v) => clean({ date: v.date, where: placeById.get(v.place_id)?.name ?? v.place_name, cuisine: placeById.get(v.place_id)?.cuisine, dishes: dishList(v.dishes) })),
      ...recentCooks.map((c) => clean({ date: c.date, where: 'home', cooked: recipeById.get(c.recipe_id)?.name ?? c.recipe_name, cuisine: recipeById.get(c.recipe_id)?.cuisine })),
    ].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 15);

    // Allergies and the diet rule recipes and dishes out; dislikes only lower them.
    const flagOf = new Map(recipes.map((r) => [r.id, conflicts(prefs, recipeTexts(r))]));
    const ruledOut = new Set(recipes.filter((r) => isHard(flagOf.get(r.id))).map((r) => r.name));
    const dishOk = (d) => !isHard(conflicts(prefs, [d.name]));
    const out = { request: clean({ ...args, mode }), preferences: prefsLine(prefs), taste_profile: tasteProfile({ places, recipes, loved: loved.filter(dishOk), bad, placeById }), recently_eaten: recently };
    if (ruledOut.size && out.taste_profile.loved_recipes) out.taste_profile.loved_recipes = out.taste_profile.loved_recipes.filter((r) => !ruledOut.has(r.name));
    let dishesLeftOut = 0;

    if (wantPlaces) {
      const group = (recs, value) => {
        const m = new Map();
        for (const r of recs) if (r.place_id) m.set(r.place_id, [...(m.get(r.place_id) || []), ...[].concat(value(r) ?? [])]);
        return m;
      };
      const cravingAt = group(cravingDishes, (d) => d.name);
      const cuisineAt = group(cuisineDishes, (d) => d.name);
      const companionsAt = group(withVisits, (v) => v.companions);
      const occasionsAt = group(occasionVisits, (v) => v.occasion);
      const cands = [];
      for (const p of places) {
        if (p.status === 'closed' || p.status === 'avoid') continue;
        if (p.status === 'visited' && p.rating !== undefined && p.rating < 6) continue;
        if (args.cuisine && !termMatches(args.cuisine, [p.cuisine, p.tags, p.name, cuisineAt.get(p.id)])) continue;
        if (args.area && !(areaMatches(args.area, p) || termMatches(args.area, [p.name]))) continue;
        if (priceMax && p.price && p.price > priceMax) continue;
        const matches = [];
        const crave = craving ? textHit(craving, [p.name, p.cuisine, p.tags, p.notes, cravingAt.get(p.id)]) : 0;
        if (crave >= 0.5) matches.push('craving');
        const occ = args.occasion && termMatches(args.occasion, [p.tags, occasionsAt.get(p.id), p.notes]);
        if (occ) matches.push('occasion');
        const withWhom = args.with_whom && (companionsAt.get(p.id) || []).some((c) => termMatches(args.with_whom, [c]) || termMatches(c, [args.with_whom]));
        if (withWhom) matches.push('with_whom');
        const recent = isRecent(p.last_visited);
        const boost = 3 * crave + (occ ? 1 : 0) + (withWhom ? 1 : 0) - (recent ? 3 : 0);
        cands.push({ p, score: (p.status === 'visited' ? favScore(p.rating ?? 6, p.visit_count) : 0) + boost, boost, matches, recent });
      }
      const favs = cands.filter((c) => c.p.status === 'visited').sort((a, b) => b.score - a.score).slice(0, limit);
      const wish = cands
        .filter((c) => c.p.status === 'want_to_try')
        .sort((a, b) => b.boost - a.boost || String(a.p.wishlist_added || '').localeCompare(String(b.p.wishlist_added || '')))
        .slice(0, limit);
      // Go-to and skip dishes only for the places shown.
      const dishMap = await dishesByPlace(ctx, favs.map((c) => c.p.id));
      const view = ({ p, matches, recent }) => {
        const all = dishMap.get(p.id) || [];
        const fit = prefs ? all.filter(dishOk) : all;
        dishesLeftOut += all.length - fit.length;
        const { goTo, skip } = goToDishes(fit);
        return clean({
          id: p.id, name: p.name, area: p.area, cuisine: p.cuisine, price: p.price, rating: p.rating, visits: p.visit_count,
          days_since: p.last_visited ? daysBetween(p.last_visited, today) : undefined,
          go_to_dishes: goTo.slice(0, 3).map((d) => (d.rating !== undefined ? `${d.name} ${d.rating}` : d.name)),
          skip_dishes: skip.slice(0, 3).map((d) => d.name),
          tags: p.tags, notes: p.notes, recommended_by: p.recommended_by,
          wishlist_added: p.status === 'want_to_try' ? p.wishlist_added : undefined,
          matches, recent: recent || undefined,
        });
      };
      out.places = { favorites: favs.map(view), wishlist: wish.map(view) };
    }

    if (wantRecipes) {
      // What is on sale, what the week already needs (so suggestions can share a shop) and what in
      // the pantry is near its use-by day. Only the grocery list's keys are needed: one row, from
      // SQL; the pantry is a small catalog. The four reads go out as one query (batchedReads).
      const kitchen = batchedReads(ctx.store);
      const [deals, keyRows, plans, pantry] = await Promise.all([
        currentDeals({ ...ctx, store: kitchen }, today),
        kitchen.group('kitchen', { type: 'grocery', where: { checked: { exists: false } }, by: 'type', values: ['key'] }),
        kitchen.list('kitchen', { type: 'plan', since: today, until: addDays(today, 6), fields: ['recipe_id'], limit: 100 }),
        kitchen.list('kitchen', { type: 'pantry', fields: ['name', 'key', 'qty', 'unit', 'expires', 'out'], all: true }),
      ]);
      const staples = stockKeys(pantry);
      const soon = useSoon(pantry, today);
      const plannedIds = new Set(plans.map((p) => p.recipe_id).filter(Boolean));
      const weekKeys = [...recipes.filter((r) => plannedIds.has(r.id)).flatMap((r) => recipeKeys(r, staples)), ...(keyRows[0]?.values.key ?? [])];
      const cands = [];
      for (const r of recipes) {
        if (r.would_make_again === false || r.rating <= 4) continue;
        const flag = flagOf.get(r.id);
        if (isHard(flag)) continue;
        if (args.cuisine && !termMatches(args.cuisine, [r.cuisine, r.tags, r.name])) continue;
        if (args.time_available_min && r.time_min && r.time_min > args.time_available_min) continue;
        const matches = [];
        const crave = craving ? textHit(craving, [r.name, r.cuisine, r.tags, r.keys]) : 0;
        if (crave >= 0.5) matches.push('craving');
        const occ = args.occasion && termMatches(args.occasion, [r.tags]);
        if (occ) matches.push('occasion');
        const recent = isRecent(r.last_cooked);
        const onSale = recipeOnSale(r, deals, staples);
        const shares = plannedIds.has(r.id) ? [] : sharedIngredients(r, weekKeys, staples);
        const useUp = plannedIds.has(r.id) ? [] : usesSoon(r, soon);
        if (onSale.length) matches.push('on_sale');
        if (shares.length) matches.push('shares_ingredients');
        if (useUp.length) matches.push('uses_soon');
        cands.push({
          r,
          score: (r.times_cooked ? favScore(r.rating ?? 6, r.times_cooked) : 0) + 3 * crave + (occ ? 1 : 0) - (recent ? 3 : 0)
            + Math.min(onSale.length, 3) * 0.5 + Math.min(shares.length, 3) * 0.4 + Math.min(useUp.length, 2) * 0.8 - (flag?.dislike ? 2 : 0),
          view: clean({
            id: r.id, name: r.name, cuisine: r.cuisine, time_min: r.time_min, rating: r.rating, cooked: r.times_cooked || undefined,
            days_since: r.last_cooked ? daysBetween(r.last_cooked, today) : undefined,
            time_unknown: args.time_available_min && !r.time_min ? true : undefined, matches, recent: recent || undefined,
            on_sale: onSale.slice(0, 3).map((x) => `${x.ingredient} (${x.deal}, ${x.item})`),
            shares_with_this_week: shares.slice(0, 4),
            uses_soon: useUp.slice(0, 3),
            planned_this_week: plannedIds.has(r.id) || undefined,
            dislikes: flag?.dislike,
          }),
        });
      }
      out.recipes = {
        favorites: cands.filter((c) => c.r.times_cooked > 0).sort((a, b) => b.score - a.score).slice(0, limit).map((c) => c.view),
        untried: cands.filter((c) => !c.r.times_cooked).sort((a, b) => b.score - a.score).slice(0, limit).map((c) => c.view),
      };
      const fromMeals = (await eatenWithoutRecipe(ctx, today, recipes, Math.min(limit, 3))).filter(dishOk);
      if (fromMeals.length) out.recipes.from_meals = fromMeals;
    }

    const n = (x) => x?.length || 0;
    const haveHistory = places.length + recipes.length > 0;
    const cravingFound = !args.craving || [...(out.places?.favorites || []), ...(out.places?.wishlist || []), ...(out.recipes?.favorites || []), ...(out.recipes?.untried || [])].some((c) => c.matches?.includes('craving'));
    out.guidance = [
      'Make 3 picks for the owner, each with a one-line reason tied to their data:',
      mode === 'cook'
        ? '(1) a trusted recipe they rate highly, (2) an untried saved recipe, (3) a new dish idea from your own knowledge that fits their top cuisines and loved dishes.'
        : mode === 'eat_out'
          ? '(1) a trusted favorite place (name the go-to dish and their rating), (2) a wishlist place, (3) a new place or dish idea from your own knowledge that fits their taste (say it is not from their history; do not invent specific restaurant details you are unsure of).'
          : '(1) a trusted favorite (place with its go-to dish, or a top recipe), (2) something new to them from their wishlist or untried recipes, (3) a fresh idea from your own knowledge that fits their taste (say it is not from their history).',
      out.recipes && [...out.recipes.favorites, ...out.recipes.untried].some((c) => c.on_sale || c.shares_with_this_week)
        ? 'For cooking picks, name the ingredients on sale (with the store) and those shared with this week\'s plan or grocery list (shares_with_this_week): one shop covers several meals.'
        : '',
      out.recipes && [...out.recipes.favorites, ...out.recipes.untried].some((c) => c.uses_soon) ? 'uses_soon: pantry items near their use-by day that a recipe uses; favour such a pick and say so.' : '',
      out.recipes?.from_meals ? 'recipes.from_meals are dishes they often eat with no saved recipe: one can be a pick, and offer to save it with food_save_recipe.' : '',
      'Skip taste_profile.avoid; do not repeat recently_eaten (flagged recent) unless asked. food_get {id} gives a recipe\'s ingredients or a place\'s menu.',
      prefs
        ? [
          prefs.allergies || prefs.diet
            ? `Never pick against the preferences' allergies or diet${ruledOut.size || dishesLeftOut ? ` (${[ruledOut.size && plural(ruledOut.size, 'recipe'), dishesLeftOut && plural(dishesLeftOut, 'dish', 'dishes')].filter(Boolean).join(', ')} left out)` : ''}${mode === 'cook' ? '' : '; at restaurants, say to check allergens'}.`
            : '',
          prefs.dislikes ? 'Lean away from dislikes.' : '',
        ].filter(Boolean).join(' ')
        : '',
      args.craving && !cravingFound ? `Nothing in their history matched the craving "${args.craving}": lean on your own knowledge for it.` : '',
      !haveHistory ? 'They have little food history yet: rely on your own knowledge and ask one quick question about preferences.' : '',
      out.places && !n(out.places.favorites) && !n(out.places.wishlist) && haveHistory ? 'No saved places fit the filters.' : '',
      'Once they choose, offer to log it (food_log_visit or food_log_cooked).',
    ].filter(Boolean).join(' ');
    return out;
  },
});

// ---------- backfills ----------
// Run in steps after a deploy (src/core/backfill.js). Each step reads at most 200 records and is
// safe to repeat.

/** Ingredient keys on recipes saved before recipes had them (deal matching uses them). */
const recipeKeysBackfill = {
  name: 'food-recipe-keys',
  async step({ store }) {
    const recs = await store.list(DOMAIN, { type: 'recipe', where: { keys: { exists: false } }, limit: 200 });
    await store.putMany(DOMAIN, recs.map(({ device, created_at, updated_at, ...r }) => ({ ...r, keys: ingredientKeys(r.ingredients) })));
    return recs.length < 200 ? { done: true } : {};
  },
};

/** Visits with a person (linked), or mentioning the name when it is no person: for food_recommend. */
async function visitsWith(ctx, name) {
  if (!name) return [];
  const fields = ['place_id', 'companions'];
  return (await recordsWith(ctx.store, name, { domain: DOMAIN, type: 'visit', fields, limit: 100 })) ?? ctx.store.find(DOMAIN, { type: 'visit', text: name, fields, limit: 100 });
}

const ratedAs = (r) => (r.rating !== undefined ? ` (${r.rating})` : '');

/** How visits and cooks appear on the hub timeline (src/domains/hub). */
const timelineEntries = [
  {
    type: 'visit',
    label: 'meals out',
    fields: ['place_id', 'place_name', 'dishes', 'rating', 'how'],
    names: 'place_id',
    line: (v, nameOf) => [
      `${{ takeout: 'Takeout from', delivery: 'Delivery from' }[v.how] || 'Ate at'} ${nameOf(v.place_id) ?? v.place_name}${ratedAs(v)}`,
      dishList(v.dishes),
    ],
  },
  {
    type: 'cook',
    label: 'meals cooked',
    fields: ['recipe_id', 'recipe_name', 'rating'],
    names: 'recipe_id',
    line: (c, nameOf) => `Cooked ${nameOf(c.recipe_id) ?? c.recipe_name}${ratedAs(c)}`,
  },
];

export { logVisit, logCooked }; // fitness_log_meal logs a visit or cook with the meal

export default {
  name: 'food',
  description:
    'Taste tracker for restaurants (visited + want-to-try), dishes and ratings, home recipes and cooking; search, favorites ("what do I usually get at X") and "where/what should we eat" recommendations. Calories live in fitness (fitness_log_meal).',
  tools: [logVisit, addPlace, rateDish, saveRecipe, logCooked, foodSearch, favorites, history, getTool, update, remove, recommend],
  backfills: [
    parentBackfill('food-visit-parent', DOMAIN, 'visit', 'place_id'),
    parentBackfill('food-dish-parent', DOMAIN, 'dish', 'place_id'),
    parentBackfill('food-cook-parent', DOMAIN, 'cook', 'recipe_id'),
    recipeKeysBackfill,
    foldBackfill('food-search-fold', DOMAIN),
    peopleBackfill('food-visit-people', DOMAIN, 'visit', [{ field: 'companions', rel: 'with' }]),
    peopleBackfill('food-cook-people', DOMAIN, 'cook', [{ field: 'companions', rel: 'with' }]),
    peopleBackfill('food-place-people', DOMAIN, 'place', [{ field: 'recommended_by', rel: 'recommended_by' }]),
    recipeNutritionBackfill, // phase 8: nutrition per serving from the ingredients, after food-recipe-keys
    { ...recipeNutritionBackfill, name: 'food-recipe-nutrition-2' }, // v0.8.1: again, with the recipe staples added to the table
  ],
  timeline: timelineEntries,
  recap, // a month or year in review (recap.js)
  listable: ['place', 'recipe', 'dish'], // what hub_lists can find by name to put on a list or a trip
};
