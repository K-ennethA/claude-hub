// Store's links: writing records and links together, cascades, and the link reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from '../testing/sqlite-d1.js';
import { Store } from './store.js';
import { RELS } from './links.js';

const plan = (d1, sql, ...args) => d1.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).join(' | ');

function setup() {
  const d1 = new SqliteD1();
  const store = new Store(d1, { now: () => new Date('2026-12-05T20:00:00Z') });
  return { d1, store };
}

const sam = { id: 'pe_sam', type: 'person', name: 'Sam' };
const alex = { id: 'pe_alex', type: 'person', name: 'Alex' };

test('commit: records of several domains and their links in one query; links need both ends', async () => {
  const { d1, store } = setup();
  const before = d1.queries;
  const out = await store.commit({
    put: { people: [sam, alex], food: [{ id: 'v1', type: 'visit', date: '2026-12-01', place_name: 'Pho Hoa' }] },
    link: [
      { from: ['food', 'v1'], rel: 'with', to: ['people', 'pe_sam'] },
      { from: ['food', 'v1'], rel: 'with', to: ['people', 'pe_alex'], data: { note: 'late' } },
    ],
  });
  assert.equal(d1.queries - before, 1);
  assert.deepEqual([out.put.people.length, out.put.food[0].place_name, out.linked], [2, 'Pho Hoa', 2]);

  // A link to a record that does not exist fails, and nothing in that batch is written.
  await assert.rejects(store.commit({ put: { food: [{ id: 'v2', type: 'visit' }] }, link: [{ from: ['food', 'v2'], rel: 'with', to: ['people', 'nobody'] }] }), /FOREIGN KEY/);
  assert.equal(await store.get('food', 'v2'), null);
  await assert.rejects(store.link([{ from: ['food', 'v1'], rel: 'likes', to: ['people', 'pe_sam'] }]), /unknown relation/);
  assert.ok(RELS.with && RELS.recommended_by && RELS.of);

  // Linking again is an update, not a duplicate.
  await store.link([{ from: ['food', 'v1'], rel: 'with', to: ['people', 'pe_sam'] }]);
  assert.equal((await store.related('food', 'v1')).length, 2);
});

test('deleting either end deletes the link; unlink by relation; move copies links', async () => {
  const { store } = setup();
  await store.commit({
    put: { people: [sam, alex], media: [{ id: 't1', type: 'title', name: 'Dune' }, { id: 'w1', type: 'watch', date: '2026-11-01' }, { id: 'w2', type: 'watch', date: '2026-11-02' }] },
    link: [
      { from: ['media', 'w1'], rel: 'with', to: ['people', 'pe_sam'] },
      { from: ['media', 'w2'], rel: 'with', to: ['people', 'pe_sam'] },
      { from: ['media', 'w2'], rel: 'with', to: ['people', 'pe_alex'] },
      { from: ['media', 't1'], rel: 'recommended_by', to: ['people', 'pe_sam'] },
    ],
  });
  await store.remove('media', 'w1');
  assert.deepEqual((await store.related('people', 'pe_sam', { dir: 'in' })).map((r) => r.id).sort(), ['t1', 'w2']);

  assert.equal(await store.unlink({ from: ['media', 't1'], rel: 'with' }), 0, 'only that relation');
  assert.equal(await store.unlink({ from: ['media', 't1'], rel: 'recommended_by' }), 1);

  // Merging Alex into Sam: Alex's links move over (the one Sam already has is kept once).
  await store.commit({ move: [{ from: ['people', 'pe_alex'], to: ['people', 'pe_sam'] }], remove: { people: ['pe_alex'] } });
  assert.deepEqual((await store.related('people', 'pe_sam', { dir: 'in' })).map((r) => r.id), ['w2']);
  assert.equal((await store.related('media', 'w2')).length, 1);

  await store.removeMany('people', ['pe_sam']);
  assert.deepEqual(await store.related('media', 'w2'), []);
});

