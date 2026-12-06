// hub_timeline {recap}: the period it means, and one answer across every domain's recap hook.
// The budget of a month and a year against three years of history is in src/core/budget.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool, ToolError } from '../../core/tools.js';
import { TOOLS, DOMAINS } from '../../registry.js';
import { recapPeriod } from './recap.js';

const call = (ctx, name, args = {}) => runTool(TOOLS.get(name), args, ctx);
const period = (recap, more = {}, now) => recapPeriod({ recap, ...more }, testContext(now ? { now: new Date(now) } : {}));

test('recap periods: years and months in the owner\'s time zone, the one before for comparison', () => {
  // The test clock is 2026-12-01 10:00 in Los Angeles.
  const y = period('2026');
  assert.deepEqual([y.since, y.until, y.days, y.partial, y.label], ['2026-01-01', '2026-12-01', 335, true, '2026 so far']);
  assert.deepEqual(y.prev, { since: '2025-01-01', until: '2025-12-01', label: '2025' }, 'a year still going: the same days of the year before');
  assert.deepEqual([period('last year').since, period('last year').until, period('last year').prev.until], ['2025-01-01', '2025-12-31', '2024-12-31']);

  const m = period('2026-11');
  assert.deepEqual([m.since, m.until, m.partial, m.label], ['2026-11-01', '2026-11-30', false, 'November 2026']);
  assert.deepEqual(m.prev, { since: '2026-10-01', until: '2026-10-31', label: 'October' }, 'a whole month: the whole month before');
  assert.deepEqual(period('last month').since, '2026-11-01');
  const now = period('this month');
  assert.deepEqual([now.since, now.until, now.days, now.prev.until, now.label], ['2026-12-01', '2026-12-01', 1, '2026-11-01', 'December 2026 so far']);
  assert.deepEqual(period('Jan').prev, { since: '2025-12-01', until: '2025-12-31', label: 'December 2025' });
  assert.equal(period('march 2025').since, '2025-03-01');

  const r = period('range', { since: '2026-03-01', until: '2026-03-10' });
  assert.deepEqual([r.days, r.prev.since, r.prev.until, r.unit], [10, '2026-02-19', '2026-02-28', 'range']);
  assert.equal(period('range', { days: 90 }).since, '2026-09-03');

  // 05:00 UTC on Dec 1 is still Nov 30 in Los Angeles: "this month" is November.
  assert.equal(period('this month', {}, '2026-12-01T05:00:00Z').since, '2026-11-01');

  for (const [bad, more] of [['2027'], ['2026-13'], ['someday'], ['2026', { since: '2026-01-01' }], ['range', { since: '2024-01-01' }]]) {
    assert.throws(() => period(bad, more), ToolError, `${bad} ${JSON.stringify(more || {})}`);
  }
});

