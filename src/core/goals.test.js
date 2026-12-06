// Goals (src/core/goals.js) through hub_goals and the answers that report them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../testing/sqlite-d1.js';
import { runTool } from './tools.js';
import { TOOLS } from '../registry.js';
import { periodStart, goalId } from './goals.js';

const call = (ctx, name, args = {}) => runTool(TOOLS.get(name), args, ctx);
// testContext's clock: Tuesday 2026-12-01 in the owner's time zone.

test('periods: weeks start on Monday; ids name metric, period, kind and measure', () => {
  assert.equal(periodStart('2026-12-01', 'week'), '2026-11-30');
  assert.equal(periodStart('2026-11-29', 'week'), '2026-11-23');
  assert.equal(periodStart('2026-12-01', 'month'), '2026-12-01');
  assert.equal(periodStart('2026-12-01', 'year'), '2026-01-01');
  assert.equal(goalId('workouts', { period: 'week', kind: 'Run' }), 'go_workouts_week_run');
  assert.equal(goalId('books_finished', { period: 'year', measure: 'pages' }), 'go_books_finished_year_pages');
  assert.equal(goalId('weight'), 'go_weight');
});

test('a weekly count goal: done this week, pace against today, and recent weeks', async () => {
  const ctx = testContext();
  for (const date of ['2026-11-16', '2026-11-18', '2026-11-20', '2026-11-24', '2026-11-30', '2026-12-01']) {
    await call(ctx, 'food_log_cooked', { recipe: 'Fried rice', date });
  }
  const set = await call(ctx, 'hub_goals', { metric: 'cooking', target: 3, period: 'week' });
  assert.equal(set.set, 'meals cooked: 3 a week');
  assert.deepEqual(set.progress, {
    goal: 'meals cooked: 3 a week', this_week: 2, expected_by_today: 0.9, pace: 'ahead by 1', to_go: 1, days_left: 5, recent: 'met 1 of the last 7 weeks',
  });
  const changed = await call(ctx, 'hub_goals', { metric: 'meals_cooked', target: 2, period: 'week' });
  assert.equal(changed.previous_target, 3);
  assert.equal(changed.progress.pace, 'met');
  const hist = await call(ctx, 'food_history', { days: 7 });
  assert.equal(hist.goals[0].goal, 'meals cooked: 2 a week');
  await assert.rejects(call(ctx, 'hub_goals', { metric: 'reading', target: 3 }), /Unknown metric "reading"\. Use one of: .*books_finished/);
});

test('a yearly goal in books or pages, dated by finished_date, with pace and last year', async () => {
  const ctx = testContext();
  for (const [title, pages] of [['A', 300], ['B', 400]]) await call(ctx, 'books_add', { title, pages, status: 'finished' });
  await ctx.store.put('books', { id: 'old', type: 'book', title: 'Old', status: 'finished', finished_date: '2025-05-01', pages: 100 });
  await call(ctx, 'hub_goals', { metric: 'books', target: 24, period: 'year' });
  await call(ctx, 'hub_goals', { metric: 'books_finished', target: 8000, period: 'year', measure: 'pages' });
  await assert.rejects(call(ctx, 'hub_goals', { metric: 'books', target: 9, measure: 'minutes' }), /counted or measured in pages/);
  const { goals } = await call(ctx, 'hub_goals');
  assert.deepEqual(goals.map((g) => [g.goal, g.this_year, g.last_year, g.pace]), [
    ['books finished: 24 a year', 2, 1, 'behind by 20'],
    ['books finished: 8000 pages a year', 700, 100, 'behind by 6642'],
  ]);
  assert.equal(goals[0].expected_by_today, 22);
  const list = await call(ctx, 'books_list');
  assert.equal(list.goals.length, 2);
  assert.deepEqual((await call(ctx, 'hub_goals', { metric: 'books', period: 'year', remove: true })).removed, 'books_finished goal');
  assert.equal((await call(ctx, 'books_list')).goals.length, 1);
});

