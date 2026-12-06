import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import domain from './index.js';
import { nameKey, matchName, parseRating } from './lib.js';

const tool = (n) => {
  const t = domain.tools.find((x) => x.name === n);
  if (!t) throw new Error(`no tool ${n}`);
  return t;
};
const call = (ctx, n, args) => runTool(tool(n), args, ctx);

test('module shape: names, prefixes, read-only hints', () => {
  assert.equal(domain.name, 'food');
  assert.ok(domain.description.includes('fitness_log_meal'));
  const names = domain.tools.map((t) => t.name);
  for (const n of ['food_log_visit', 'food_add_place', 'food_rate_dish', 'food_update', 'food_remove', 'food_save_recipe', 'food_log_cooked', 'food_search', 'food_favorites', 'food_history', 'food_recommend', 'food_get']) {
    assert.ok(names.includes(n), n);
  }
  for (const t of domain.tools) assert.match(t.name, /^food_/);
  const ro = domain.tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name).sort();
  assert.deepEqual(ro, ['food_favorites', 'food_get', 'food_history', 'food_recommend', 'food_search']);
  assert.equal(tool('food_remove').annotations.destructiveHint, true);
  assert.ok(tool('food_log_visit').description.includes('fitness_log_meal'));
  assert.ok(tool('food_log_cooked').description.includes('fitness_log_meal'));
});

test('normalization: case, punctuation, accents, plurals, filler words', () => {
  assert.equal(nameKey('Phở Hòa'), nameKey('pho hoa'));
  assert.equal(nameKey("The In-N-Out"), nameKey('in and out'));
  assert.equal(nameKey("Joe's Tacos"), nameKey('joes taco'));
  assert.equal(nameKey('Birria Tacos'), nameKey('birria taco'));
  assert.equal(matchName('el gordo', 'Tacos El Gordo').level, 2);
  assert.equal(matchName('sushi ray', 'Sushi Ran').level, 1);
  assert.equal(matchName('pizza', 'Tacos El Gordo'), null);
  assert.equal(parseRating('4/5'), 8);
  assert.equal(parseRating('9/10'), 9);
  assert.throws(() => parseRating(11), /0-10/);
});

test('log_visit: creates place, dishes, visit; defaults date to today in owner tz', async () => {
  const ctx = testContext({ now: new Date('2026-12-02T05:00:00Z') }); // still Dec 1 in Los Angeles
  const r = await call(ctx, 'food_log_visit', {
    place: 'Tacos El Gordo',
    area: 'Chula Vista',
    cuisine: 'Mexican, tacos',
    dishes: [
      { name: 'birria tacos', rating: 9, would_order_again: true },
      { name: 'horchata', rating: 6 },
    ],
    companions: ['Sam'],
  });
  assert.equal(r.visit.date, '2026-12-01');
  assert.equal(r.place_created, true);
  assert.equal(r.place.status, 'visited');
  assert.deepEqual(r.place.cuisine, ['mexican', 'tacos']);
  // No overall rating: the visit counts as the mean of its dish ratings.
  assert.equal(r.place.rating, 7.5);
  assert.equal(r.place.visit_count, 1);
  assert.equal(r.dishes.length, 2);
  const birria = r.dishes.find((d) => d.name === 'birria tacos');
  assert.equal(birria.rating, 9);
  assert.equal(birria.would_order_again, true);
  assert.equal(birria.times_had, 1);
  assert.deepEqual(r.visit.companions, ['Sam']);
  assert.ok(r.place.id.startsWith('pl_') && r.visit.id.startsWith('vi_') && birria.id.startsWith('di_'));

  const y = await call(ctx, 'food_log_visit', { place: 'Tacos El Gordo', date: 'yesterday', dishes: 'carne asada fries' });
  assert.equal(y.visit.date, '2026-11-30');
  assert.equal(y.visit.dishes[0].name, 'carne asada fries');

  await assert.rejects(call(ctx, 'food_log_visit', { place: 'home', dishes: ['pasta'] }), /food_log_cooked/);
  await assert.rejects(call(ctx, 'food_log_visit', { place: 'X', rating: 12 }), /0-10/);
  await assert.rejects(call(ctx, 'food_log_visit', { place: 'X', date: 'last tuesday' }), /YYYY-MM-DD/);
});

