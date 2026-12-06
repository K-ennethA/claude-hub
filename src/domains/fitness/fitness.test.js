import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import domain from './index.js';
import { runBackfills } from '../../core/backfill.js';
import { parseTime, parseDate, exerciseKey, muscleGroupsFor, normalizeExercise, workoutKind, addDays } from './lib.js';

const tool = (n) => {
  const t = domain.tools.find((x) => x.name === n);
  if (!t) throw new Error(`no tool ${n}`);
  return t;
};
const run = (n, args, ctx) => runTool(tool(n), args, ctx);

// testContext clock: 2026-12-01T18:00Z = 10:00 on Dec 1 in Los Angeles.

test('domain shape: names prefixed, unique, read-only flags', () => {
  assert.equal(domain.name, 'fitness');
  assert.ok(domain.description.length > 20);
  const names = domain.tools.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of domain.tools) {
    assert.match(t.name, /^fitness_/);
    assert.ok(t.description.length > 40, t.name);
  }
  for (const n of ['fitness_get_goals', 'fitness_day_summary', 'fitness_stats', 'fitness_search', 'fitness_suggest_workout']) assert.equal(tool(n).annotations.readOnlyHint, true, n);
  assert.equal(tool('fitness_delete_entry').annotations.destructiveHint, true);
});

test('log meal: defaults to now in owner tz, infers meal, totals vs goals', async () => {
  const ctx = testContext();
  await run('fitness_set_goals', { calories: 2200, protein_g: 150 }, ctx);
  const r = await run('fitness_log_meal', {
    items: [
      { name: 'eggs', quantity: '2', calories: 140, protein_g: 12, carbs_g: 1, fat_g: 10, estimated: true },
      { name: 'toast', quantity: '1 slice', calories: 80, protein_g: 3, carbs_g: 15, fat_g: 1, estimated: true },
    ],
  }, ctx);
  assert.equal(r.entry.date, '2026-12-01');
  assert.equal(r.entry.time, '10:00');
  assert.equal(r.entry.meal, 'breakfast');
  assert.equal(r.entry.estimated, true);
  assert.deepEqual(r.entry.totals, { calories: 220, protein_g: 15, carbs_g: 16, fat_g: 11 });
  assert.equal(r.day.remaining.calories, 1980);
  assert.equal(r.day.remaining.protein_g, 135);
  assert.match(r.message, /Logged breakfast: 2 eggs, 1 slice toast \(220 kcal, estimated\)\. Today: 220 kcal of 2200 \(1980 left\)/);

  await run('fitness_log_meal', { items: [{ name: 'burrito', calories: '1,050 kcal', protein: '45g' }], meal: 'Supper' }, ctx);
  const s = await run('fitness_day_summary', {}, ctx);
  assert.equal(s.totals.calories, 1270);
  assert.equal(s.meals.dinner.calories, 1050);
  assert.equal(s.meals.dinner.protein_g, 45);
  assert.equal(s.remaining.calories, 930);
  assert.equal(s.includes_estimates, true);
});

test('log meal: late evening UTC is still the same local day; past day needs meal or time', async () => {
  const ctx = testContext({ now: new Date('2026-12-02T06:30:00Z') }); // 22:30 Dec 1 in LA
  const r = await run('fitness_log_meal', { items: [{ name: 'ice cream', calories: 300 }] }, ctx);
  assert.equal(r.entry.date, '2026-12-01');
  assert.equal(r.entry.meal, 'snack');

  await assert.rejects(run('fitness_log_meal', { items: [{ name: 'pasta', calories: 600 }], date: '2026-11-28' }, ctx), /which meal/);
  const past = await run('fitness_log_meal', { items: [{ name: 'pasta', calories: 600 }], date: 'yesterday', time: '7pm' }, ctx);
  assert.equal(past.entry.date, '2026-11-30');
  assert.equal(past.entry.meal, 'dinner');
  assert.match(past.message, /2026-11-30: 600 kcal/);
  const iso = await run('fitness_log_meal', { items: [{ name: 'oats', calories: 300 }], date: '2026-11-29T15:30:00Z' }, ctx);
  assert.deepEqual([iso.entry.date, iso.entry.time, iso.entry.meal], ['2026-11-29', '07:30', 'breakfast']);
});

test('log meal: helpful errors for voice-ish mistakes', async () => {
  const ctx = testContext();
  await assert.rejects(run('fitness_log_meal', { items: [] }, ctx), /items is required/);
  await assert.rejects(run('fitness_log_meal', { items: ['pizza'] }, ctx), /should be an object/);
  await assert.rejects(run('fitness_log_meal', { items: [{ name: 'grandma casserole' }] }, ctx), /calories missing for "grandma casserole"/);
  await assert.rejects(run('fitness_log_meal', { items: [{ name: 'pizza', calories: 'lots' }] }, ctx), /should be a number/);
  await assert.rejects(run('fitness_log_meal', { items: [{ name: 'x', calories: 1 }], meal: 'second breakfast' }, ctx), /meal must be one of/);
  await assert.rejects(run('fitness_log_meal', { items: [{ name: 'x', calories: 1 }], date: '2026-12-25' }, ctx), /future/);
  await assert.rejects(run('fitness_log_meal', { items: [{ name: 'x', calories: 1 }], date: '2026-02-30' }, ctx), /not a real date/);
});

