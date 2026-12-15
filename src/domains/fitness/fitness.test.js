import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import domain from './index.js';
import { runBackfills } from '../../core/backfill.js';
import { parseTime, parseDate, exerciseKey, muscleGroupsFor, normalizeExercise, workoutKind, addDays, emaTrend, epley, bestSet, weekdayList, round } from './lib.js';
import { foodKey } from '../food/memory.js';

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
  // Not the longest run, but the fastest: 9:00 a mile beats the first run's 9:20.
  assert.deepEqual(shorter.new_prs, [{ exercise: 'run', metric: 'pace', value: '9:00', unit: '/mi', previous: '9:20', previous_date: '2026-11-20' }]);
  const climbing = await run('fitness_log_workout', { kind: 'Rock Climbing', duration_min: 90 }, ctx);
  assert.equal(climbing.entry.kind, 'rock climbing');

  await assert.rejects(run('fitness_log_workout', { kind: 'strength' }, ctx), /at least duration_min/);
  await assert.rejects(run('fitness_log_workout', { kind: 'run', duration_min: 20, effort: 11 }, ctx), /effort 11 is out of range/);
  await assert.rejects(run('fitness_log_workout', { kind: 'strength', exercises: [{ name: 'curl', weight: 30, unit: 'stone' }] }, ctx), /lb or kg/);
  await assert.rejects(run('fitness_log_workout', { kind: 'run', distance: 3, distance_unit: 'leagues' }, ctx), /mi, km, m or yd/);
});