test('log_visit: dedupes places and dishes; ratings = latest + average', async () => {
  const ctx = testContext();
  const a = await call(ctx, 'food_log_visit', { place: 'Tacos El Gordo', area: 'Chula Vista', date: '2026-11-01', dishes: [{ name: 'Birria Tacos', rating: 8 }] });
  const b = await call(ctx, 'food_log_visit', { place: 'tacos el gordo!', date: '2026-11-15', rating: 9, dishes: [{ name: 'birria taco', rating: 10, would_order_again: true }] });
  const c = await call(ctx, 'food_log_visit', { place: 'El Gordo', date: '2026-11-20', dishes: [{ name: 'biria tacos', rating: 7 }] });
  assert.equal(b.place.id, a.place.id);
  assert.equal(c.place.id, a.place.id);
  assert.equal(c.place_matched_from, 'El Gordo');
  assert.equal(c.place.visit_count, 3);
  assert.equal(c.place.last_visited, '2026-11-20');
  // Place: explicit overall rating (9) wins over the later dish-derived 7.
  assert.equal(c.place.rating, 9);
  assert.equal(c.place.avg_rating, 8); // mean of 8 (derived), 9, 7 (derived)
  const dish = c.dishes[0];
  assert.equal(dish.name, 'Birria Tacos');
  assert.equal(c.visit.dishes[0].said_as, 'biria tacos');
  assert.equal(dish.rating, 7, 'latest rating');
  assert.equal(dish.avg_rating, 8.3);
  assert.equal(dish.times_had, 3);
  assert.equal(dish.would_order_again, true, 'latest stated value carries over');

  // A backdated visit does not become "latest".
  const old = await call(ctx, 'food_log_visit', { place: a.place.id, date: '2026-01-05', rating: 3 });
  assert.equal(old.place.rating, 9);
  assert.equal(old.place.last_visited, '2026-11-20');
  assert.equal(old.place.visit_count, 4);

  const places = await ctx.store.list('food', { type: 'place' });
  const dishes = await ctx.store.list('food', { type: 'dish' });
  assert.equal(places.length, 1);
  assert.equal(dishes.length, 1);
});

test('places: same name in another area is a separate branch; ambiguous names list candidates', async () => {
  const ctx = testContext();
  const a = await call(ctx, 'food_log_visit', { place: 'Tacos El Gordo', area: 'Chula Vista', dishes: [{ name: 'adobada', rating: 9 }] });
  const b = await call(ctx, 'food_log_visit', { place: 'Tacos El Gordo', area: 'Las Vegas', dishes: [{ name: 'adobada', rating: 7 }] });
  assert.notEqual(a.place.id, b.place.id);
  assert.equal(b.place_created, true);

  await assert.rejects(call(ctx, 'food_log_visit', { place: 'tacos el gordo' }), (err) => {
    assert.match(err.message, /several places/);
    assert.match(err.message, /Chula Vista/);
    assert.match(err.message, /Las Vegas/);
    assert.match(err.message, new RegExp(a.place.id));
    return true;
  });
  await assert.rejects(call(ctx, 'food_favorites', { place: 'El Gordo' }), /several places/);
  const fav = await call(ctx, 'food_favorites', { place: 'El Gordo', area: 'vegas' });
  assert.equal(fav.place.id, b.place.id);
  const viaId = await call(ctx, 'food_log_visit', { place: a.place.id, dishes: ['adobada'] });
  assert.equal(viaId.place.id, a.place.id);
  assert.equal(viaId.dishes[0].times_had, 2);
});

test('places: typo-level match asks "did you mean" unless new_place', async () => {
  const ctx = testContext();
  const ran = await call(ctx, 'food_add_place', { name: 'Sushi Ran', area: 'Sausalito', rating: 9 });
  await assert.rejects(call(ctx, 'food_log_visit', { place: 'Sushi Ray' }), (err) => {
    assert.match(err.message, /Did you mean: Sushi Ran/);
    assert.match(err.message, /new_place: true/);
    return true;
  });
  assert.equal((await ctx.store.list('food')).length, 1, 'nothing written on error');
  const ray = await call(ctx, 'food_log_visit', { place: 'Sushi Ray', new_place: true });
  assert.notEqual(ray.place.id, ran.place.id);
  // Read-only lookups accept a single fuzzy match.
  const accents = await call(ctx, 'food_log_visit', { place: 'Phở Hòa', dishes: [{ name: 'Phở tái', rating: 8 }] });
  const again = await call(ctx, 'food_log_visit', { place: 'pho hoa', dishes: [{ name: 'pho tai', rating: 9 }] });
  assert.equal(again.place.id, accents.place.id);
  assert.equal(again.dishes[0].id, accents.dishes[0].id);
});

test('ambiguous dish names inside a visit error before any write', async () => {
  const ctx = testContext();
  const v = await call(ctx, 'food_log_visit', { place: 'Taqueria', dishes: ['fish tacos', 'birria tacos'] });
  const before = (await ctx.store.list('food')).length;
  await assert.rejects(call(ctx, 'food_log_visit', { place: 'Taqueria', dishes: ['tacos'] }), /several dishes/);
  assert.equal((await ctx.store.list('food')).length, before);
  const forced = await call(ctx, 'food_log_visit', { place: v.place.id, dishes: [{ name: 'tacos', new_dish: true }] });
  assert.equal(forced.dishes[0].name, 'tacos');
  assert.equal((await ctx.store.list('food', { type: 'dish' })).length, 3);
});

