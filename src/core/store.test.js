import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1, testContext, FREE_QUERY_LIMIT } from '../testing/sqlite-d1.js';
import { Store, after, FOLD_KEY } from './store.js';
import { runBackfills, parentBackfill, foldBackfill } from './backfill.js';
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
  await store.putMany('books', [{ id: 'k1', type: 'book' }, { id: 'k2', type: 'book' }]);
  before = d1.queries;
  const w = await store.write('books', { put: [{ id: 'k3', type: 'book', title: 'New' }], remove: ['k1', 'k2', 'nope'] });
  assert.equal(d1.queries - before, 1, 'puts and deletes in one batch');
  assert.deepEqual([w.removed, w.put[0].title], [2, 'New']);
  assert.deepEqual((await store.list('books', { type: 'book', where: { id: { in: ['k1', 'k2', 'k3'] } } })).map((b) => b.id), ['k3']);
  await store.removeMany('books', ['k3']);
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

async function library() {
  const d1 = new SqliteD1();
  let now = new Date('2026-12-01T10:00:00Z');
  const store = new Store(d1, { now: () => now });
  await store.putMany('media', [
    { id: 't1', type: 'title', name: 'Dune', genres: ['sci-fi'], rating: 9, status: 'finished' },
    { id: 't2', type: 'title', name: 'Hacks', genres: ['comedy'], rating: 8, status: 'watching' },
    { id: 't3', type: 'title', name: 'Severance', genres: ['sci-fi', 'drama'], status: 'watchlist' },
  ]);
  const watches = [];
  for (let i = 0; i < 30; i++) watches.push({ id: `w${i}`, type: 'watch', date: `2026-11-${String(i + 1).padStart(2, '0')}`, title_id: i % 3 ? 't2' : 't1', parent: i % 3 ? 't2' : 't1', minutes: 30 });
  await store.putMany('media', watches);
  now = new Date('2026-12-02T10:00:00Z');
  await store.put('media', { id: 'w-late', type: 'watch', date: '2026-10-01', title_id: 't1', parent: 't1', minutes: 120 });
  return { d1, store };
}

test('list(): where, order, fields, and a default limit of 50', async () => {
  const { store } = await library();
  const names = (rs) => rs.map((r) => r.name).join(',');
  assert.equal(names(await store.list('media', { type: 'title', where: { genres: { has: 'sci-fi' } }, order: { by: 'name', desc: false } })), 'Dune,Severance');
  assert.equal(names(await store.list('media', { type: 'title', where: { rating: { gte: 9 } } })), 'Dune');
  assert.equal(names(await store.list('media', { type: 'title', where: { rating: null } })), 'Severance');
  assert.equal(names(await store.list('media', { type: 'title', where: { status: { in: ['watching', 'watchlist'] } }, order: { by: 'name', desc: false } })), 'Hacks,Severance');
  assert.equal(names(await store.list('media', { type: 'title', where: { name: { eqi: 'DUNE' } } })), 'Dune');
  assert.equal(names(await store.list('media', { type: 'title', order: { by: 'rating' }, limit: 2 })), 'Dune,Hacks');

  const slim = await store.list('media', { type: 'title', fields: ['name', 'genres'], where: { name: 'Dune' } });
  assert.deepEqual(slim.map(({ created_at, updated_at, device, ...r }) => r), [{ id: 't1', type: 'title', date: undefined, name: 'Dune', genres: ['sci-fi'] }]);
  const idsOnly = await store.list('media', { type: 'title', fields: [], where: { name: 'Hacks' } });
  assert.equal(idsOnly[0].id, 't2');
  assert.equal(idsOnly[0].name, undefined);

  await store.putMany('media', Array.from({ length: 60 }, (_, i) => ({ id: `x${i}`, type: 'note' })));
  assert.equal((await store.list('media', { type: 'note' })).length, 50);
  assert.equal((await store.list('media', { type: 'note', all: true })).length, 60);
  await assert.rejects(store.list('media', { where: { "x') OR 1=1 --": 1 } }), /bad field name/);
});

