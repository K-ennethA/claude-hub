// hub_lists and the timeline of a trip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import { TOOLS } from '../../registry.js';
import { LISTS } from '../../core/lists.js';

const call = (ctx, name, args = {}) => runTool(TOOLS.get(name), args, ctx);

async function library(ctx) {
  await call(ctx, 'media_add_title', { title: 'Dune', kind: 'movie', year: 2021 });
  await call(ctx, 'books_add', { title: 'Dune', author: 'Frank Herbert' });
  await call(ctx, 'media_add_title', { title: 'Paddington 2', kind: 'movie', year: 2017 });
  await call(ctx, 'media_add_title', { title: 'The Grand Budapest Hotel', kind: 'movie', year: 2014 });
  await call(ctx, 'food_add_place', { name: 'Tacos El Gordo' });
}

test('a list: started by adding to it, in order, with notes, reordered, items taken off', async () => {
  const ctx = testContext();
  await library(ctx);
  await assert.rejects(call(ctx, 'hub_lists', { name: 'Comfort movies' }), /No list, trip or occasion called "Comfort movies"\. To start one/);
  await assert.rejects(call(ctx, 'hub_lists', { name: 'Comfort movies', add: ['Dune'] }), /"Dune" could be: Dune \(movie, 2021, watchlist\) = "media:t_.*"; Dune \(book, by Frank Herbert, to read\) = "books:bk_.*"/);
  const made = await call(ctx, 'hub_lists', { name: 'Comfort movies', add: ['paddington 2', { item: 'title: Dune', note: 'the long one' }] });
  assert.equal(made.created, true);
  assert.deepEqual([made.list.id, made.list.kind, made.list.count], ['li_comfort-movies', 'list', 2]);
  await call(ctx, 'hub_lists', { name: 'comfort', add: ['grand budapest hotel'] });
  await assert.rejects(call(ctx, 'hub_lists', { name: 'comfort', add: ['Shrek'] }), /Nothing called "Shrek" among title, book, place, recipe, dish/);

  let view = await call(ctx, 'hub_lists', { name: 'comfort movies' });
  assert.deepEqual(view.items, [
    '1. Paddington 2 (movie, 2017, watchlist)',
    '2. Dune (movie, 2021, watchlist) - the long one',
    '3. The Grand Budapest Hotel (movie, 2014, watchlist)',
  ]);
  const moved = await call(ctx, 'hub_lists', { name: 'comfort movies', move: { item: 'budapest', to: 1 } });
  assert.match(moved.moved, /Grand Budapest Hotel .* is now number 1/);
  // Something added after the list was put in order goes to the end.
  await call(ctx, 'media_add_title', { title: 'Amélie', kind: 'movie', list: 'comfort movies' });
  view = await call(ctx, 'hub_lists', { name: 'comfort movies' });
  assert.deepEqual(view.items.map((l) => l.split(' (')[0]), ['1. The Grand Budapest Hotel', '2. Paddington 2', '3. Dune', '4. Amélie']);
  assert.match(view.items[2], /- the long one$/, 'notes survive reordering');

  const off = await call(ctx, 'hub_lists', { name: 'comfort movies', remove: ['Paddington 2'] });
  assert.deepEqual([off.removed.length, off.list.count], [1, 3]);
  await assert.rejects(call(ctx, 'hub_lists', { name: 'comfort movies', remove: ['Shrek'] }), /"Shrek" is not on Comfort movies/);

  // Anything can be on a list: a place, by name; a visit by "domain:id".
  const v = await call(ctx, 'food_log_visit', { place: 'Tacos El Gordo', dishes: 'adobada' });
  const mixed = await call(ctx, 'hub_lists', { name: 'Best of 2026', add: ['Tacos El Gordo', `food:${v.visit.id}`, 'book: dune'] });
  assert.equal(mixed.list.count, 3);

  const all = await call(ctx, 'hub_lists');
  assert.deepEqual(all.lists.sort(), ['Best of 2026: 3 items', 'Comfort movies: 3 items']);
  const del = await call(ctx, 'hub_lists', { name: 'best of 2026', delete: true });
  assert.equal(del.deleted, 'Best of 2026 (list)');
  assert.ok(await ctx.store.get('food', v.visit.id), 'what was on it stays');
  assert.equal(await ctx.store.get(LISTS, 'li_best-of-2026'), null);
});