test('wishlist -> visited transition', async () => {
  const ctx = testContext();
  const w = await call(ctx, 'food_add_place', { name: 'Ramen Nagi', area: 'downtown', cuisine: ['japanese', 'ramen'], recommended_by: 'Sam', notes: 'get the black king' });
  assert.equal(w.created, true);
  assert.equal(w.place.status, 'want_to_try');
  assert.equal(w.place.wishlist_added, '2026-12-01');
  const s = await call(ctx, 'food_search', { status: 'want_to_try' });
  assert.equal(s.count, 1);

  // Adding again merges rather than duplicating, and does not change status.
  const again = await call(ctx, 'food_add_place', { name: 'ramen nagi', tags: ['late night'] });
  assert.equal(again.created, false);
  assert.equal(again.place.id, w.place.id);
  assert.deepEqual(again.place.tags, ['late night']);

  const v = await call(ctx, 'food_log_visit', { place: 'Nagi', dishes: [{ name: 'Black King', rating: 9, would_order_again: true }], rating: 8.5 });
  assert.equal(v.place.id, w.place.id);
  assert.equal(v.status_change, 'want_to_try -> visited');
  assert.equal(v.place.status, 'visited');
  assert.equal(v.place.wishlist_added, undefined);
  assert.equal(v.place.rating, 8.5);
  assert.equal(v.place.notes, 'get the black king', 'visit notes do not overwrite place notes');

  // A place added with a rating is visited; status can be set explicitly.
  const rated = await call(ctx, 'food_add_place', { name: 'Hodad\'s', rating: 8 });
  assert.equal(rated.place.status, 'visited');
  assert.equal(rated.place.rating, 8);
  const avoid = await call(ctx, 'food_add_place', { name: 'Hodads', status: 'avoid' });
  assert.equal(avoid.place.id, rated.place.id);
  assert.equal(avoid.status_change, 'visited -> avoid');
});

test('rate_dish: by name, ambiguity across places, home dishes, new places', async () => {
  const ctx = testContext();
  await call(ctx, 'food_log_visit', { place: 'Thai Basil', cuisine: 'thai', dishes: [{ name: 'Pad See Ew', rating: 7 }] });
  await call(ctx, 'food_log_visit', { place: 'Lotus Thai', cuisine: 'thai', dishes: [{ name: 'pad see ew', rating: 8 }, { name: 'khao soi', rating: 9 }] });

  await assert.rejects(call(ctx, 'food_rate_dish', { dish: 'pad see ew', rating: 5 }), /several dish/);
  const one = await call(ctx, 'food_rate_dish', { dish: 'khao soi', rating: 10, would_order_again: true });
  assert.equal(one.dish.place_name, 'Lotus Thai');
  assert.equal(one.dish.rating, 10);
  assert.equal(one.dish.avg_rating, 9.5);
  assert.equal(one.dish.times_had, 2);

  const skip = await call(ctx, 'food_rate_dish', { dish: 'pad see ew', place: 'thai basil', would_order_again: false, notes: 'too sweet' });
  assert.equal(skip.dish.would_order_again, false);
  assert.equal(skip.dish.rating, 7, 'no new rating given: keeps the previous');
  assert.equal(skip.dish.notes, 'too sweet');

  const home = await call(ctx, 'food_rate_dish', { dish: "Mom's lasagna", place: 'home', rating: 10 });
  assert.equal(home.dish.source, 'home');
  assert.equal(home.place, undefined);

  await assert.rejects(call(ctx, 'food_rate_dish', { dish: 'mystery stew', rating: 6 }), /Which place/);
  await assert.rejects(call(ctx, 'food_rate_dish', { dish: 'khao soi' }), /at least one/);

  const fresh = await call(ctx, 'food_rate_dish', { dish: 'al pastor', place: 'Tacos 1986', rating: 9 });
  assert.equal(fresh.place_created, true);
  assert.equal(fresh.place.status, 'visited');

  await call(ctx, 'food_add_place', { name: 'Sad Thai' });
  const wish = await call(ctx, 'food_rate_dish', { dish: 'drunken noodles', place: 'Sad Thai', rating: 7 });
  assert.equal(wish.status_change, 'want_to_try -> visited');
});

