import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import { TOOLS } from '../../registry.js';
import { PEOPLE } from '../../core/people.js';
import { createGrant } from '../../core/grants.js';
import hub, { wholeDays } from './index.js';

const call = (ctx, name, args = {}) => runTool(TOOLS.get(name), args, ctx);
const linked = async (ctx, domain, id, rel = 'with') => (await ctx.store.related(domain, id, { dir: 'out', rel })).map((p) => p.name).sort();

test('module shape', () => {
  assert.equal(hub.name, 'hub');
  assert.deepEqual(hub.tools.map((t) => t.name), ['hub_timeline', 'hub_people', 'hub_lists', 'hub_goals', 'hub_changes']);
  assert.equal(TOOLS.get('hub_timeline').annotations.readOnlyHint, true);
  assert.equal(TOOLS.get('hub_people').annotations.readOnlyHint, false);
});

test('wholeDays: a page never splits a day, except a day larger than the page', () => {
  const rows = (days) => days.map((date, i) => ({ id: `r${i}`, date }));
  assert.deepEqual(wholeDays(rows(['2026-11-03', '2026-11-02']), 2), { rows: rows(['2026-11-03', '2026-11-02']) });
  const p = wholeDays(rows(['2026-11-03', '2026-11-02', '2026-11-02']), 2);
  assert.deepEqual([p.rows.length, p.next, p.partial], [1, '2026-11-02', undefined]);
  const big = wholeDays(rows(['2026-11-02', '2026-11-02', '2026-11-02']), 2);
  assert.deepEqual([big.rows.length, big.next, big.partial], [2, '2026-11-01', '2026-11-02']);
});

test('logging tools link the people named, matching case and accents, and say who is new', async () => {
  const ctx = testContext();
  const v = await call(ctx, 'food_log_visit', { place: 'Pho Hoa', dishes: 'pho', with: ['Sam', 'Zoë'] });
  assert.deepEqual(v.new_people, ['Sam', 'Zoë']);
  assert.deepEqual(v.visit.companions, ['Sam', 'Zoë']);
  assert.deepEqual(await linked(ctx, 'food', v.visit.id), ['Sam', 'Zoë']);

  const w = await call(ctx, 'media_log_watch', { title: 'Dune', kind: 'movie', with: 'sam and ZOE' });
  assert.equal(w.new_people, undefined, 'both already known');
  assert.deepEqual(await linked(ctx, 'media', w.logged.id), ['Sam', 'Zoë']);
  const old = await call(ctx, 'media_log_watch', { title: 'Arrival', kind: 'movie', with_whom: 'Riley' });
  assert.deepEqual(await linked(ctx, 'media', old.logged.id), ['Riley'], 'the older argument name still links');

  const c = await call(ctx, 'food_log_cooked', { recipe: 'Fried rice', with: ['zoe'] });
  assert.deepEqual(await linked(ctx, 'food', c.cooked?.id ?? c.cook?.id), ['Zoë']);

  const f = await call(ctx, 'fitness_log_workout', { kind: 'run', duration_min: 30, with: 'Jordan' });
  assert.match(f.message, /with Jordan/);
  assert.deepEqual(f.new_people, ['Jordan']);

  // An edit replaces who was there.
  await call(ctx, 'food_update', { id: v.visit.id, with: ['Jordan'] });
  assert.deepEqual(await linked(ctx, 'food', v.visit.id), ['Jordan']);

  // Recommenders: titles, places and books; sources that are not people are not linked.
  const t = await call(ctx, 'media_add_title', { title: 'Severance', kind: 'tv', recommended_by: 'Priya' });
  assert.deepEqual(await linked(ctx, 'media', t.title.id, 'recommended_by'), ['Priya']);
  const p = await call(ctx, 'food_add_place', { name: 'Tacos El Gordo', recommended_by: 'TikTok' });
  assert.deepEqual(await linked(ctx, 'food', (p.place ?? p).id, 'recommended_by'), []);
  const b = await call(ctx, 'books_add', { title: 'Piranesi', author: 'Susanna Clarke', recommended_by: 'priya' });
  assert.deepEqual(await linked(ctx, 'books', (b.book ?? b).id, 'recommended_by'), ['Priya']);

  const people = await ctx.store.list(PEOPLE, { type: 'person', all: true });
  assert.deepEqual(people.map((x) => x.name).sort(), ['Jordan', 'Priya', 'Riley', 'Sam', 'Zoë']);
});