test('related: direction, relation, domain, type, dates, fields and limit, newest first', async () => {
  const { d1, store } = setup();
  const watches = Array.from({ length: 5 }, (_, i) => ({ id: `w${i}`, type: 'watch', date: `2026-11-0${i + 1}`, title_name: `Show ${i}`, rating: i }));
  await store.commit({
    put: { people: [sam], media: [{ id: 't1', type: 'title', name: 'Dune' }, ...watches], food: [{ id: 'v1', type: 'visit', date: '2026-11-03' }], kitchen: [{ id: 'p1', type: 'plan', date: '2026-11-10' }] },
    link: [
      ...watches.map((w) => ({ from: ['media', w.id], rel: 'with', to: ['people', 'pe_sam'] })),
      { from: ['food', 'v1'], rel: 'with', to: ['people', 'pe_sam'] },
      { from: ['media', 't1'], rel: 'recommended_by', to: ['people', 'pe_sam'] },
      { from: ['kitchen', 'p1'], rel: 'for', to: ['people', 'pe_sam'], position: 2 },
    ],
  });
  const ids = (rs) => rs.map((r) => r.id).join(',');
  const all = await store.related('people', 'pe_sam');
  assert.equal(all.length, 8);
  // Undated records (the title) count as of when they were created: today.
  assert.equal(ids(all.slice(0, 3)), 't1,p1,w4', 'newest first');
  assert.deepEqual([all[1].domain, all[1].rel, all[1].dir, all[1].position], ['kitchen', 'for', 'in', 2]);
  assert.equal(ids(await store.related('people', 'pe_sam', { rel: 'with', domains: 'media', limit: 2 })), 'w4,w3');
  assert.equal(ids(await store.related('people', 'pe_sam', { rel: 'with', since: '2026-11-02', until: '2026-11-03' })).split(',').sort().join(), 'v1,w1,w2');
  assert.equal(ids(await store.related('people', 'pe_sam', { type: 'title' })), 't1');
  const slim = await store.related('people', 'pe_sam', { domains: 'media', type: 'watch', fields: ['title_name'], limit: 1 });
  assert.deepEqual([slim[0].title_name, slim[0].rating], ['Show 4', undefined]);
  assert.deepEqual((await store.related('media', 'w0', { dir: 'out' })).map((r) => [r.name, r.dir]), [['Sam', 'out']]);
  assert.deepEqual(await store.related('media', 'w0', { dir: 'in' }), []);

  // "Everything linked to this person" reads the index on the target end.
  const q = plan(d1, 'SELECT * FROM links l JOIN records r ON r.domain = l.from_domain AND r.id = l.from_id WHERE l.to_domain = ? AND l.to_id IN (?) AND l.rel IN (?)', 'people', 'pe_sam', 'with');
  assert.match(q, /idx_links_to/, q);
  assert.doesNotMatch(q, /SCAN r\b/, q);
});

test('relatedMany: the people of many records in one query, across domains', async () => {
  const { d1, store } = setup();
  const visits = Array.from({ length: 95 }, (_, i) => ({ id: `v${i}`, type: 'visit', date: '2026-11-01' }));
  await store.commit({
    put: { people: [sam, alex], food: visits, media: [{ id: 'w1', type: 'watch' }] },
    link: [
      ...visits.map((v, i) => ({ from: ['food', v.id], rel: 'with', to: ['people', i % 2 ? 'pe_sam' : 'pe_alex'] })),
      { from: ['media', 'w1'], rel: 'with', to: ['people', 'pe_sam'] },
      { from: ['media', 'w1'], rel: 'with', to: ['people', 'pe_alex'] },
    ],
  });
  const before = d1.queries;
  const m = await store.relatedMany([...visits.map((v) => ['food', v.id]), ['media', 'w1'], ['media', 'nothing']], { rel: 'with', dir: 'out', fields: ['name'] });
  assert.equal(d1.queries - before, 1, 'over 40 records are batched');
  assert.equal(m.size, 96);
  assert.deepEqual(m.get('food:v3').map((p) => p.name), ['Sam']);
  assert.deepEqual(m.get('media:w1').map((p) => p.name).sort(), ['Alex', 'Sam']);
  assert.equal(m.get('media:nothing'), undefined);
  assert.equal((await store.relatedMany([])).size, 0);
});

test('linkCounts: how often each record is linked to, and when last, in SQL', async () => {
  const { store } = setup();
  await store.commit({
    put: {
      people: [sam, alex],
      food: [{ id: 'v1', type: 'visit', date: '2026-10-01' }, { id: 'v2', type: 'visit', date: '2026-11-20' }, { id: 'p1', type: 'place', name: 'X' }],
      media: [{ id: 'w1', type: 'watch', date: '2026-11-25' }],
    },
    link: [
      { from: ['food', 'v1'], rel: 'with', to: ['people', 'pe_sam'] },
      { from: ['food', 'v2'], rel: 'with', to: ['people', 'pe_sam'] },
      { from: ['media', 'w1'], rel: 'with', to: ['people', 'pe_sam'] },
      { from: ['food', 'v2'], rel: 'with', to: ['people', 'pe_alex'] },
      { from: ['food', 'p1'], rel: 'recommended_by', to: ['people', 'pe_alex'] },
    ],
  });
  const byId = await store.linkCounts('people', { rel: 'with' });
  assert.deepEqual(byId.map((c) => [c.id, c.count, c.last]).sort(), [['pe_alex', 1, '2026-11-20'], ['pe_sam', 3, '2026-11-25']]);
  const kinds = await store.linkCounts('people', { ids: ['pe_sam'], by: ['domain', 'type'], since: '2026-11-01' });
  assert.deepEqual(kinds.map((c) => [c.domain, c.type, c.count]).sort(), [['food', 'visit', 1], ['media', 'watch', 1]]);
  const rels = await store.linkCounts('people', { ids: ['pe_alex'], by: ['rel'] });
  assert.deepEqual(rels.map((c) => [c.rel, c.count]).sort(), [['recommended_by', 1], ['with', 1]]);
  const many = await store.linkCounts('people', { ids: [...Array.from({ length: 100 }, (_, i) => `x${i}`), 'pe_sam'] });
  assert.deepEqual(many.map((c) => [c.id, c.count]), [['pe_sam', 3]]);
  assert.deepEqual(await store.linkCounts('people', { ids: [] }), []);
  await assert.rejects(store.linkCounts('people', { by: ['name'] }), /bad linkCounts by/);
});