test('getMany, latest, children, count and group', async () => {
  const { d1, store } = await library();
  assert.deepEqual((await store.getMany('media', ['t3', 'nope', 't1', 't3'])).map((r) => r.id), ['t3', 't1']);
  const many = await store.getMany('media', Array.from({ length: 200 }, (_, i) => `w${i}`));
  assert.equal(many.length, 30, 'over 90 ids are batched');

  assert.equal((await store.latest('media', { type: 'watch' })).id, 'w29', 'newest by date');
  assert.equal((await store.latest('media', { type: 'watch', by: 'created' })).id, 'w-late', 'newest logged');

  const kids = await store.children('media', 't1', { type: 'watch', all: true });
  assert.equal(kids.length, 11);
  assert.ok(kids.every((w) => w.title_id === 't1'));
  const plan = d1.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM records WHERE domain = ? AND type IN (?) AND json_extract(data, '$.parent') = ?").all('media', 'watch', 't1').map((r) => r.detail).join(' ');
  assert.match(plan, /idx_records_parent/, plan);

  assert.equal(await store.count('media', { type: 'watch', where: { parent: 't2' } }), 20);
  const perTitle = await store.group('media', { type: 'watch', by: 'parent', sum: ['minutes'], max: ['date'] });
  assert.deepEqual(perTitle.map((g) => [g.key, g.count, g.sum.minutes, g.max.date]), [['t1', 11, 420, '2026-11-28'], ['t2', 20, 600, '2026-11-30']]);
  const months = await store.group('media', { type: 'watch', by: 'month' });
  assert.deepEqual(months.map((g) => [g.key, g.count]), [['2026-10', 1], ['2026-11', 30]]);
  const weeks = await store.group('media', { type: 'watch', by: 'week', since: '2026-11-23', until: '2026-11-30' });
  assert.deepEqual(weeks.map((g) => [g.key, g.count]), [['2026-11-23', 7], ['2026-11-30', 1]], 'weeks start on Monday');
  // Several keys: one row per combination, the key an array; days: distinct days per group.
  const pairs = await store.group('media', { type: 'watch', by: ['month', 'parent'], sum: ['minutes'], days: true });
  assert.deepEqual(pairs.map((g) => [g.key, g.count, g.days]), [[['2026-10', 't1'], 1, 1], [['2026-11', 't1'], 10, 10], [['2026-11', 't2'], 20, 20]]);
  assert.deepEqual((await store.group('media', { type: 'watch', by: ['parent', 'month'], top: 1 })).map((g) => g.key), [['t2', '2026-11']]);
  const [all] = await store.group('media', { type: 'watch', days: true });
  assert.deepEqual([all.count, all.days], [31, 31]);
  // A total over one type only, named with `as`, next to totals over every type.
  const [mixed] = await store.group('media', { type: ['title', 'watch'], max: ['date', { field: 'date', type: 'title', as: 'title_date' }], sum: [{ field: 'minutes', type: 'watch', as: 'watch_minutes' }] });
  assert.equal(mixed.max.date, '2026-11-30');
  assert.equal(mixed.max.title_date, null, 'titles have no date');
  assert.equal(mixed.sum.watch_minutes, 1020);
  await assert.rejects(store.group('media', { type: 'watch', min: [{ field: 'date', type: "x' OR 1" }] }), /bad typed aggregate/);
});

test('find(): words prefiltered in SQL, plurals trimmed', async () => {
  const { store } = await library();
  await store.putMany('food', [
    { id: 'p1', type: 'place', name: 'Taco Maria', cuisine: ['mexican'] },
    { id: 'p2', type: 'place', name: 'Pho 79', cuisine: ['vietnamese'] },
  ]);
  assert.deepEqual((await store.find('food', { type: 'place', text: 'tacos' })).map((r) => r.id), ['p1']);
  assert.deepEqual((await store.find('food', { type: 'place', text: 'PHO or tacos' })).map((r) => r.id).sort(), ['p1', 'p2']);
  assert.equal((await store.find('food', { type: 'place', text: '' })).length, 2);
  // every: all the words, for looking a name up
  assert.deepEqual((await store.find('food', { type: 'place', text: 'taco maria', every: true })).map((r) => r.id), ['p1']);
  assert.deepEqual((await store.find('food', { type: 'place', text: 'pho maria', every: true })).map((r) => r.id), []);
});

