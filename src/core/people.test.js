import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../testing/sqlite-d1.js';
import { runBackfills } from './backfill.js';
import {
  personKey, parseName, isPersonName, splitNames, matchPerson, resolvePeople, findPerson, withPeople, recommendedBy,
  putWithPeople, recordsWith, peopleBackfill, newPeople, PEOPLE,
} from './people.js';

test('names: case, accents, punctuation and "the"/"my" do not matter', () => {
  assert.equal(personKey('Zoë'), personKey('ZOE'));
  assert.equal(personKey('José-Luis'), 'jose luis');
  assert.equal(personKey('my mom'), personKey('Mom'));
  assert.equal(personKey('The Kids'), 'kids');
  for (const n of ['Sam', 'Mom', 'the kids', 'Zoë']) assert.ok(isPersonName(n), n);
  for (const n of ['TikTok', 'Eater list', 'NYT review', 'book club', '', '42', 'x'.repeat(41)]) assert.ok(!isPersonName(n), n);
  assert.deepEqual(splitNames('Alex and Sam'), ['Alex', 'Sam']);
  assert.deepEqual(splitNames(['Alex, sam', 'SAM', 'Jo & Kim']), ['Alex', 'sam', 'Jo', 'Kim']);
  assert.deepEqual(splitNames('recommended by Priya'), ['Priya']);
  assert.deepEqual(splitNames(undefined), []);
  assert.deepEqual(splitNames(''), []);
});

test('matching: id, name, alias, a unique first name; several first names are a question', () => {
  const people = [
    { id: 'pe_sam-lee', name: 'Sam Lee', aliases: [] },
    { id: 'pe_alex-kim', name: 'Alex Kim', aliases: ['AK'] },
    { id: 'pe_alex-ray', name: 'Alex Ray', aliases: [] },
    { id: 'pe_zoe', name: 'Zoë', aliases: [] },
  ];
  assert.equal(matchPerson(people, 'pe_zoe').person.name, 'Zoë');
  assert.equal(matchPerson(people, 'zoe').person.id, 'pe_zoe');
  assert.equal(matchPerson(people, 'sam').person.id, 'pe_sam-lee');
  assert.equal(matchPerson(people, 'ak').person.id, 'pe_alex-kim');
  assert.equal(matchPerson(people, 'alex ray').person.id, 'pe_alex-ray');
  assert.deepEqual(matchPerson(people, 'Alex').candidates.map((p) => p.id), ['pe_alex-kim', 'pe_alex-ray']);
  assert.deepEqual(matchPerson(people, 'Sam Smith'), {});
  assert.deepEqual(matchPerson(people, '  '), {});
});

test('roles: "my sister" is Sister (family); "my friend Sam" is Sam (friend), found again as "my friend"', async () => {
  assert.deepEqual(parseName('my sister'), { name: 'Sister', relation: 'family', role: 'sister' });
  assert.deepEqual(parseName('our roommate'), { name: 'Roommate', relation: 'household', role: 'roommate' });
  assert.deepEqual(parseName('my friend Sam'), { name: 'Sam', relation: 'friend', role: 'friend' });
  assert.deepEqual(parseName('My best friend Jo'), { name: 'Jo', relation: 'friend', role: 'best friend' });
  assert.deepEqual(parseName('my sister-in-law Ana'), { name: 'Ana', relation: 'family', role: 'sister in law' });
  assert.deepEqual(parseName('my coworker'), { name: 'Coworker', relation: 'coworker', role: 'coworker' });
  assert.deepEqual(parseName('Sam'), { name: 'Sam' });
  assert.deepEqual(parseName('Samantha'), { name: 'Samantha' }, 'a role is a whole word');
  assert.deepEqual(parseName('the kids'), { name: 'The kids', relation: 'family', role: 'kids' });
  assert.deepEqual(parseName('The Smiths'), { name: 'The Smiths' }, 'only "my"/"our" are dropped from names');

  const ctx = testContext();
  const { store } = ctx;
  const r = await resolvePeople(store, ['my sister', 'my friend Sam']);
  assert.deepEqual(r.created, ['Sister', 'Sam']);
  assert.deepEqual(r.put.map(({ id, name, relation, aliases }) => ({ id, name, relation, aliases })), [
    { id: 'pe_sister', name: 'Sister', relation: 'family', aliases: [] },
    { id: 'pe_sam', name: 'Sam', relation: 'friend', aliases: ['friend'] },
  ]);
  await store.putMany(PEOPLE, r.put);
  const again = await resolvePeople(store, ['Sister', 'my sister', 'my friend', 'my friend Sam', 'sam']);
  assert.deepEqual(again.created, []);
  assert.deepEqual(again.people.map((p) => p.id), ['pe_sister', 'pe_sam']);
  await store.put(PEOPLE, { id: 'pe_sam-lee', type: 'person', name: 'Sam Lee', aliases: [] });
  assert.equal(matchPerson(await store.list(PEOPLE, { type: 'person', all: true }), 'my coworker Sam Lee').person.id, 'pe_sam-lee');
});