test('a trip: what is on it by day, what is for it, what happened in its dates, and add_suggested', async () => {
  const ctx = testContext();
  await library(ctx);
  const made = await call(ctx, 'hub_lists', { name: 'Japan 2026', date: '2026-04-02', end_date: '2026-04-06', place: 'Tokyo' });
  assert.deepEqual([made.trip.kind, made.trip.date, made.trip.end_date, made.created], ['trip', '2026-04-02', '2026-04-06', true]);
  await call(ctx, 'food_log_visit', { place: 'Sushi Dai', dishes: 'omakase', date: '2026-04-03', trip: 'japan', with: 'Sam' });
  await call(ctx, 'media_log_watch', { title: 'Paddington 2', date: '2026-04-04' });
  await call(ctx, 'fitness_log_workout', { kind: 'run', duration_min: 30, date: '2026-04-05' });
  await call(ctx, 'fitness_log_weight', { weight: 180, date: '2026-04-05' });
  await call(ctx, 'food_log_cooked', { recipe: 'Toast', date: '2026-04-10' });
  await call(ctx, 'hub_lists', { name: 'japan', add: ['book: Dune'] });

  const view = await call(ctx, 'hub_lists', { name: 'Japan' });
  assert.deepEqual(view.totals, { 'meals out': 1 });
  assert.deepEqual(view.days, { 'Fri 2026-04-03': ['Ate at Sushi Dai with Sam: omakase'] });
  assert.deepEqual(view.for_it, ['Dune (book, by Frank Herbert, to read)']);
  assert.equal(view.suggested.count, 2, 'the watch and the run; not the weigh-in, not the cook after the trip');
  assert.match(view.suggested.lines[0], /^Sun 2026-04-05 Workout: run, 30 min = fitness:/);
  assert.match(view.suggested.lines[1], /^Sat 2026-04-04 Watched Paddington 2 = media:w_/);

  const tl = await call(ctx, 'hub_timeline', { trip: 'Japan' });
  assert.deepEqual([tl.since, tl.until], ['2026-04-02', '2026-04-06']);
  assert.match(tl.not_on_trip, /^2 more things/);

  const added = await call(ctx, 'hub_lists', { name: 'Japan', add_suggested: true });
  assert.equal(added.added_suggested, 2);
  const after = await call(ctx, 'hub_timeline', { trip: 'Japan' });
  assert.deepEqual(Object.keys(after.days), ['Sun 2026-04-05', 'Sat 2026-04-04', 'Fri 2026-04-03']);
  assert.equal(after.not_on_trip, undefined);
  assert.equal((await call(ctx, 'hub_lists', { name: 'Japan' })).suggested, undefined);

  await assert.rejects(call(ctx, 'hub_timeline', { trip: 'Paris' }), /No trip or occasion called "Paris"/);
  await assert.rejects(call(ctx, 'hub_lists', { name: 'Japan', move: { item: 'Dune', to: 1 } }), /move is for lists/);
  await assert.rejects(call(ctx, 'hub_lists', { name: 'Japan', end_date: '2026-03-01' }), /end_date \(2026-03-01\) is before date/);
  const renamed = await call(ctx, 'hub_lists', { name: 'Japan', rename: 'Tokyo spring' });
  assert.deepEqual([renamed.trip.name, renamed.trip.aliases], ['Tokyo spring', ['Japan 2026']]);
  assert.equal((await call(ctx, 'hub_timeline', { trip: 'japan 2026' })).trip, 'Tokyo spring (trip, Tokyo)');
});

test('kinds: guessed from the name and dates, or given', async () => {
  const ctx = testContext();
  assert.equal((await call(ctx, 'hub_lists', { name: "Sam's birthday", date: '2026-05-02' })).occasion.kind, 'occasion');
  assert.equal((await call(ctx, 'hub_lists', { name: 'Ski trip', description: 'with the team' })).trip.kind, 'trip');
  assert.equal((await call(ctx, 'hub_lists', { name: 'Holiday menu', kind: 'list' })).list.kind, 'list');
  await assert.rejects(call(ctx, 'hub_lists', { name: 'Holiday menu', date: '2026-12-24' }), /A list has no dates/);
  const all = await call(ctx, 'hub_lists', { kind: 'trip' });
  assert.deepEqual(Object.keys(all), ['trips', 'note']);
});