test('recipes: save, dedupe, log cooked, stub creation', async () => {
  const ctx = testContext();
  const saved = await call(ctx, 'food_save_recipe', {
    name: 'Chicken Tikka Masala',
    cuisine: 'indian',
    ingredients: '1 lb chicken thighs\n1 cup yogurt\n1 can tomato sauce',
    steps: ['1. Marinate chicken', '2) Grill', 'Simmer in sauce'],
    time_min: 50,
    servings: 4,
    tags: ['weeknight'],
    source_url: 'https://example.com/tikka',
  });
  assert.equal(saved.created, true);
  assert.equal(saved.recipe.ingredients.length, 3);
  assert.deepEqual(saved.recipe.steps, ['Marinate chicken', 'Grill', 'Simmer in sauce']);
  assert.equal(saved.recipe.times_cooked, 0);

  const upd = await call(ctx, 'food_save_recipe', { name: 'chicken tikka masala', tags: 'freezer friendly', time_min: 45 });
  assert.equal(upd.created, false);
  assert.equal(upd.recipe.id, saved.recipe.id);
  assert.deepEqual(upd.recipe.tags, ['weeknight', 'freezer friendly']);
  assert.equal(upd.recipe.time_min, 45);
  assert.equal(upd.recipe.ingredients.length, 3, 'ingredients kept when not given');

  const c1 = await call(ctx, 'food_log_cooked', { recipe: 'tikka masala', rating: 8, tweaks: 'less cream', date: '2026-11-20' });
  assert.equal(c1.recipe.id, saved.recipe.id);
  assert.equal(c1.cooked.date, '2026-11-20');
  const c2 = await call(ctx, 'food_log_cooked', { recipe: saved.recipe.id, rating: 6, would_make_again: true });
  assert.equal(c2.recipe.times_cooked, 2);
  assert.equal(c2.recipe.last_cooked, '2026-12-01');
  assert.equal(c2.recipe.rating, 6);
  assert.equal(c2.recipe.avg_rating, 7);
  assert.equal(c2.recipe.last_tweaks, 'less cream');

  const stub = await call(ctx, 'food_log_cooked', { recipe: 'White Chicken Chili', rating: 7, cuisine: 'american' });
  assert.equal(stub.recipe_created, true);
  assert.equal(stub.recipe.times_cooked, 1);
  const stub2 = await call(ctx, 'food_log_cooked', { recipe: 'Chili' });
  assert.equal(stub2.recipe.id, stub.recipe.id, '"chili" is part of one recipe name');

  await call(ctx, 'food_save_recipe', { name: 'Beef Chili' });
  await assert.rejects(call(ctx, 'food_log_cooked', { recipe: 'chili' }), /several recipes/);

  const full = await call(ctx, 'food_get', { name: 'tikka', kind: 'recipe' });
  assert.equal(full.recipe.steps.length, 3);
  assert.equal(full.recent_cooks.length, 2);
});

async function seed(ctx) {
  // Today is 2026-12-01 (America/Los_Angeles).
  await call(ctx, 'food_log_visit', { place: 'Phở Hòa', area: 'Downtown', city: 'San Diego', cuisine: 'vietnamese', price: '$', date: '2026-10-02', dishes: [{ name: 'Pho Tai', rating: 9, would_order_again: true }, { name: 'spring rolls', rating: 4, would_order_again: false }], companions: ['Sam'] });
  await call(ctx, 'food_log_visit', { place: 'Pho Hoa', date: '2026-11-10', rating: 9, dishes: [{ name: 'pho tai', rating: 9 }] });
  await call(ctx, 'food_log_visit', { place: 'Lotus Thai', area: 'Hillcrest', cuisine: 'thai', price: 2, date: '2026-11-28', rating: 8, dishes: [{ name: 'Khao Soi', rating: 9, would_order_again: true }], tags: 'date night', occasion: 'date night' });
  await call(ctx, 'food_log_visit', { place: 'Steak House 55', area: 'Downtown', cuisine: 'steakhouse', price: 4, date: '2026-09-15', rating: 8, dishes: [{ name: 'ribeye', rating: 9 }], tags: ['date night'] });
  await call(ctx, 'food_log_visit', { place: 'Bad Burger', area: 'Downtown', cuisine: 'burgers', date: '2026-08-01', rating: 3, status: 'avoid' });
  await call(ctx, 'food_add_place', { name: 'Ramen Nagi', area: 'Downtown', cuisine: ['japanese', 'ramen'], price: 2, recommended_by: 'Sam' });
  await call(ctx, 'food_add_place', { name: 'Old Thai Place', area: 'Downtown', cuisine: 'thai', status: 'closed', rating: 9 });
  await call(ctx, 'food_save_recipe', { name: 'Weeknight Pad Thai', cuisine: 'thai', time_min: 30, ingredients: ['rice noodles', 'tamarind', 'shrimp'], rating: 8 });
  await call(ctx, 'food_log_cooked', { recipe: 'pad thai', date: '2026-11-25', rating: 8 });
  await call(ctx, 'food_save_recipe', { name: 'Slow Braised Short Ribs', cuisine: 'korean', time_min: 240, ingredients: ['short ribs', 'gochujang'] });
  await call(ctx, 'food_save_recipe', { name: 'Miso Soup', cuisine: 'japanese', ingredients: ['miso', 'tofu'] });
}

