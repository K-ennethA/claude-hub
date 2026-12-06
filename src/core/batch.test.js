import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../testing/sqlite-d1.js';
import { batchedReads } from './batch.js';
import { tally, before } from './recap.js';

async function seeded() {
  const ctx = testContext();
  await ctx.store.putMany('food', [
    { id: 'p1', type: 'place', name: 'Pho Hoa', cuisine: ['vietnamese'] },
    { id: 'p2', type: 'place', name: 'Taco Stand', cuisine: ['mexican', 'tacos'] },
    { id: 'v1', type: 'visit', date: '2026-11-01', parent: 'p1' },
    { id: 'v2', type: 'visit', date: '2026-11-01', parent: 'p2' },
    { id: 'v3', type: 'visit', date: '2026-11-03', parent: 'p2' },
    { id: 'v4', type: 'visit', date: '2026-11-04', parent: 'gone' },
  ]);
  return ctx;
}

test('group: days counts distinct days; by parent.<field> groups by the parent record\'s field', async () => {
  const { store } = await seeded();
  const [all] = await store.group('food', { type: 'visit', days: true });
  assert.deepEqual([all.count, all.days], [4, 3]);
  const byCuisine = await store.group('food', { type: 'visit', by: 'parent.cuisine' });
  assert.deepEqual(byCuisine.map((r) => [r.key, r.count]), [[null, 1], ['["mexican","tacos"]', 2], ['["vietnamese"]', 1]]);
  assert.deepEqual(tally(byCuisine), [['mexican', 2], ['tacos', 2], ['vietnamese', 1]], 'array keys are split, a missing parent is left out');
  assert.deepEqual((await store.group('food', { type: 'visit', by: 'parent.name', top: 1 })).map((r) => r.key), ['Taco Stand']);
  await assert.rejects(store.group('food', { type: 'visit', by: 'parent.id' }), /bad field name/);
});

test('batchedReads: reads started together are one query; a read that waits for another is a second', async () => {
  const ctx = await seeded();
  const reader = batchedReads(ctx.store);
  const q0 = ctx.queries();
  const [visits, place, count, places] = await Promise.all([
    reader.list('food', { type: 'visit', limit: 10 }),
    reader.get('food', 'p1'),
    reader.count('food', { type: 'visit' }),
    reader.getMany('food', ['p2', 'p1'], { fields: ['name'] }),
  ]);
  assert.equal(ctx.queries() - q0, 1);
  assert.deepEqual([visits.length, place.name, count, places.map((p) => p.name)], [4, 'Pho Hoa', 4, ['Taco Stand', 'Pho Hoa']]);

  const two = async () => reader.get('food', (await reader.latest('food', { type: 'visit' })).parent);
  const [p, again] = await Promise.all([two(), reader.get('food', 'p1')]);
  assert.equal(p, null, 'the latest visit\'s place was deleted');
  assert.equal(again.name, 'Pho Hoa');
  assert.equal(ctx.queries() - q0, 3);

  await assert.rejects(reader.put('food', { type: 'place', name: 'x' }), /read-only/);
  assert.equal(await ctx.store.count('food', { type: 'place' }), 2);
});

test('before(): no comparison when the period before had nothing', () => {
  const p = { prev: { label: '2025' } };
  assert.equal(before(p, 1750), ' (2025: 1,750)');
  assert.equal(before(p, 0), '');
  assert.equal(before(p, undefined), '');
});
