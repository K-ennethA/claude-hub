// Places: everywhere the owner goes that isn't a restaurant: parks, national parks, beaches,
// trails, museums, zoos, theme parks, landmarks, venues, cafés and bars (when kept apart from
// food), cities, hotels and shops. Been and want-to-go lists, visits with dates, 0-10 ratings.
// Restaurants stay in the food domain (dishes, cuisines, food_recommend); the tools here refuse
// a restaurant category and say so.
//
// Records (domain 'places'):
//   place  (catalog) { name, category, area?, city?, region?, country?, status: been|want_to_go|avoid,
//            rating?, rating_visit?, tags[], notes?, url?, recommended_by?, added_date,
//            visit_count?, first_visited?, last_visited?, date_estimated? }
//   visit  (log)     { date, parent (the place id), rating?, notes? }
// Where it is (phase 8): address?, lat?, lng? (src/core/maps.js), for map links on the pages.
// Ranked by comparison within its category (src/core/ranking.js): rank_score is then its rating,
// and hand_rating keeps the rating it had by hand (or from its newest rated visit) for unranking.
// Running totals: visit_count, first_visited and last_visited on a place are updated in the same
// write as each visit (and recounted from the place's own visits when one is edited or removed),
// so no tool reads the visit log to answer "how often" or "when last". `rating` is the owner's
// latest opinion: set by places_add, or by the newest visit with a rating (rating_visit says
// which, so editing or removing that visit takes it back). date_estimated: true when last_visited
// is a guess (the intake page's "been recently"); the first real visit replaces it. Places marked
// "a while ago" on the intake page carry the tag BEEN_BEFORE_HUB instead.
//
// Who was there is a `with` link from the visit to a person, who recommended a place a
// `recommended_by` link (src/core/people.js); trips and lists are links too (src/core/lists.js).
// A new domain, so there are no backfills: every record is written by these tools with its
// folded search words.
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { newId } from '../../core/store.js';
import { fold, search } from '../../core/search.js';
import { withInput, withPeople, recommendedBy, putWithPeople, newPeople, recordsWith } from '../../core/people.js';
import { tripInput, onTrip, listInput, onLists, addedTo } from '../../core/lists.js';
import { toList, union, parseRating, parseDate, rankMatches, pickMatch, matchName, termMatches, nameKey, areaFits, cleanQuery } from '../food/lib.js';
import { recap } from './recap.js';
import { parseCoords, withCoords, coordsText, ADDRESS_INPUT, COORDS_INPUT } from '../../core/maps.js';
import { rankPlace, rerankNote, unrankLink } from '../../core/ranking.js';

export const DOMAIN = 'places';
export const STATUSES = ['been', 'want_to_go', 'avoid'];
export const BEEN_BEFORE_HUB = 'been before hub';

// ---------------------------------------------------------------- categories

// Each category and the words people use for it. A category is matched as a whole phrase first,
// then by its last known word ("art museum" is museum, "minor league ballpark" is venue).
const CATEGORY_WORDS = {
  national_park: ['national park', 'national parks', 'np', 'national forest', 'national seashore', 'national monument', 'national recreation area'],
  park: ['park', 'parks', 'state park', 'city park', 'dog park', 'garden', 'gardens', 'botanical garden', 'playground', 'square', 'plaza'],
  beach: ['beach', 'beaches', 'coast', 'shore', 'cove'],
  trail: ['trail', 'trails', 'hike', 'hikes', 'hiking', 'walk', 'trailhead', 'climb', 'summit', 'peak', 'run'],
  nature: ['nature', 'lake', 'waterfall', 'falls', 'river', 'canyon', 'mountain', 'viewpoint', 'overlook', 'cave', 'caves', 'hot spring', 'hot springs', 'island', 'forest', 'desert', 'glacier'],
  museum: ['museum', 'museums', 'gallery', 'art gallery', 'exhibit', 'exhibition', 'science center', 'observatory', 'planetarium', 'library'],
  zoo: ['zoo', 'aquarium', 'wildlife park', 'safari', 'farm'],
  theme_park: ['theme park', 'amusement park', 'water park', 'waterpark', 'fair', 'carnival', 'theme parks'],
  landmark: ['landmark', 'monument', 'memorial', 'bridge', 'tower', 'historic site', 'sight', 'attraction', 'castle', 'palace', 'church', 'cathedral', 'temple', 'shrine', 'mosque', 'ruins', 'statue', 'skyscraper'],
  venue: ['venue', 'concert', 'concert hall', 'stadium', 'arena', 'theater', 'theatre', 'ballpark', 'cinema', 'movie theater', 'comedy club', 'opera', 'opera house', 'festival', 'show', 'event'],
  cafe: ['cafe', 'coffee', 'coffee shop', 'tea', 'tea house', 'teahouse', 'bakery', 'dessert'],
  bar: ['bar', 'bars', 'pub', 'brewery', 'winery', 'distillery', 'lounge', 'nightclub', 'club', 'taproom', 'wine bar', 'cocktail bar', 'speakeasy'],
  city: ['city', 'cities', 'town', 'village', 'neighborhood', 'neighbourhood', 'district', 'country', 'state', 'region'],
  lodging: ['hotel', 'resort', 'motel', 'airbnb', 'campground', 'camping', 'campsite', 'cabin', 'lodge', 'hostel', 'inn'],
  shop: ['shop', 'store', 'mall', 'market', 'bookstore', 'shopping', 'boutique', 'outlet'],
  other: ['other'],
};
export const CATEGORIES = Object.keys(CATEGORY_WORDS);
const PHRASE = new Map(Object.entries(CATEGORY_WORDS).flatMap(([c, ws]) => [[c.replace(/_/g, ' '), c], ...ws.map((w) => [w, c])]));