test('find(): accents and case are ignored both ways, in SQL and nowhere visible', async () => {
  const { d1, store } = await library();
  await store.putMany('food', [
    { id: 'd1', type: 'dish', name: 'Phở Bò Tái', notes: 'CRÈME BRÛLÉE after' },
    { id: 'd2', type: 'dish', name: 'Pho Ga' },
    { id: 'd3', type: 'dish', name: 'Pokémon bowl', tags: ['Smørrebrød', 'Straße'] },
    { id: 'd4', type: 'dish', name: 'Борщ' },
  ]);
  const ids = async (text) => (await store.find('food', { type: 'dish', text })).map((r) => r.id).sort();
  assert.deepEqual(await ids('pho'), ['d1', 'd2']);
  assert.deepEqual(await ids('PHỞ'), ['d1', 'd2']);
  assert.deepEqual(await ids('creme brulee'), ['d1']);
  assert.deepEqual(await ids('pokemon'), ['d3']);
  assert.deepEqual(await ids('smorrebrod'), ['d3']);
  assert.deepEqual(await ids('strasse'), ['d3']);
  assert.deepEqual(await ids('борщ'), ['d4']);
  // The folded words live in the row, but no read returns them, and a rewrite keeps them right.
  assert.match((await d1.prepare("SELECT data FROM records WHERE id = 'd1'").first()).data, /"_f":"pho bo tai creme brulee"/);
  assert.equal((await d1.prepare("SELECT data FROM records WHERE id = 'd2'").first()).data.includes(FOLD_KEY), false, 'plain ASCII needs none');
  const d1rec = await store.get('food', 'd1');
  assert.equal(d1rec[FOLD_KEY], undefined);
  assert.equal((await store.list('food', { type: 'dish' })).some((r) => FOLD_KEY in r), false);
  await store.patch('food', 'd1', { name: 'Bún Chả', notes: null });
  assert.deepEqual(await ids('pho'), ['d2']);
  assert.deepEqual(await ids('bun cha'), ['d1']);
});

test('foldBackfill adds folded words to records saved before, in steps, and is safe to rerun', async () => {
  const d1 = new SqliteD1();
  const store = new Store(d1);
  // Rows as an older version wrote them: no folded words.
  const insert = d1.db.prepare("INSERT INTO records (domain, id, type, date, data, device, created_at, updated_at) VALUES ('food', ?, 'dish', NULL, ?, 'x', 't', 't')");
  for (let i = 0; i < 450; i++) insert.run(`d${String(i).padStart(3, '0')}`, JSON.stringify({ name: i % 50 ? `Dish ${i}` : `Phở ${i}` }));
  assert.equal((await store.find('food', { text: 'pho' })).length, 0);
  const backfills = [foldBackfill('food-search-fold', 'food')];
  let runs = 0;
  let r;
  do {
    r = await runBackfills(d1, { backfills, maxSteps: 1 });
    runs++;
  } while (r.pending);
  assert.equal(runs, 3);
  assert.equal((await store.find('food', { text: 'pho' })).length, 9);
  const q0 = d1.queries;
  const step = await backfills[0].step({ store }, undefined);
  assert.equal(d1.queries - q0, 1, 'a second run only reads');
  assert.equal(step.cursor, 'd204', 'and skips rows that have their folded words');
});

test('runs(): streaks of consecutive days in SQL; values: distinct values in one row', async () => {
  const d1 = new SqliteD1();
  const store = new Store(d1);
  const days = ['2025-12-30', '2025-12-31', '2026-01-01', '2026-01-01', '2026-01-03', '2026-02-01', '2026-02-02', '2026-02-03'];
  await store.putMany('media', days.map((date, i) => ({ type: 'watch', date, kind: i === 4 ? 'movie' : 'tv' })));
  assert.deepEqual(await store.runs('media', { type: 'watch' }), {
    longest: { first: '2026-02-01', last: '2026-02-03', days: 3 },
    last: { first: '2026-02-01', last: '2026-02-03', days: 3 },
  });
  const r = await store.runs('media', { type: 'watch', until: '2026-01-31', where: { kind: 'tv' } });
  assert.deepEqual(r, { longest: { first: '2025-12-30', last: '2026-01-01', days: 3 }, last: { first: '2025-12-30', last: '2026-01-01', days: 3 } });
  assert.equal(await store.runs('media', { type: 'nothing' }), null);

  const [g] = await store.group('media', { type: 'watch', values: ['kind', 'missing'] });
  assert.deepEqual([g.count, g.values.kind.sort(), g.values.missing], [8, ['movie', 'tv'], []]);
});

test('parentBackfill sets parent from an existing field, in steps', async () => {
  const d1 = new SqliteD1();
  const store = new Store(d1);
  await store.putMany('food', Array.from({ length: 450 }, (_, i) => ({ id: `v${i}`, type: 'visit', place_id: `p${i % 7}` })));
  await store.put('food', { id: 'orphan', type: 'visit' });
  const backfills = [parentBackfill('food-visit-parent', 'food', 'visit', 'place_id')];
  let r;
  let runs = 0;
  do {
    r = await runBackfills(d1, { backfills, maxSteps: 1 });
    runs++;
  } while (r.pending);
  assert.equal(runs, 3);
  assert.equal(await store.count('food', { type: 'visit', where: { parent: 'p3' } }), 64);
  assert.equal((await store.get('food', 'orphan')).parent, undefined);
});