test('kitchen plans link to their recipes; share links to the person they are for', async () => {
  const ctx = testContext();
  await call(ctx, 'food_save_recipe', { name: 'Chicken tikka', ingredients: ['1 lb chicken'] });
  const planned = await call(ctx, 'kitchen_plan_meals', { add: [{ date: 'tuesday', recipe: 'chicken tikka' }, { date: 'wednesday', recipe: 'leftovers' }] });
  const recipeOf = async (id) => (await ctx.store.related('kitchen', id, { dir: 'out', rel: 'of' })).map((r) => r.name);
  assert.deepEqual(await recipeOf(planned.planned[0].id), ['Chicken tikka']);
  assert.deepEqual(await recipeOf(planned.planned[1].id), []);

  const { grant: link } = await createGrant(ctx, { name: 'Sam', canEdit: true });
  assert.deepEqual(await linked(ctx, 'shares', link.id, 'shared_with'), ['Sam']);
  await createGrant(ctx, { name: 'sam' });
  assert.equal((await ctx.store.list(PEOPLE, { type: 'person', all: true })).length, 1);
});

async function week(ctx) {
  // Thu 2026-11-26 .. Tue 2026-12-01 ("today" in the test context).
  await call(ctx, 'food_log_visit', { place: 'Pho Hoa', date: '2026-11-26', dishes: ['pho', 'spring rolls'], rating: 8, with: ['Sam'] });
  await call(ctx, 'media_log_watch', { title: 'Severance', kind: 'tv', season: 1, episode: 1, date: '2026-11-28', with: 'Sam' });
  await call(ctx, 'media_log_watch', { title: 'Severance', kind: 'tv', season: 1, episode: 2, date: '2026-11-28', with: 'Sam' });
  await call(ctx, 'media_log_watch', { title: 'Severance', kind: 'tv', season: 1, episode: 3, date: '2026-11-28', with: 'Sam' });
  await call(ctx, 'fitness_log_workout', { kind: 'run', duration_min: 30, date: '2026-11-29', with: 'Jordan' });
  await call(ctx, 'fitness_log_meal', { items: [{ name: 'oatmeal', calories: 300, protein: 10 }], date: '2026-11-29', meal: 'breakfast' });
  await call(ctx, 'fitness_log_meal', { items: [{ name: 'burrito', calories: 900, protein: 40 }], date: '2026-11-29', meal: 'dinner' });
  await call(ctx, 'food_log_cooked', { recipe: 'Fried rice', date: '2026-11-30', rating: 7 });
  await call(ctx, 'fitness_log_weight', { weight: 170, unit: 'lb', date: '2026-12-01' });
}

test('hub_timeline: days newest first, a day in order, totals for the whole range, pages of whole days', async () => {
  const ctx = testContext();
  await week(ctx);
  const q = ctx.queries();
  const t = await call(ctx, 'hub_timeline');
  assert.ok(ctx.queries() - q <= 10, `${ctx.queries() - q} queries`);
  assert.deepEqual([t.since, t.until], ['2026-11-25', '2026-12-01']);
  assert.deepEqual(Object.keys(t.days), ['Tue 2026-12-01', 'Mon 2026-11-30', 'Sun 2026-11-29', 'Sat 2026-11-28', 'Thu 2026-11-26']);
  assert.match(t.days['Thu 2026-11-26'][0], /^Ate at Pho Hoa.* with Sam: pho, spring rolls$/);
  assert.equal(t.days['Sat 2026-11-28'].length, 1, 'three episodes of one show are one line');
  assert.match(t.days['Sat 2026-11-28'][0], /Severance S1E1 to S1E3 \(3 episodes\) with Sam/);
  assert.match(t.days['Sun 2026-11-29'][0], /^Food: 2 meals, 1200 kcal, 50 g protein$/, 'daily totals first');
  assert.match(t.days['Sun 2026-11-29'][1], /^Workout: run, 30 min with Jordan$/);
  assert.equal(t.totals['meals out'], 1);
  assert.equal(t.totals.watches, 3);
  assert.equal(t.totals['meals logged'], 2);
  assert.equal(t.more, undefined);

  // Three entries a page: the episodes of the 28th do not fit after the 1st, 30th and 29th, so they wait.
  const p1 = await call(ctx, 'hub_timeline', { limit: 3 });
  assert.deepEqual(Object.keys(p1.days).slice(0, 3), ['Tue 2026-12-01', 'Mon 2026-11-30', 'Sun 2026-11-29']);
  assert.match(p1.more, /until "2026-11-28"/);
  assert.equal(p1.totals.watches, 3, 'totals still cover the whole range');
  const p2 = await call(ctx, 'hub_timeline', { limit: 3, until: '2026-11-28', since: '2026-11-25' });
  assert.deepEqual(Object.keys(p2.days), ['Sat 2026-11-28']);
  assert.match(p2.more, /until "2026-11-26"/);

  const food = await call(ctx, 'hub_timeline', { domains: 'food' });
  assert.deepEqual(Object.keys(food.days), ['Mon 2026-11-30', 'Thu 2026-11-26']);
  await assert.rejects(call(ctx, 'hub_timeline', { domains: 'garden' }), /Unknown domain garden/);
  await assert.rejects(call(ctx, 'hub_timeline', { since: '2026-12-01', until: '2026-11-01' }), /after until/);
  assert.equal((await call(ctx, 'hub_timeline', { until: '2026-01-07' })).note, 'Nothing logged in this range.');
});

