import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1, testContext, FREE_QUERY_LIMIT } from '../testing/sqlite-d1.js';
import { Store, after } from './store.js';
import { runBackfills } from './backfill.js';
import { runTool } from './tools.js';
import { TOOLS } from '../registry.js';

const call = (ctx, n, args = {}) => runTool(TOOLS.get(n), args, ctx);
const plan = (d1, sql, ...args) => d1.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).join(' | ');

test('after(): the inclusive "until" bound matches the old substr() comparison', () => {
  assert.equal(after('2026-12-05'), '2026-12-06');
  assert.equal(after('2026-12-09'), '2026-12-0:');
  assert.equal(after(''), '');
  const values = ['2026-12-04', '2026-12-05', '2026-12-05T00:00', '2026-12-05T23:59:59Z', '2026-12-06', '2026-12', '2026-12-050', '2026-12-04T23:00'];
  for (const until of ['2026-12-05', '2026-12', '2026-12-05T12:00']) {
    for (const x of values) {
      const old = x.slice(0, until.length) <= until;
      assert.equal(x < after(until), old, `${x} vs until ${until}`);
    }
  }
});

test('list(): date ranges include the whole last day and use the index', async () => {
  const d1 = new SqliteD1();
  const store = new Store(d1, { now: () => new Date('2026-12-05T20:00:00Z') });
  await store.putMany('fitness', [
    { id: 'a', type: 'meal', date: '2026-12-04' },
    { id: 'b', type: 'meal', date: '2026-12-05' },
    { id: 'c', type: 'meal', date: '2026-12-05T21:30' },
    { id: 'd', type: 'meal', date: '2026-12-06' },
    { id: 'e', type: 'workout', date: '2026-12-05' },
  ]);
  const ids = async (q) => (await store.list('fitness', q)).map((r) => r.id).sort().join('');
  assert.equal(await ids({ type: 'meal', since: '2026-12-05', until: '2026-12-05' }), 'bc');
  assert.equal(await ids({ type: 'meal', until: '2026-12-05' }), 'abc');
  assert.equal(await ids({ type: ['meal', 'workout'], since: '2026-12-05', until: '2026-12-05' }), 'bce');
  assert.equal(await ids({ since: '2026-12-06' }), 'd');

  const typed = plan(d1, "SELECT * FROM records WHERE domain = ? AND type IN (?) AND COALESCE(date, created_at) >= ? AND COALESCE(date, created_at) < ? ORDER BY COALESCE(date, created_at) DESC, created_at DESC, rowid DESC LIMIT ?", 'fitness', 'meal', '2026-12-05', '2026-12-06', 10);
  assert.match(typed, /idx_records_when/, typed);
  const timeline = plan(d1, 'SELECT * FROM records WHERE COALESCE(date, created_at) >= ? AND COALESCE(date, created_at) < ?', '2026-12-05', '2026-12-06');
  assert.match(timeline, /idx_records_timeline/, timeline);
});

test('writes: one query each, batches count as one, and created_at survives updates', async () => {
  const d1 = new SqliteD1();
  let now = new Date('2026-12-05T10:00:00Z');
  const store = new Store(d1, { device: 'test', now: () => now });

  let before = d1.queries;
  const saved = await store.put('books', { id: 'b1', type: 'book', title: 'Dune', pages: 412 });
  assert.equal(d1.queries - before, 1);
  assert.deepEqual([saved.title, saved.pages, saved.device, saved.created_at], ['Dune', 412, 'test', '2026-12-05T10:00:00.000Z']);

  now = new Date('2026-12-06T10:00:00Z');
  before = d1.queries;
  const patched = await store.patch('books', 'b1', { pages: null, rating: 9 });
  assert.equal(d1.queries - before, 2);
  assert.equal(patched.pages, undefined);
  assert.equal(patched.rating, 9);
  assert.equal(patched.created_at, '2026-12-05T10:00:00.000Z');
  assert.equal(patched.updated_at, '2026-12-06T10:00:00.000Z');

  before = d1.queries;
  const many = await store.putMany('books', Array.from({ length: 300 }, (_, i) => ({ id: `x${i}`, type: 'book', title: `Book ${i}` })));
  assert.equal(d1.queries - before, 1);
  assert.equal(many.length, 300);
  assert.equal(many[299].title, 'Book 299');
  before = d1.queries;
  assert.equal(await store.removeMany('books', [...many.map((b) => b.id), 'missing']), 300);
  assert.equal(d1.queries - before, 1);
  assert.deepEqual(await store.putMany('books', []), []);
  assert.equal(await store.removeMany('books', []), 0);
});