test('resolvePeople: matches, creates new people once, skips non-people, asks on ambiguity', async () => {
  const ctx = testContext();
  const { store } = ctx;
  await store.putMany(PEOPLE, [
    { id: 'pe_zoe', type: 'person', name: 'Zoë', aliases: [] },
    { id: 'pe_alex-kim', type: 'person', name: 'Alex Kim', aliases: [] },
    { id: 'pe_alex-ray', type: 'person', name: 'Alex Ray', aliases: [] },
  ]);
  const q = ctx.queries();
  const r = await resolvePeople(store, ['ZOE', 'Riley', 'riley', 'TikTok']);
  assert.equal(ctx.queries() - q, 1);
  assert.deepEqual(r.people.map((p) => p.id), ['pe_zoe', 'pe_riley']);
  assert.deepEqual(r.created, ['Riley']);
  assert.equal(r.put.length, 1);
  assert.deepEqual(await resolvePeople(store, []), { people: [], put: [], created: [] });
  assert.equal(ctx.queries() - q, 1, 'no names, no query');
  assert.deepEqual((await resolvePeople(store, ['Riley'], { create: false })).people, []);
  await assert.rejects(resolvePeople(store, ['Alex']), /"Alex" could be Alex (Kim|Ray) or Alex (Kim|Ray)/);
  assert.equal((await resolvePeople(store, ['Alex'], { strict: false })).created[0], 'Alex');
  await assert.rejects(findPerson(store, 'alex'), /pass the full name/);
  assert.equal(await findPerson(store, 'nobody'), null);
  assert.equal(await findPerson(store, ''), null);
  assert.equal((await findPerson(store, 'zoe')).id, 'pe_zoe');
});

test('writing with people: one query; edits replace links; recommenders replace; recordsWith reads back', async () => {
  const ctx = testContext();
  const { store } = ctx;
  const from = ['food', 'v1'];
  const w = await withPeople(store, from, ['Sam', 'zoë']);
  const q = ctx.queries();
  const [visit] = await putWithPeople(store, 'food', [{ id: 'v1', type: 'visit', date: '2026-11-30', companions: w.names }], w);
  assert.equal(ctx.queries() - q, 1);
  assert.deepEqual(visit.companions, ['Sam', 'zoë']);
  assert.deepEqual(newPeople(w), ['Sam', 'zoë']);
  assert.equal(newPeople({ created: [] }), undefined);

  // An edit: Zoë was not there, Jordan was.
  const edit = await withPeople(store, from, ['ZOE', 'Jordan'], { replace: true });
  assert.deepEqual(edit.created, ['Jordan']);
  await putWithPeople(store, 'food', [{ ...visit, companions: edit.names }], edit);
  assert.deepEqual((await store.related('food', 'v1', { dir: 'out' })).map((p) => p.name).sort(), ['Jordan', 'zoë']);
  assert.equal((await store.list(PEOPLE, { type: 'person', all: true })).length, 3, 'no duplicate Zoë');

  // Recommenders: a person links; a source only clears the old link; undefined changes nothing.
  const place = ['food', 'p1'];
  let rec = await recommendedBy(store, place, 'sam');
  await putWithPeople(store, 'food', [{ id: 'p1', type: 'place', name: 'Pho Hoa' }], rec);
  assert.deepEqual((await recordsWith(store, 'Sam', { rel: 'recommended_by' })).map((r) => r.id), ['p1']);
  rec = await recommendedBy(store, place, 'Eater list');
  await putWithPeople(store, 'food', [{ id: 'p1', type: 'place', name: 'Pho Hoa' }], rec);
  assert.deepEqual(await recordsWith(store, 'Sam', { rel: 'recommended_by' }), []);
  assert.deepEqual(await recommendedBy(store, place, undefined), { names: [], created: [], link: [], unlink: [] });

  assert.deepEqual((await recordsWith(store, 'jordan', { domain: 'food', type: 'visit', fields: ['date'] })).map((r) => [r.id, r.date]), [['v1', '2026-11-30']]);
  assert.equal(await recordsWith(store, 'Nobody'), null, 'unknown names fall back to text search');
});

test('peopleBackfill: old name fields become people and links, in steps, safe to run twice', async () => {
  const ctx = testContext();
  const { store } = ctx;
  const visits = Array.from({ length: 450 }, (_, i) => ({
    id: `v${String(i).padStart(3, '0')}`,
    type: 'visit',
    date: '2026-11-01',
    companions: i % 3 === 0 ? ['Sam', i % 2 ? 'zoe' : 'Zoë'] : i % 3 === 1 ? ['my mom'] : [],
  }));
  await store.putMany('food', visits);
  await store.putMany('food', [{ id: 'p1', type: 'place', name: 'X', recommended_by: 'TikTok' }, { id: 'p2', type: 'place', name: 'Y', recommended_by: 'Mom' }]);
  const backfills = [
    peopleBackfill('test-visits', 'food', 'visit', [{ field: 'companions', rel: 'with' }]),
    peopleBackfill('test-places', 'food', 'place', [{ field: 'recommended_by', rel: 'recommended_by' }]),
  ];
  let r = await runBackfills(store.db, { backfills, maxSteps: 2 });
  assert.equal(r.pending, true, '450 visits take three steps');
  while (r.pending) r = await runBackfills(store.db, { backfills, maxSteps: 2 });
  assert.deepEqual(r.errors, []);

  const people = await store.list(PEOPLE, { type: 'person', all: true });
  assert.deepEqual(people.map((p) => p.name).sort(), ['Mom', 'Sam', 'Zoë']);
  const counts = await store.linkCounts(PEOPLE, { by: ['id', 'rel'] });
  const count = (name, rel) => counts.find((c) => c.id === people.find((p) => p.name === name).id && c.rel === rel)?.count;
  assert.equal(count('Sam', 'with'), 150);
  assert.equal(count('Zoë', 'with'), 150);
  assert.equal(count('Mom', 'with'), 150);
  assert.equal(count('Mom', 'recommended_by'), 1);

  // Again, from scratch: nothing new.
  await store.db.prepare("DELETE FROM hub_settings WHERE key LIKE 'backfill:test-%'").run();
  do r = await runBackfills(store.db, { backfills, maxSteps: 10 }); while (r.pending);
  assert.equal((await store.list(PEOPLE, { type: 'person', all: true })).length, 3);
  assert.equal((await store.linkCounts(PEOPLE, {})).reduce((n, c) => n + c.count, 0), 451);
});
