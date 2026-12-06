import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import { serverInstructions, TOOLS } from '../../registry.js';
import hub from '../hub/index.js';
import domain, { categoryOf, categoryFromName, countryOf, addPlaces, BEEN_BEFORE_HUB } from './index.js';

const call = (ctx, n, args) => runTool(TOOLS.get(n), args, ctx);
const rows = (ctx, type) => ctx.store.list('places', { type, all: true });

test('module shape: three tools, a timeline entry, listable places, in the server instructions', () => {
  assert.deepEqual(domain.tools.map((t) => t.name), ['places_log_visit', 'places_add', 'places_search']);
  assert.deepEqual(domain.tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name), ['places_search']);
  assert.deepEqual(domain.listable, ['place']);
  assert.equal(domain.timeline[0].label, 'places visited');
  for (const t of domain.tools) assert.match(t.description, /food/, `${t.name} points restaurants to food`);
  assert.ok(serverInstructions().includes('- places: '));
  assert.ok(hub.tools.find((t) => t.name === 'hub_timeline').description.includes('places visited'));
});

test('categories: words people use, restaurants refused, unknown kept as a tag', () => {
  assert.equal(categoryOf('National Park').category, 'national_park');
  assert.equal(categoryOf('hike').category, 'trail');
  assert.equal(categoryOf('art museum').category, 'museum');
  assert.equal(categoryOf('minor league ballpark').category, 'venue');
  assert.equal(categoryOf('Aquarium').category, 'zoo');
  assert.equal(categoryOf('amusement park').category, 'theme_park');
  assert.equal(categoryOf('coffee shop').category, 'cafe');
  assert.equal(categoryOf('brewery').category, 'bar');
  assert.equal(categoryOf('theme_park').category, 'theme_park');
  assert.deepEqual(categoryOf('escape room'), { category: 'other', tag: 'escape room' });
  assert.throws(() => categoryOf('restaurant'), /food_log_visit/);
  assert.throws(() => categoryOf('sushi bar'), /food/);
  assert.equal(countryOf('United States'), 'USA');
  assert.equal(countryOf('u.s.'), 'USA');
  assert.equal(countryOf('Japan'), 'Japan');
});

test('log_visit: creates the place, keeps running totals and the latest rating, links people and a trip', async () => {
  const ctx = testContext();
  const r = await call(ctx, 'places_log_visit', { place: 'Torrey Pines State Reserve', category: 'hike', city: 'La Jolla', region: 'California', country: 'US', rating: 9, with: 'Sam and Alex', notes: 'foggy' });
  assert.equal(r.created, true);
  assert.equal(r.place.category, 'trail');
  assert.equal(r.place.where, 'La Jolla, California, USA');
  assert.equal(r.place.status, 'been');
  assert.equal(r.place.visits, 1);
  assert.equal(r.place.rating, 9);
  assert.equal(r.visit.date, '2026-12-01');
  assert.deepEqual(r.visit.with, ['Sam', 'Alex']);
  assert.deepEqual(r.new_people, ['Sam', 'Alex']);
  assert.match(r.message, /1st visit/);

  // A second, older visit: counted, but the newer rating stays.
  const older = await call(ctx, 'places_log_visit', { place: 'torrey pines', date: '2026-06-01', rating: 6, trip: 'Summer staycation' });
  assert.equal(older.created, undefined);
  assert.equal(older.matched_from, 'torrey pines');
  assert.equal(older.place.visits, 2);
  assert.equal(older.place.rating, 9);
  assert.equal(older.place.last, '2026-12-01');
  assert.deepEqual(older.added_to, ['Summer staycation (new trip)']);
  const [place] = await rows(ctx, 'place');
  assert.equal(place.first_visited, '2026-06-01');
  assert.equal(place.notes, undefined, 'visit notes stay on the visit');

  // A newer visit's rating becomes the place's rating.
  const again = await call(ctx, 'places_log_visit', { place: place.id, date: 'today', rating: 7 });
  assert.equal(again.place.rating, 7);
  assert.equal(again.place.visits, 3);
  assert.match(again.message, /3rd visit/);

  // Who was there is a link, and the visit is on the timeline.
  const sam = await call(ctx, 'hub_people', { name: 'Sam' });
  assert.ok(JSON.stringify(sam).includes('Torrey Pines'));
  const tl = await call(ctx, 'hub_timeline', { since: '2026-06-01', until: '2026-12-01', domains: 'places' });
  assert.equal(tl.totals['places visited'], 3);
  assert.match(JSON.stringify(tl.days), /Went to Torrey Pines State Reserve \(9\) with (Sam, Alex|Alex, Sam)/);
});