test('log workout: PR detection across units, first-time exercises, weekly progress', async () => {
  const ctx = testContext();
  await run('fitness_set_goals', { workouts_per_week: 4 }, ctx);
  const first = await run('fitness_log_workout', {
    kind: 'lifting', duration_min: 60, date: '2026-11-26',
    exercises: [{ name: 'Bench Press', sets: 3, reps: 8, weight: 185, unit: 'lbs' }, { name: 'Pull-ups', sets: 3, reps: [10, 8, 7] }],
  }, ctx);
  assert.equal(first.entry.kind, 'strength');
  assert.deepEqual(first.new_prs, []);
  assert.deepEqual(first.first_time.sort(), ['Bench Press', 'Pull-ups']);
  assert.equal(first.entry.exercises[1].sets, 3);

  const second = await run('fitness_log_workout', {
    kind: 'strength', duration_min: '55 minutes', effort: 8,
    exercises: ['bench 3x5 at 90 kg', { name: 'pullups', sets: 3, reps: 12 }, { name: 'squats', sets: 5, reps: 5, weight: 225 }],
  }, ctx);
  assert.equal(second.entry.date, '2026-12-01');
  assert.equal(second.entry.exercises[0].name, 'bench');
  assert.equal(second.entry.exercises[0].unit, 'kg');
  const bench = second.new_prs.find((p) => p.metric === 'weight');
  assert.equal(bench.value, 90);
  assert.equal(bench.unit, 'kg');
  assert.equal(bench.previous, 83.9); // 185 lb in kg
  assert.equal(bench.previous_date, '2026-11-26');
  const reps = second.new_prs.find((p) => p.metric === 'reps');
  assert.deepEqual([reps.value, reps.previous], [12, 10]);
  assert.deepEqual(second.first_time, ['squats']);
  assert.equal(second.week.workouts_last_7_days, 2);
  assert.equal(second.week.goal, 4);
  assert.match(second.message, /New PRs: bench 90 kg \(was 83.9\)/);

  // Lighter session: no PR.
  const third = await run('fitness_log_workout', { kind: 'strength', exercises: [{ name: 'Bench press', sets: 3, reps: 10, weight: 135 }] }, ctx);
  assert.deepEqual(third.new_prs, []);
  assert.equal(third.first_time, undefined);
});

test('log workout: distance PRs and validation', async () => {
  const ctx = testContext();
  await run('fitness_log_workout', { kind: 'running', distance: 3, duration_min: 28, date: '2026-11-20' }, ctx);
  const r = await run('fitness_log_workout', { kind: 'jog', distance: '5 km', duration_min: 30 }, ctx);
  assert.equal(r.entry.kind, 'run');
  assert.equal(r.entry.distance_unit, 'km');
  assert.equal(r.new_prs.length, 1);
  assert.equal(r.new_prs[0].metric, 'distance');
  assert.equal(r.new_prs[0].previous, 4.83); // 3 mi in km
  const shorter = await run('fitness_log_workout', { kind: 'run', distance: 2, duration_min: 18 }, ctx);
  assert.equal(shorter.entry.distance_unit, 'mi', 'defaults to miles for lb users');
  assert.deepEqual(shorter.new_prs, []);
  const climbing = await run('fitness_log_workout', { kind: 'Rock Climbing', duration_min: 90 }, ctx);
  assert.equal(climbing.entry.kind, 'rock climbing');

  await assert.rejects(run('fitness_log_workout', { kind: 'strength' }, ctx), /at least duration_min/);
  await assert.rejects(run('fitness_log_workout', { kind: 'run', duration_min: 20, effort: 11 }, ctx), /effort 11 is out of range/);
  await assert.rejects(run('fitness_log_workout', { kind: 'strength', exercises: [{ name: 'curl', weight: 30, unit: 'stone' }] }, ctx), /lb or kg/);
  await assert.rejects(run('fitness_log_workout', { kind: 'run', distance: 3, distance_unit: 'leagues' }, ctx), /mi, km, m or yd/);
});