test('the test database enforces foreign keys, like D1', async () => {
  const d1 = new SqliteD1();
  assert.equal((await d1.prepare('PRAGMA foreign_keys').first()).foreign_keys, 1);
});

test('backfills: run in steps, resume from their cursor, and never throw', async () => {
  const d1 = new SqliteD1();
  const seen = [];
  const counting = {
    name: 'count-to-5',
    async step(_, cursor = 0) {
      seen.push(cursor);
      return cursor + 2 >= 5 ? { done: true } : { cursor: cursor + 2 };
    },
  };
  const later = { name: 'later', step: async () => ({ done: true }) };
  const backfills = [counting, later];

  let r = await runBackfills(d1, { backfills, maxSteps: 2 });
  assert.deepEqual(r, { ran: ['count-to-5', 'count-to-5'], errors: [], pending: true });
  r = await runBackfills(d1, { backfills, maxSteps: 2 });
  assert.deepEqual(r.ran, ['count-to-5', 'later'], 'resumes, then moves to the next');
  assert.equal(r.pending, false);
  assert.deepEqual(seen, [0, 2, 4]);
  r = await runBackfills(d1, { backfills });
  assert.deepEqual(r, { ran: [], errors: [], pending: false }, 'done stays done');

  let fail = true;
  const flaky = { name: 'flaky', async step() { if (fail) throw new Error('boom'); return { done: true }; } };
  r = await runBackfills(d1, { backfills: [flaky, { name: 'after-flaky', step: async () => ({ done: true }) }] });
  assert.deepEqual(r.errors, [{ name: 'flaky', error: 'boom' }]);
  assert.deepEqual(r.ran, [], 'later backfills wait for the failing one');
  fail = false;
  r = await runBackfills(d1, { backfills: [flaky] });
  assert.deepEqual(r.ran, ['flaky']);

  assert.deepEqual(await runBackfills(d1, { backfills: [] }), { ran: [], errors: [], pending: false });
});

test('heavy tools stay inside the free plan\'s 50 queries per request', async () => {
  const ctx = testContext();
  const used = async (fn) => {
    const before = ctx.queries();
    await fn();
    return ctx.queries() - before;
  };

  // A full store ad, saved twice (the second time replaces the first).
  const deals = Array.from({ length: 300 }, (_, i) => `Item ${i} | $${(i % 9) + 1}.99`);
  assert.ok((await used(() => call(ctx, 'kitchen_save_deals', { store: 'A', deals }))) <= FREE_QUERY_LIMIT);
  assert.ok((await used(() => call(ctx, 'kitchen_save_deals', { store: 'A', deals }))) <= FREE_QUERY_LIMIT);

  // A week of 7 recipes with 12 ingredients each, into the grocery list.
  for (let r = 0; r < 7; r++) {
    await call(ctx, 'food_save_recipe', { name: `Dish ${r}`, ingredients: Array.from({ length: 12 }, (_, i) => `1 cup thing${r}x${i}`) });
  }
  const week = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const n = await used(() => call(ctx, 'kitchen_plan_meals', { add: week.map((date, r) => ({ date, recipe: `Dish ${r}` })) }));
  assert.ok(n <= FREE_QUERY_LIMIT, `plan: ${n}`);
  const g = await used(() => call(ctx, 'kitchen_groceries', { from_plan: true }));
  assert.ok(g <= FREE_QUERY_LIMIT, `from_plan: ${g}`);
  const list = await call(ctx, 'kitchen_groceries');
  assert.equal(list.to_buy.length, 84);
  const checkAll = await used(() => call(ctx, 'kitchen_groceries', { check: list.to_buy.map((i) => i.id) }));
  assert.ok(checkAll <= FREE_QUERY_LIMIT, `check: ${checkAll}`);
  const clear = await used(() => call(ctx, 'kitchen_groceries', { clear_checked: true }));
  assert.ok(clear <= FREE_QUERY_LIMIT, `clear: ${clear}`);
  assert.equal((await call(ctx, 'kitchen_groceries')).to_buy, undefined);

  // A long show and all its episodes, deleted.
  await call(ctx, 'media_add_title', { title: 'Long Show', kind: 'tv' });
  for (let e = 1; e <= 60; e++) await call(ctx, 'media_log_watch', { title: 'Long Show', season: 1, episode: e, date: '2026-11-01' });
  const rm = await used(() => call(ctx, 'media_remove', { title: 'Long Show' }));
  assert.ok(rm <= FREE_QUERY_LIMIT, `media_remove: ${rm}`);
});