// Places you mainly go to eat: these belong to food (food_log_visit, food_add_place).
const RESTAURANT = /\b(restaurants?|diner|eatery|food|bistro|steakhouse|pizzeria|taqueria|brunch|sushi|ramen|bbq|barbecue|buffet|deli|fast casual|takeout)\b/;
const TO_FOOD = 'Restaurants live in food: log it with food_log_visit (a meal there) or food_add_place (want to try), so dishes, cuisines and food_recommend see it. Places is for everywhere else.';

/** { category, tag? } for what the owner said; unknown words become 'other', with the words kept as a tag. */
export function categoryOf(raw) {
  const s = fold(raw).replace(/[_-]+/g, ' ').replace(/[^\p{L}\p{N} ]+/gu, '').replace(/\s+/g, ' ').trim();
  if (!s) return { category: 'other' };
  if (RESTAURANT.test(s)) throw new ToolError(TO_FOOD);
  // What they said is kept as a tag when it is more specific than the category ("waterfall", "stadium").
  const as = (category) => ({ category, tag: s.length > 3 && s !== category.replace(/_/g, ' ') && s !== `${category.replace(/_/g, ' ')}s` ? s : undefined });
  if (PHRASE.has(s)) return as(PHRASE.get(s));
  const words = s.split(' ');
  for (let i = words.length - 1; i >= 0; i--) {
    const two = i > 0 ? `${words[i - 1]} ${words[i]}` : '';
    if (two && PHRASE.has(two)) return as(PHRASE.get(two));
    if (PHRASE.has(words[i])) return as(PHRASE.get(words[i]));
  }
  return { category: 'other', tag: s };
}

/**
 * The category a name's last words say, when none was given ("Griffith Observatory" is a museum,
 * "Huntington Beach" a beach); 'other' when they say nothing. Only the end of the name counts, so
 * "Tower Records" is not a landmark, and a name never sends a place to food.
 */
export function categoryFromName(name) {
  const words = fold(name).replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim().split(' ');
  const n = words.length;
  for (const k of [n > 1 ? `${words[n - 2]} ${words[n - 1]}` : '', words[n - 1]]) if (k && PHRASE.has(k)) return { category: PHRASE.get(k) };
  return { category: 'other' };
}

const US = new Set(['us', 'usa', 'u s', 'u s a', 'united states', 'united states of america', 'america', 'the us', 'the usa']);
/** Countries written one way, so "places in the US" finds them all. */
export function countryOf(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  return US.has(fold(s).replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim()) ? 'USA' : s;
}

// ---------------------------------------------------------------- reading and matching

const strip = ({ created_at, updated_at, device, _score, ...r }) => r;
export const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));
const prep = (r) => clean(strip(r));

/** The place catalog, whole (place records are small: no history arrays). One query. */
export const loadPlaces = (ctx, fields) => ctx.store.list(DOMAIN, { type: 'place', all: true, fields });

/** A place's visits: only date and rating, for recounting its totals. One query. */
const visitsOf = (ctx, placeId) => ctx.store.children(DOMAIN, placeId, { type: 'visit', fields: ['rating'], limit: 500 });

export const whereOf = (p) => [p.area, p.city, p.region, p.country].filter(Boolean).join(', ') || undefined;
const placeExtra = (p) => [p.area, p.city, p.region, p.country].filter(Boolean).join(' ');
const label = (p) => `${p.name} (${[p.category?.replace(/_/g, ' '), whereOf(p)].filter(Boolean).join(', ')})${p.status !== 'been' ? ` [${p.status}]` : ''} id=${p.id}`;

// Words so common in place names that a typo-level match on them alone means nothing
// ("Paris" is not "Yosemite National Park").
const GENERIC = /\b(national|state|regional|park|parks|trail|trails|beach|museum|lake|mount|mountain|canyon|falls|garden|gardens|island|bridge|center|centre|monument|forest|valley|river|point|square|of|the|and|at)\b/gi;
const notJustGeneric = (q) => (m) => m.level >= 2 || !!matchName(q, m.rec.name.replace(GENERIC, ' ').trim() || m.rec.name);