test('log_visit: a want-to-go place becomes been; restaurants are sent to food; ambiguity lists ids', async () => {
  const ctx = testContext();
  await call(ctx, 'places_add', { name: 'Zion National Park', category: 'national park', region: 'Utah', country: 'USA' });
  const r = await call(ctx, 'places_log_visit', { place: 'Zion' });
  assert.equal(r.status_change, 'want_to_go -> been');
  await assert.rejects(call(ctx, 'places_log_visit', { place: 'Tacos El Gordo', category: 'restaurant' }), /food_log_visit/);
  assert.equal((await rows(ctx, 'place')).length, 1, 'nothing written');
  await call(ctx, 'places_add', { name: 'Balboa Park', category: 'park', city: 'San Diego' });
  await call(ctx, 'places_add', { name: 'Balboa Park', category: 'park', city: 'Newport Beach', new_place: true });
  await assert.rejects(call(ctx, 'places_log_visit', { place: 'Balboa Park' }), /several places.*id=/);
  const ok = await call(ctx, 'places_log_visit', { place: 'Balboa Park', area: 'Newport Beach' });
  assert.match(ok.place.where, /Newport Beach/);
  await assert.rejects(call(ctx, 'places_log_visit', { place: 'Zion Nationl Park' }), /Did you mean/);
  const paris = await call(ctx, 'places_log_visit', { place: 'Paris', category: 'city' });
  assert.equal(paris.created, true, 'a typo-level match on "Park" alone is not a near miss');
  await assert.rejects(call(ctx, 'places_log_visit', {}), /Say which place/);
});

test('log_visit with visit: fix or delete a visit and the place totals follow', async () => {
  const ctx = testContext();
  await call(ctx, 'places_log_visit', { place: 'The Getty', category: 'museum', city: 'Los Angeles', date: '2026-10-01', rating: 8 });
  await call(ctx, 'places_log_visit', { place: 'The Getty', date: '2026-11-20', rating: 9 });
  const fixed = await call(ctx, 'places_log_visit', { visit: 'last', rating: 6, with: ['Riley'] });
  assert.equal(fixed.visit.rating, 6);
  assert.deepEqual(fixed.visit.with, ['Riley']);
  assert.equal(fixed.place.rating, 6, 'the newest visit sets the rating');
  const moved = await call(ctx, 'places_log_visit', { visit: fixed.visit.id, date: '2026-09-01' });
  assert.equal(moved.place.last, '2026-10-01');
  assert.equal(moved.place.rating, 8, 'now the October visit is the newest rated one');
  const gone = await call(ctx, 'places_log_visit', { visit: fixed.visit.id, remove: true });
  assert.equal(gone.place.visits, 1);
  const last = await call(ctx, 'places_log_visit', { visit: 'last', remove: true });
  assert.equal(last.place.visits, undefined);
  assert.equal(last.place.rating, undefined, 'a rating that came from a removed visit goes with it');
  assert.equal((await rows(ctx, 'visit')).length, 0);
  await assert.rejects(call(ctx, 'places_log_visit', { visit: 'pv_nope' }), /No visit/);
});