test('hub_timeline with a person: only what was done together, without repeating their name', async () => {
  const ctx = testContext();
  await week(ctx);
  const t = await call(ctx, 'hub_timeline', { with: 'sam', days: 30 });
  assert.equal(t.with, 'Sam');
  assert.deepEqual(Object.keys(t.days), ['Sat 2026-11-28', 'Thu 2026-11-26']);
  assert.doesNotMatch(JSON.stringify(t.days), /with Sam/);
  assert.deepEqual(t.totals, { 'meals out': 1, watches: 3 });
  await assert.rejects(call(ctx, 'hub_timeline', { with: 'Nobody' }), /No one called "Nobody"/);
});

test('hub_people: list, one person, edits and merging', async () => {
  const ctx = testContext();
  assert.match((await call(ctx, 'hub_people')).note, /No people yet/);
  await week(ctx);
  await call(ctx, 'media_add_title', { title: 'Arrival', kind: 'movie', recommended_by: 'Sam' });
  await call(ctx, 'food_log_visit', { place: 'Pho Hoa', date: '2026-11-20', dishes: 'pho', with: 'Sammy' });

  const list = await call(ctx, 'hub_people');
  assert.equal(list.count, 3);
  assert.deepEqual(list.people[0], { name: 'Jordan', with: 1, last: '2026-11-29' });
  assert.deepEqual(list.people[1], { name: 'Sam', with: 4, recommended: 1, last: '2026-11-28' });

  const sam = await call(ctx, 'hub_people', { name: 'SAM' });
  assert.equal(sam.person.name, 'Sam');
  assert.deepEqual(sam.together, { 'meals out': 1, watches: 3 });
  assert.deepEqual(sam.recommended_counts, { titles: 1 });
  assert.match(sam.latest_together[0], /^2026-11-28 Watched Severance/);
  assert.match(sam.recommended[0], /^movie: Arrival/);
  assert.equal((await call(ctx, 'hub_people', { name: 'sam', limit: 1 })).more.includes('latest 1 of 4'), true);

  const edited = await call(ctx, 'hub_people', { name: 'Sam', relation: 'friend', notes: 'vegetarian', aliases: ['Sammie'] });
  assert.deepEqual(edited.changed, ['relation', 'notes', 'aliases']);
  assert.deepEqual(edited.person, { id: edited.person.id, name: 'Sam', relation: 'friend', aliases: ['Sammie'], notes: 'vegetarian' });
  await assert.rejects(call(ctx, 'hub_people', { name: 'Jordan', aliases: 'sammie' }), /already Sam/);
  await assert.rejects(call(ctx, 'hub_people', { name: 'Jordan', rename: 'sam' }), /Sam already exists: use merge_into/);
  await assert.rejects(call(ctx, 'hub_people', { relation: 'friend' }), /Pass name/);

  // Someone not logged with yet, added with what's known about them; never a second Sam.
  const robin = await call(ctx, 'hub_people', { name: 'Robin', add: true, relation: 'friend', notes: "Alex Rivera's wife" });
  assert.equal(robin.added, true);
  assert.deepEqual([robin.person.name, robin.person.relation, robin.person.notes], ['Robin', 'friend', "Alex Rivera's wife"]);
  assert.equal((await call(ctx, 'hub_people', { name: 'robin' })).person.notes, "Alex Rivera's wife");
  assert.deepEqual((await call(ctx, 'hub_people', { name: 'Taylor Lopez', add: true })).person.name, 'Taylor Lopez');
  await assert.rejects(call(ctx, 'hub_people', { name: 'sam', add: true }), /already Sam: leave out add/);
  await assert.rejects(call(ctx, 'hub_people', { name: 'Robin', add: true, rename: 'C' }), /add makes a new person/);
  for (const n of ['Robin', 'Taylor Lopez']) await call(ctx, 'hub_people', { name: n, merge_into: 'Jordan' }); // tidy up for the counts below

  const renamed = await call(ctx, 'hub_people', { name: 'Sam', rename: 'Sam Lee' });
  assert.deepEqual(renamed.person.aliases, ['Sammie', 'Sam']);
  assert.equal((await call(ctx, 'hub_people', { name: 'sammie' })).person.name, 'Sam Lee');

  // "Sammy" was Sam all along: everything moves over and Sammy is gone.
  const merged = await call(ctx, 'hub_people', { name: 'Sammy', merge_into: 'Sam Lee' });
  assert.deepEqual(merged.into.aliases, ['Sammie', 'Sam', 'Sammy']);
  assert.equal(merged.into.notes, 'vegetarian');
  const after = await call(ctx, 'hub_people');
  assert.equal(after.count, 2);
  assert.equal(after.people.find((p) => p.name === 'Sam Lee').with, 5);
  assert.equal((await call(ctx, 'hub_people', { name: 'sammy' })).person.name, 'Sam Lee');
  await assert.rejects(call(ctx, 'hub_people', { name: 'Jordan', merge_into: 'jordan' }), /No other person/);
});