/**
 * A place by id or spoken name ("Zion" finds "Zion National Park"). create: true before making
 * one, so a near-miss typo is a "did you mean" error unless newPlace. Returns { rec|null, level }.
 */
function findPlace(places, query, { area, create = false, newPlace = false, allowFuzzy = !create } = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new ToolError('Say which place (a name or id).');
  const byId = places.find((p) => p.id === q);
  if (byId) return { rec: byId, level: 4 };
  if (newPlace) return { rec: null };
  const matches = rankMatches(places, q, { area, extra: placeExtra }).filter(notJustGeneric(q));
  return pickMatch(matches, q, { what: 'place', label, allowFuzzy, createHint: create ? ` Or set new_place: true to add "${q}" as a new place.` : '' });
}

/**
 * The place a list name means, for pages that add many at once: the same name (case, accents,
 * "the" ignored) where the location fits. Never a partial name, so "Glacier" is not "Glacier Bay".
 */
export function matchPlace(places, name, where = {}) {
  const k = nameKey(name);
  return places.find((p) => nameKey(p.name) === k && areaFits([where.area, where.city].filter(Boolean).join(' '), p));
}

// ---------------------------------------------------------------- writing

function newPlace(args, ctx, status) {
  const name = String(args.name ?? args.place).trim();
  const cat = args.category !== undefined && args.category !== null && args.category !== '' ? categoryOf(args.category) : categoryFromName(name);
  return clean(withCoords({
    id: newId('pc_'), type: 'place', name, category: cat.category,
    area: args.area, city: args.city, region: args.region, country: countryOf(args.country), address: args.address, status,
    tags: union(toList(args.tags), cat.tag ? [cat.tag] : []), notes: args.notes, url: args.url,
    recommended_by: args.recommended_by, added_date: localDate(ctx),
  }, parseCoords(args.coords) || undefined));
}

/** Details from args onto a place. overwrite: false only fills blanks (logging a visit); notes: false keeps notes for the visit. */
function mergeDetails(p, args, { overwrite, notes = true }) {
  const out = { ...p };
  if (args.category !== undefined) {
    const cat = categoryOf(args.category);
    if (overwrite || out.category === 'other' || !out.category) out.category = cat.category;
    if (cat.tag) out.tags = union(out.tags, [cat.tag]);
  }
  for (const k of ['area', 'city', 'region', 'address', 'url', 'recommended_by']) if (args[k] && (overwrite || !out[k])) out[k] = args[k];
  if (overwrite && args.address === '') delete out.address;
  const coords = parseCoords(args.coords);
  if (coords !== undefined && (overwrite || out.lat === undefined)) {
    delete out.lat;
    delete out.lng;
    if (coords) Object.assign(out, coords);
  }
  if (args.country && (overwrite || !out.country)) out.country = countryOf(args.country);
  if (args.tags !== undefined) out.tags = union(out.tags, toList(args.tags));
  if (notes && args.notes) {
    if (!out.notes) out.notes = args.notes;
    else if (!out.notes.includes(args.notes)) out.notes = `${out.notes}\n${args.notes}`;
  }
  return out;
}

/** A place with one more visit: totals and the latest rating, without reading other visits. */
function withVisit(p, v) {
  const out = { ...p, visit_count: (p.visit_count || 0) + 1 };
  const newest = Boolean(p.date_estimated) || !p.last_visited || v.date >= p.last_visited;
  if (!out.first_visited || v.date < out.first_visited) out.first_visited = v.date;
  if (newest) out.last_visited = v.date;
  delete out.date_estimated;
  if (v.rating !== undefined && (newest || out.rating === undefined)) {
    // A place ranked by comparison keeps its rank as its rating; the visit's is kept for unranking.
    out[typeof out.rank_score === 'number' ? 'hand_rating' : 'rating'] = v.rating;
    out.rating_visit = v.id;
  }
  return out;
}

/** A place's totals from its visits (after one was edited or removed). */
function recount(p, visits) {
  const out = { ...p };
  for (const k of ['visit_count', 'first_visited', 'last_visited', 'date_estimated']) delete out[k];
  const dates = visits.map((v) => v.date).sort();
  if (dates.length) Object.assign(out, { visit_count: dates.length, first_visited: dates[0], last_visited: dates.at(-1) });
  if (p.rating_visit) {
    // The rating came from a visit: follow the newest visit with one, or drop it (a ranked place: its hand rating).
    const field = typeof p.rank_score === 'number' ? 'hand_rating' : 'rating';
    const rated = visits.filter((v) => v.rating !== undefined).sort((a, b) => b.date.localeCompare(a.date))[0];
    if (rated) Object.assign(out, { [field]: rated.rating, rating_visit: rated.id });
    else {
      delete out[field];
      delete out.rating_visit;
    }
  }
  return out;
}

// ---------------------------------------------------------------- ranking (src/core/ranking.js)

const RANK_PLURAL = { national_park: 'national parks', city: 'cities', beach: 'beaches', cafe: 'cafés', nature: 'nature spots', lodging: 'places to stay', theme_park: 'theme parks', other: 'other places' };