test('search: text, filler words, filters, date range', async () => {
  const ctx = testContext();
  await seed(ctx);
  const pho = await call(ctx, 'food_search', { query: 'where did I have good pho' });
  assert.equal(pho.searched_for, 'pho');
  const kinds = new Set(pho.results.map((r) => r.kind));
  assert.ok(kinds.has('place') && kinds.has('dish') && kinds.has('visit'));
  assert.ok(pho.results.some((r) => r.kind === 'place' && r.name === 'Phở Hòa'));

  const thai = await call(ctx, 'food_search', { query: 'that Thai place I liked', kind: 'place' });
  assert.equal(thai.searched_for, 'Thai');
  assert.deepEqual(thai.results.map((r) => r.name), ['Old Thai Place', 'Lotus Thai']);

  const cuisine = await call(ctx, 'food_search', { cuisine: 'Thai', kind: 'place', status: 'visited' });
  assert.deepEqual(cuisine.results.map((r) => r.name), ['Lotus Thai']);

  const downtownWish = await call(ctx, 'food_search', { status: 'want_to_try', area: 'downtown' });
  assert.deepEqual(downtownWish.results.map((r) => r.name), ['Ramen Nagi']);

  const good = await call(ctx, 'food_search', { kind: 'dish', min_rating: 9 });
  assert.deepEqual(good.results.map((r) => r.name).sort(), ['Khao Soi', 'Pho Tai', 'ribeye']);
  const no = await call(ctx, 'food_search', { kind: 'dish', would_order_again: false });
  assert.deepEqual(no.results.map((r) => r.name), ['spring rolls']);

  const nov = await call(ctx, 'food_search', { kind: 'place', since: '2026-11-01', until: '2026-11-30' });
  assert.deepEqual(nov.results.map((r) => r.name).sort(), ['Lotus Thai', 'Phở Hòa']);
  const novVisits = await call(ctx, 'food_search', { kind: 'visit', since: '2026-11-01' });
  assert.deepEqual(novVisits.results.map((r) => r.date), ['2026-11-28', '2026-11-10']);

  const ing = await call(ctx, 'food_search', { query: 'tamarind' });
  assert.equal(ing.results[0].name, 'Weeknight Pad Thai');

  const atPlace = await call(ctx, 'food_search', { kind: 'dish', place: 'pho hoa' });
  assert.equal(atPlace.count, 2);

  // Accents are ignored both ways, for log records found in SQL too (dishes, visits).
  await call(ctx, 'food_log_visit', { place: 'Phở Hòa', date: '2026-11-29', dishes: [{ name: 'Bún Bò Huế', rating: 8 }], notes: 'crème brûlée for dessert' });
  const bun = await call(ctx, 'food_search', { query: 'bun bo hue', kind: 'dish' });
  assert.deepEqual(bun.results.map((r) => r.name), ['Bún Bò Huế']);
  const accented = await call(ctx, 'food_search', { query: 'phở tái', kind: 'dish' });
  assert.equal(accented.results[0].name, 'Pho Tai');
  const brulee = await call(ctx, 'food_search', { query: 'creme brulee', kind: 'visit' });
  assert.deepEqual(brulee.results.map((r) => r.date), ['2026-11-29']);
  await assert.rejects(call(ctx, 'food_search', { since: '2026-12-01', until: '2026-11-01' }), /after/);
});

test('favorites: top lists and "what do I usually get at X"', async () => {
  const ctx = testContext();
  await seed(ctx);
  const fav = await call(ctx, 'food_favorites', {});
  assert.equal(fav.places[0].name, 'Phở Hòa', '9 with 2 visits beats 8 with 1');
  assert.ok(!fav.places.some((p) => p.name === 'Bad Burger' || p.name === 'Old Thai Place'), 'avoid/closed left out');
  assert.deepEqual(fav.places[0].go_to_dishes, ['Pho Tai']);
  assert.ok(!fav.dishes.some((d) => d.name === 'spring rolls'));
  assert.equal(fav.recipes[0].name, 'Weeknight Pad Thai');

  const thai = await call(ctx, 'food_favorites', { cuisine: 'thai', kind: 'place' });
  assert.deepEqual(thai.places.map((p) => p.name), ['Lotus Thai']);
  assert.equal(thai.dishes, undefined);

  const usual = await call(ctx, 'food_favorites', { place: 'pho hoa' });
  assert.deepEqual(usual.go_to.map((d) => d.name), ['Pho Tai']);
  assert.equal(usual.go_to[0].times_had, 2);
  assert.deepEqual(usual.skip.map((d) => d.name), ['spring rolls']);
  assert.equal(usual.recent_visits[0].date, '2026-11-10');
  await assert.rejects(call(ctx, 'food_favorites', { place: 'Nowhere Diner' }), /No place matching/);
});