test('log weight: units, change since previous, target', async () => {
  const ctx = testContext();
  await run('fitness_set_goals', { target_weight: '175 lbs' }, ctx);
  const g = await run('fitness_get_goals', {}, ctx);
  assert.deepEqual(g.goals, { target_weight: 175, weight_unit: 'lb' });

  await run('fitness_log_weight', { weight: 184, date: '2026-11-24' }, ctx);
  const r = await run('fitness_log_weight', { weight: '82.5 kg' }, ctx);
  assert.equal(r.entry.unit, 'kg');
  assert.equal(r.entry.weight, 82.5);
  assert.deepEqual(r.previous, { date: '2026-11-24', weight: 83.5, unit: 'kg' });
  assert.equal(r.change, -1);
  assert.equal(r.target, 79.4);
  assert.equal(r.to_go, 3.1);

  const lbs = await run('fitness_log_weight', { weight: 181, unit: 'pounds', date: '2026-12-01', time: '7am' }, ctx);
  assert.equal(lbs.entry.unit, 'lb');
  assert.equal(lbs.previous.date, '2026-11-24', 'a 7am weigh-in comes before the 10am one');

  await assert.rejects(run('fitness_log_weight', { weight: 1850 }, ctx), /doesn't look like a body weight/);
  await assert.rejects(run('fitness_log_weight', { weight: 180, unit: 'stone' }, ctx), /lb or kg/);
  assert.equal((await run('fitness_get_goals', {}, ctx)).latest_weight.weight, 82.5);
});

test('goals: merge, clear with null, unit switch converts target', async () => {
  const ctx = testContext();
  assert.equal((await run('fitness_get_goals', {}, ctx)).goals, null);
  await run('fitness_set_goals', { calories: '2,400', protein_g: 160, workouts_per_week: 4, target_weight: 180 }, ctx);
  await run('fitness_set_goals', { calories: 2200, fat_g: null }, ctx);
  let g = (await run('fitness_get_goals', {}, ctx)).goals;
  assert.deepEqual(g, { calories: 2200, protein_g: 160, workouts_per_week: 4, target_weight: 180, weight_unit: 'lb' });
  await run('fitness_set_goals', { protein_g: null, weight_unit: 'kilos' }, ctx);
  g = (await run('fitness_get_goals', {}, ctx)).goals;
  assert.equal(g.protein_g, undefined);
  assert.equal(g.weight_unit, 'kg');
  assert.equal(g.target_weight, 81.6);
  await assert.rejects(run('fitness_set_goals', { calories: -5 }, ctx), /out of range/);
});

test('day summary: by meal, workouts, burned, weight, other dates', async () => {
  const ctx = testContext();
  await run('fitness_set_goals', { calories: 2000 }, ctx);
  await run('fitness_log_meal', { items: [{ name: 'oatmeal', calories: 300, protein_g: 10 }], meal: 'breakfast' }, ctx);
  await run('fitness_log_meal', { items: [{ name: 'salad', calories: 450 }], meal: 'lunch' }, ctx);
  await run('fitness_log_meal', { items: [{ name: 'chips', calories: 150 }], meal: 'snack', date: 'yesterday' }, ctx);
  await run('fitness_log_workout', { kind: 'cycle', duration_min: 45, calories_burned: 400 }, ctx);
  await run('fitness_log_weight', { weight: 180 }, ctx);

  const s = await run('fitness_day_summary', { date: 'today' }, ctx);
  assert.deepEqual(Object.keys(s.meals), ['breakfast', 'lunch']);
  assert.equal(s.meals.breakfast.entries[0].items, 'oatmeal');
  assert.ok(s.meals.breakfast.entries[0].id);
  assert.equal(s.totals.calories, 750);
  assert.equal(s.remaining.calories, 1250);
  assert.equal(s.calories_burned, 400);
  assert.equal(s.net_calories, 350);
  assert.equal(s.remaining_with_exercise, 1650);
  assert.equal(s.workouts[0].kind, 'cycle');
  assert.equal(s.weight.weight, 180);
  assert.match(s.message, /^Today: 2 meal entries, 750 kcal of 2000 \(1250 left\).*1 workout: cycle/);

  const y = await run('fitness_day_summary', { date: '2026-11-30' }, ctx);
  assert.equal(y.totals.calories, 150);
  assert.deepEqual(y.workouts, []);
  const empty = await run('fitness_day_summary', { date: '2026-11-01' }, ctx);
  assert.equal(empty.totals.calories, 0);
});

test('stats: averages, streaks, workouts, volume, weight trend, PRs in range', async () => {
  const ctx = testContext();
  await run('fitness_set_goals', { calories: 2000, protein_g: 100, workouts_per_week: 2 }, ctx);
  // Meals on Nov 28, 29, 30, Dec 1 (4-day streak); Nov 25 alone.
  for (const [date, cal, p] of [['2026-11-25', 2500, 80], ['2026-11-28', 1800, 120], ['2026-11-29', 2200, 90], ['2026-11-30', 1900, 110], ['2026-12-01', 1600, 100]]) {
    await run('fitness_log_meal', { items: [{ name: 'food', calories: cal, protein_g: p }], meal: 'lunch', date }, ctx);
  }
  // Two workouts in each of the last two complete weeks (Nov 16-22, Nov 23-29), one this week.
  await run('fitness_log_workout', { kind: 'strength', date: '2026-11-17', exercises: [{ name: 'squat', sets: 5, reps: 5, weight: 200 }] }, ctx);
  await run('fitness_log_workout', { kind: 'run', date: '2026-11-19', distance: 3, duration_min: 30 }, ctx);
  await run('fitness_log_workout', { kind: 'strength', date: '2026-11-25', duration_min: 50, exercises: [{ name: 'squat', sets: 5, reps: 5, weight: 210 }] }, ctx);
  await run('fitness_log_workout', { kind: 'run', date: '2026-11-27', distance: 4, duration_min: 38 }, ctx);
  await run('fitness_log_workout', { kind: 'yoga', date: '2026-12-01', duration_min: 30 }, ctx);
  await run('fitness_log_weight', { weight: 182, date: '2026-11-25' }, ctx);
  await run('fitness_log_weight', { weight: 180.5, date: '2026-12-01' }, ctx);

  const s = await run('fitness_stats', { period: 'week' }, ctx);
  assert.equal(s.since, '2026-11-25');
  assert.equal(s.until, '2026-12-01');
  assert.equal(s.nutrition.days_logged, 5);
  assert.equal(s.nutrition.avg_per_logged_day.calories, 2000);
  assert.equal(s.nutrition.days_over_calorie_goal, 2);
  assert.equal(s.nutrition.days_hit_protein_goal, 3);
  assert.deepEqual(s.nutrition.logging_streak, { current: 4, longest_in_period: 4 });
  assert.equal(s.workouts.count, 3);
  assert.deepEqual(s.workouts.by_kind, { strength: 1, run: 1, yoga: 1 });
  assert.equal(s.workouts.total_minutes, 118);
  assert.deepEqual(s.workouts.lifting_volume, { value: 5250, unit: 'lb' });
  assert.deepEqual(s.workouts.distance, { value: 4, unit: 'mi' });
  assert.equal(s.workouts.this_week_so_far, 1);
  assert.equal(s.workouts.weeks_meeting_goal_streak, 2);
  assert.equal(s.workouts.consecutive_days_streak, 1);
  assert.deepEqual(s.prs.map((p) => [p.exercise, p.metric, p.value, p.previous]).sort(), [['run', 'distance', 4, 3], ['squat', 'weight', 210, 200]]);
  assert.equal(s.weight.change, -1.5);
  assert.equal(s.weight.start.weight, 182);

  const custom = await run('fitness_stats', { period: 'custom', since: '2026-11-01', until: '2026-11-30' }, ctx);
  assert.equal(custom.workouts.count, 4);
  assert.equal(custom.nutrition.days_logged, 4);
  await assert.rejects(run('fitness_stats', { since: '2026-12-01', until: '2026-11-01' }, ctx), /since must be/);
  const month = await run('fitness_stats', { period: 'month' }, ctx);
  assert.equal(month.since, '2026-11-02');
});

test('search: text with plurals, type/kind/meal filters, date range, days_ago', async () => {
  const ctx = testContext();
  await run('fitness_log_meal', { items: [{ name: 'pepperoni pizza', quantity: '2 slices', calories: 600 }], meal: 'dinner', date: '2026-11-20' }, ctx);
  await run('fitness_log_meal', { items: [{ name: 'pizza', calories: 300 }], meal: 'lunch', date: '2026-10-05' }, ctx);
  await run('fitness_log_meal', { items: [{ name: 'eggs', calories: 140 }], meal: 'breakfast' }, ctx);
  await run('fitness_log_workout', { kind: 'strength', date: '2026-11-10', exercises: [{ name: 'Back squat', sets: 5, reps: 5, weight: 225 }] }, ctx);
  await run('fitness_log_workout', { kind: 'strength', date: '2026-11-26', exercises: [{ name: 'squats', sets: 3, reps: 8, weight: 185 }, { name: 'lunges', sets: 3, reps: 10 }] }, ctx);
  await run('fitness_log_workout', { kind: 'run', date: '2026-11-28', distance: 3, notes: 'easy park loop' }, ctx);

  const squats = await run('fitness_search', { query: 'squats' }, ctx);
  assert.equal(squats.count, 2);
  assert.equal(squats.results[0].date, '2026-11-26', 'most recent first');
  assert.equal(squats.results[0].days_ago, 5);
  assert.match(squats.results[0].summary, /squats 3x8 @ 185 lb/);

  const pizzaThisMonth = await run('fitness_search', { query: 'pizza', since: '2026-11-01' }, ctx);
  assert.equal(pizzaThisMonth.count, 1);
  assert.equal(pizzaThisMonth.results[0].items, '2 slices pepperoni pizza');
  assert.equal(pizzaThisMonth.results[0].totals.calories, 600);

  assert.equal((await run('fitness_search', { query: 'egg' }, ctx)).count, 1);
  assert.equal((await run('fitness_search', { query: 'park' }, ctx)).results[0].kind, 'run');
  assert.equal((await run('fitness_search', { query: 'legs' }, ctx)).count, 2, 'matches inferred muscle groups');
  assert.equal((await run('fitness_search', { type: 'workouts' }, ctx)).count, 3);
  assert.equal((await run('fitness_search', { kind: 'running' }, ctx)).count, 1);
  assert.equal((await run('fitness_search', { meal: 'lunch' }, ctx)).results[0].items, 'pizza');
  assert.equal((await run('fitness_search', { until: '2026-10-31' }, ctx)).count, 1);
  const two = await run('fitness_search', { limit: 2 }, ctx);
  assert.deepEqual([two.count, two.total], [2, 6]);
  assert.match(two.note, /showing 2 of 6/);
  await assert.rejects(run('fitness_search', { type: 'sleep' }, ctx), /type must be/);
});

test('update entry: fix quantity, move day, change unit; "last"; type mismatch', async () => {
  const ctx = testContext();
  await run('fitness_set_goals', { calories: 2000 }, ctx);
  const m = await run('fitness_log_meal', { items: [{ name: 'pizza', quantity: '1 slice', calories: 285, estimated: true }], meal: 'lunch', notes: 'work' }, ctx);
  const u = await run('fitness_update_entry', { id: m.entry.id, items: [{ name: 'pizza', quantity: '2 slices', calories: 570, estimated: true }] }, ctx);
  assert.equal(u.entry.id, m.entry.id);
  assert.equal(u.entry.totals.calories, 570);
  assert.equal(u.entry.meal, 'lunch');
  assert.equal(u.entry.notes, 'work');
  assert.equal(u.day.totals.calories, 570);
  assert.equal(u.day.remaining.calories, 1430);

  const moved = await run('fitness_update_entry', { id: m.entry.id, date: 'yesterday', notes: null }, ctx);
  assert.equal(moved.entry.date, '2026-11-30');
  assert.equal(moved.entry.time, '10:00', 'keeps its time');
  assert.equal(moved.entry.notes, undefined);
  assert.equal(moved.previous_day.totals.calories, 0);

  ctx.setNow('2026-12-01T18:05:00Z');
  const w = await run('fitness_log_weight', { weight: 18.5, unit: 'kg' }, ctx).catch((e) => e);
  assert.match(w.message, /doesn't look like/);
  await run('fitness_log_weight', { weight: 185, unit: 'kg' }, ctx);
  const fixed = await run('fitness_update_entry', { id: 'last', type: 'weight', unit: 'lb' }, ctx);
  assert.deepEqual([fixed.entry.weight, fixed.entry.unit], [185, 'lb']);

  ctx.setNow('2026-12-01T18:10:00Z');
  const wo = await run('fitness_log_workout', { kind: 'strength', exercises: [{ name: 'deadlift', sets: 1, reps: 5, weight: 25 }] }, ctx);
  const wfix = await run('fitness_update_entry', { id: 'last', exercises: [{ name: 'deadlift', sets: 1, reps: 5, weight: 225 }], effort: 9 }, ctx);
  assert.equal(wfix.entry.id, wo.entry.id);
  assert.equal(wfix.entry.exercises[0].weight, 225);
  assert.equal(wfix.entry.effort, 9);

  await assert.rejects(run('fitness_update_entry', { id: m.entry.id, weight: 180 }, ctx), /can't be set on a meal/);
  await assert.rejects(run('fitness_update_entry', { id: m.entry.id }, ctx), /nothing to change/);
  await assert.rejects(run('fitness_update_entry', { id: 'nope', meal: 'lunch' }, ctx), /no meal, workout or weight entry/);
  await assert.rejects(run('fitness_update_entry', { id: 'goals', calories: 1 }, ctx), /unknown argument/);
  await assert.rejects(run('fitness_update_entry', { id: wo.entry.id, type: 'meal', meal: 'lunch' }, ctx), /is a workout, not a meal/);
});

test('delete entry: by id and "last"; goals record is not deletable', async () => {
  const ctx = testContext();
  await run('fitness_set_goals', { calories: 2000 }, ctx);
  const a = await run('fitness_log_meal', { items: [{ name: 'apple', calories: 95 }], meal: 'snack' }, ctx);
  ctx.setNow('2026-12-01T18:01:00Z');
  await run('fitness_log_meal', { items: [{ name: 'banana', calories: 105 }], meal: 'snack' }, ctx);
  const d = await run('fitness_delete_entry', { id: 'last' }, ctx);
  assert.equal(d.deleted.items[0].name, 'banana');
  assert.equal(d.day.totals.calories, 95);
  const d2 = await run('fitness_delete_entry', { id: a.entry.id }, ctx);
  assert.equal(d2.deleted.id, a.entry.id);
  await assert.rejects(run('fitness_delete_entry', { id: a.entry.id }, ctx), /no meal, workout or weight/);
  await assert.rejects(run('fitness_delete_entry', { id: 'goals' }, ctx), /no meal, workout or weight/);
  await assert.rejects(run('fitness_delete_entry', { id: 'last' }, ctx), /no fitness entries/);
  assert.equal((await run('fitness_get_goals', {}, ctx)).goals.calories, 2000);
});

test('suggest workout: muscle groups, days since, weekly progress, exercise history, focus', async () => {
  const ctx = testContext();
  const empty = await run('fitness_suggest_workout', {}, ctx);
  assert.match(empty.note, /No workouts/);
  assert.ok(empty.guidance.length > 50);

  await run('fitness_set_goals', { workouts_per_week: 4 }, ctx);
  await run('fitness_log_workout', { kind: 'strength', date: '2026-11-24', exercises: [{ name: 'back squat', sets: 5, reps: 5, weight: 225 }, { name: 'romanian deadlift', sets: 3, reps: 8, weight: 185 }] }, ctx);
  await run('fitness_log_workout', { kind: 'strength', date: '2026-11-29', effort: 7, exercises: [{ name: 'bench press', sets: 3, reps: 8, weight: 185 }, { name: 'barbell row', sets: 3, reps: 8, weight: 155 }] }, ctx);
  await run('fitness_log_workout', { kind: 'run', date: '2026-11-30', distance: 3, duration_min: 27 }, ctx);

  const s = await run('fitness_suggest_workout', {}, ctx);
  assert.equal(s.today, '2026-12-01');
  assert.deepEqual(s.week, { workouts_last_7_days: 2, goal: 4, remaining: 2 }, 'Nov 24 is outside Nov 25-Dec 1');
  assert.equal(s.muscle_groups.legs.days_since, 7);
  assert.equal(s.muscle_groups.chest.days_since, 2);
  assert.equal(s.muscle_groups.back.days_since, 2);
  assert.equal(s.muscle_groups.cardio.days_since, 1);
  assert.equal(s.muscle_groups.core.days_since, null);
  assert.equal(s.kinds.strength.days_since, 2);
  assert.equal(s.consecutive_days_trained_before_today, 2);
  assert.equal(s.last_workout.kind, 'run');
  assert.equal(s.recent_workouts.length, 3);
  const bench = s.exercises.find((e) => e.exercise === 'bench press');
  assert.equal(bench.last, 'bench press 3x8 @ 185 lb');
  assert.equal(bench.best_weight, '185 lb');
  assert.equal(bench.last_effort, 7);

  const legs = await run('fitness_suggest_workout', { focus: 'legs' }, ctx);
  assert.deepEqual(legs.exercises.map((e) => e.exercise).sort(), ['back squat', 'romanian deadlift']);
  const upper = await run('fitness_suggest_workout', { focus: 'upper body' }, ctx);
  assert.deepEqual(upper.exercises.map((e) => e.exercise).sort(), ['barbell row', 'bench press']);
  assert.deepEqual((await run('fitness_suggest_workout', { focus: 'back' }, ctx)).exercises.map((e) => e.exercise).sort(), ['barbell row', 'romanian deadlift']);
  assert.deepEqual((await run('fitness_suggest_workout', { focus: 'squat' }, ctx)).exercises.map((e) => e.exercise), ['back squat']);
});

test('lib: time/date parsing, exercise keys, muscle groups, kinds', () => {
  const ctx = testContext();
  assert.equal(parseTime('7:30pm', ctx), '19:30');
  assert.equal(parseTime('12am', ctx), '00:00');
  assert.equal(parseTime('noon', ctx), '12:00');
  assert.equal(parseTime('now', ctx), '10:00');
  assert.throws(() => parseTime('25:00', ctx), /not a valid/);
  assert.deepEqual(parseDate('2026-11-30T23:30:00-05:00', ctx), { date: '2026-11-30', time: '20:30' });
  assert.deepEqual(parseDate('yesterday', ctx), { date: '2026-11-30' });
  assert.throws(() => parseDate('next tuesday', ctx), /YYYY-MM-DD/);
  assert.equal(exerciseKey('Pull-ups'), exerciseKey('pullup'));
  assert.equal(exerciseKey('bench'), exerciseKey('Bench Press'));
  assert.equal(exerciseKey('Squats'), exerciseKey('back squat'));
  assert.deepEqual(muscleGroupsFor('Leg curl'), ['legs']);
  assert.deepEqual(muscleGroupsFor('hammer curls'), ['biceps']);
  assert.deepEqual(muscleGroupsFor('lat pulldown'), ['back', 'biceps']);
  assert.deepEqual(muscleGroupsFor('lateral raise'), ['shoulders']);
  assert.deepEqual(muscleGroupsFor('hanging leg raises'), ['core']);
  assert.deepEqual(muscleGroupsFor('overhead tricep extension'), ['triceps']);
  assert.equal(workoutKind('Biking'), 'cycle');
  assert.equal(workoutKind('weight training'), 'strength');
  assert.deepEqual(normalizeExercise('squat 5x5 @ 100kg', 0, { weightUnit: 'lb' }), { name: 'squat', sets: 5, reps: 5, weight: 100, unit: 'kg' });
  assert.deepEqual(normalizeExercise({ name: 'plank', duration_min: '2 min' }, 0, { weightUnit: 'lb' }), { name: 'plank', duration_min: 2 });
});

// ---------- derived data: pr records and workout fields ----------

const DERIVED = ['exercise_keys', 'groups', 'volume_kg', 'distance_km'];
const strip = ({ device, created_at, updated_at, ...r }) => r;
const prs = async (ctx) => (await ctx.store.list('fitness', { type: 'pr', all: true })).map(strip).sort((a, b) => a.id.localeCompare(b.id));
const pr = async (ctx, key, metric = 'weight') => ctx.store.get('fitness', `pr_${key}_${metric}`);

test('pr records: rebuilding from old-shaped workouts gives the same values as logging one by one', async () => {
  // 450 workouts, two a day, so backfill pages of 200 end in the middle of a day.
  const logged = testContext();
  let seed = 7;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let i = 0; i < 450; i++) {
    const date = addDays('2025-03-01', Math.floor(i / 2));
    // Slowly rising with noise, so records are beaten all through the history.
    const lb = 100 + Math.floor(i / 4) + rnd(15);
    const bench = rnd(4) ? { weight: lb, unit: 'lb' } : { weight: Math.round(lb / 0.22) / 10, unit: 'kg' };
    const args = i % 3 === 2
      ? { kind: 'run', distance: 2 + i / 100 + rnd(20) / 10, duration_min: 30 }
      : { kind: 'strength', exercises: [{ name: i % 2 ? 'Bench Press' : 'bench', sets: 3, reps: 5, ...bench }, { name: 'pull-ups', sets: 3, reps: [5 + Math.floor(i / 40) + rnd(4), 6] }] };
    await run('fitness_log_workout', { ...args, date, time: i % 2 ? '18:00' : '07:00' }, logged);
  }
  const want = await prs(logged);
  assert.deepEqual(want.map((p) => p.id), ['pr_benchpress_weight', 'pr_pullup_reps', 'pr_run_distance']);
  assert.ok(want.every((p) => p.previous !== undefined && p.date > '2025-06-01'), 'records beaten late in the history');

  // The same workouts as an existing hub has them: no derived fields, no pr records.
  const workouts = (await logged.store.list('fitness', { type: 'workout', all: true })).map((w) => {
    const old = strip(w);
    for (const k of DERIVED) delete old[k];
    return old;
  });
  const hub = testContext();
  await hub.store.putMany('fitness', workouts);
  for (let r = await runBackfills(hub.store.db, { backfills: domain.backfills, maxSteps: 50 }); r.pending; r = await runBackfills(hub.store.db, { backfills: domain.backfills, maxSteps: 50 })) {
    assert.deepEqual(r.errors, []);
  }
  assert.deepEqual(await prs(hub), want);
  const derived = async (ctx) => (await ctx.store.list('fitness', { type: 'workout', all: true })).map((w) => [w.id, ...DERIVED.map((k) => w[k])]).sort();
  assert.deepEqual(await derived(hub), await derived(logged));

  // Running the backfills again changes nothing.
  await hub.store.db.prepare("DELETE FROM hub_settings WHERE key LIKE 'backfill:%'").run();
  await runBackfills(hub.store.db, { backfills: domain.backfills, maxSteps: 50 });
  assert.deepEqual(await prs(hub), want);
});

test('pr records: editing or deleting the workout that holds a record rebuilds it from the others', async () => {
  const ctx = testContext();
  const squat = (date, weight) => run('fitness_log_workout', { kind: 'strength', date, exercises: [{ name: 'back squat', sets: 5, reps: 5, weight }] }, ctx);
  await squat('2026-11-10', 200);
  const big = await squat('2026-11-17', 210);
  const after = await squat('2026-11-24', 205);
  assert.deepEqual(after.new_prs, []);
  let p = await pr(ctx, 'backsquat');
  assert.deepEqual([p.value, p.previous, p.workout_id], [210, 200, big.entry.id]);

  // "Make that 2100, no wait": an edit up is a new best, an edit down rebuilds from the rest.
  await run('fitness_update_entry', { id: after.entry.id, exercises: [{ name: 'back squat', sets: 5, reps: 5, weight: 250 }] }, ctx);
  p = await pr(ctx, 'backsquat');
  assert.deepEqual([p.value, p.previous, p.date], [250, 210, '2026-11-24']);
  await run('fitness_update_entry', { id: after.entry.id, exercises: [{ name: 'back squat', sets: 5, reps: 5, weight: 205 }] }, ctx);
  p = await pr(ctx, 'backsquat');
  assert.deepEqual([p.value, p.previous, p.workout_id], [210, 200, big.entry.id]);

  await run('fitness_delete_entry', { id: big.entry.id }, ctx);
  p = await pr(ctx, 'backsquat');
  assert.deepEqual([p.value, p.previous, p.previous_date, p.workout_id], [205, 200, '2026-11-10', after.entry.id]);

  // An exercise renamed away, or its only workout deleted, takes its record with it.
  const curl = await run('fitness_log_workout', { kind: 'strength', exercises: [{ name: 'curls', sets: 3, reps: 10, weight: 30 }] }, ctx);
  assert.ok(await pr(ctx, 'curl'));
  await run('fitness_update_entry', { id: curl.entry.id, exercises: [{ name: 'hammer curls', sets: 3, reps: 10, weight: 30 }] }, ctx);
  assert.equal(await pr(ctx, 'curl'), null);
  assert.ok(await pr(ctx, 'hammercurl'));
  await run('fitness_delete_entry', { id: 'last', type: 'workout' }, ctx);
  assert.equal(await pr(ctx, 'hammercurl'), null);
  const s = await run('fitness_stats', { period: 'month' }, ctx);
  assert.deepEqual(s.prs.map((x) => [x.exercise, x.value, x.previous]), [['back squat', 205, 200]]);
});

test('stats: calories per day for short periods, PRs capped with a total, range limit', async () => {
  const ctx = testContext();
  for (let i = 0; i < 12; i++) {
    const date = addDays('2026-11-01', i);
    await run('fitness_log_meal', { items: [{ name: 'food', calories: 2000 + i }], meal: 'lunch', date }, ctx);
    await run('fitness_log_workout', { kind: 'strength', date, exercises: [{ name: `lift ${String.fromCharCode(97 + i)}`, sets: 3, reps: 5, weight: 100 }] }, ctx);
    await run('fitness_log_workout', { kind: 'strength', date, time: '20:00', exercises: [{ name: `lift ${String.fromCharCode(97 + i)}`, sets: 3, reps: 5, weight: 110 }] }, ctx);
  }
  const s = await run('fitness_stats', { since: '2026-11-01', until: '2026-11-30' }, ctx);
  assert.equal(s.nutrition.by_day['2026-11-03'][0], 2002);
  assert.equal(Object.keys(s.nutrition.by_day).length, 12);
  assert.equal(s.prs.length, 10);
  assert.equal(s.prs_total, 12);
  assert.equal((await run('fitness_stats', { period: 'year' }, ctx)).nutrition.by_day, undefined);
  await assert.rejects(run('fitness_stats', { since: '2024-01-01', until: '2026-01-01' }, ctx), /at most 366 days/);
});

test('search: last year by default, all history when nothing matched there', async () => {
  const ctx = testContext();
  await run('fitness_log_meal', { items: [{ name: 'birthday cake', calories: 400 }], meal: 'snack', date: '2024-05-01' }, ctx);
  await run('fitness_log_meal', { items: [{ name: 'pizza', calories: 600 }], meal: 'dinner', date: '2024-05-02' }, ctx);
  await run('fitness_log_meal', { items: [{ name: 'pizza', calories: 600 }], meal: 'dinner', date: '2026-11-02' }, ctx);
  const recent = await run('fitness_search', { query: 'pizza' }, ctx);
  assert.deepEqual([recent.total, recent.since], [1, '2025-12-02']);
  assert.match(recent.note, /pass since/);
  const cake = await run('fitness_search', { query: 'cake' }, ctx);
  assert.deepEqual([cake.total, cake.since, cake.results[0].date], [1, undefined, '2024-05-01']);
  assert.equal((await run('fitness_search', { query: 'pizza', since: '2024-01-01' }, ctx)).total, 2);
});

test('log_meal: trip puts the restaurant visit or home cook on the trip, in the same write', async () => {
  const ctx = testContext();
  const dinner = await run('fitness_log_meal', { meal: 'dinner', place: 'Ichiran', new_place: true, trip: 'Tokyo trip', items: [{ name: 'tonkotsu ramen', calories: 700, estimated: true }] }, ctx);
  assert.deepEqual(dinner.added_to, ['Tokyo trip (new trip)']);
  const onTrip = ctx.store.db.db.prepare("SELECT from_domain, from_id FROM links WHERE rel = 'part_of'").all().map((r) => ({ ...r }));
  assert.deepEqual(onTrip, [{ from_domain: 'food', from_id: dinner.visit.id }], 'the visit is on the trip, not the meal as well');
  const cake = await run('fitness_log_meal', { meal: 'dessert', recipe: 'Birthday cake', new_recipe: true, trip: 'Tokyo trip', items: [{ name: 'birthday cake', calories: 400, estimated: true }] }, ctx);
  assert.deepEqual(cake.added_to, ['Tokyo trip']);
  await assert.rejects(run('fitness_log_meal', { trip: 'Tokyo trip', items: [{ name: 'apple' }] }, ctx), /trip go with place or recipe/);
});