/** A ranked place's record: rank_score is its rating, the rating it had kept as hand_rating; score undefined takes it out. */
function rankScored(rec, score) {
  const r = strip(rec);
  if (score === undefined) {
    if (typeof r.rank_score === 'number') {
      if (r.hand_rating !== undefined) r.rating = r.hand_rating;
      else delete r.rating;
    }
    delete r.rank_score;
    delete r.hand_rating;
  } else {
    if (typeof r.rank_score !== 'number' && r.rating !== undefined) r.hand_rating = r.rating;
    Object.assign(r, { rank_score: score, rating: score });
  }
  return prep(r);
}

/** The ranking of one category: places are ranked with their own kind (museums with museums). */
export function rankingOf(category) {
  const c = CATEGORIES.includes(category) ? category : 'other';
  const words = c.replace(/_/g, ' ');
  return {
    domain: DOMAIN,
    list: { id: `li_rank-${c.replace(/_/g, '-')}`, name: `${words.charAt(0).toUpperCase()}${words.slice(1)} ranking`, description: 'ranked by comparison; places only rated by hand sit between these by rating' },
    noun: RANK_PLURAL[c] || `${words}s`,
    where: { category: c, status: { in: ['been', 'avoid'] } },
    fields: ['city', 'region'],
    scored: rankScored,
  };
}

// ---------------------------------------------------------------- answers

const catName = (c) => c?.replace(/_/g, ' ');

/** A place as one short row (search, pages). */
export const placeRow = (p) => clean({
  id: p.id, name: p.name, category: p.category, where: whereOf(p), status: p.status, rating: p.rating,
  visits: p.visit_count, last: p.last_visited, estimated: p.date_estimated || undefined,
});

const placeView = (p) => clean({
  ...placeRow(p), ranked: typeof p.rank_score === 'number' || undefined, address: p.address, coords: coordsText(p),
  tags: p.tags, recommended_by: p.recommended_by, url: p.url, notes: p.notes,
});

const visitView = (v, people) => clean({ id: v.id, date: v.date, rating: v.rating, with: people?.length ? people : undefined, notes: v.notes });

const nth = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;

// ---------------------------------------------------------------- schema fragments

const RATING = { type: ['number', 'string'], description: '0-10 (4/5 stars = 8; "8/10" accepted).' };
const LOCATION = {
  area: { type: 'string', description: 'Neighborhood or part of a city or park' },
  city: { type: 'string' },
  region: { type: 'string', description: 'State or province, full name ("Utah")' },
  country: { type: 'string' },
  address: ADDRESS_INPUT,
  coords: COORDS_INPUT,
};
const CATEGORY = {
  type: 'string',
  description: `One of: ${CATEGORIES.join(', ')} (other words are mapped, e.g. hike = trail, stadium = venue). Fill it in yourself.`,
};

// ---------------------------------------------------------------- places_log_visit

const logVisit = defineTool({
  name: 'places_log_visit',
  description:
    'Log that the owner went somewhere that is not a restaurant: a park, hike, beach, museum, zoo, theme park, landmark, concert or game, city, café or bar. ' +
    '"We hiked Torrey Pines with Sam, a 9", "went to the Getty yesterday". Creates the place if new (pass category and location from your own knowledge); a want_to_go place becomes been. ' +
    'Restaurants go to food_log_visit. To fix a logged visit pass visit ("last" or its id) with the changed date, rating, notes or with; remove: true deletes it. ' +
    'Returns the visit and the place with its visit count.',
  input: {
    place: { type: 'string', description: 'Name as spoken (partial is fine) or a place id' },
    category: CATEGORY,
    ...LOCATION,
    date: { type: 'string', description: 'YYYY-MM-DD, "today" or "yesterday". Default today.' },
    rating: RATING,
    notes: { type: 'string', description: 'About this visit' },
    with: withInput('was there'),
    trip: tripInput(),
    tags: { type: ['array', 'string'], items: { type: 'string' }, description: 'Tags for the place ("kid friendly", "sunset")' },
    status: { type: 'string', enum: STATUSES, description: 'avoid for "never again"' },
    new_place: { type: 'boolean', description: 'true = a new place even if a similar name exists' },
    visit: { type: 'string', description: 'Edit this visit instead: "last" or a visit id' },
    remove: { type: 'boolean', description: 'With visit: delete it' },
  },
  handler: async (args, ctx) => {
    if (args.visit !== undefined) return editVisit(args, ctx);
    if (!args.place) throw new ToolError('Say which place (place), or pass visit: "last" to change the last visit.');
    if (args.remove) throw new ToolError('remove deletes a visit: pass visit ("last" or its id). To delete a place, use places_add with remove: true.');
    const day = parseDate(args.date, ctx);
    const rating = parseRating(args.rating);
    const found = findPlace(await loadPlaces(ctx), args.place, { area: args.area, create: true, newPlace: args.new_place });
    const created = !found.rec;
    let place = created ? newPlace({ ...args, notes: undefined }, ctx, 'been') : mergeDetails(strip(found.rec), args, { overwrite: false, notes: false });
    const before = created ? 'new' : found.rec.status;
    const visit = clean({ id: newId('pv_'), type: 'visit', date: day, parent: place.id, rating, notes: args.notes });
    place = withVisit(place, visit);
    if (args.status) place.status = args.status;
    else if (place.status === 'want_to_go') place.status = 'been';
    const people = await withPeople(ctx.store, [DOMAIN, visit.id], args.with);
    const trip = await onTrip(ctx.store, [DOMAIN, visit.id], args.trip, { day });
    const [saved, savedVisit] = await putWithPeople(ctx.store, DOMAIN, [prep(place), visit], people, trip);
    return clean({
      message: `${created ? 'Added and logged' : 'Logged'} ${saved.name} on ${day}${rating !== undefined ? `, rated ${rating}` : ''}: ${nth(saved.visit_count)} visit.`,
      visit: visitView(savedVisit, people.names),
      place: placeRow(saved),
      created: created || undefined,
      matched_from: !created && found.level < 3 ? args.place : undefined,
      status_change: before !== saved.status && before !== 'new' ? `${before} -> ${saved.status}` : undefined,
      new_people: newPeople(people),
      added_to: addedTo(trip),
      rank_note: rerankNote(saved, rating, 'places_add'),
    });
  },
});

