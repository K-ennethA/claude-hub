// Lists, trips and occasions by name (src/core/lists.js), and the logging tools that use them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../testing/sqlite-d1.js';
import { runTool } from './tools.js';
import { TOOLS } from '../registry.js';
import { LISTS, groupKey, matchGroup, datedKind, resolveGroups, addedTo } from './lists.js';

const call = (ctx, name, args = {}) => runTool(TOOLS.get(name), args, ctx);
const on = async (ctx, domain, id, rel) => (await ctx.store.related(domain, id, { dir: 'out', rel })).map((g) => g.name).sort();

test('names match ignoring case, accents, "the/my" and a trailing trip/list, or by a unique part', () => {
  assert.equal(groupKey('The Tokyo Trip'), 'tokyo');
  assert.equal(groupKey("Mom's 60th"), 'moms 60th');
  assert.equal(groupKey('my Date-Night list'), 'date night');
  const groups = [
    { id: 'tr_tokyo', type: 'trip', name: 'Tokyo trip', aliases: ['Japan'] },
    { id: 'tr_lisbon-2027', type: 'trip', name: 'Lisbon 2027' },
    { id: 'li_x', type: 'list', name: 'Comfort movies' },
    { id: 'li_y', type: 'list', name: 'Comfort food' },
  ];
  assert.equal(matchGroup(groups, 'tokyo').group.id, 'tr_tokyo');
  assert.equal(matchGroup(groups, 'japan').group.id, 'tr_tokyo');
  assert.equal(matchGroup(groups, 'lisbon').group.id, 'tr_lisbon-2027');
  assert.equal(matchGroup(groups, 'li_y').group.id, 'li_y');
  assert.equal(matchGroup(groups, 'comfort').candidates.length, 2);
  assert.deepEqual(matchGroup(groups, 'Paris'), {});
  assert.equal(datedKind("Mom's 60th"), 'occasion');
  assert.equal(datedKind('our anniversary'), 'occasion');
  assert.equal(datedKind('Ski weekend'), 'trip');
});

test('a trip named while logging is made, dated by what is logged on it, and grows', async () => {
  const ctx = testContext();
  const v = await call(ctx, 'food_log_visit', { place: 'Sushi Dai', dishes: 'omakase', date: '2026-04-03', trip: 'Tokyo trip' });
  assert.deepEqual(v.added_to, ['Tokyo trip (new trip)']);
  const w = await call(ctx, 'media_log_watch', { title: 'Perfect Days', kind: 'movie', date: '2026-04-05', trip: 'tokyo' });
  assert.deepEqual(w.added_to, ['Tokyo trip']);
  const f = await call(ctx, 'fitness_log_workout', { kind: 'run', duration_min: 30, date: '2026-04-01', trip: 'the Tokyo trip' });
  assert.deepEqual(f.added_to, ['Tokyo trip']);
  const c = await call(ctx, 'food_log_cooked', { recipe: 'Birthday cake', date: '2026-06-14', trip: "Mom's 60th" });
  assert.deepEqual(c.added_to, ["Mom's 60th (new occasion)"]);
  const trip = await ctx.store.get(LISTS, 'tr_tokyo');
  assert.deepEqual([trip.type, trip.date, trip.end_date, trip.auto_dates], ['trip', '2026-04-01', '2026-04-05', true]);
  assert.equal((await ctx.store.get(LISTS, 'oc_moms-60th')).type, 'occasion');
  assert.deepEqual(await on(ctx, 'food', v.visit.id, 'part_of'), ['Tokyo trip']);
  assert.deepEqual(await on(ctx, 'fitness', f.entry.id, 'part_of'), ['Tokyo trip']);

  // Once the owner sets the dates, logging does not move them.
  await call(ctx, 'hub_lists', { name: 'Tokyo', date: '2026-04-01', end_date: '2026-04-10' });
  await call(ctx, 'media_log_watch', { title: 'Shoplifters', kind: 'movie', date: '2026-04-20', trip: 'Tokyo' });
  const after = await ctx.store.get(LISTS, 'tr_tokyo');
  assert.deepEqual([after.date, after.end_date, after.auto_dates], ['2026-04-01', '2026-04-10', undefined]);
});

test('adding tools put things on lists (or a trip) by name, keeping place and note when already there', async () => {
  const ctx = testContext();
  const t = await call(ctx, 'media_add_title', { title: 'Paddington 2', kind: 'movie', list: 'comfort movies' });
  assert.deepEqual(t.added_to, ['Comfort movies (new list)']);
  const b = await call(ctx, 'books_add', { title: 'Piranesi', author: 'Susanna Clarke', list: ['books to gift'] });
  const p = await call(ctx, 'food_add_place', { name: 'Ramen Nagi', list: 'date night' });
  const r = await call(ctx, 'food_save_recipe', { name: 'Tiramisu', list: 'holiday menu' });
  assert.deepEqual(r.added_to, ['Holiday menu (new list)']);
  await call(ctx, 'hub_lists', { name: 'Lisbon trip', kind: 'trip', date: '2027-03-10', end_date: '2027-03-20' });
  await call(ctx, 'books_add', { title: 'Piranesi', list: 'Lisbon' });
  assert.deepEqual(await on(ctx, 'books', b.book.id, 'in_list'), ['Books to gift']);
  assert.deepEqual(await on(ctx, 'books', b.book.id, 'part_of'), ['Lisbon trip']);
  assert.deepEqual(await on(ctx, 'food', p.place.id, 'in_list'), ['Date night']);

  // A note on the item, then the same title added again: the note stays.
  await call(ctx, 'hub_lists', { name: 'comfort movies', add: [{ item: 'Paddington 2', note: 'rainy days' }] });
  const again = await call(ctx, 'media_add_title', { title: 'Paddington 2', list: 'comfort movies' });
  assert.equal(again.action, 'updated', 'a new list link is a change');
  const [item] = await ctx.store.related(LISTS, 'li_comfort-movies', { dir: 'in', rel: 'in_list' });
  assert.deepEqual(item.link, { note: 'rainy days' });
  const same = await call(ctx, 'media_add_title', { title: 'Paddington 2' });
  assert.equal(same.action, 'unchanged');
});

test('resolveGroups: one query, none without names; ambiguous names are a question', async () => {
  const ctx = testContext();
  const q0 = ctx.queries();
  assert.deepEqual(await resolveGroups(ctx.store, [], {}), { groups: [], put: [], created: [] });
  assert.equal(ctx.queries(), q0);
  await ctx.store.putMany(LISTS, [{ id: 'li_a', type: 'list', name: 'Comfort movies' }, { id: 'li_b', type: 'list', name: 'Comfort food' }]);
  await assert.rejects(resolveGroups(ctx.store, ['comfort']), /could be Comfort (food|movies) \(list\) or Comfort (food|movies) \(list\)/);
  assert.equal(addedTo({ names: [] }), undefined);
});