test('a recap: one headline per area that has anything, people, trips and goals, in two batches of reads', async () => {
  const ctx = testContext();
  // November: a bit of everything; October: less, to compare with.
  for (const date of ['2026-11-03', '2026-11-04', '2026-11-10']) {
    await call(ctx, 'fitness_log_meal', { date, meal: 'dinner', items: [{ name: 'burrito bowl', calories: 700, protein_g: 40 }] });
  }
  await call(ctx, 'fitness_set_goals', { calories: 2200, workouts_per_week: 3 });
  await call(ctx, 'fitness_log_workout', { date: '2026-11-03', kind: 'run', distance: 5, distance_unit: 'km', duration_min: 30, with: 'Sam' });
  await call(ctx, 'fitness_log_workout', { date: '2026-11-05', kind: 'strength', duration_min: 60, exercises: [{ name: 'squat', sets: 3, reps: 5, weight: 100, unit: 'kg' }] });
  await call(ctx, 'fitness_log_workout', { date: '2026-11-12', kind: 'strength', duration_min: 60, exercises: [{ name: 'squat', sets: 3, reps: 5, weight: 110, unit: 'kg' }] });
  await call(ctx, 'fitness_log_workout', { date: '2026-10-12', kind: 'run', duration_min: 20 });
  await call(ctx, 'fitness_log_weight', { date: '2026-11-02', weight: 80, unit: 'kg' });
  await call(ctx, 'fitness_log_weight', { date: '2026-11-28', weight: 79, unit: 'kg' });
  await call(ctx, 'food_add_place', { name: 'Pho Hoa', cuisine: ['vietnamese'] });
  await call(ctx, 'food_log_visit', { place: 'Pho Hoa', date: '2026-11-07', rating: 9, with: 'Sam', trip: 'Big Sur trip' });
  await call(ctx, 'food_log_visit', { place: 'Pho Hoa', date: '2026-11-20' });
  await call(ctx, 'food_log_cooked', { recipe: 'Fried rice', date: '2026-11-08' });
  await call(ctx, 'media_log_watch', { title: 'Dune', kind: 'movie', date: '2026-11-09', rating: 9, with: 'Sam' });
  await call(ctx, 'places_log_visit', { place: 'Torrey Pines', category: 'hike', date: '2026-11-15', rating: 8 });
  await call(ctx, 'hub_goals', { metric: 'meals_out', target: 1, period: 'week' });

  const q0 = ctx.queries();
  const r = await call(ctx, 'hub_timeline', { recap: 'last month' });
  assert.ok(ctx.queries() - q0 <= 3, `${ctx.queries() - q0} queries`);
  assert.equal(r.recap, 'November 2026');
  assert.deepEqual(Object.keys(r.areas), ['fitness', 'media', 'food', 'places'], 'areas with nothing logged are left out');
  assert.match(r.areas.fitness.headline, /food logged on 3 of 30 days; 3 workouts \(October: 1\); weight 80 → 79 kg/);
  assert.ok(r.areas.fitness.highlights.some((h) => /^PRs: 1 set; heaviest: squat 110 kg \(was 100\)/.test(h)), r.areas.fitness.highlights.join('\n'));
  assert.ok(r.areas.fitness.highlights.some((h) => /^Eating: 700 kcal .*goal 2,200 kcal/.test(h)));
  assert.match(r.areas.food.headline, /^2 meals out at 1 place; 1 home-cooked meal from 1 recipe/);
  assert.ok(r.areas.food.highlights.some((h) => /cuisines: vietnamese 2/.test(h)));
  assert.ok(r.areas.food.highlights.some((h) => /First visits: 1 new place, e\.g\. Pho Hoa/.test(h)));
  assert.match(r.areas.media.headline, /^1 movie$/);
  assert.match(r.areas.places.headline, /^1 outing to 1 place, 1 new$/);
  assert.equal(r.people[1], 'Sam: 3 (meals out 1, watches 1, workouts 1)');
  assert.match(r.trips[0], /^Big Sur trip \(trip, 2026-11-07\): 1 thing on it$/);
  assert.ok(r.goals.some((g) => /^workouts: 3 a week: 0\.7 a week on average \(3 in all\)$/.test(g)), r.goals.join('\n'));
  assert.ok(!r.goals.some((g) => /^meals out/.test(g)), 'a goal set after the period (today) is left out');
  await call(ctx, 'fitness_log_weight', { weight: 79, unit: 'kg' }); // today, so this month has something
  const now = await call(ctx, 'hub_timeline', { recap: 'this month' });
  assert.ok(now.goals.some((g) => /^meals out: 1 a week: 0, 0\.1 expected for these days$/.test(g)), now.goals.join('\n'));

  // One area, without the parts across domains.
  const food = await call(ctx, 'hub_timeline', { recap: '2026-11', domains: 'food' });
  assert.deepEqual(Object.keys(food.areas), ['food']);
  assert.equal(food.people, undefined);

  // Nothing yet in the period.
  const empty = await call(ctx, 'hub_timeline', { recap: '2025' });
  assert.deepEqual(empty, { recap: '2025', since: '2025-01-01', until: '2025-12-31', note: 'Nothing logged in this period.' }, 'not even goals');

  await assert.rejects(call(ctx, 'hub_timeline', { recap: '2026', with: 'Sam' }), /leave out with and trip/);
  await assert.rejects(call(ctx, 'hub_timeline', { recap: '2026', domains: 'shopping' }), /Unknown domain shopping/);
});

test('every domain with a timeline also has a recap', () => {
  const missing = DOMAINS.filter((d) => d.timeline?.length && typeof d.recap !== 'function').map((d) => d.name);
  assert.deepEqual(missing, []);
});