test('workouts per week is the fitness setting; other workout goals count a kind or minutes', async () => {
  const ctx = testContext();
  await call(ctx, 'fitness_log_workout', { kind: 'run', duration_min: 30, date: '2026-11-30' });
  await call(ctx, 'fitness_log_workout', { kind: 'strength', duration_min: 60, date: '2026-12-01' });
  const set = await call(ctx, 'hub_goals', { metric: 'workouts', target: 4 });
  assert.equal(set.progress.this_week, 2);
  assert.equal((await call(ctx, 'fitness_get_goals')).goals.workouts_per_week, 4, 'one source of truth');
  await call(ctx, 'fitness_set_goals', { workouts_per_week: 3 });
  await call(ctx, 'hub_goals', { metric: 'workouts', target: 2, kind: 'run' });
  await call(ctx, 'hub_goals', { metric: 'workouts', target: 150, measure: 'minutes' });
  const { goals } = await call(ctx, 'hub_goals');
  assert.deepEqual(goals.map((g) => [g.goal, g.this_week]), [
    ['workouts: 3 a week', 2],
    ['workouts: 150 minutes a week', 90],
    ['workouts (run): 2 a week', 1],
  ]);
  await call(ctx, 'hub_goals', { metric: 'workouts', remove: true });
  assert.equal((await call(ctx, 'fitness_get_goals')).goals?.workouts_per_week, undefined);
  assert.equal((await call(ctx, 'hub_goals')).goals.length, 2);
});

test('a weight goal: the fitness target weight, with milestones and where it started', async () => {
  const ctx = testContext();
  await call(ctx, 'fitness_log_weight', { weight: 192, date: '2026-10-01' });
  const set = await call(ctx, 'hub_goals', { metric: 'weight', target: '80 kg', milestones: [85, 83] });
  assert.equal(set.set, 'weight: 176.4 lb');
  assert.equal((await call(ctx, 'fitness_get_goals')).goals.target_weight, 176.4);
  await call(ctx, 'fitness_log_weight', { weight: 186.5 });
  const { goals: [w] } = await call(ctx, 'hub_goals');
  assert.deepEqual(w, {
    goal: 'weight: 176.4 lb', trend: '186.5 lb on 2026-12-01', latest: '186.5 lb on 2026-12-01', to_go: 10.1, start: '192 lb on 2026-10-01', done: '35%',
    milestones: { reached: [187.4], next: 183 },
  });
  // Changing the target keeps the milestones and the start.
  const again = await call(ctx, 'hub_goals', { metric: 'weight', target: 175 });
  assert.equal(again.progress.start, '192 lb on 2026-10-01');
  assert.equal(again.progress.milestones.next, 183);
  await call(ctx, 'hub_goals', { metric: 'weight', remove: true });
  assert.deepEqual((await call(ctx, 'hub_goals')).goals, []);
  assert.equal((await call(ctx, 'fitness_get_goals')).goals?.target_weight, undefined);
});

test('the weight goal compares the trend weight, with the latest weigh-in as context; the recap too', async () => {
  const ctx = testContext();
  // A weigh-in long ago is outside the trend's 63 days: alone, the goal reads it as before.
  await call(ctx, 'fitness_log_weight', { weight: 200, date: '2026-01-05' });
  await call(ctx, 'hub_goals', { metric: 'weight', target: 180 });
  assert.deepEqual((await call(ctx, 'hub_goals')).goals[0].latest, '200 lb on 2026-01-05');
  assert.equal((await call(ctx, 'hub_goals')).goals[0].trend, undefined);
  // Daily weigh-ins slowly going down, then a low one today: the trend lags behind it.
  for (let i = 0; i < 20; i++) await call(ctx, 'fitness_log_weight', { weight: 190 - i * 0.2, date: `2026-11-${String(11 + i).padStart(2, '0')}` });
  await call(ctx, 'fitness_log_weight', { weight: 184 });
  const [w] = (await call(ctx, 'hub_goals')).goals;
  const { trend } = await call(ctx, 'fitness_get_goals');
  assert.equal(w.trend, `${trend.weight} lb on 2026-12-01`, 'the same trend fitness gives');
  assert.ok(trend.weight > 186, 'smoothed, above today\'s weigh-in');
  assert.equal(w.latest, '184 lb on 2026-12-01');
  assert.equal(w.to_go, Math.round((trend.weight - 180) * 10) / 10);
  const recap = await call(ctx, 'hub_timeline', { recap: 'this month' });
  assert.ok(recap.goals.some((g) => g === `weight: 180 lb: trend ${trend.weight} on 2026-12-01 (latest 184 on 2026-12-01), ${w.to_go} to go`), JSON.stringify(recap.goals));
  // The recap of November: the trend as it was on November 30.
  const nov = await call(ctx, 'hub_timeline', { recap: '2026-11' });
  assert.match(nov.goals.find((g) => g.startsWith('weight')), /^weight: 180 lb: trend 18\d\.\d on 2026-11-30 \(latest 186.2 on 2026-11-30\)/);
});