test('timeline: chosen kinds of every domain in a date range, newest first, on an index', async () => {
  const { d1, store } = setup();
  await store.putMany('food', [{ id: 'v1', type: 'visit', date: '2026-11-02' }, { id: 'p1', type: 'place', name: 'X' }]);
  await store.putMany('media', [{ id: 'w1', type: 'watch', date: '2026-11-03', title_name: 'Dune' }, { id: 'w0', type: 'watch', date: '2026-10-01' }]);
  await store.putMany('fitness', [{ id: 'm1', type: 'meal', date: '2026-11-03' }, { id: 'm2', type: 'meal', date: '2026-11-04' }]);
  const kinds = [['food', 'visit'], ['media', 'watch']];
  const rows = await store.timeline({ kinds, since: '2026-11-01', until: '2026-11-30', fields: ['title_name'] });
  assert.deepEqual(rows.map((r) => [r.domain, r.id, r.title_name]), [['media', 'w1', 'Dune'], ['food', 'v1', undefined]]);
  assert.equal((await store.timeline({ kinds, limit: 1 }))[0].id, 'w1');
  const totals = await store.timelineTotals({ kinds: [...kinds, ['fitness', 'meal']], since: '2026-11-01', until: '2026-11-03' });
  assert.deepEqual(totals.map((t) => [t.domain, t.type, t.count]).sort(), [['fitness', 'meal', 1], ['food', 'visit', 1], ['media', 'watch', 1]]);
  await assert.rejects(store.timeline({ kinds: [] }), /needs kinds/);

  const q = plan(d1, "SELECT domain, id FROM records WHERE COALESCE(date, created_at) >= ? AND COALESCE(date, created_at) < ? AND (domain, type) IN (VALUES (?, ?), (?, ?)) ORDER BY COALESCE(date, created_at) DESC, created_at DESC, rowid DESC LIMIT 10", '2026-11-01', '2026-12-01', 'food', 'visit', 'media', 'watch');
  assert.match(q, /idx_records_(timeline|when)/, q);
});

test('lists: items in the links\' order, keep leaves a link as it is, and timeline leaves out what is linked', async () => {
  const { store } = setup();
  await store.putMany('lists', [{ id: 'li_a', type: 'list', name: 'A' }, { id: 'tr_t', type: 'trip', name: 'T', date: '2026-11-01', end_date: '2026-11-03' }]);
  await store.putMany('media', ['t1', 't2', 't3'].map((id) => ({ id, type: 'title', name: id })));
  await store.putMany('food', [{ id: 'v1', type: 'visit', date: '2026-11-02' }, { id: 'v2', type: 'visit', date: '2026-11-03' }, { id: 'v3', type: 'visit', date: '2026-11-09' }]);
  const to = ['lists', 'li_a'];
  // Added in order t3, t1; t2 gets a position, so it comes first.
  await store.link([{ from: ['media', 't3'], rel: 'in_list', to, data: { note: 'first added' } }]);
  await store.link([{ from: ['media', 't1'], rel: 'in_list', to }]);
  await store.link([{ from: ['media', 't2'], rel: 'in_list', to, position: 1 }]);
  const order = async () => (await store.related('lists', 'li_a', { dir: 'in', rel: 'in_list', order: 'position' })).map((r) => r.id);
  assert.deepEqual(await order(), ['t2', 't3', 't1']);
  // keep: an existing link keeps its note and place; a new one is added
  await store.link([{ from: ['media', 't3'], rel: 'in_list', to, keep: true }]);
  const [t3] = (await store.related('lists', 'li_a', { dir: 'in', rel: 'in_list', order: 'position' })).filter((r) => r.id === 't3');
  assert.deepEqual(t3.link, { note: 'first added' });
  // Without keep, writing it again replaces position and data.
  await store.link([{ from: ['media', 't3'], rel: 'in_list', to, position: 0 }]);
  assert.deepEqual(await order(), ['t3', 't2', 't1']);

  await store.link([{ from: ['food', 'v1'], rel: 'part_of', to: ['lists', 'tr_t'] }]);
  const unlinked = { rel: 'part_of', to: ['lists', 'tr_t'] };
  const range = { kinds: [['food', 'visit']], since: '2026-11-01', until: '2026-11-03' };
  assert.deepEqual((await store.timeline({ ...range, unlinked })).map((r) => r.id), ['v2']);
  assert.deepEqual((await store.timelineTotals({ ...range, unlinked })).map((t) => t.count), [1]);
  assert.deepEqual((await store.timeline({ ...range, unlinked: { rel: 'part_of' } })).map((r) => r.id), ['v2'], 'linked to anything that way');
  assert.equal((await store.timeline(range)).length, 2);
});