test('hasAny, group over array elements with top N, food_stats rows', async () => {
  const d1 = new SqliteD1();
  const store = new Store(d1);
  await store.putMany('food', [
    { id: 'f1', type: 'food', keys: ['oat', 'oatmeal'] },
    { id: 'f2', type: 'food', keys: ['rice'] },
    { id: 'f3', type: 'food', keys: [] },
  ]);
  assert.deepEqual((await store.list('food', { type: 'food', where: { keys: { hasAny: ['oatmeal', 'rice', 'x'] } } })).map((r) => r.id).sort(), ['f1', 'f2']);
  assert.deepEqual(await store.list('food', { type: 'food', where: { keys: { hasAny: [] } } }), []);

  await store.putMany('fitness', [
    { type: 'meal', date: '2026-11-01', items: [{ food: 'a', calories: 100, protein_g: 30 }, { food: 'b', calories: 300, protein_g: 1 }] },
    { type: 'meal', date: '2026-11-02', items: [{ food: 'a', calories: 150, protein_g: 40 }, { food: 'c', calories: 50, protein_g: 2 }] },
    { type: 'meal', date: '2026-10-01', items: [{ food: 'c', calories: 9999 }] },
  ]);
  const q = { type: 'meal', since: '2026-11-01', each: 'items', by: 'food', sum: ['calories', 'protein_g'], top: 2 };
  const byCal = await store.group('fitness', { ...q, rank: 'calories' });
  assert.deepEqual(byCal.map((r) => [r.key, r.count, r.sum.calories]), [['b', 1, 300], ['a', 2, 250]]);
  const byProt = await store.group('fitness', { ...q, rank: 'protein_g' });
  assert.deepEqual(byProt.map((r) => r.key), ['a', 'c']);
  assert.deepEqual((await store.group('fitness', { ...q, top: 1 })).map((r) => r.key), ['a']);
  await assert.rejects(store.group('fitness', { ...q, rank: 'fat_g' }), /rank must be one of the sum fields/);

  await store.commit({ foodStats: [
    { food_id: 'f1', unit: 'cup', per_unit: { calories: 150 }, portions: [{ amount: 1, date: '2026-11-01', meal_id: 'm' }], typical: 1, min: 1, max: 1, times: 4, last_eaten: '2026-11-01' },
    { food_id: 'f2', unit: 'cup', times: 1, last_eaten: '2026-06-01' },
  ] });
  const rows = await store.foodStats(['f1', 'f2', 'nope']);
  assert.deepEqual([rows.size, rows.get('f1').per_unit.calories, rows.get('f1').portions.length, rows.get('f2').typical], [2, 150, 1, undefined]);
  assert.deepEqual((await store.listFoodStats({ since: '2026-10-01' })).map((r) => r.food_id), ['f1']);
  assert.deepEqual((await store.listFoodStats({ minTimes: 2 })).map((r) => r.food_id), ['f1']);
  await store.commit({ foodStats: [{ food_id: 'f1', times: 0 }] });
  assert.equal((await store.foodStats(['f1'])).size, 0);
});

test('stage(): writes from several calls land in one batch, reads go straight through', async () => {
  const d1 = new SqliteD1();
  const store = new Store(d1);
  await store.put('food', { id: 'p1', type: 'place', name: 'A' });
  const tx = store.stage();
  const staged = await tx.put('food', { id: 'v1', type: 'visit', place_id: 'p1' });
  assert.equal(staged.id, 'v1');
  assert.ok(staged.created_at);
  assert.equal(await store.get('food', 'v1'), null);
  assert.equal((await tx.get('food', 'p1')).name, 'A');
  await tx.commit({ put: { fitness: [{ id: 'm1', type: 'meal' }] } });
  await tx.removeMany('food', ['p1']);
  const before = d1.queries;
  const res = await tx.apply({ link: [{ from: ['fitness', 'm1'], rel: 'same_event', to: ['food', 'v1'] }], foodStats: [{ food_id: 'x', times: 1 }] });
  assert.equal(d1.queries - before, 1);
  assert.deepEqual([res.put.food[0].id, res.put.fitness[0].id, res.removed], ['v1', 'm1', 1]);
  assert.deepEqual((await store.related('fitness', 'm1', { rel: 'same_event' })).map((r) => r.id), ['v1']);
  assert.equal((await store.foodStats(['x'])).get('x').times, 1);
  assert.equal(await store.get('food', 'p1'), null);
});