test('hub_lists reminders: days before an occasion, due once each, again after a new date', async () => {
  const ctx = testContext(); // 2026-12-01 in Los Angeles
  const w = await call(ctx, 'hub_lists', { name: "Sam's wedding", date: '2026-12-20', place: 'Long Beach', remind: [14, 1] });
  assert.deepEqual([w.occasion.kind, w.occasion.remind], ['occasion', '2 weeks before, 1 day before']);
  // "Remind me to renew my passport on Dec 3": an occasion reminding on the day.
  const pass = await call(ctx, 'hub_lists', { name: 'Renew passport', date: '2026-12-03', remind: '0' });
  assert.equal(pass.occasion.kind, 'occasion');
  await assert.rejects(call(ctx, 'hub_lists', { name: 'Comfort movies', kind: 'list', remind: [1] }), /remind is for trips and occasions/);
  await assert.rejects(call(ctx, 'hub_lists', { name: 'x', kind: 'occasion', remind: [400] }), /0 to 365/);
  await assert.rejects(call(ctx, 'hub_lists', { name: 'Someday party', kind: 'occasion', remind: [1] }), /no date to remind about/);

  assert.deepEqual((await call(ctx, 'hub_lists', { due: true })).due, undefined);
  assert.match((await call(ctx, 'hub_lists', { due: true })).next, /2026-12-03.*Renew passport/);

  // The day comes: due once, then not again.
  ctx.setNow('2026-12-03T17:00:00Z');
  const d1 = await call(ctx, 'hub_lists', { due: true });
  assert.equal(d1.due.length, 1);
  assert.match(d1.due[0], /^Renew passport today/);
  assert.deepEqual((await call(ctx, 'hub_lists', { due: true })).due, undefined);

  // A missed day still sends it once, with how far off it is now.
  ctx.setNow('2026-12-08T17:00:00Z');
  const d2 = await call(ctx, 'hub_lists', { due: true });
  assert.deepEqual(d2.due.length, 1);
  assert.match(d2.due[0], /^Sam's wedding in 12 days \(.*2026-12-20, Long Beach\)/);
  ctx.setNow('2026-12-19T17:00:00Z');
  assert.match((await call(ctx, 'hub_lists', { due: true })).due[0], /wedding tomorrow/);
  assert.deepEqual((await call(ctx, 'hub_lists', { due: true })).due, undefined);

  // A new date reminds again; [] stops reminding; the overview says what reminds.
  await call(ctx, 'hub_lists', { name: "Sam's wedding", date: '2027-01-10' });
  assert.match(JSON.stringify(await call(ctx, 'hub_lists', {})), /remind 2 weeks before, 1 day before/);
  ctx.setNow('2026-12-28T17:00:00Z');
  assert.match((await call(ctx, 'hub_lists', { due: true })).due[0], /wedding in 13 days/);
  await call(ctx, 'hub_lists', { name: "Sam's wedding", remind: [] });
  ctx.setNow('2027-01-09T17:00:00Z');
  assert.deepEqual((await call(ctx, 'hub_lists', { due: true })).due, undefined);
  await assert.rejects(call(ctx, 'hub_lists', { due: true, name: 'x' }), /call of its own/);
});