test('places_add: want to go by default, rating means been, merges, renames, lists, recommended_by, remove', async () => {
  const ctx = testContext();
  const a = await call(ctx, 'places_add', { name: 'Point Reyes National Seashore', category: 'national seashore', region: 'California', recommended_by: 'Sam', list: 'Bay Area weekend', tags: 'hiking' });
  assert.equal(a.created, true);
  assert.equal(a.place.status, 'want_to_go');
  assert.equal(a.place.category, 'national_park');
  assert.deepEqual(a.added_to, ['Bay Area weekend (new list)']);
  assert.deepEqual(a.new_people, ['Sam']);
  const b = await call(ctx, 'places_add', { name: 'point reyes', rating: 9, tags: ['sunset'], notes: 'go at low tide' });
  assert.equal(b.updated, true);
  assert.equal(b.status_change, 'want_to_go -> been');
  assert.deepEqual(b.place.tags, ['hiking', 'national seashore', 'sunset'], 'the specific kind is kept as a tag');
  assert.equal(b.place.rating, 9);
  const c = await call(ctx, 'places_add', { name: 'Point Reyes', rename: 'Point Reyes NS', status: 'avoid' });
  assert.equal(c.place.name, 'Point Reyes NS');
  assert.equal(c.place.status, 'avoid');
  const lists = await call(ctx, 'hub_lists', { name: 'Bay Area weekend' });
  assert.ok(JSON.stringify(lists).includes('Point Reyes NS (national park'));
  await call(ctx, 'places_log_visit', { place: 'Point Reyes NS', date: '2026-11-01' });
  await assert.rejects(call(ctx, 'places_add', { name: 'Pointt Reyes NS', remove: true }), /Did you mean/, 'never deletes a near miss');
  const gone = await call(ctx, 'places_add', { name: 'Point Reyes NS', remove: true });
  assert.equal(gone.visits_removed, 1);
  assert.equal((await rows(ctx, 'place')).length + (await rows(ctx, 'visit')).length, 0);
  await assert.rejects(call(ctx, 'places_add', { name: 'Hodad\'s', category: 'burger restaurant' }), /food_add_place/);
});

test('places_search: filters, text, counts by category, visits by date and person', async () => {
  const ctx = testContext();
  const add = (name, category, city, region, country, extra = {}) => call(ctx, 'places_add', { name, category, city, region, country, ...extra });
  await add('Powell\'s City of Books', 'bookstore', 'Portland', 'Oregon', 'USA', { rating: 9 });
  await add('Forest Park', 'park', 'Portland', 'Oregon', 'USA');
  await add('Multnomah Falls', 'waterfall', 'Corbett', 'Oregon', 'USA', { rating: 8 });
  await add('Zion National Park', 'national_park', undefined, 'Utah', 'USA', { rating: 10 });
  await add('Arches National Park', 'national_park', undefined, 'Utah', 'USA');
  await add('Musée d\'Orsay', 'museum', 'Paris', undefined, 'France', { rating: 9 });
  await call(ctx, 'places_log_visit', { place: 'Forest Park', date: '2026-05-02', with: 'Sam', rating: 7 });
  await call(ctx, 'places_log_visit', { place: 'Multnomah Falls', date: '2026-05-03', with: 'Sam' });
  await call(ctx, 'places_log_visit', { place: 'Zion', date: '2025-04-10' });

  const portland = await call(ctx, 'places_search', { area: 'Portland', status: 'been' });
  assert.deepEqual(portland.places.map((p) => p.name).sort(), ['Forest Park', 'Powell\'s City of Books']);
  assert.equal(portland.by_status, undefined);
  const oregon = await call(ctx, 'places_search', { area: 'oregon' });
  assert.equal(oregon.count, 3);
  const parks = await call(ctx, 'places_search', { category: 'national park' });
  assert.equal(parks.count, 2);
  assert.deepEqual(parks.by_status, { been: 1, want_to_go: 1 });
  const all = await call(ctx, 'places_search', {});
  assert.equal(all.count, 6);
  assert.equal(all.by_category.national_park, 2);
  assert.deepEqual(all.countries, { USA: 5, France: 1 });
  assert.equal(all.places.at(-1).name, 'Zion National Park', 'most recent first: by last visit, else when added');
  assert.equal((await call(ctx, 'places_search', { query: 'musee' })).places[0].name, 'Musée d\'Orsay', 'accents ignored');
  assert.equal((await call(ctx, 'places_search', { query: 'waterfalls I liked' })).places[0].name, 'Multnomah Falls');
  const best = await call(ctx, 'places_search', { min_rating: 9 });
  assert.equal(best.count, 3);
  assert.equal(best.places[0].name, 'Zion National Park', 'best rated first');

  const may = await call(ctx, 'places_search', { since: '2026-05-01', until: '2026-05-31' });
  assert.equal(may.count, 2);
  assert.equal(may.visits[0].place, 'Multnomah Falls');
  assert.deepEqual(may.visits[0].with, ['Sam']);
  const withSam = await call(ctx, 'places_search', { with: 'sam' });
  assert.equal(withSam.count, 2);
  assert.equal(withSam.places, 2);
  await assert.rejects(call(ctx, 'places_search', { with: 'Nobody Here' }), /No person/);
  await assert.rejects(call(ctx, 'places_search', { since: '2026-06-01', until: '2026-05-01' }), /after/);
});