async function editVisit(args, ctx) {
  const id = String(args.visit).trim();
  const v = id === 'last' ? await ctx.store.latest(DOMAIN, { type: 'visit', by: 'created' }) : await ctx.store.get(DOMAIN, id);
  if (!v || v.type !== 'visit') throw new ToolError(id === 'last' ? 'No visits logged yet.' : `No visit with id ${id}. places_search with since finds visits and their ids.`);
  const [placeRec, others] = await Promise.all([ctx.store.get(DOMAIN, v.parent), visitsOf(ctx, v.parent)]);
  if (!placeRec) throw new ToolError(`The place of visit ${v.id} is gone.`);
  const rest = others.filter((x) => x.id !== v.id);
  if (args.remove) {
    const place = recount(strip(placeRec), rest);
    await ctx.store.commit({ remove: { [DOMAIN]: [v.id] }, put: { [DOMAIN]: [prep(place)] } });
    return clean({ removed: visitView(v), place: placeRow(place) });
  }
  const next = strip(v);
  if (args.date !== undefined) next.date = parseDate(args.date, ctx);
  if (args.rating !== undefined) next.rating = parseRating(args.rating);
  if (args.notes !== undefined) next.notes = args.notes;
  let place = strip(placeRec);
  // A new rating on the newest visit is the owner's latest opinion of the place.
  if (args.rating !== undefined && rest.every((x) => x.date <= next.date)) place.rating_visit = next.id;
  place = recount(place, [...rest, next]);
  if (args.status) place.status = args.status;
  const people = args.with === undefined ? undefined : await withPeople(ctx.store, [DOMAIN, v.id], args.with, { replace: true });
  const trip = await onTrip(ctx.store, [DOMAIN, v.id], args.trip, { day: next.date });
  const [savedVisit, saved] = await putWithPeople(ctx.store, DOMAIN, [prep(next), prep(place)], people, trip);
  return clean({ visit: visitView(savedVisit, people?.names), place: placeRow(saved), new_people: newPeople(people), added_to: addedTo(trip) });
}

// ---------------------------------------------------------------- places_add

const add = defineTool({
  name: 'places_add',
  description:
    'Add a place to the owner\'s lists, or change or delete one (matched by name and location). "I want to go to Zion" (want_to_go), "add the Louvre, been, a 9" (a rating means been), ' +
    '"Sam recommended Point Reyes", "mark Muir Woods as avoid". Not restaurants: food_add_place. A new place defaults to want_to_go unless rated. ' +
    'Changes merge in (tags add up); rename renames; remove: true deletes the place and its visits. To log going there on a day, use places_log_visit. Returns the place. ' +
    'rank ranks it among places of its kind they have been to, by a few "better or worse than X?" questions.',
  input: {
    name: { type: 'string', description: 'Place name, or a place id to change' },
    category: CATEGORY,
    ...LOCATION,
    status: { type: 'string', enum: STATUSES },
    rating: RATING,
    tags: { type: ['array', 'string'], items: { type: 'string' }, description: 'e.g. "kid friendly", "sunset", "free"' },
    notes: { type: 'string', description: 'Why it is on the list, tips' },
    url: { type: 'string' },
    recommended_by: { type: 'string', description: 'Who or what suggested it ("Sam", "a TikTok")' },
    list: listInput(),
    rename: { type: 'string', description: 'New name' },
    new_place: { type: 'boolean', description: 'true = a new place even if a similar name exists' },
    remove: { type: 'boolean', description: 'Delete the place and its visits' },
    rank: {
      type: 'string',
      enum: ['liked', 'fine', 'disliked', 'none'],
      description:
        'Rank it by comparison within its kind (museums with museums): how the owner found it (from a rating: 7+ liked, 4-6.9 fine, below disliked; else ask). The answer asks "better or worse than X?": ask the owner, then call again with rank_step and answer. Its 0-10 score follows from where it lands. none: take it out.',
    },
    rank_step: { type: 'string', description: 'The step of the last ranking question' },
    answer: { type: 'string', enum: ['better', 'worse', 'same', 'stop'], description: 'Better or worse than the place asked about? same: about as good; stop: rank it here now' },
  },
  required: ['name'],
  handler: async (args, ctx) => {
    if (args.rank !== undefined || args.rank_step !== undefined || args.answer !== undefined) return rankFromAdd(args, ctx);
    return addOrChange(args, ctx);
  },
});