test('pace: shown per kind, fastest pace and race-time PRs, short dashes and lifting sessions left out, run progress', async () => {
  const ctx = testContext();
  const first = await run('fitness_log_workout', { kind: 'run', distance: 3.1, duration_min: 27, date: '2026-11-10' }, ctx);
  assert.equal(first.entry.pace, '8:43 /mi');
  assert.match(first.message, /^Logged run \(3\.1 mi, 27 min, 8:43 \/mi\)\./);
  assert.deepEqual(first.new_prs, [], 'a first run sets records but beats none');

  // 3.1 miles is a 5K: a faster one beats both the pace and the 5K time.
  const faster = await run('fitness_log_workout', { kind: 'run', distance: 3.1, duration_min: 26, date: '2026-11-20' }, ctx);
  assert.deepEqual(faster.new_prs.map((p) => [p.metric, p.value, p.previous]), [['pace', '8:23', '8:43'], ['time_5k', '26:03', '27:04']]);
  assert.match(faster.message, /New PRs: run pace 8:23 \/mi \(was 8:43\), run 5K in 26:03 \(was 27:04\)\./);

  // A 0.1 mile dash is too short for the pace record; 3 miles is not a 5K.
  const dash = await run('fitness_log_workout', { kind: 'run', distance: 0.1, duration_min: 0.6, date: '2026-11-21' }, ctx);
  assert.equal(dash.entry.pace, '6:00 /mi');
  assert.deepEqual(dash.new_prs, []);
  const three = await run('fitness_log_workout', { kind: 'run', distance: 3, duration_min: 30, date: '2026-11-22' }, ctx);
  assert.deepEqual(three.new_prs, []);

  // Rides read as speed, swims per 100 m, rows per 500 m (also as an exercise inside a session).
  assert.equal((await run('fitness_log_workout', { kind: 'bike ride', distance: 20, duration_min: 60 }, ctx)).entry.pace, '20 mph');
  assert.equal((await run('fitness_log_workout', { kind: 'swim', distance: '1000 m', duration_min: 20 }, ctx)).entry.pace, '2:00 /100 m');
  const hiit = await run('fitness_log_workout', { kind: 'hiit', duration_min: 40, exercises: [{ name: 'rowing', distance: 2000, distance_unit: 'm', duration_min: 8 }, { name: 'burpees', sets: 3, reps: 10 }] }, ctx);
  assert.equal(hiit.entry.exercises[0].pace, '2:00 /500 m');
  assert.equal(hiit.entry.pace, '2:00 /500 m', 'one timed distance: the workout reads at its pace');
  // A lifting hour with a mile walked is not a pace.
  const lift = await run('fitness_log_workout', { kind: 'strength', duration_min: 60, distance: 1, exercises: [{ name: 'squat', sets: 3, reps: 5, weight: 200 }] }, ctx);
  assert.equal(lift.entry.pace, undefined);
  // Meters and yards go past 1000 (the 2000 m row above); 1000 km is the limit in any unit.
  await assert.rejects(run('fitness_log_workout', { kind: 'cycle', distance: 1200, distance_unit: 'km', duration_min: 60 }, ctx), /up to 1000 km/);

  // Progress for "running": sessions with pace, the fastest, the change, all-time bests in words.
  const p = (await run('fitness_stats', { exercise: 'running', period: 'custom', since: '2026-11-01', until: '2026-11-30' }, ctx)).exercise;
  assert.deepEqual(p.columns, ['date', 'distance', 'minutes', 'pace']);
  assert.deepEqual(p.rows, [['2026-11-10', 3.1, 27, '8:43 /mi'], ['2026-11-20', 3.1, 26, '8:23 /mi'], ['2026-11-21', 0.1, 0.6, '6:00 /mi'], ['2026-11-22', 3, 30, '10:00 /mi']]);
  assert.equal(p.best_in_period.pace, '6:00 /mi');
  assert.deepEqual(p.pace_change, { seconds: 77, text: '1:17 /mi slower' });
  assert.equal(p.all_time.time_5k.text, 'run 5K in 26:03');
  assert.equal(p.all_time.pace.text, 'run pace 8:23 /mi');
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
  assert.deepEqual(s.prs.map((p) => [p.exercise, p.metric, p.value, p.previous]).sort(), [['run', 'distance', 4, 3], ['run', 'pace', '9:30', '10:00'], ['squat', 'e1rm', 245, 233.3], ['squat', 'weight', 210, 200]]);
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

const DERIVED = ['exercise_keys', 'groups', 'group_sets', 'volume_kg', 'distance_km'];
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
  assert.deepEqual(want.map((p) => p.id), ['pr_benchpress_e1rm', 'pr_benchpress_weight', 'pr_pullup_reps', 'pr_run_distance', 'pr_run_pace', 'pr_run_time_10k', 'pr_run_time_5k']);
  // Race times are hit only by the few runs that land on 5K or 10K; the rest are beaten all along.
  assert.ok(want.filter((p) => !p.metric.startsWith('time_')).every((p) => p.previous !== undefined && p.date > '2025-06-01'), 'records beaten late in the history');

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
  assert.deepEqual(s.prs.map((x) => [x.exercise, x.value, x.previous]), [['back squat', 239.2, 233.3], ['back squat', 205, 200]], 'heaviest weight and estimated 1RM');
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
  assert.equal(s.prs_total, 24, 'heaviest weight and estimated 1RM for each');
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

// ---------- phase 7: the numbers people expect ----------

/** Weigh-ins (lb) and meals put straight into the store: [date, weight] and [date, calories]. */
async function seed(ctx, { weights = [], meals = [] }) {
  await ctx.store.putMany('fitness', [
    ...weights.map(([date, weight], i) => ({ id: `w${i}`, type: 'weight', date, time: '07:00', weight, unit: 'lb' })),
    ...meals.map(([date, calories], i) => ({ id: `m${i}`, type: 'meal', date, time: '12:00', meal: 'lunch', items: [{ name: 'food', calories }], totals: { calories, protein_g: 0, carbs_g: 0, fat_g: 0 } })),
  ]);
}
const daysBack = (n, f) => Array.from({ length: n }, (_, i) => f(addDays('2026-12-01', -(n - i)), i));

test('lib: trend weight is an EMA over days; a gap weighs the next weigh-in as that many days', () => {
  const t = emaTrend([{ date: '2026-11-01', w: 180 }, { date: '2026-11-02', w: 181 }, { date: '2026-11-12', w: 175 }]);
  assert.equal(t[0].trend, 180);
  assert.ok(Math.abs(t[1].trend - 180.1) < 1e-9, 'one day: 10% of the way');
  const a = 1 - 0.9 ** 10;
  assert.ok(Math.abs(t[2].trend - (180.1 + a * (175 - 180.1))) < 1e-9, 'ten days: 65% of the way');
  assert.equal(epley(200, 1), 200);
  assert.equal(round(epley(200, 5), 1), 233.3);
  assert.deepEqual(bestSet({ weight: 225, reps: [5, 3], unit: 'lb' }), { e1rm: 262.5, weight: 225, reps: 5 });
  assert.equal(bestSet({ weight: 100, reps: 20, sets: 2 }), null, 'past 12 reps says little');
  assert.deepEqual(weekdayList('weekends'), ['sat', 'sun']);
  assert.deepEqual(weekdayList(['Friday', 'sat']), ['fri', 'sat']);
  assert.deepEqual(weekdayList('mon-wed'), ['mon', 'tue', 'wed']);
  assert.deepEqual(weekdayList('sat and sun'), ['sat', 'sun']);
  assert.throws(() => weekdayList('someday'), /not a day of the week/);
});

test('weight trend: log_weight, get_goals and stats show the trend, its weekly rate and the ETA to target', async () => {
  const ctx = testContext();
  await run('fitness_set_goals', { target_weight: 175 }, ctx);
  // 63 days of daily weigh-ins losing 0.5 lb a week, with +-1 lb of daily noise.
  await seed(ctx, { weights: daysBack(63, (d, i) => [d, round(190 - (0.5 / 7) * i + (i % 2 ? 1 : -1), 1)]) });
  const r = await run('fitness_log_weight', { weight: 186.5 }, ctx);
  assert.equal(r.trend.unit, 'lb');
  assert.ok(Math.abs(r.trend.per_week + 0.5) < 0.1, `per_week ${r.trend.per_week}`);
  assert.ok(r.trend.weight > 185 && r.trend.weight < 186.5, `trend ${r.trend.weight} smooths the swings`);
  assert.ok(r.trend.eta > '2027-03-01' && r.trend.eta < '2027-08-01', r.trend.eta);
  assert.match(r.message, /Trend 18\d\.\d lb \(-0\.\d+ lb\/week\), \d+(\.\d)? lb to target, around 2027-/);

  const g = await run('fitness_get_goals', {}, ctx);
  assert.equal(g.trend.weight, r.trend.weight);
  assert.equal(g.latest_weight.weight, 186.5);

  const s = await run('fitness_stats', { period: 'month' }, ctx);
  assert.equal(s.weight.trend.weight, r.trend.weight);
  assert.ok(s.weight.trend.change < -1.5 && s.weight.trend.change > -2.8, `trend change ${s.weight.trend.change}`);
  const y = await run('fitness_stats', { period: 'year' }, ctx);
  assert.equal(y.weight.trend.change, undefined, 'the window does not reach the start of a year');

  // Moving away from the target: no ETA, a reason.
  const up = testContext();
  await run('fitness_set_goals', { target_weight: 175 }, up);
  await seed(up, { weights: daysBack(30, (d, i) => [d, 180 + i * 0.1]) });
  assert.match((await run('fitness_get_goals', {}, up)).trend.eta_note, /not moving toward/);
  // Two weigh-ins: a trend but no rate.
  const few = testContext();
  await run('fitness_log_weight', { weight: 180, date: '2026-11-30' }, few);
  const one = await run('fitness_log_weight', { weight: 181 }, few);
  assert.equal(one.trend.per_week, undefined);
  assert.equal(one.trend.weight, 180.1);
});

test('expenditure: maintenance from intake and the trend, with calories for a weekly rate, or what data it needs', async () => {
  const ctx = testContext();
  await run('fitness_set_goals', { weekly_rate: 'lose 0.5 lb a week' }, ctx);
  assert.equal((await run('fitness_get_goals', {}, ctx)).goals.weekly_rate, -0.5);
  await seed(ctx, { weights: daysBack(63, (d, i) => [d, round(190 - (0.5 / 7) * i, 2)]), meals: daysBack(28, (d) => [d, 2500]) });
  const s = await run('fitness_stats', {}, ctx);
  const e = s.expenditure;
  assert.deepEqual([e.since, e.until, e.days_logged, e.confidence], ['2026-11-03', '2026-11-30', 28, 'high']);
  assert.ok(Math.abs(e.calories - 2750) <= 20, `2,500 eaten while losing 0.5 lb a week is about 2,750: ${e.calories}`);
  assert.equal(e.avg_intake, 2500);
  assert.deepEqual(e.targets.map((t) => t.per_week), [-0.5, 0]);
  assert.ok(Math.abs(e.targets[0].calories - (e.calories - 250)) <= 10);

  // Toward a target instead of a rate: two speeds and maintenance.
  await run('fitness_set_goals', { weekly_rate: null, target_weight: 170 }, ctx);
  assert.deepEqual((await run('fitness_stats', {}, ctx)).expenditure.targets.map((t) => t.per_week), [-0.5, -1, 0]);

  const thin = testContext();
  await seed(thin, { weights: daysBack(10, (d) => [d, 180]), meals: daysBack(10, (d) => [d, 2000]) });
  const t = (await run('fitness_stats', {}, thin)).expenditure;
  assert.equal(t.calories, undefined);
  assert.match(t.needs_more_data, /at least 14 of these 28 days/);
  await assert.rejects(run('fitness_set_goals', { weekly_rate: -5 }, thin), /too fast/);
});

test('targets by weekday: set for some days, used by that day\'s summary, remaining and stats', async () => {
  const ctx = testContext();
  await run('fitness_set_goals', { calories: 2200, protein_g: 150 }, ctx);
  const set = await run('fitness_set_goals', { calories: 2600, days: 'weekends' }, ctx);
  assert.deepEqual(set.goals.by_weekday, { sat: { calories: 2600 }, sun: { calories: 2600 } });
  assert.equal(set.goals.calories, 2200);
  await run('fitness_log_meal', { items: [{ name: 'pizza', calories: 2400 }], meal: 'dinner', date: '2026-11-28' }, ctx); // a Saturday
  await run('fitness_log_meal', { items: [{ name: 'pizza', calories: 2400 }], meal: 'dinner', date: '2026-11-27' }, ctx); // a Friday
  const sat = await run('fitness_day_summary', { date: '2026-11-28' }, ctx);
  assert.deepEqual([sat.goals.calories, sat.remaining.calories, sat.goals.protein_g], [2600, 200, 150]);
  assert.equal((await run('fitness_day_summary', { date: '2026-11-27' }, ctx)).remaining.calories, -200);
  const logged = await run('fitness_log_meal', { items: [{ name: 'apple', calories: 100 }], meal: 'snack', date: '2026-11-29' }, ctx);
  assert.equal(logged.day.remaining.calories, 2500, 'Sunday too');
  const s = await run('fitness_stats', { since: '2026-11-27', until: '2026-11-29' }, ctx);
  assert.equal(s.nutrition.days_over_calorie_goal, 1, 'only Friday: Saturday had 2,600');
  assert.equal(s.nutrition.avg_vs_calorie_goal, Math.round((200 - 200 - 2500) / 3));
  assert.deepEqual(s.nutrition.goals_by_weekday, { sat: { calories: 2600 }, sun: { calories: 2600 } });

  await run('fitness_set_goals', { calories: null, days: 'sun' }, ctx);
  assert.deepEqual((await run('fitness_get_goals', {}, ctx)).goals.by_weekday, { sat: { calories: 2600 } });
  await run('fitness_set_goals', { calories: null, days: ['saturday'] }, ctx);
  assert.equal((await run('fitness_get_goals', {}, ctx)).goals.by_weekday, undefined);
  await assert.rejects(run('fitness_set_goals', { days: 'sat' }, ctx), /days goes with/);
  await assert.rejects(run('fitness_set_goals', { calories: 2500, workouts_per_week: 3, days: 'sat' }, ctx), /nutrition targets only/);
});

test('set details: warm-ups are kept but never count; drop sets and RPE; supersets; e1RM PRs', async () => {
  const ctx = testContext();
  const first = await run('fitness_log_workout', { kind: 'strength', date: '2026-11-20', exercises: [{ name: 'bench press', sets: 3, reps: 5, weight: 225 }] }, ctx);
  assert.equal(first.entry.exercises[0].e1rm, 262.5);
  const r = await run('fitness_log_workout', {
    kind: 'strength',
    exercises: [
      { name: 'bench press', sets: ['135x5 warmup', { reps: 3, weight: 275, type: 'warm-up' }, { reps: 8, weight: 215, rpe: 9 }, '215x7 rpe 9.5', '165x12 drop'] },
      { name: 'barbell row', sets: 3, reps: 10, weight: 135, superset: 'a' },
      { name: 'face pulls', sets: 3, reps: 15, weight: 40, superset: 'a', rpe: 8 },
    ],
  }, ctx);
  const [bench, row] = r.entry.exercises;
  assert.equal(bench.sets, '1x8 @ 215 lb RPE 9, 1x7 @ 215 lb RPE 9.5, 1x12 @ 165 lb drop (+2 warm-up)');
  assert.equal(bench.e1rm, 272.3, '215 x 8');
  assert.equal(row.superset, 'A');
  // The 275 warm-up is no PR; 215x8 beats the estimated 1RM of 225x5.
  assert.deepEqual(r.new_prs.map((p) => [p.metric, p.value, p.previous]), [['e1rm', 272.3, 262.5]]);
  assert.match(r.message, /New PR: bench press est\. 1RM 272\.3 lb \(was 262\.5\)/);
  const saved = await ctx.store.get('fitness', r.entry.id);
  const b = saved.exercises[0];
  assert.equal(b.sets_detail.length, 5);
  assert.deepEqual([b.sets, b.reps, b.weight, b.unit], [3, [8, 7, 12], 215, 'lb']);
  assert.equal(saved.volume_kg, round((215 * 15 + 165 * 12 + 135 * 30 + 40 * 45) * 0.45359237, 3), 'volume of working sets only');
  assert.deepEqual(saved.group_sets, { chest: 3, triceps: 1.5, back: 3, biceps: 1.5, shoulders: 3 });

  // An edit that doesn't touch the exercises keeps the set details.
  await run('fitness_update_entry', { id: r.entry.id, effort: 8 }, ctx);
  assert.equal((await ctx.store.get('fitness', r.entry.id)).exercises[0].sets_detail.length, 5);
  assert.deepEqual(normalizeExercise({ name: 'squat', sets: ['100x5 kg', '120 kg x 3'], unit: 'kg' }, 0, { weightUnit: 'lb' }).sets_detail, [{ reps: 5, weight: 100, type: 'working' }, { reps: 3, weight: 120, type: 'working' }]);
  await assert.rejects(run('fitness_log_workout', { kind: 'strength', exercises: [{ name: 'bench', sets: [{ reps: 5, weight: 100, type: 'cluster' }] }] }, ctx), /type must be one of warmup, working, drop, failure/);
  await assert.rejects(run('fitness_log_workout', { kind: 'strength', exercises: [{ name: 'bench', sets: ['heavy'] }] }, ctx), /should look like/);
});

test('stats: working sets per week by muscle group; one lift\'s progress per session', async () => {
  const ctx = testContext();
  for (const [date, w, reps] of [['2026-10-01', 185, 8], ['2026-10-15', 195, 6], ['2026-11-10', 200, 5], ['2026-11-24', 205, 5]]) {
    await run('fitness_log_workout', { kind: 'strength', date, exercises: [{ name: 'Bench Press', sets: ['95x10 warmup', `${w}x${reps}`, `${w}x${reps}`, `${w}x${reps}`] }, { name: 'incline dumbbell press', sets: 3, reps: 10, weight: 60 }, { name: 'pull-ups', sets: 3, reps: [10, 8, 7] }] }, ctx);
  }
  const s = await run('fitness_stats', { since: '2026-11-18', until: '2026-11-24' }, ctx);
  assert.deepEqual(s.workouts.sets_per_week, { chest: 6, back: 3, triceps: 3, biceps: 1.5 });

  const p = (await run('fitness_stats', { exercise: 'bench' }, ctx)).exercise;
  assert.deepEqual([p.name, p.sessions, p.per, p.unit], ['Bench Press', 4, 'session', 'lb']);
  assert.deepEqual(p.columns, ['date', 'weight', 'reps', 'e1rm', 'sets', 'volume']);
  assert.deepEqual(p.rows[0], ['2026-10-01', 185, 8, 234.3, 3, 4440]);
  assert.deepEqual(p.rows.at(-1), ['2026-11-24', 205, 5, 239.2, 3, 3075]);
  assert.equal(p.e1rm_change, 4.9);
  assert.deepEqual(p.best_in_period, { date: '2026-11-24', weight: 205, reps: 5, e1rm: 239.2 });
  assert.deepEqual(p.all_time, { e1rm: { value: 239.2, date: '2026-11-24' }, weight: { value: 205, date: '2026-11-24' } });
  const month = (await run('fitness_stats', { exercise: 'bench press', period: 'month' }, ctx)).exercise;
  assert.equal(month.sessions, 2);
  const pull = (await run('fitness_stats', { exercise: 'pullups' }, ctx)).exercise;
  assert.deepEqual([pull.columns, pull.rows[0]], [['date', 'max_reps', 'sets'], ['2026-10-01', 10, 3]]);
  assert.equal((await run('fitness_stats', { exercise: 'incline' }, ctx)).exercise.name, 'incline dumbbell press', 'a unique lift containing the word');
  await assert.rejects(run('fitness_stats', { exercise: 'press' }, ctx), /could be Bench Press, incline dumbbell press/);
  await assert.rejects(run('fitness_stats', { exercise: 'snatch' }, ctx), /no lift called "snatch"/);
});

test('routines: save one, log it with the last weights, list them with when last done, delete', async () => {
  const ctx = testContext();
  await assert.rejects(run('fitness_log_workout', { routine: 'push day' }, ctx), /no routines saved yet/);
  const only = await run('fitness_log_workout', { save_routine: 'Push day', save_only: true, exercises: ['bench 3x8 at 185', 'overhead press 3x8 at 115', { name: 'lateral raises', sets: 3, reps: 15, weight: 20, superset: 'A' }] }, ctx);
  assert.deepEqual(only.routine.exercises, ['bench 3x8 @ 185 lb', 'overhead press 3x8 @ 115 lb', '[A] lateral raises 3x15 @ 20 lb']);
  assert.equal(await ctx.store.count('fitness', { type: 'workout' }), 0, 'nothing logged');

  // Bench done since, heavier and with set details: the routine takes those.
  await run('fitness_log_workout', { kind: 'strength', date: '2026-11-28', exercises: [{ name: 'Bench Press', sets: ['135x5 warmup', '195x8', '195x8', '195x7'] }] }, ctx);
  const done = await run('fitness_log_workout', { routine: 'push', duration_min: 55, exercises: [{ name: 'overhead press', sets: 3, reps: 8, weight: 120 }] }, ctx);
  assert.equal(done.routine, 'Push day');
  assert.deepEqual(done.entry.exercises.map((e) => [e.name, e.sets, e.weight]), [
    ['bench', '2x8 @ 195 lb, 1x7 @ 195 lb (+1 warm-up)', undefined], ['overhead press', 3, 120], ['lateral raises', 3, 20],
  ]);
  assert.equal(done.entry.exercises[2].superset, 'A');
  assert.match(done.message, /Logged strength \(Push day\)/);
  const rec = await ctx.store.get('fitness', done.entry.id);
  assert.deepEqual([rec.routine, rec.kind, rec.exercises[0].sets_detail.length], ['rt_push-day', 'strength', 4]);

  // Saving while logging replaces the routine of that name.
  const leg = await run('fitness_log_workout', { kind: 'strength', exercises: ['squat 5x5 at 225', 'rdl 3x8 at 185'], save_routine: 'leg day', date: '2026-11-30' }, ctx);
  assert.equal(leg.routine_saved, 'leg day');
  await run('fitness_log_workout', { save_routine: 'Leg Day', save_only: true, exercises: ['squat 5x5 at 235', 'rdl 3x8 at 185', 'leg press 3x10 at 360'] }, ctx);
  const routines = await ctx.store.list('fitness', { type: 'routine', all: true });
  assert.deepEqual(routines.map((x) => [x.id, x.exercises.length]).sort(), [['rt_leg-day', 3], ['rt_push-day', 3]]);

  const s = await run('fitness_suggest_workout', {}, ctx);
  assert.deepEqual(s.routines, [
    { name: 'leg day', exercises: 'squat, rdl, leg press', last_done: '2026-11-30' },
    { name: 'Push day', exercises: 'bench, overhead press, lateral raises', last_done: '2026-12-01' },
  ]);
  const bench = s.exercises.find((e) => e.exercise === 'bench');
  assert.equal(bench.best_e1rm, '247 lb');
  await assert.rejects(run('fitness_log_workout', { routine: 'pull day' }, ctx), /no routine named "pull day"; saved routines: leg day, Push day/);
  await assert.rejects(run('fitness_log_workout', { save_only: true, exercises: ['curls 3x10'] }, ctx), /save_only goes with save_routine/);
  await assert.rejects(run('fitness_update_entry', { id: 'last', type: 'routine', notes: 'x' }, ctx), /saving it again/);

  const del = await run('fitness_delete_entry', { id: 'leg', type: 'routine' }, ctx);
  assert.deepEqual(del.deleted, { id: 'rt_leg-day', type: 'routine', name: 'leg day' });
  assert.equal((await run('fitness_suggest_workout', {}, ctx)).routines.length, 1);
  assert.equal((await ctx.store.get('fitness', leg.entry.id)).routine, 'rt_leg-day', 'workouts keep what they were');
});

test('measurements: logged with or without a weigh-in, change since the last, in stats, corrected', async () => {
  const ctx = testContext();
  const first = await run('fitness_log_weight', { measurements: { waist: 35, Hips: '102 cm', biceps: 14.5 }, date: '2026-11-01', time: '7am' }, ctx);
  assert.deepEqual(first.measurement, { id: first.measurement.id, type: 'measurement', date: '2026-11-01', time: '07:00', waist: 35, hips: 40.2, arm: 14.5, unit: 'in' });
  assert.equal(first.entry, undefined, 'no weigh-in');
  assert.equal(first.measurement_change, undefined);

  const both = await run('fitness_log_weight', { weight: 180, body_fat_pct: 18, measurements: { waist: 34.5, hips: 40 } }, ctx);
  assert.deepEqual([both.entry.weight, both.entry.body_fat_pct], [180, 18], 'body fat stays on the weigh-in');
  assert.deepEqual(both.measurement_change, { since: '2026-11-01', waist: -0.5, hips: -0.2 });
  assert.match(both.message, /^Logged 180 lb\. .*Measured waist 34\.5 in \(-0\.5\), hips 40 in \(-0\.2\); changes since 2026-11-01\.$/);
  const bf = await run('fitness_log_weight', { body_fat_pct: 17.5, measurements: {} }, ctx).catch((e) => e);
  assert.equal(bf.measurement.body_fat_pct, 17.5, 'body fat alone is a measurement');

  const s = await run('fitness_stats', { since: '2026-11-01' }, ctx);
  assert.deepEqual(s.measurements.waist, { latest: 34.5, date: '2026-12-01', change: -0.5 });
  assert.deepEqual(s.measurements.arm, { latest: 14.5, date: '2026-11-01' });
  assert.equal(s.measurements.body_fat_pct.latest, 17.5);
  const day = await run('fitness_day_summary', {}, ctx);
  assert.equal(day.measurement.type, 'measurement');

  const fixed = await run('fitness_update_entry', { id: first.measurement.id, measurements: { waist: 35.5, arm: null }, measure_unit: 'cm' }, ctx);
  assert.deepEqual([fixed.entry.unit, fixed.entry.waist, fixed.entry.hips, fixed.entry.arm], ['cm', 35.5, 102.1, undefined]);
  assert.equal((await run('fitness_search', { type: 'measurement' }, ctx)).total, 3);
  await assert.rejects(run('fitness_log_weight', {}, ctx), /give weight, measurements or both/);
  await assert.rejects(run('fitness_log_weight', { measurements: { ankle: 9 } }, ctx), /not a body measurement/);
  await run('fitness_delete_entry', { id: first.measurement.id }, ctx);
  assert.equal(await ctx.store.get('fitness', first.measurement.id), null);
});

test('e1RM records on a hub that built its PRs before them: the backfill adds only those', async () => {
  const logged = testContext();
  for (let i = 0; i < 30; i++) {
    await run('fitness_log_workout', { kind: 'strength', date: addDays('2026-09-01', i * 2), exercises: [{ name: 'squat', sets: 3, reps: 3 + (i % 6), weight: 200 + i * 2 - (i % 6) * 5 }] }, logged);
  }
  const want = await prs(logged);
  assert.deepEqual(want.map((p) => p.id), ['pr_backsquat_e1rm', 'pr_backsquat_weight']);
  // As an existing hub: its weight records built, e1rm ones not yet.
  const hub = testContext();
  await hub.store.putMany('fitness', (await logged.store.list('fitness', { type: ['workout', 'pr'], all: true })).filter((r) => r.metric !== 'e1rm').map(strip));
  for (const name of ['fitness-workout-fields', 'fitness-prs', 'fitness-search-fold', 'fitness-food-memory', 'fitness-workout-sets']) {
    await hub.store.db.prepare("INSERT INTO hub_settings (key, value) VALUES (?, 'done')").bind(`backfill:${name}`).run();
  }
  for (let r = await runBackfills(hub.store.db, { backfills: domain.backfills, maxSteps: 50 }); r.pending; r = await runBackfills(hub.store.db, { backfills: domain.backfills, maxSteps: 50 })) {
    assert.deepEqual(r.errors, []);
  }
  assert.deepEqual(await prs(hub), want);
});

test('fasting: eating window and hours fasted from meal times, in day summaries and stats, against a 16:8 target', async () => {
  const ctx = testContext();
  const meal = (date, time, m) => run('fitness_log_meal', { date, ...(time ? { time } : {}), meal: m, items: [{ name: 'oats', calories: 300 }] }, ctx);
  await run('fitness_set_goals', { fasting: '16:8' }, ctx);
  assert.equal((await run('fitness_get_goals', {}, ctx)).goals.fasting_hours, 16);
  await assert.rejects(run('fitness_set_goals', { fasting: '16:6' }, ctx), /fasting must be like "16:8"/);
  await meal('2026-11-27', null, 'lunch'); // a past day without times
  await meal('2026-11-27', null, 'dinner');
  await meal('2026-11-28', '08:00', 'breakfast');
  await meal('2026-11-28', '20:00', 'dinner');
  await meal('2026-11-29', '12:00', 'lunch');
  await meal('2026-11-29', '15:00', 'snack');
  await meal('2026-11-29', '19:30', 'dinner');
  await meal('2026-11-30', '11:00', 'lunch');
  await meal('2026-11-30', '18:00', 'dinner');
  const day = async (date) => (await run('fitness_day_summary', { date }, ctx)).fasting;
  assert.deepEqual(await day('2026-11-27'), { note: 'meal times needed: at least two meals with a time' });
  // No fast before the first meal when the day before has no window: met by the eating window.
  assert.deepEqual(await day('2026-11-28'), { first_meal: '08:00', last_meal: '20:00', eating_window_h: 12, target: '16:8', met: false });
  assert.deepEqual(await day('2026-11-29'), { first_meal: '12:00', last_meal: '19:30', eating_window_h: 7.5, fasted_h: 16, target: '16:8', met: true });
  assert.deepEqual(await day('2026-11-30'), { first_meal: '11:00', last_meal: '18:00', eating_window_h: 7, fasted_h: 15.5, target: '16:8', met: false });
  // Today (10:00): the fast is known once the first meal is logged; the window is not over yet.
  assert.equal(await day('today'), undefined);
  await run('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'eggs', calories: 200 }] }, ctx);
  assert.deepEqual(await day('today'), { first_meal: '10:00', fasted_h: 16, target: '16:8', met: true });

  const s = await run('fitness_stats', { since: '2026-11-27', until: '2026-12-01' }, ctx);
  assert.deepEqual(s.nutrition.fasting, {
    days: 3, avg_first_meal: '10:20', avg_last_meal: '19:10', avg_eating_window_h: 8.8, avg_fasted_h: 15.8, target: '16:8', days_met: 1, days_without_times: 1,
  });
  // Without any meal times: said so.
  const none = await run('fitness_stats', { since: '2026-11-27', until: '2026-11-27' }, ctx);
  assert.deepEqual(none.nutrition.fasting, { days: 0, note: 'meal times needed: at least two meals a day with a time' });
  await run('fitness_set_goals', { fasting: null }, ctx);
  assert.equal((await day('2026-11-29')).target, undefined);
});

test('timeline: measurements are a line on their day, like weigh-ins', async () => {
  const ctx = testContext();
  await run('fitness_log_weight', { measurements: { waist: 34.5, hips: 40 }, body_fat_pct: 18 }, ctx);
  const entry = domain.timeline.find((e) => e.type === 'measurement');
  const [m] = await ctx.store.list('fitness', { type: 'measurement', limit: 1 });
  assert.equal(entry.line(m), 'Measured waist 34.5 in, hips 40 in, body fat 18%');
  assert.equal(entry.suggest, false);
});
// ---------- meal logging fixes (found logging from the phone, 2026-12-14) ----------

const foodRec = (ctx, name) => ctx.store.get('food', `fd_${foodKey(name)}`);

test('numbers given for an item win over food memory, estimated or not, and the answer says what memory had', async () => {
  const ctx = testContext();
  await run('fitness_log_meal', { meal: 'snack', date: '2026-11-29', items: [{ name: 'chicken tenders', quantity: '2', calories: 260, protein_g: 16, estimated: true }] }, ctx);
  // "2 chicken tenders, about 170": the owner's estimate, sent as estimated, is what gets logged.
  const r = await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'chicken tenders', quantity: '2', calories: 170, protein_g: 12, estimated: true }] }, ctx);
  assert.deepEqual([r.entry.items[0].calories, r.entry.items[0].protein_g, r.entry.totals.calories], [170, 12, 170]);
  assert.match(r.message, /Kept the numbers given: chicken tenders 170 kcal \(your history had 260\)/);
  // History follows the newest log: next time without numbers, 85 a tender.
  const next = await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'chicken tenders', quantity: '3' }] }, ctx);
  assert.equal(next.entry.items[0].calories, 255);
  // Over the owner's saved numbers too; those stay, and the answer says how to replace them.
  await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'protein bar', quantity: '1', calories: 210, protein_g: 20 }] }, ctx);
  const est = await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'protein bar', quantity: '1', calories: 250, estimated: true }] }, ctx);
  assert.deepEqual([est.entry.items[0].calories, est.entry.items[0].estimated], [250, true]);
  assert.match(est.message, /protein bar 250 kcal \(your saved numbers had 210: give them without estimated to replace those\)/);
  assert.equal((await foodRec(ctx, 'protein bar')).per_unit.calories, 210);
  // Close enough to what memory had: nothing to say.
  const close = await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'protein bar', quantity: '1', calories: 212, estimated: true }] }, ctx);
  assert.doesNotMatch(close.message, /Kept the numbers given/);
});