test('history: default 30 days in owner tz, kinds, place filter', async () => {
  const ctx = testContext();
  await seed(ctx);
  const h = await call(ctx, 'food_history', {});
  assert.equal(h.since, '2026-11-02');
  assert.equal(h.until, '2026-12-01');
  assert.equal(h.summary.meals_out, 2);
  assert.equal(h.summary.meals_home, 1);
  assert.deepEqual(h.entries.map((e) => e.date), ['2026-11-28', '2026-11-25', '2026-11-10']);
  assert.ok(h.summary.top_cuisines.some((c) => c.cuisine === 'thai' && c.times === 2));

  const week = await call(ctx, 'food_history', { days: 7, kind: 'out' });
  assert.equal(week.since, '2026-11-25');
  assert.deepEqual(week.entries.map((e) => e.place), ['Lotus Thai']);

  const all = await call(ctx, 'food_history', { since: '2026-01-01', place: 'pho hoa' });
  assert.equal(all.count, 2);
  assert.equal(all.place.name, 'Phở Hòa');

  // Late evening on Nov 30 Pacific is already Dec 1 in UTC; "today" must follow the owner's zone.
  ctx.setNow('2026-12-01T06:30:00Z');
  const late = await call(ctx, 'food_history', { days: 1 });
  assert.equal(late.until, '2026-11-30');
});