/** places_add with rank: a ranking step, or a start (after adding or changing the place, when asked to). */
async function rankFromAdd(args, ctx) {
  if (ctx.grant) throw new ToolError('Ranking is for the owner only.');
  const name = String(args.name ?? '').trim();
  const byId = /^pc_\S+$/.test(name) ? await ctx.store.get(DOMAIN, name) : null;
  const stepping = args.rank_step !== undefined || args.answer !== undefined;
  let place = byId?.type === 'place' ? byId : null;
  if (!place) place = findPlace(await loadPlaces(ctx), name, { area: args.area, create: !stepping, newPlace: !stepping && args.new_place }).rec;
  if (stepping) {
    if (!place) throw new ToolError(`No place matching "${name}": pass the id from the last ranking answer.`);
    return rankPlace(ctx, rankingOf(place.category), place, { tier: args.rank, step: args.rank_step, answer: args.answer });
  }
  let out = {};
  const changes = Object.keys(args).filter((k) => !['name', 'area', 'rank', 'new_place'].includes(k) && args[k] !== undefined);
  const been = args.rank !== 'none' && (!place || place.status === 'want_to_go') && !args.status;
  if (!place || changes.length || been) {
    // A new place, other details, or a want-to-go place: saved first (ranking one means they have been).
    out = await addOrChange({ ...args, rank: undefined, name: place ? place.id : name, new_place: place ? undefined : true, status: been ? 'been' : args.status }, ctx);
    place = await ctx.store.get(DOMAIN, out.place.id);
  }
  return clean({ ...out, ...(await rankPlace(ctx, rankingOf(place.category), place, { tier: args.rank })) });
}

async function addOrChange(args, ctx) {
  const places = await loadPlaces(ctx);
  if (args.remove) {
    const { rec } = findPlace(places, args.name, { area: args.area, allowFuzzy: false });
    if (!rec) throw new ToolError(`No place matching "${args.name}". places_search lists them.`);
    const visits = await ctx.store.children(DOMAIN, rec.id, { type: 'visit', fields: [], limit: 500 });
    await ctx.store.commit({ remove: { [DOMAIN]: [rec.id, ...visits.map((v) => v.id)] } });
    return clean({ removed: placeRow(rec), visits_removed: visits.length || undefined });
  }
  const rating = parseRating(args.rating);
  const found = findPlace(places, args.name, { area: args.area, create: true, newPlace: args.new_place });
  const created = !found.rec;
  if (!created && ctx.grant) {
    // Through a share link, an add only puts the owner's place on the list or trip: its own fields stay theirs.
    const lists = await onLists(ctx.store, [DOMAIN, found.rec.id], args.list);
    if (lists.link.length) await putWithPeople(ctx.store, DOMAIN, [], lists);
    return clean({ place: placeRow(found.rec), added_to: addedTo(lists) });
  }
  let place;
  if (created) place = newPlace(args, ctx, args.status || (rating !== undefined ? 'been' : 'want_to_go'));
  else {
    place = mergeDetails(strip(found.rec), args, { overwrite: true });
    if (args.status) place.status = args.status;
  }
  if (args.rename) place.name = args.rename.trim();
  // A rating given by hand replaces a rank from comparisons: the place leaves its ranking and sits in it by that rating.
  const unranked = rating !== undefined && typeof place.rank_score === 'number' ? found.rec.category : undefined;
  if (rating !== undefined) {
    place.rating = rating;
    delete place.rating_visit;
    delete place.rank_score;
    delete place.hand_rating;
    if (place.status === 'want_to_go' && !args.status) place.status = 'been';
  }
  const rb = await recommendedBy(ctx.store, [DOMAIN, place.id], args.recommended_by);
  const lists = await onLists(ctx.store, [DOMAIN, place.id], args.list);
  const off = unranked ? { link: [], unlink: [unrankLink(rankingOf(unranked), place.id)] } : undefined;
  const [saved] = await putWithPeople(ctx.store, DOMAIN, [prep(place)], rb, lists, off);
  const before = found.rec?.status;
  return clean({
    place: placeView(saved),
    created: created || undefined,
    updated: !created || undefined,
    matched_from: !created && found.level < 3 ? args.name : undefined,
    status_change: before && before !== saved.status ? `${before} -> ${saved.status}` : undefined,
    new_people: newPeople(rb),
    added_to: addedTo(lists),
    unranked: unranked ? 'Out of its ranking: the rating given replaces its rank.' : undefined,
  });
}