test('update entry: one item\'s new calories stick, estimated or not, by item or the full list', async () => {
  const ctx = testContext();
  await run('fitness_log_meal', { meal: 'breakfast', date: '2026-11-29', items: [{ name: 'bagel', quantity: '1', calories: 262, protein_g: 10 }] }, ctx);
  const m = await run('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'bagel', quantity: '1/2' }, { name: 'peanut butter', quantity: '1 tbsp', calories: 95, estimated: true }] }, ctx);
  assert.equal(m.entry.items[0].calories, 131);
  const u = await run('fitness_update_entry', { id: m.entry.id, item: { name: 'bagel', calories: 115, estimated: true } }, ctx);
  assert.deepEqual(u.entry.items.map((i) => i.calories), [115, 95]);
  let saved = await ctx.store.get('fitness', m.entry.id);
  assert.deepEqual([saved.items[0].calories, saved.totals.calories], [115, 210]);
  const v = await run('fitness_update_entry', { id: m.entry.id, items: [{ name: 'bagel', quantity: '1/2', calories: 120, estimated: true }, { name: 'peanut butter', quantity: '1 tbsp', calories: 95, estimated: true }] }, ctx);
  saved = await ctx.store.get('fitness', v.entry.id);
  assert.deepEqual([saved.items[0].calories, saved.totals.calories], [120, 215]);
  // The owner's own numbers for the bagel stay until they give new ones.
  assert.equal((await foodRec(ctx, 'bagel')).per_unit.calories, 262);
});

test('food macros: calories alone don\'t drop the protein a food had; a food with calories only is flagged until fixed', async () => {
  const ctx = testContext();
  const bar = 'Nature Valley Protein Peanut Butter Dark Chocolate chewy bar';
  await run('fitness_log_meal', { meal: 'snack', date: '2026-11-28', items: [{ name: bar, quantity: '1', calories: 190, protein_g: 10, carbs_g: 14, fat_g: 12 }] }, ctx);
  // Later the label's calories alone: the protein, carbs and fat the food had are kept.
  const again = await run('fitness_log_meal', { meal: 'snack', date: '2026-11-29', items: [{ name: bar, quantity: '1', calories: 190 }] }, ctx);
  assert.equal(again.entry.items[0].protein_g, 10);
  assert.deepEqual((await foodRec(ctx, bar)).per_unit, { calories: 190, protein_g: 10, carbs_g: 14, fat_g: 12 });
  const r = await run('fitness_log_meal', { meal: 'snack', items: [{ name: bar, quantity: '1' }] }, ctx);
  assert.deepEqual([r.entry.items[0].calories, r.entry.items[0].protein_g], [190, 10]);

  // A food saved with calories only: each log says so, instead of quietly counting 0 g protein.
  const other = 'Kirkland protein bar';
  const first = await run('fitness_log_meal', { meal: 'snack', items: [{ name: other, quantity: '1', calories: 190 }] }, ctx);
  assert.match(first.message, /No protein, carbs or fat for Kirkland protein bar/);
  const reused = await run('fitness_log_meal', { meal: 'snack', items: [{ name: other, quantity: '1' }] }, ctx);
  assert.match(reused.message, /No protein, carbs or fat for Kirkland protein bar/);
  // Fixed with the protein alone: the calories stay, the food keeps both, and later logs use them.
  const fixed = await run('fitness_update_entry', { id: reused.entry.id, item: { name: other, protein_g: 15 } }, ctx);
  assert.deepEqual([fixed.entry.items[0].calories, fixed.entry.items[0].protein_g], [190, 15]);
  assert.deepEqual((await foodRec(ctx, other)).per_unit, { calories: 190, protein_g: 15 });
  const later = await run('fitness_log_meal', { meal: 'snack', items: [{ name: other, quantity: '1' }] }, ctx);
  assert.equal(later.entry.items[0].protein_g, 15);
  assert.doesNotMatch(later.message, /No protein/);
});

test('combined items: one item naming two foods is flagged; repeat copies the numbers that were logged', async () => {
  const ctx = testContext();
  const combo = await run('fitness_log_meal', { meal: 'breakfast', date: '2026-11-29', items: [{ name: 'half bagel with 1 tbsp peanut butter', calories: 210, estimated: true }] }, ctx);
  assert.match(combo.message, /"half bagel with 1 tbsp peanut butter" looks like more than one food/);
  const dish = await run('fitness_log_meal', { meal: 'lunch', date: '2026-11-29', items: [{ name: 'mac and cheese', calories: 400, estimated: true }, { name: 'chicken with rice', calories: 500, estimated: true }] }, ctx);
  assert.doesNotMatch(dish.message, /more than one food/);
  // Yesterday's half bagel was given as 115, though the owner's bagel says 131 for a half.
  await run('fitness_log_meal', { meal: 'snack', date: '2026-11-29', items: [{ name: 'bagel', quantity: '1', calories: 262 }] }, ctx);
  await run('fitness_log_meal', { meal: 'breakfast', date: '2026-11-30', items: [{ name: 'bagel', quantity: '1/2', calories: 115, estimated: true }, { name: 'peanut butter', quantity: '1 tbsp', calories: 95, estimated: true }] }, ctx);
  const same = await run('fitness_log_meal', { repeat: 'yesterday', meal: 'breakfast' }, ctx);
  assert.deepEqual([same.entry.items.map((i) => i.calories), same.entry.totals.calories], [[115, 95], 210]);
});
test('meal left out: the time decides, and between meals a big plate or a restaurant meal is the nearer main meal', async () => {
  const ctx = testContext();
  const log = (time, items, extra = {}) => run('fitness_log_meal', { date: '2026-11-30', time, items, ...extra }, ctx).then((r) => r.entry.meal);
  assert.equal(await log('10:43', [{ name: 'bagel', calories: 130, estimated: true }]), 'breakfast');
  assert.equal(await log('12:46', [{ name: 'fajitas', calories: 690, estimated: true }]), 'lunch');
  // 15:22, a French dip with fries and lemonade: a meal, nearer lunch.
  assert.equal(await log('15:22', [{ name: 'French dip sandwich', calories: 800, estimated: true }, { name: 'fries', calories: 400, estimated: true }, { name: 'pink lemonade', calories: 180, estimated: true }]), 'lunch');
  // 16:08, two tenders: a snack at home, a meal from a restaurant (nearer dinner).
  assert.equal(await log('16:08', [{ name: 'chicken tenders', quantity: '2', calories: 170, estimated: true }]), 'snack');
  assert.equal(await log('16:08', [{ name: 'chicken tenders', quantity: '2', calories: 170, estimated: true }], { place: "Portillo's", new_place: true }), 'dinner');
  assert.equal(await log('16:26', [{ name: 'flan', calories: 220, estimated: true }]), 'snack');
  assert.equal(await log('16:45', [{ name: 'flan', calories: 220, estimated: true }]), 'dinner');
  assert.equal(await log('23:30', [{ name: 'popcorn', calories: 150, estimated: true }]), 'snack');
  assert.equal(await log('23:30', [{ name: 'pizza', quantity: '3 slices', calories: 850, estimated: true }]), 'dinner');
  // Said is said.
  assert.equal(await log('15:22', [{ name: 'pizza', calories: 850, estimated: true }], { meal: 'snack' }), 'snack');
});

test('workout check: a pace or speed no one could do, or too many kcal a minute, is flagged and sets no pace record', async () => {
  const ctx = testContext();
  // A treadmill photo's 71 minutes read as 17: 8 miles at 2:08 a mile.
  const bad = await run('fitness_log_workout', { kind: 'run', distance: 8, distance_unit: 'mi', duration_min: 17, calories_burned: 400 }, ctx);
  assert.match(bad.message, /Check: 8 mi in 17:00 is 2:08 \/mi/);
  assert.deepEqual(bad.check?.length, 1);
  assert.ok(!(await prs(ctx)).some((p) => p.metric === 'pace' || p.metric.startsWith('time_')), 'no pace or race record from it');
  // A bike console's 56:22 read as 5.6 minutes: 125 mph and 54 kcal a minute.
  const bike = await run('fitness_log_workout', { kind: 'cycle', distance: 11.7, distance_unit: 'mi', duration_min: 5.6, calories_burned: 300 }, ctx);
  assert.match(bike.message, /11\.7 mi in 5:36 is 125\.4 mph/);
  assert.match(bike.message, /300 kcal in 5:36 is 54 kcal a minute/);
  // Real ones pass without a word and set their records.
  const ok = await run('fitness_log_workout', { kind: 'run', distance: 2, distance_unit: 'mi', duration_min: 17.75, calories_burned: 236 }, ctx);
  assert.doesNotMatch(ok.message, /Check:/);
  assert.equal(ok.check, undefined);
  const ride = await run('fitness_log_workout', { kind: 'cycle', distance: 11.7, distance_unit: 'mi', duration_min: 56.4, calories_burned: 300 }, ctx);
  assert.doesNotMatch(ride.message, /Check:/);
  assert.ok((await prs(ctx)).some((p) => p.metric === 'pace'));
  assert.ok((await prs(ctx)).some((p) => p.metric === 'speed' && p.value === 12.4));
});

test('repeat: "yesterday\'s breakfast", "last lunch" and same_as; a combined name memory doesn\'t know is sent back to split', async () => {
  const ctx = testContext();
  await run('fitness_log_meal', { meal: 'breakfast', date: '2026-11-30', items: [{ name: 'bagel', quantity: '1/2', calories: 115, estimated: true }, { name: 'peanut butter', quantity: '1 tbsp', calories: 95, estimated: true }] }, ctx);
  await run('fitness_log_meal', { meal: 'lunch', date: '2026-11-30', items: [{ name: 'turkey sandwich', calories: 450, estimated: true }] }, ctx);
  const b = await run('fitness_log_meal', { repeat: "yesterday's breakfast" }, ctx);
  assert.deepEqual([b.entry.meal, b.entry.totals.calories], ['breakfast', 210]);
  const l = await run('fitness_log_meal', { same_as: 'last lunch' }, ctx);
  assert.deepEqual([l.entry.meal, l.entry.totals.calories], ['lunch', 450]);
  const s = await run('fitness_log_meal', { same_as: 'breakfast yesterday', meal: 'snack' }, ctx);
  assert.deepEqual([s.entry.meal, s.entry.totals.calories], ['snack', 210]);
  await assert.rejects(run('fitness_log_meal', { repeat: 'yesterday', same_as: 'last' }, ctx), /repeat or same_as/);
  await assert.rejects(run('fitness_log_meal', { items: [{ name: 'half bagel with 1 tbsp peanut butter' }] }, ctx), /more than one food: give each as its own item/);
});