test('update: rename propagates, status, rating correction, visit date, bad fields', async () => {
  const ctx = testContext();
  const v = await call(ctx, 'food_log_visit', { place: 'ramen place downtown', dishes: [{ name: 'tonkotsu', rating: 7 }], date: '2026-11-20' });
  const placeId = v.place.id;
  const ren = await call(ctx, 'food_update', { name: 'ramen place downtown', kind: 'place', new_name: 'Ramen Nagi', new_area: 'Downtown', add_tags: 'late night' });
  assert.equal(ren.updated.name, 'Ramen Nagi');
  assert.equal(ren.updated.area, 'Downtown');
  // A rename writes one record; visits and dishes show the live name.
  const dish = (await ctx.store.list('food', { type: 'dish' }))[0];
  assert.equal((await call(ctx, 'food_get', { id: v.visit.id })).visit.place_name, 'Ramen Nagi');
  assert.equal((await call(ctx, 'food_get', { id: dish.id })).dish.place_name, 'Ramen Nagi');
  assert.equal((await call(ctx, 'food_history', {})).entries[0].place, 'Ramen Nagi');
  assert.equal((await call(ctx, 'food_search', { kind: 'dish', query: 'tonkotsu' })).results[0].place, 'Ramen Nagi');

  const fixed = await call(ctx, 'food_update', { id: dish.id, rating: 8.5, would_order_again: true });
  assert.equal(fixed.updated.rating, 8.5);
  assert.equal(fixed.updated.would_order_again, true);
  assert.equal(fixed.updated.ratings_count, 1, 'a correction, not a new rating');

  const moved = await call(ctx, 'food_update', { id: v.visit.id, date: '2026-11-22', rating: 9 });
  assert.deepEqual(moved.changed.sort(), ['date', 'rating']);
  const place = await ctx.store.get('food', placeId);
  assert.equal(place.last_visited, '2026-11-22');
  assert.equal(place.rating, 9);
  const d2 = await ctx.store.get('food', dish.id);
  assert.equal(d2.last_had, '2026-11-22');

  const closed = await call(ctx, 'food_update', { name: 'nagi', kind: 'place', status: 'closed' });
  assert.equal(closed.updated.status, 'closed');
  await assert.rejects(call(ctx, 'food_update', { id: placeId, ingredients: ['x'] }), /Can't set ingredients on a place/);
  await assert.rejects(call(ctx, 'food_update', { id: placeId }), /Nothing to change/);
  await assert.rejects(call(ctx, 'food_update', { id: 'pl_nope', status: 'avoid' }), /No food record/);
});

test('remove: cascade rules and stats recomputed', async () => {
  const ctx = testContext();
  const a = await call(ctx, 'food_log_visit', { place: 'Lotus Thai', date: '2026-11-01', dishes: [{ name: 'khao soi', rating: 9 }] });
  const b = await call(ctx, 'food_log_visit', { place: 'Lotus Thai', date: '2026-11-20', dishes: [{ name: 'khao soi', rating: 5 }, { name: 'mango sticky rice', rating: 8 }] });
  const r = await call(ctx, 'food_remove', { id: b.visit.id });
  assert.equal(r.removed.kind, 'visit');
  assert.deepEqual(r.also_removed, { dishes: 1 }, 'dish that only existed because of that visit');
  const place = await ctx.store.get('food', a.place.id);
  assert.equal(place.visit_count, 1);
  assert.equal(place.last_visited, '2026-11-01');
  const ks = await ctx.store.get('food', a.dishes[0].id);
  assert.equal(ks.rating, 9);
  assert.equal(ks.times_had, 1);

  await assert.rejects(call(ctx, 'food_remove', { name: 'lotus thai', kind: 'place' }), /cascade: true/);
  const gone = await call(ctx, 'food_remove', { name: 'lotus thai', kind: 'place', cascade: true });
  assert.deepEqual(gone.also_removed, { dishes: 1, visits: 1 });
  assert.equal((await ctx.store.list('food')).length, 0);

  const c = await call(ctx, 'food_log_cooked', { recipe: 'Pad Thai', rating: 8 });
  await call(ctx, 'food_log_cooked', { recipe: 'Pad Thai', rating: 4, date: '2026-11-01' });
  await call(ctx, 'food_remove', { id: c.cooked.id });
  const rec = await ctx.store.get('food', c.recipe.id);
  assert.equal(rec.times_cooked, 1);
  assert.equal(rec.rating, 4);
  await assert.rejects(call(ctx, 'food_remove', { id: rec.id }), /cascade/);
});

test('recommend: shape, hard filters, soft boosts, recent repeats', async () => {
  const ctx = testContext();
  await seed(ctx);
  const r = await call(ctx, 'food_recommend', {});
  for (const k of ['request', 'taste_profile', 'recently_eaten', 'places', 'recipes', 'guidance']) assert.ok(k in r, k);
  assert.equal(r.request.mode, 'either');
  assert.match(r.guidance, /3 picks/);
  const top = r.taste_profile.top_cuisines.map((c) => c.cuisine);
  assert.ok(top.includes('vietnamese') && top.includes('thai'));
  assert.ok(!top.includes('burgers'), 'low-rated cuisine is not a favorite');
  assert.ok(r.taste_profile.loved_dishes.some((d) => d.name === 'Pho Tai' && d.place === 'Phở Hòa'));
  assert.ok(r.taste_profile.avoid.places.includes('Bad Burger'));
  assert.ok(r.taste_profile.avoid.dishes.includes('spring rolls @ Phở Hòa'));
  assert.deepEqual(r.recently_eaten.map((e) => e.date), ['2026-11-28', '2026-11-25']);

  const names = r.places.favorites.map((p) => p.name);
  assert.ok(!names.includes('Bad Burger') && !names.includes('Old Thai Place'));
  const lotus = r.places.favorites.find((p) => p.name === 'Lotus Thai');
  assert.equal(lotus.recent, true);
  assert.equal(lotus.days_since, 3);
  assert.deepEqual(lotus.go_to_dishes, ['Khao Soi 9']);
  assert.equal(names[0], 'Phở Hòa', 'recently visited favorite is pushed down');
  assert.deepEqual(r.places.wishlist.map((p) => p.name), ['Ramen Nagi']);
  assert.ok(r.recipes.untried.some((x) => x.name === 'Miso Soup'));

  const cheapDowntown = await call(ctx, 'food_recommend', { mode: 'eat_out', area: 'downtown', price_max: '$$' });
  assert.equal(cheapDowntown.recipes, undefined);
  assert.deepEqual(cheapDowntown.places.favorites.map((p) => p.name), ['Phở Hòa'], 'steakhouse ($$$$) filtered out');
  assert.deepEqual(cheapDowntown.places.wishlist.map((p) => p.name), ['Ramen Nagi']);

  const noodles = await call(ctx, 'food_recommend', { craving: 'noodles', mode: 'cook', time_available_min: 60 });
  assert.equal(noodles.places, undefined);
  assert.ok(!noodles.recipes.untried.some((x) => x.name === 'Slow Braised Short Ribs'), 'too slow');
  const pt = noodles.recipes.favorites.find((x) => x.name === 'Weeknight Pad Thai');
  assert.ok(pt.matches.includes('craving'));
  assert.equal(pt.recent, true);
  assert.ok(noodles.recipes.untried.find((x) => x.name === 'Miso Soup').time_unknown);

  const date = await call(ctx, 'food_recommend', { occasion: 'date night', with_whom: 'sam', mode: 'eat_out' });
  const steak = date.places.favorites.find((p) => p.name === 'Steak House 55');
  assert.ok(steak.matches.includes('occasion'));
  const pho = date.places.favorites.find((p) => p.name === 'Phở Hòa');
  assert.ok(pho.matches.includes('with_whom'));

  const nothing = await call(ctx, 'food_recommend', { craving: 'tamales', mode: 'eat_out' });
  assert.match(nothing.guidance, /Nothing in their history matched/);

  const thai = await call(ctx, 'food_recommend', { cuisine: 'thai' });
  assert.deepEqual(thai.places.favorites.map((p) => p.name), ['Lotus Thai']);
  assert.deepEqual(thai.recipes.favorites.map((p) => p.name), ['Weeknight Pad Thai']);

  const empty = await call(testContext(), 'food_recommend', { craving: 'pizza' });
  assert.match(empty.guidance, /little food history/);
  assert.deepEqual(empty.places, { favorites: [], wishlist: [] });
});

test('get: place details include dishes and visits', async () => {
  const ctx = testContext();
  const v = await call(ctx, 'food_log_visit', { place: 'Lotus Thai', dishes: [{ name: 'khao soi', rating: 9 }, { name: 'larb', rating: 4, would_order_again: false }] });
  const g = await call(ctx, 'food_get', { id: v.place.id });
  assert.equal(g.place.name, 'Lotus Thai');
  assert.deepEqual(g.dishes.map((d) => d.name), ['khao soi', 'larb']);
  assert.equal(g.recent_visits.length, 1);
  const d = await call(ctx, 'food_get', { name: 'larb' });
  assert.equal(d.dish.would_order_again, false);
  assert.equal(d.history.length, 1);
  const visit = await call(ctx, 'food_get', { id: v.visit.id });
  assert.equal(visit.visit.place_name, 'Lotus Thai');
  await assert.rejects(call(ctx, 'food_get', {}), /Pass id/);
});

/** Runs backfills to the end, as an existing hub does after a deploy. */
async function runToEnd(ctx, backfills) {
  const { runBackfills } = await import('../../core/backfill.js');
  for (let i = 0; i < 50; i++) {
    const r = await runBackfills(ctx.store.db, { backfills, maxSteps: 1 });
    assert.deepEqual(r.errors, []);
    if (!r.pending) return;
  }
  throw new Error('backfills did not finish');
}

test('backfills rebuild parents and recipe keys exactly as logging writes them', async () => {
  const ctx = testContext();
  await seed(ctx);
  await call(ctx, 'food_rate_dish', { dish: "Mom's lasagna", place: 'home', rating: 10 });
  await call(ctx, 'food_rate_dish', { dish: 'Pho Tai', place: 'pho hoa', rating: 8 });
  const logged = new Map((await ctx.store.list('food', { all: true })).map((r) => [r.id, r]));
  const derived = (r) => ({ parent: r.parent, keys: r.keys });
  // Every visit, place dish and cook has its parent; every recipe its keys.
  for (const r of logged.values()) {
    if (r.type === 'visit' || (r.type === 'dish' && r.place_id)) assert.equal(r.parent, r.place_id, r.id);
    if (r.type === 'cook') assert.equal(r.parent, r.recipe_id, r.id);
    if (r.type === 'dish' && r.source === 'home') assert.equal(r.parent, undefined);
    if (r.type === 'recipe') assert.ok(Array.isArray(r.keys), r.name);
  }
  assert.deepEqual(logged.get([...logged.values()].find((r) => r.name === 'Weeknight Pad Thai').id).keys, ['rice noodle', 'tamarind', 'shrimp']);

  // An old hub: the same records without the derived fields.
  await ctx.store.putMany('food', [...logged.values()].map(({ device, created_at, updated_at, parent, keys, ...r }) => r));
  await runToEnd(ctx, domain.backfills);
  for (const r of await ctx.store.list('food', { all: true })) assert.deepEqual(derived(r), derived(logged.get(r.id)), `${r.type} ${r.id}`);

  // Safe to run again.
  await runToEnd(ctx, domain.backfills.map((b) => ({ ...b, name: `${b.name}-again` })));
  for (const r of await ctx.store.list('food', { all: true })) assert.deepEqual(derived(r), derived(logged.get(r.id)));
});

test('reads stay bounded: a place reads its own dishes and visits, renames write one record', async () => {
  const ctx = testContext();
  await seed(ctx);
  const pho = (await call(ctx, 'food_favorites', { place: 'pho hoa' })).place;
  for (let i = 0; i < 30; i++) await call(ctx, 'food_log_visit', { place: pho.id, date: `2026-0${1 + (i % 9)}-1${i % 10}`, dishes: [{ name: 'pho tai', rating: 8 }] });
  const q0 = ctx.queries();
  await call(ctx, 'food_update', { id: pho.id, new_name: 'Pho Hoa Downtown' });
  assert.ok(ctx.queries() - q0 <= 3, 'rename: find it, write it');
  const get = await call(ctx, 'food_get', { id: pho.id });
  assert.equal(get.recent_visits.length, 5);
  assert.ok(get.recent_visits.every((v) => v.place_name === 'Pho Hoa Downtown'));
  const hist = await call(ctx, 'food_history', { since: '2026-01-01', limit: 5 });
  assert.equal(hist.entries.length, 5);
  assert.equal(hist.count, hist.summary.meals_out + hist.summary.meals_home);
  assert.match(hist.more, /showing 5 of/);
});