// ---------------------------------------------------------------- places_search

const ROW_FIELDS = ['name', 'category', 'area', 'city', 'region', 'country', 'status', 'rating', 'visit_count', 'last_visited', 'date_estimated', 'added_date'];
const TEXT_FIELDS = [...ROW_FIELDS, 'tags', 'notes', 'recommended_by'];
const VISIT_CAP = 200; // visits read for one answer (newest first); `more` says when it was hit

/** Counts by a key, biggest first, as an object: { museum: 12, park: 7 }. */
function tally(recs, key, max = 15) {
  const m = new Map();
  for (const r of recs) {
    const k = key(r);
    if (k) m.set(k, (m.get(k) || 0) + 1);
  }
  return m.size ? Object.fromEntries([...m].sort((a, b) => b[1] - a[1]).slice(0, max)) : undefined;
}

const placeText = (p) => [p.name, catName(p.category), p.area, p.city, p.region, p.country, p.tags, p.notes, p.recommended_by].flat().filter(Boolean).join(' ');

const placesSearch = defineTool({
  name: 'places_search',
  description:
    'The owner\'s places (not restaurants: food_search): "where have I been in Portland", "national parks I\'ve been to", "museums I want to see", "my favorite hikes", "where did we go with Sam?", "what did we do in May?". ' +
    'Without dates or with: places, best match first (else most recent), with counts by_category, by_status and by country. ' +
    'With since/until or with: the visits in that range or with that person, newest first. Rows are short; `count` is all matches.',
  input: {
    query: { type: 'string', description: 'Name, notes, tags or kind ("Zion", "waterfall")' },
    category: { type: 'string', description: `One of: ${CATEGORIES.join(', ')}` },
    status: { type: 'string', enum: STATUSES },
    area: { type: 'string', description: 'City, area, state or country ("Portland", "Utah", "Japan")' },
    min_rating: { type: 'number', minimum: 0, maximum: 10 },
    since: { type: 'string', description: 'Visits on or after (YYYY-MM-DD)' },
    until: { type: 'string', description: 'Visits on or before (YYYY-MM-DD)' },
    with: { type: 'string', description: 'Visits with this person' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Rows, default 25' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const limit = Math.min(args.limit ?? 25, 100);
    const category = args.category ? categoryOf(args.category) : undefined;
    const since = args.since ? parseDate(args.since, ctx, 'since') : undefined;
    const until = args.until ? parseDate(args.until, ctx, 'until') : undefined;
    if (since && until && since > until) throw new ToolError(`since (${since}) is after until (${until})`);
    const fits = (p, rated = true) =>
      (!args.status || p.status === args.status) &&
      (!category || p.category === category.category || (category.tag && (p.tags || []).includes(category.tag))) &&
      (!args.area || termMatches(args.area, [p.area, p.city, p.region, p.country])) &&
      (!rated || args.min_rating === undefined || p.rating >= args.min_rating);
    const q = cleanQuery(args.query);

    if (!since && !until && !args.with) {
      const all = (await loadPlaces(ctx, TEXT_FIELDS)).filter(fits);
      const docs = all.map((p) => ({ ...p, text: placeText(p) }));
      let hits = q ? search(docs, { query: q, fields: ['text'], limit: 100000 }) : docs;
      const recent = (p) => p.last_visited || p.added_date || '';
      hits = [...hits].sort((a, b) =>
        (q ? b._score - a._score : 0) ||
        (q || args.min_rating !== undefined ? (b.rating ?? -1) - (a.rating ?? -1) : 0) ||
        recent(b).localeCompare(recent(a)));
      return clean({
        count: hits.length,
        by_category: tally(hits, (p) => p.category),
        by_status: args.status ? undefined : tally(hits, (p) => p.status),
        countries: new Set(hits.map((p) => p.country).filter(Boolean)).size > 1 ? tally(hits, (p) => p.country, 10) : undefined,
        places: hits.slice(0, limit).map(placeRow),
      });
    }

    // Visits: in a date range, or with one person (linked people; their visits as a page).
    const fields = ['parent', 'rating', 'notes'];
    let visits;
    if (args.with) {
      visits = await recordsWith(ctx.store, args.with, { domain: DOMAIN, type: 'visit', since, until, fields, limit: VISIT_CAP });
      if (visits === null) throw new ToolError(`No person called "${args.with}" (hub_people lists them).`);
    } else {
      visits = await ctx.store.list(DOMAIN, { type: 'visit', since, until, fields, limit: VISIT_CAP });
    }
    const places = new Map((await ctx.store.getMany(DOMAIN, visits.map((v) => v.parent), { fields: TEXT_FIELDS })).map((p) => [p.id, p]));
    let hits = visits.filter((v) => places.has(v.parent) && fits(places.get(v.parent), false) && (args.min_rating === undefined || (v.rating ?? places.get(v.parent).rating) >= args.min_rating));
    if (q) hits = search(hits.map((v) => ({ ...v, text: `${placeText(places.get(v.parent))} ${v.notes || ''}` })), { query: q, fields: ['text'], limit: 100000 });
    const shown = hits.slice(0, limit);
    const people = shown.length ? await ctx.store.relatedMany(shown.map((v) => [DOMAIN, v.id]), { rel: 'with', dir: 'out', fields: ['name'] }) : new Map();
    const visited = [...new Set(hits.map((v) => v.parent))].map((id) => places.get(id));
    return clean({
      count: hits.length,
      places: visited.length,
      by_category: tally(visited, (p) => p.category),
      visits: shown.map((v) => {
        const p = places.get(v.parent);
        const who = (people.get(`${DOMAIN}:${v.id}`) || []).map((x) => x.name);
        return clean({ id: v.id, date: v.date, place: p.name, place_id: p.id, category: p.category, where: p.city || p.region || p.country, rating: v.rating, with: who.length ? who : undefined, notes: v.notes });
      }),
      more: visits.length >= VISIT_CAP ? `Only the newest ${VISIT_CAP} visits were read: narrow since/until for older ones.` : undefined,
    });
  },
});

// ---------------------------------------------------------------- many at once (the intake page)

/**
 * Add or update many places in one write (one load, one putMany), as places_add would.
 * Each item: { name, category, area?, city?, region?, country?, status?: 'been'|'want_to_go', when?: 'recent'|'earlier', rating? }.
 * - been + recent: been, with last_visited today marked date_estimated (no visit is invented).
 * - been + earlier (or a rating alone, for a new place): been, tagged BEEN_BEFORE_HUB.
 * - want_to_go: added to the list; a place already there keeps its status.
 * An existing place (same name, fitting location) is updated, never duplicated, and only written
 * when something changed. Returns { been, want_to_go, rated, saved }.
 */
export async function addPlaces(ctx, items) {
  if (items.length > 300) throw new ToolError('Too many places at once (300 at most).');
  const today = localDate(ctx);
  const places = await loadPlaces(ctx);
  const changed = new Map();
  const counts = { been: 0, want_to_go: 0, rated: 0 };
  for (const it of items) {
    const name = String(it.name ?? '').trim();
    if (!name) continue;
    const rating = parseRating(it.rating);
    const found = matchPlace(places, name, it);
    const status = it.status || (rating !== undefined && !found ? 'been' : undefined);
    if (!found && !status) continue;
    let p = found ? strip(changed.get(found.id) || found) : newPlace({ ...it, name }, ctx, status === 'been' ? 'been' : 'want_to_go');
    const before = found ? JSON.stringify(p) : '';
    let counted = false;
    if (status === 'been' && (!found || p.status === 'want_to_go')) {
      p.status = 'been';
      if (it.when === 'recent') {
        if (!p.last_visited) Object.assign(p, { last_visited: today, date_estimated: true });
      } else p.tags = union(p.tags, [BEEN_BEFORE_HUB]);
      counts.been++;
      counted = true;
    } else if (status === 'want_to_go' && !found) {
      counts.want_to_go++;
      counted = true;
    }
    if (rating !== undefined && rating !== p.rating && p.status !== 'want_to_go') {
      p.rating = rating;
      delete p.rating_visit;
      // A rating given by hand replaces a rank (its stale list link goes with the next ranking).
      delete p.rank_score;
      delete p.hand_rating;
      if (!counted) counts.rated++;
    }
    if (found) p = mergeDetails(p, { category: it.category, area: it.area, city: it.city, region: it.region, country: it.country }, { overwrite: false });
    if (found && JSON.stringify(p) === before) continue;
    p = clean(p);
    changed.set(p.id, p);
    if (!found) places.push(p);
  }
  const saved = await ctx.store.putMany(DOMAIN, [...changed.values()]);
  return { ...counts, saved: saved.map(placeRow) };
}

// ---------------------------------------------------------------- the hub

/** How visits appear on the hub timeline (src/domains/hub), a goal metric "places_visited" and trip suggestions. */
const timelineEntries = [
  {
    type: 'visit',
    label: 'places visited',
    fields: ['parent', 'rating'],
    names: 'parent',
    line: (v, nameOf) => `Went to ${nameOf(v.parent) ?? 'a place'}${v.rating !== undefined ? ` (${v.rating})` : ''}`,
  },
];

export default {
  name: DOMAIN,
  description:
    'Everywhere but restaurants (parks, hikes, beaches, museums, venues, cities): been and want-to-go lists, visits, ratings, search and counts. Restaurants stay in food.',
  tools: [logVisit, add, placesSearch],
  timeline: timelineEntries,
  recap, // a month or year in review (recap.js)
  listable: ['place'], // what hub_lists can find by name to put on a list or a trip
};