test('addPlaces (intake): one load and one write; recent is an estimate, a while ago a tag; never duplicates', async () => {
  const ctx = testContext();
  await call(ctx, 'places_add', { name: 'Yosemite National Park', category: 'national_park', region: 'California' });
  const q0 = ctx.queries();
  const r = await addPlaces(ctx, [
    { name: 'Yosemite National Park', category: 'national_park', region: 'California', country: 'USA', status: 'been', when: 'recent', rating: 10 },
    { name: 'Zion National Park', category: 'national_park', region: 'Utah', country: 'USA', status: 'been', when: 'earlier' },
    { name: 'Paris', category: 'city', country: 'France', status: 'want_to_go' },
    { name: 'Magic Kingdom', category: 'theme_park', city: 'Orlando', rating: 7 },
    { name: 'Glacier Bay National Park', category: 'national_park', region: 'Alaska' }, // nothing picked
  ]);
  assert.equal(ctx.queries() - q0, 2);
  assert.deepEqual([r.been, r.want_to_go, r.rated], [3, 1, 0]);
  const places = await rows(ctx, 'place');
  const by = (n) => places.filter((p) => p.name === n);
  assert.equal(by('Yosemite National Park').length, 1);
  const yos = by('Yosemite National Park')[0];
  assert.equal(yos.status, 'been');
  assert.equal(yos.rating, 10);
  assert.equal(yos.last_visited, '2026-12-01');
  assert.equal(yos.date_estimated, true);
  assert.equal(yos.country, 'USA', 'blank details filled in');
  assert.deepEqual(by('Zion National Park')[0].tags, [BEEN_BEFORE_HUB]);
  assert.equal(by('Zion National Park')[0].last_visited, undefined);
  assert.equal(by('Paris')[0].status, 'want_to_go');
  assert.equal(by('Magic Kingdom')[0].status, 'been', 'a rating alone means been');
  assert.equal(places.length, 4);
  assert.equal((await rows(ctx, 'visit')).length, 0, 'no visits invented');

  // A real visit replaces the estimate.
  const v = await call(ctx, 'places_log_visit', { place: 'Yosemite', date: '2026-08-01' });
  assert.equal(v.place.last, '2026-08-01');
  assert.equal(v.place.estimated, undefined);
  // Saving the same again changes nothing.
  const again = await addPlaces(ctx, [{ name: 'Paris', category: 'city', country: 'France', status: 'want_to_go' }, { name: 'Zion National Park', status: 'been', when: 'earlier' }]);
  assert.deepEqual([again.been, again.want_to_go, again.rated, again.saved.length], [0, 0, 0, 0]);
});

test('a new place with no category takes one from the end of its name, never food', async () => {
  for (const [name, cat] of [['Griffith Observatory', 'museum'], ['Huntington Beach', 'beach'], ['Zion National Park', 'national_park'], ['Tower Records', 'other'], ["Joe's Diner", 'other'], ['Monterey Bay Aquarium', 'zoo']]) {
    assert.equal(categoryFromName(name).category, cat, name);
  }
  const ctx = testContext();
  const r = await runTool(TOOLS.get('places_log_visit'), { place: 'Griffith Observatory' }, ctx);
  assert.equal(r.place.category, 'museum');
  const kept = await runTool(TOOLS.get('places_add'), { name: 'Venice Beach Boardwalk', category: 'landmark' }, ctx);
  assert.equal(kept.place.category, 'landmark', 'a category given wins');
});
