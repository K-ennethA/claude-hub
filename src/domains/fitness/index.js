// Fitness: calorie/macro tracking, workouts (with personal records), body weight, goals.
//
// Records (domain 'fitness'):
//   meal     { date, time?, meal, items: [{name, quantity?, calories, protein_g?, carbs_g?, fat_g?, fiber_g?, estimated?}], totals, estimated?, notes? }
//   workout  { date, time?, kind, duration_min?, exercises: [...], distance?, distance_unit?, calories_burned?, effort?, muscle_groups?, notes? }
//   weight   { date, time?, weight, unit, body_fat_pct?, notes? }
//   goals    id 'goals': { calories?, protein_g?, carbs_g?, fat_g?, fiber_g?, workouts_per_week?, target_weight?, weight_unit? }
// `date` is the owner's local day (YYYY-MM-DD); `time` is local HH:MM.
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { search } from '../../core/search.js';
import {
  round, num, bool, str, weightUnit, distanceUnit, weightQty, distanceQty, toKg, toKm, convertWeight, convertDistance,
  localParts, addDays, daysBetween, weekdayMon0, parseDay, resolveWhen, MEALS, mealName, mealFromTime, KINDS, CARDIO_KINDS,
  workoutKind, singularWords, exerciseKey, muscleGroupsFor, normalizeExercise, exerciseVolume, exerciseSummary,
} from './lib.js';

const D = 'fitness';
const GOALS_ID = 'goals';
const ENTRY_TYPES = ['meal', 'workout', 'weight'];
const MACROS = ['calories', 'protein_g', 'carbs_g', 'fat_g', 'fiber_g'];
const NUMBER_OR_STRING = ['number', 'string'];
const MUSCLE_GROUPS = ['chest', 'back', 'shoulders', 'biceps', 'triceps', 'legs', 'glutes', 'core', 'cardio'];

// ---------- shared helpers ----------

async function getGoals(ctx) {
  const g = await ctx.store.get(D, GOALS_ID);
  if (!g) return {};
  const { id, type, date, device, created_at, updated_at, ...rest } = g;
  return rest;
}

function prefsFrom(goals) {
  const weightUnitPref = goals.weight_unit || 'lb';
  return { weightUnit: weightUnitPref, distanceUnit: weightUnitPref === 'kg' ? 'km' : 'mi' };
}

const byWhenAsc = (a, b) =>
  (a.date || '').localeCompare(b.date || '') || (a.time || '').localeCompare(b.time || '') || (a.created_at || '').localeCompare(b.created_at || '');

function sumMacros(list) {
  const t = { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
  let fiber = 0;
  for (const x of list) {
    for (const k of ['calories', 'protein_g', 'carbs_g', 'fat_g']) t[k] += x[k] || 0;
    fiber += x.fiber_g || 0;
  }
  if (fiber) t.fiber_g = fiber;
  return roundMacros(t);
}
function roundMacros(t) {
  const out = {};
  for (const [k, v] of Object.entries(t)) out[k] = k === 'calories' ? Math.round(v) : round(v, 1);
  return out;
}

function goalMacros(goals) {
  const out = {};
  for (const k of MACROS) if (goals[k] !== undefined) out[k] = goals[k];
  return out;
}
function remainingOf(totals, goals) {
  const out = {};
  for (const [k, g] of Object.entries(goalMacros(goals))) out[k] = k === 'calories' ? Math.round(g - (totals[k] || 0)) : round(g - (totals[k] || 0), 1);
  return out;
}

const itemLabel = (it) => (it.quantity ? `${it.quantity} ${it.name}` : it.name);

function compactMeal(r) {
  const out = { id: r.id, type: 'meal', date: r.date };
  if (r.time) out.time = r.time;
  out.meal = r.meal;
  out.items = r.items.map((it) => {
    const o = { name: it.name };
    if (it.quantity) o.quantity = it.quantity;
    for (const k of MACROS) if (it[k] !== undefined) o[k] = it[k];
    if (it.estimated) o.estimated = true;
    return o;
  });
  out.totals = r.totals;
  if (r.estimated) out.estimated = true;
  if (r.notes) out.notes = r.notes;
  return out;
}
function mealLine(r) {
  return { id: r.id, ...(r.time ? { time: r.time } : {}), items: r.items.map(itemLabel).join(', '), calories: r.totals.calories, protein_g: r.totals.protein_g };
}

function compactWorkout(r, { full = false } = {}) {
  const out = { id: r.id, type: 'workout', date: r.date };
  if (r.time) out.time = r.time;
  out.kind = r.kind;
  for (const k of ['duration_min', 'distance', 'distance_unit', 'calories_burned', 'effort']) if (r[k] !== undefined) out[k] = r[k];
  if (full) {
    if (r.exercises?.length) out.exercises = r.exercises;
    if (r.muscle_groups?.length) out.muscle_groups = r.muscle_groups;
  } else if (r.exercises?.length) out.summary = r.exercises.map(exerciseSummary).join('; ');
  if (r.notes) out.notes = r.notes;
  return out;
}

function compactWeight(r) {
  const out = { id: r.id, type: 'weight', date: r.date };
  if (r.time) out.time = r.time;
  out.weight = r.weight;
  out.unit = r.unit;
  if (r.body_fat_pct !== undefined) out.body_fat_pct = r.body_fat_pct;
  if (r.notes) out.notes = r.notes;
  return out;
}

const compact = (r, opts) => (r.type === 'meal' ? compactMeal(r) : r.type === 'workout' ? compactWorkout(r, opts) : compactWeight(r));

/** Muscle groups a workout trained: explicit ones, else inferred from exercise names and kind. */
function workoutGroups(w) {
  const set = new Set((w.muscle_groups || []).map((g) => String(g).toLowerCase()));
  if (!set.size) for (const e of w.exercises || []) for (const g of muscleGroupsFor(e.name)) set.add(g);
  if (CARDIO_KINDS.has(w.kind)) set.add('cardio');
  return [...set];
}

async function dayStatus(ctx, date, goals) {
  const meals = await ctx.store.list(D, { type: 'meal', since: date, until: date });
  const totals = sumMacros(meals.map((m) => m.totals));
  const out = { date, meals_logged: meals.length, totals };
  if (Object.keys(goalMacros(goals)).length) {
    out.goals = goalMacros(goals);
    out.remaining = remainingOf(totals, goals);
  }
  return out;
}

/** "1240 kcal of 2200 (960 left), 80 g protein of 150." */
function dayMessage(day) {
  let s = `${day.totals.calories} kcal`;
  if (day.goals?.calories !== undefined) {
    const left = day.remaining.calories;
    s += ` of ${day.goals.calories} (${left >= 0 ? `${left} left` : `${-left} over`})`;
  }
  s += `, ${day.totals.protein_g} g protein`;
  if (day.goals?.protein_g !== undefined) s += ` of ${day.goals.protein_g}`;
  return `${s}.`;
}

/** Resolve an entry id, or "last" = most recently logged entry (optionally of a type). */
async function findEntry(ctx, id, type) {
  const t = type ? entryType(type) : undefined;
  if (/^(last|latest|previous|recent)$/i.test(String(id).trim())) {
    const all = await ctx.store.list(D, { type: t || ENTRY_TYPES });
    if (!all.length) throw new ToolError(`no ${t || 'fitness'} entries logged yet`);
    return all.reduce((a, b) => ((b.created_at || '') > (a.created_at || '') ? b : a));
  }
  const rec = await ctx.store.get(D, id);
  if (!rec || !ENTRY_TYPES.includes(rec.type)) throw new ToolError(`no meal, workout or weight entry with id "${id}"; use fitness_search or fitness_day_summary to find ids, or id "last"`);
  if (t && rec.type !== t) throw new ToolError(`entry ${id} is a ${rec.type}, not a ${t}`);
  return rec;
}

function entryType(v) {
  const k = String(v).trim().toLowerCase().replace(/s$/, '');
  const map = { meal: 'meal', food: 'meal', workout: 'workout', exercise: 'workout', weight: 'weight', 'weigh-in': 'weight', 'weigh in': 'weight', all: undefined, any: undefined, entry: undefined, entrie: undefined };
  if (k in map) return map[k];
  throw new ToolError(`type must be meal, workout or weight (got "${v}")`);
}

// ---------- normalizers (shared by log + update) ----------

function normalizeItems(items) {
  if (!Array.isArray(items) || !items.length) throw new ToolError('items must be a non-empty list like [{"name": "toast", "quantity": "2 slices", "calories": 160, "estimated": true}]');
  return items.map((it, i) => {
    const f = (k) => `items[${i}].${k}`;
    if (typeof it === 'string') throw new ToolError(`${f('')} should be an object like {"name": "${it}", "calories": 100, "estimated": true}: estimate calories and macros yourself if the owner didn't give them`);
    if (!it || typeof it !== 'object') throw new ToolError(`${f('')} should be an object`);
    const name = str(it.name ?? it.food, 120);
    if (!name) throw new ToolError(`${f('name')} is required`);
    const out = { name };
    const q = str(it.quantity ?? it.amount ?? it.serving, 60);
    if (q) out.quantity = q;
    out.calories = num(it.calories ?? it.kcal ?? it.cal, f('calories'), { min: 0, max: 10000 });
    if (out.calories === undefined) throw new ToolError(`${f('calories')} is missing for "${name}": estimate it and set estimated: true`);
    for (const [k, aliases] of [['protein_g', ['protein']], ['carbs_g', ['carbs', 'carbohydrates']], ['fat_g', ['fat']], ['fiber_g', ['fiber']]]) {
      const v = num(it[k] ?? aliases.map((a) => it[a]).find((x) => x !== undefined), f(k), { min: 0, max: 2000 });
      if (v !== undefined) out[k] = round(v, 1);
    }
    out.calories = Math.round(out.calories);
    if (bool(it.estimated)) out.estimated = true;
    return out;
  });
}

function buildMeal(input, ctx, existing) {
  const when = resolveWhen(ctx, input, existing);
  let meal = mealName(input.meal) || existing?.meal;
  if (!meal) {
    if (!when.time) throw new ToolError(`which meal was it? pass meal (${MEALS.join(', ')}) or a time when logging a past day`);
    meal = mealFromTime(when.time);
  }
  const items = input.items !== undefined ? normalizeItems(input.items) : existing.items;
  const rec = { ...(existing ? { id: existing.id } : {}), type: 'meal', date: when.date, time: when.time, meal, items, totals: sumMacros(items) };
  if (items.some((i) => i.estimated)) rec.estimated = true;
  const notes = input.notes !== undefined ? str(input.notes) : existing?.notes;
  if (notes) rec.notes = notes;
  return rec;
}

function buildWorkout(input, ctx, existing, prefs) {
  const when = resolveWhen(ctx, input, existing);
  const rec = { ...(existing ? { id: existing.id } : {}), type: 'workout', date: when.date, time: when.time };
  rec.kind = input.kind !== undefined ? workoutKind(input.kind) : existing.kind;
  const pick = (k) => (input[k] !== undefined ? input[k] : existing?.[k]);
  const dur = num(pick('duration_min'), 'duration_min', { min: 0, max: 1440 });
  if (dur !== undefined) rec.duration_min = dur;
  const ex = pick('exercises');
  if (ex !== undefined && ex !== null) {
    if (!Array.isArray(ex)) throw new ToolError('exercises must be a list');
    rec.exercises = ex.map((e, i) => normalizeExercise(e, i, prefs));
  }
  const d = distanceQty(pick('distance'), 'distance', { min: 0, max: 1000 });
  if (d.value !== undefined) {
    rec.distance = d.value;
    rec.distance_unit = distanceUnit(input.distance_unit) || d.unit || existing?.distance_unit || prefs.distanceUnit;
  }
  const cal = num(pick('calories_burned'), 'calories_burned', { min: 0, max: 10000 });
  if (cal !== undefined) rec.calories_burned = Math.round(cal);
  const effort = num(pick('effort'), 'effort', { min: 1, max: 10 });
  if (effort !== undefined) rec.effort = round(effort, 1);
  const mg = pick('muscle_groups');
  if (Array.isArray(mg) && mg.length) rec.muscle_groups = mg.map((g) => String(g).trim().toLowerCase()).filter(Boolean);
  const notes = str(pick('notes'));
  if (notes) rec.notes = notes;
  if (!rec.duration_min && !rec.exercises?.length && rec.distance === undefined)
    throw new ToolError('give at least duration_min, distance or exercises for the workout');
  return rec;
}

function buildWeight(input, ctx, existing, prefs) {
  const when = resolveWhen(ctx, input, existing);
  const raw = input.weight !== undefined ? input.weight : existing?.weight;
  const w = weightQty(raw, 'weight', { min: 1, max: 100000, required: true });
  const unit = weightUnit(input.unit) || w.unit || (input.weight === undefined ? existing?.unit : undefined) || prefs.weightUnit;
  const kg = toKg(w.value, unit);
  if (kg < 20 || kg > 400) throw new ToolError(`${w.value} ${unit} doesn't look like a body weight; check the number and unit (lb or kg)`);
  const rec = { ...(existing ? { id: existing.id } : {}), type: 'weight', date: when.date, time: when.time, weight: round(w.value, 1), unit };
  const bf = num(input.body_fat_pct !== undefined ? input.body_fat_pct : existing?.body_fat_pct, 'body_fat_pct', { min: 1, max: 75 });
  if (bf !== undefined) rec.body_fat_pct = round(bf, 1);
  const notes = str(input.notes !== undefined ? input.notes : existing?.notes);
  if (notes) rec.notes = notes;
  return rec;
}

// ---------- personal records ----------

/** Comparable metrics in a workout: heaviest weight, most reps (bodyweight), longest distance. */
function workoutMetrics(w) {
  const list = [...(w.exercises || [])];
  if (w.distance !== undefined) list.push({ name: w.kind, distance: w.distance, distance_unit: w.distance_unit });
  const out = [];
  for (const e of list) {
    const key = exerciseKey(e.name);
    if (e.weight > 0) out.push({ key, name: e.name, metric: 'weight', value: e.weight, unit: e.unit, cmp: toKg(e.weight, e.unit) });
    else if (e.reps !== undefined) {
      const reps = Array.isArray(e.reps) ? Math.max(0, ...e.reps) : e.reps;
      if (reps > 0) out.push({ key, name: e.name, metric: 'reps', value: reps, unit: 'reps', cmp: reps });
    }
    if (e.distance > 0) out.push({ key, name: e.name, metric: 'distance', value: e.distance, unit: e.distance_unit, cmp: toKm(e.distance, e.distance_unit) });
  }
  return out;
}

function convertMetric(m, cmpValue) {
  if (m.metric === 'weight') return round(convertWeight(cmpValue, 'kg', m.unit), 1);
  if (m.metric === 'distance') return round(convertDistance(cmpValue, 'km', m.unit), 2);
  return cmpValue;
}

/** Walk workouts oldest first; returns best-so-far per exercise+metric and every PR event. */
function prHistory(workouts) {
  const best = new Map();
  const events = [];
  for (const w of [...workouts].sort(byWhenAsc)) {
    const seen = new Map();
    for (const m of workoutMetrics(w)) {
      const id = `${m.key}|${m.metric}`;
      if (seen.has(id) && seen.get(id).cmp >= m.cmp) continue;
      seen.set(id, m);
    }
    for (const [id, m] of seen) {
      const prev = best.get(id);
      if (prev && m.cmp > prev.cmp + 1e-9) events.push({ date: w.date, exercise: m.name, metric: m.metric, value: m.value, unit: m.unit, previous: convertMetric(m, prev.cmp), workout_id: w.id });
      if (!prev || m.cmp > prev.cmp) best.set(id, { ...m, date: w.date });
    }
  }
  return { best, events };
}

// ---------- workout focus ----------

const FOCUS_SPLITS = [
  [/upper/, ['chest', 'back', 'shoulders', 'biceps', 'triceps']],
  [/lower/, ['legs', 'glutes']],
  [/push/, ['chest', 'shoulders', 'triceps']],
  [/pull/, ['back', 'biceps']],
  [/\barms?\b/, ['biceps', 'triceps']],
];
/**
 * (exerciseName) => boolean for a focus like "legs", "upper body", "push", "squat".
 * Splits match an exercise's primary muscle group (deadlifts aren't "upper body");
 * a named group or word matches any of its groups or words in its name.
 */
function focusMatcher(focus) {
  const f = String(focus ?? '').trim().toLowerCase();
  if (!f) return () => true;
  const split = FOCUS_SPLITS.find(([re]) => re.test(f));
  if (split) return (name) => split[1].includes(muscleGroupsFor(name)[0]);
  const words = new Set(singularWords(f).map((w) => ({ leg: 'legs', glute: 'glutes', bicep: 'biceps', tricep: 'triceps', shoulder: 'shoulders', ab: 'core' })[w] || w));
  if ([...words].some((w) => MUSCLE_GROUPS.includes(w))) return (name) => muscleGroupsFor(name).some((g) => words.has(g));
  return (name) => singularWords(name).some((t) => words.has(t));
}

// ---------- streaks ----------

/** Consecutive days ending today (or yesterday, if today has nothing yet) that appear in `days`. */
function currentStreak(days, today) {
  let d = days.has(today) ? today : addDays(today, -1);
  let n = 0;
  while (days.has(d)) {
    n++;
    d = addDays(d, -1);
  }
  return n;
}
function longestStreak(days, since, until) {
  let best = 0;
  let run = 0;
  for (let d = since; d <= until; d = addDays(d, 1)) {
    run = days.has(d) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

// ---------- shared tool input schemas ----------

const WHEN_INPUT = {
  date: { type: 'string', description: 'Day it happened: YYYY-MM-DD, "today", "yesterday", or an ISO date-time. Default: now in the owner\'s time zone.' },
  time: { type: 'string', description: 'Local time, e.g. "07:30" or "7:30pm". Default: now when the date is today.' },
};
const ITEM_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Food, e.g. "scrambled eggs"' },
    quantity: { type: 'string', description: 'Amount as said, e.g. "2", "1 cup", "2 slices"' },
    calories: { type: 'number', description: 'kcal for this quantity (estimate if not given)' },
    protein_g: { type: 'number' },
    carbs_g: { type: 'number' },
    fat_g: { type: 'number' },
    fiber_g: { type: 'number' },
    estimated: { type: 'boolean', description: 'true when you estimated the numbers rather than the owner/label giving them' },
  },
  required: ['name', 'calories'],
};
const EXERCISE_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'e.g. "bench press", "back squat", "pull-ups", "run"' },
    sets: { type: 'integer' },
    reps: { type: ['integer', 'array'], items: { type: 'integer' }, description: 'Reps per set, or a list of reps for each set, e.g. [8, 8, 6]' },
    weight: { type: 'number', description: 'Working (heaviest) weight; omit for bodyweight' },
    unit: { type: 'string', enum: ['lb', 'kg'], description: 'Weight unit (default: the owner\'s preferred unit, lb unless set)' },
    distance: { type: 'number' },
    distance_unit: { type: 'string', enum: ['mi', 'km', 'm', 'yd'] },
    duration_min: { type: 'number' },
    notes: { type: 'string' },
  },
  required: ['name'],
};
const WORKOUT_FIELDS = {
  kind: { type: 'string', description: `Activity: ${KINDS.join(', ')}; synonyms like "lifting", "running", "biking" are mapped; other activities are kept as said.` },
  duration_min: { type: NUMBER_OR_STRING, description: 'Total minutes' },
  exercises: { type: 'array', items: EXERCISE_SCHEMA, description: 'Exercises done. Strings like "bench 3x8 at 185" are also understood.' },
  distance: { type: NUMBER_OR_STRING, description: 'Total distance for runs/walks/rides/swims, e.g. 3.1 or "5 km"' },
  distance_unit: { type: 'string', description: 'mi, km, m or yd (default: mi if the owner uses lb, else km)' },
  calories_burned: { type: NUMBER_OR_STRING, description: 'kcal burned if known (e.g. from a watch)' },
  effort: { type: NUMBER_OR_STRING, description: 'Perceived effort 1-10' },
  muscle_groups: { type: 'array', items: { type: 'string' }, description: 'Optional, e.g. ["legs", "core"]. Inferred from exercise names when omitted.' },
};

// ---------- tools ----------

const logMeal = defineTool({
  name: 'fitness_log_meal',
  description:
    'Log food the owner ate, for calorie/macro tracking ("log 2 eggs and toast for breakfast"). Split it into items. ' +
    'If the owner does not give calories or macros, ESTIMATE them yourself from typical portions (calories required; protein_g, carbs_g, fat_g strongly preferred) and set estimated: true on those items. ' +
    'meal is inferred from the local time when omitted. Returns the saved entry (with id, for corrections via fitness_update_entry) and the day\'s running totals vs goals.',
  input: {
    items: { type: 'array', items: ITEM_SCHEMA, description: 'Foods eaten, one per item' },
    meal: { type: 'string', description: 'breakfast, lunch, dinner or snack (supper, brunch, dessert… are mapped). Default: from the time of day.' },
    ...WHEN_INPUT,
    notes: { type: 'string', description: 'e.g. restaurant name, how it felt' },
  },
  required: ['items'],
  handler: async (args, ctx) => {
    const goals = await getGoals(ctx);
    const entry = await ctx.store.put(D, buildMeal(args, ctx, null));
    const day = await dayStatus(ctx, entry.date, goals);
    const isToday = entry.date === localDate(ctx);
    const msg = `Logged ${entry.meal}: ${entry.items.map(itemLabel).join(', ')} (${entry.totals.calories} kcal${entry.estimated ? ', estimated' : ''}). ` +
      `${isToday ? 'Today' : entry.date}: ${dayMessage(day)}`;
    return { entry: compactMeal(entry), day, message: msg };
  },
});

const logWorkout = defineTool({
  name: 'fitness_log_workout',
  description:
    'Log a workout ("log my workout: bench 3x8 at 185, squats 5x5 at 225", "ran 3 miles in 28 minutes"). ' +
    'Put lifts in exercises (one per exercise, sets/reps/weight/unit); put a run/ride/swim distance in distance. ' +
    'Returns the saved entry, new personal records (heaviest weight, most bodyweight reps, longest distance vs all earlier workouts), and progress toward the weekly workout goal.',
  input: { ...WORKOUT_FIELDS, ...WHEN_INPUT, notes: { type: 'string' } },
  required: ['kind'],
  handler: async (args, ctx) => {
    const goals = await getGoals(ctx);
    const rec = buildWorkout(args, ctx, null, prefsFrom(goals));
    const history = await ctx.store.list(D, { type: 'workout' });
    const { best } = prHistory(history);
    const knownExercises = new Set([...best.keys()].map((k) => k.split('|')[0]));
    const top = new Map();
    for (const m of workoutMetrics(rec)) {
      const id = `${m.key}|${m.metric}`;
      if (!top.has(id) || top.get(id).cmp < m.cmp) top.set(id, m);
    }
    const prs = [];
    const firsts = new Set();
    for (const [id, m] of top) {
      if (!knownExercises.has(m.key)) firsts.add(m.name);
      const prev = best.get(id);
      if (prev && m.cmp > prev.cmp + 1e-9) prs.push({ exercise: m.name, metric: m.metric, value: m.value, unit: m.unit, previous: convertMetric(m, prev.cmp), previous_date: prev.date });
    }
    const entry = await ctx.store.put(D, rec);
    const today = localDate(ctx);
    const week = [...history, entry].filter((w) => w.date > addDays(today, -7) && w.date <= today).length;
    const out = { entry: compactWorkout(entry, { full: true }) };
    out.new_prs = prs;
    if (firsts.size) out.first_time = [...firsts];
    out.week = { workouts_last_7_days: week, ...(goals.workouts_per_week !== undefined ? { goal: goals.workouts_per_week } : {}) };
    let msg = `Logged ${entry.kind}${entry.duration_min ? ` (${entry.duration_min} min)` : ''}.`;
    if (prs.length) msg += ` New PR${prs.length > 1 ? 's' : ''}: ${prs.map((p) => `${p.exercise} ${p.value} ${p.unit} (was ${p.previous})`).join(', ')}.`;
    msg += ` ${week}${goals.workouts_per_week !== undefined ? ` of ${goals.workouts_per_week}` : ''} workout${week === 1 && goals.workouts_per_week === undefined ? '' : 's'} in the last 7 days.`;
    out.message = msg;
    return out;
  },
});

const logWeight = defineTool({
  name: 'fitness_log_weight',
  description:
    'Log a body-weight weigh-in ("I weighed 182.4 this morning"). weight may be a number or "182 lbs"/"82.5 kg"; unit accepts lb/lbs/pounds/kg (default: the owner\'s preferred unit, lb unless set in goals). ' +
    'Returns the entry, the change since the previous weigh-in, and distance to the target weight.',
  input: {
    weight: { type: NUMBER_OR_STRING, description: 'e.g. 182.4 or "82.5 kg"' },
    unit: { type: 'string', description: 'lb or kg (lbs, pounds, kilos accepted)' },
    body_fat_pct: { type: NUMBER_OR_STRING, description: 'Optional body fat %' },
    ...WHEN_INPUT,
    notes: { type: 'string' },
  },
  required: ['weight'],
  handler: async (args, ctx) => {
    const goals = await getGoals(ctx);
    const prefs = prefsFrom(goals);
    const rec = buildWeight(args, ctx, null, prefs);
    const before = (await ctx.store.list(D, { type: 'weight', until: rec.date })).sort(byWhenAsc).filter((w) => !rec.time || w.date < rec.date || (w.time || '') <= rec.time).pop();
    const entry = await ctx.store.put(D, rec);
    const out = { entry: compactWeight(entry) };
    let msg = `Logged ${entry.weight} ${entry.unit}.`;
    if (before) {
      const change = round(entry.weight - convertWeight(before.weight, before.unit, entry.unit), 1);
      out.previous = { date: before.date, weight: round(convertWeight(before.weight, before.unit, entry.unit), 1), unit: entry.unit };
      out.change = change;
      msg += ` ${change > 0 ? '+' : ''}${change} ${entry.unit} since ${before.date}.`;
    }
    if (goals.target_weight !== undefined) {
      const target = round(convertWeight(goals.target_weight, prefs.weightUnit, entry.unit), 1);
      out.target = target;
      out.to_go = round(entry.weight - target, 1);
      msg += ` ${Math.abs(out.to_go)} ${entry.unit} ${out.to_go > 0 ? 'above' : out.to_go < 0 ? 'below' : 'from'} target ${target}.`;
    }
    out.message = msg;
    return out;
  },
});

const GOAL_FIELDS = {
  calories: 'Daily calories (kcal)',
  protein_g: 'Daily protein grams',
  carbs_g: 'Daily carb grams',
  fat_g: 'Daily fat grams',
  fiber_g: 'Daily fiber grams',
  workouts_per_week: 'Workouts per week',
};
const setGoals = defineTool({
  name: 'fitness_set_goals',
  description:
    'Set or change the owner\'s daily nutrition targets, weekly workout target, target body weight and preferred weight unit. ' +
    'Only the fields given change; pass null to clear one. Returns all goals.',
  input: {
    ...Object.fromEntries(Object.entries(GOAL_FIELDS).map(([k, d]) => [k, { type: ['number', 'string', 'null'], description: d }])),
    target_weight: { type: ['number', 'string', 'null'], description: 'Target body weight, e.g. 175 or "80 kg"' },
    weight_unit: { type: 'string', description: 'Preferred unit for body weight and lifts: lb or kg' },
  },
  handler: async (args, ctx) => {
    const current = await getGoals(ctx);
    const next = { ...current };
    if (args.weight_unit !== undefined) {
      const u = weightUnit(args.weight_unit, 'weight_unit');
      if (next.target_weight !== undefined && current.weight_unit && current.weight_unit !== u) next.target_weight = round(convertWeight(next.target_weight, current.weight_unit, u), 1);
      next.weight_unit = u;
    }
    for (const k of Object.keys(GOAL_FIELDS)) {
      if (args[k] === undefined) continue;
      if (args[k] === null) delete next[k];
      else next[k] = num(args[k], k, { min: 0, max: k === 'workouts_per_week' ? 21 : k === 'calories' ? 20000 : 2000 });
    }
    if (args.target_weight === null) delete next.target_weight;
    else if (args.target_weight !== undefined) {
      const w = weightQty(args.target_weight, 'target_weight', { min: 1, max: 1500, required: true });
      const unit = w.unit || next.weight_unit || 'lb';
      if (!next.weight_unit) next.weight_unit = unit;
      next.target_weight = round(convertWeight(w.value, unit, next.weight_unit), 1);
    }
    const saved = await ctx.store.put(D, { ...next, id: GOALS_ID, type: 'goals' });
    return { goals: await getGoals(ctx), updated_at: saved.updated_at };
  },
});

const getGoalsTool = defineTool({
  name: 'fitness_get_goals',
  description: 'The owner\'s fitness goals (daily calories/macros, workouts per week, target weight, preferred unit) and their latest weigh-in.',
  input: {},
  readOnly: true,
  handler: async (_args, ctx) => {
    const goals = await getGoals(ctx);
    const out = { goals: Object.keys(goals).length ? goals : null };
    if (!out.goals) out.hint = 'No goals set yet. Use fitness_set_goals.';
    const latest = (await ctx.store.list(D, { type: 'weight', limit: 50 })).sort(byWhenAsc).pop();
    if (latest) out.latest_weight = { date: latest.date, weight: latest.weight, unit: latest.unit };
    return out;
  },
});

const daySummary = defineTool({
  name: 'fitness_day_summary',
  description:
    'Everything logged for one day (default today): calories/macros per meal and in total vs goals, remaining calories, workouts and calories burned, weigh-in. ' +
    'Use for "how am I doing today", "what did I eat yesterday", "how many calories do I have left". Entry ids are included for corrections.',
  input: { date: { type: 'string', description: 'YYYY-MM-DD, "today" or "yesterday". Default: today.' } },
  readOnly: true,
  handler: async (args, ctx) => {
    const date = parseDay(args.date, ctx, 'date') || localDate(ctx);
    const goals = await getGoals(ctx);
    const recs = (await ctx.store.list(D, { type: ENTRY_TYPES, since: date, until: date })).sort(byWhenAsc);
    const meals = recs.filter((r) => r.type === 'meal');
    const workouts = recs.filter((r) => r.type === 'workout');
    const weights = recs.filter((r) => r.type === 'weight');
    const byMeal = {};
    for (const m of MEALS) {
      const list = meals.filter((x) => x.meal === m);
      if (list.length) byMeal[m] = { ...sumMacros(list.map((x) => x.totals)), entries: list.map(mealLine) };
    }
    const totals = sumMacros(meals.map((m) => m.totals));
    const out = { date, meals: byMeal, totals };
    if (Object.keys(goalMacros(goals)).length) {
      out.goals = goalMacros(goals);
      out.remaining = remainingOf(totals, goals);
    }
    if (meals.some((m) => m.estimated)) out.includes_estimates = true;
    out.workouts = workouts.map((w) => compactWorkout(w));
    const burned = workouts.reduce((s, w) => s + (w.calories_burned || 0), 0);
    if (burned) {
      out.calories_burned = burned;
      out.net_calories = totals.calories - burned;
      if (goals.calories !== undefined) out.remaining_with_exercise = goals.calories - totals.calories + burned;
    }
    if (weights.length) out.weight = compactWeight(weights[weights.length - 1]);
    const isToday = date === localDate(ctx);
    out.message = `${isToday ? 'Today' : date}: ${meals.length} meal entr${meals.length === 1 ? 'y' : 'ies'}, ${dayMessage(out)}` +
      (workouts.length ? ` ${workouts.length} workout${workouts.length > 1 ? 's' : ''}: ${workouts.map((w) => w.kind).join(', ')}.` : ' No workouts.');
    return out;
  },
});

const stats = defineTool({
  name: 'fitness_stats',
  description:
    'Trends over a period: average daily calories/macros on logged days vs goals, days logged and logging streaks, workouts by kind, minutes, lifting volume and distance, workout-week streak, weight trend, and PRs set in the period. ' +
    'period: week (last 7 days), month (last 30), year (last 365), or give since/until for a custom range (e.g. a calendar month).',
  input: {
    period: { type: 'string', enum: ['week', 'month', 'year', 'custom'], description: 'Default week' },
    since: { type: 'string', description: 'YYYY-MM-DD (custom range start)' },
    until: { type: 'string', description: 'YYYY-MM-DD (custom range end, inclusive; default today)' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const today = localDate(ctx);
    const span = { week: 7, month: 30, year: 365 }[args.period || 'week'] ?? 7;
    const until = parseDay(args.until, ctx, 'until') || today;
    const since = parseDay(args.since, ctx, 'since') || addDays(until, -(span - 1));
    if (since > until) throw new ToolError('since must be on or before until');
    const days = daysBetween(since, until) + 1;
    const goals = await getGoals(ctx);
    const prefs = prefsFrom(goals);

    const allMeals = await ctx.store.list(D, { type: 'meal', since: addDays(until, -400), until });
    const meals = allMeals.filter((m) => m.date >= since);
    const perDay = new Map();
    for (const m of meals) perDay.set(m.date, [...(perDay.get(m.date) || []), m.totals]);
    const dayTotals = [...perDay.values()].map(sumMacros);
    const nutrition = { days_logged: perDay.size, days_in_period: days };
    if (dayTotals.length) {
      const avg = {};
      for (const k of ['calories', 'protein_g', 'carbs_g', 'fat_g']) avg[k] = dayTotals.reduce((s, t) => s + (t[k] || 0), 0) / dayTotals.length;
      nutrition.avg_per_logged_day = roundMacros(avg);
      if (goals.calories !== undefined) {
        nutrition.days_over_calorie_goal = dayTotals.filter((t) => t.calories > goals.calories).length;
        nutrition.avg_vs_calorie_goal = Math.round(avg.calories - goals.calories);
      }
      if (goals.protein_g !== undefined) nutrition.days_hit_protein_goal = dayTotals.filter((t) => t.protein_g >= goals.protein_g).length;
    }
    if (Object.keys(goalMacros(goals)).length) nutrition.goals = goalMacros(goals);
    const mealDays = new Set(allMeals.map((m) => m.date));
    nutrition.logging_streak = { current: currentStreak(mealDays, today), longest_in_period: longestStreak(mealDays, since, until) };

    const allWorkouts = await ctx.store.list(D, { type: 'workout' });
    const workouts = allWorkouts.filter((w) => w.date >= since && w.date <= until);
    const byKind = {};
    let minutes = 0;
    let volumeKg = 0;
    let distanceKm = 0;
    let burned = 0;
    for (const w of workouts) {
      byKind[w.kind] = (byKind[w.kind] || 0) + 1;
      minutes += w.duration_min || 0;
      burned += w.calories_burned || 0;
      for (const e of w.exercises || []) {
        volumeKg += toKg(exerciseVolume(e), e.unit);
        if (e.distance) distanceKm += toKm(e.distance, e.distance_unit);
      }
      if (w.distance) distanceKm += toKm(w.distance, w.distance_unit);
    }
    const wDays = new Set(allWorkouts.map((w) => w.date));
    const training = {
      count: workouts.length,
      by_kind: byKind,
      days_trained: new Set(workouts.map((w) => w.date)).size,
      total_minutes: Math.round(minutes),
      avg_per_week: round((workouts.length / days) * 7, 1),
    };
    if (volumeKg) training.lifting_volume = { value: Math.round(volumeKg / toKg(1, prefs.weightUnit)), unit: prefs.weightUnit };
    if (distanceKm) training.distance = { value: round(convertDistance(distanceKm, 'km', prefs.distanceUnit), 1), unit: prefs.distanceUnit };
    if (burned) training.calories_burned = burned;
    training.consecutive_days_streak = currentStreak(wDays, today);
    if (goals.workouts_per_week !== undefined) {
      training.goal_per_week = goals.workouts_per_week;
      // Complete Mon-Sun weeks in a row meeting the goal, counting back from last week.
      const thisMonday = addDays(today, -weekdayMon0(today));
      training.this_week_so_far = allWorkouts.filter((w) => w.date >= thisMonday && w.date <= today).length;
      let streak = 0;
      for (let mon = addDays(thisMonday, -7); streak < 520; mon = addDays(mon, -7)) {
        const n = allWorkouts.filter((w) => w.date >= mon && w.date <= addDays(mon, 6)).length;
        if (n < goals.workouts_per_week) break;
        streak++;
      }
      training.weeks_meeting_goal_streak = streak;
    }
    const { events } = prHistory(allWorkouts);
    const prs = events.filter((e) => e.date >= since && e.date <= until).map(({ workout_id, ...e }) => e);

    const weights = (await ctx.store.list(D, { type: 'weight', since, until })).sort(byWhenAsc);
    let weight = null;
    if (weights.length) {
      const u = prefs.weightUnit;
      const vals = weights.map((w) => ({ date: w.date, v: round(convertWeight(w.weight, w.unit, u), 1) }));
      const first = vals[0];
      const last = vals[vals.length - 1];
      weight = {
        unit: u, entries: vals.length, start: { date: first.date, weight: first.v }, latest: { date: last.date, weight: last.v },
        change: round(last.v - first.v, 1), min: Math.min(...vals.map((x) => x.v)), max: Math.max(...vals.map((x) => x.v)),
      };
      const spanDays = daysBetween(first.date, last.date);
      if (spanDays >= 7) weight.per_week = round(((last.v - first.v) / spanDays) * 7, 2);
      if (goals.target_weight !== undefined) {
        weight.target = goals.target_weight;
        weight.to_go = round(last.v - goals.target_weight, 1);
      }
    }
    return { since, until, nutrition, workouts: training, prs, weight };
  },
});

const searchTool = defineTool({
  name: 'fitness_search',
  description:
    'Search the owner\'s meals, workouts and weigh-ins by text, type and date range: "when did I last do squats", "pizza this month", "runs over the summer", "weigh-ins since June". ' +
    'Results are newest first among equally good matches, each with days_ago and its id.',
  input: {
    query: { type: 'string', description: 'Key words to match in foods, exercises, workout kind, muscle groups, meal name and notes, e.g. "squat" or "pizza". Omit to list by date.' },
    type: { type: 'string', description: 'meal, workout or weight (default all)' },
    since: { type: 'string', description: 'YYYY-MM-DD or "yesterday"' },
    until: { type: 'string', description: 'YYYY-MM-DD, inclusive' },
    meal: { type: 'string', description: 'Only this meal: breakfast, lunch, dinner, snack' },
    kind: { type: 'string', description: 'Only this workout kind, e.g. run, strength' },
    sort: { type: 'string', enum: ['relevance', 'newest', 'oldest'] },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 25' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const type = args.type ? entryType(args.type) : undefined;
    const since = parseDay(args.since, ctx, 'since');
    const until = parseDay(args.until, ctx, 'until');
    const filters = {};
    if (args.meal) filters.meal = mealName(args.meal);
    if (args.kind) filters.kind = workoutKind(args.kind);
    const types = type ? [type] : filters.meal ? ['meal'] : filters.kind ? ['workout'] : ENTRY_TYPES;
    const recs = await ctx.store.list(D, { type: types, since, until });
    const textOf = (r) => {
      const parts = [r.type, r.meal, r.kind, r.notes];
      for (const it of r.items || []) parts.push(it.name, it.quantity);
      for (const e of r.exercises || []) parts.push(e.name, e.notes);
      for (const g of r.type === 'workout' ? workoutGroups(r) : []) parts.push(g);
      const s = parts.filter(Boolean).join(' ');
      return `${s} ${singularWords(s).join(' ')}`;
    };
    const query = args.query ? singularWords(args.query).join(' ') : undefined;
    const hits = search(recs.map((r) => ({ ...r, _text: textOf(r) })), {
      query, fields: ['_text'], filters, limit: args.limit ?? 25, sort: args.sort,
    });
    const today = localDate(ctx);
    const results = hits.map((r) => ({ ...compact(r), days_ago: daysBetween(r.date, today), ...(r._score !== undefined ? { score: r._score } : {}) }));
    return { count: results.length, results };
  },
});

const suggestWorkout = defineTool({
  name: 'fitness_suggest_workout',
  description:
    'Gather the owner\'s recent training to recommend today\'s workout ("what should I do today?", "plan my leg day"). Returns recent workouts, days since each muscle group and activity was trained, ' +
    'weekly goal progress, consecutive training days, recent PRs, and recent working sets per exercise. YOU then propose the workout using the guidance; respect any time, equipment or focus the owner mentions.',
  input: {
    focus: { type: 'string', description: 'Optional focus, e.g. "legs", "cardio", "upper body": filters the exercise history' },
    lookback_days: { type: 'integer', minimum: 7, maximum: 180, description: 'History window, default 28' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const today = localDate(ctx);
    const lookback = args.lookback_days ?? 28;
    const since = addDays(today, -(lookback - 1));
    const goals = await getGoals(ctx);
    const all = (await ctx.store.list(D, { type: 'workout' })).sort(byWhenAsc);
    const recent = all.filter((w) => w.date >= since && w.date <= today);

    const groups = {};
    for (const g of MUSCLE_GROUPS) groups[g] = { last: null, days_since: null, sessions_7d: 0 };
    const kinds = {};
    for (const w of all.filter((x) => x.date <= today)) {
      const ago = daysBetween(w.date, today);
      for (const g of workoutGroups(w)) {
        groups[g] ??= { last: null, days_since: null, sessions_7d: 0 };
        groups[g].last = w.date;
        groups[g].days_since = ago;
        if (ago < 7) groups[g].sessions_7d++;
      }
      kinds[w.kind] ??= { last: null, days_since: null, count_in_window: 0 };
      kinds[w.kind].last = w.date;
      kinds[w.kind].days_since = ago;
      if (w.date >= since) kinds[w.kind].count_in_window++;
    }

    // Latest working set and best per exercise, most recently trained first.
    const matchesFocus = focusMatcher(args.focus);
    const { best, events } = prHistory(all);
    const exMap = new Map();
    for (const w of recent) {
      for (const e of w.exercises || []) {
        const key = exerciseKey(e.name);
        if (!matchesFocus(e.name)) continue;
        const prev = exMap.get(key);
        exMap.set(key, { exercise: e.name, last_date: w.date, last: exerciseSummary(e), times_in_window: (prev?.times_in_window || 0) + 1, ...(w.effort ? { last_effort: w.effort } : {}) });
      }
    }
    const exercises = [...exMap.entries()].map(([key, x]) => {
      const b = best.get(`${key}|weight`);
      return b ? { ...x, best_weight: `${b.value} ${b.unit}` } : x;
    }).sort((a, b) => b.last_date.localeCompare(a.last_date)).slice(0, 20);

    const wDays = new Set(all.map((w) => w.date));
    const yesterdayStreak = currentStreak(wDays, addDays(today, -1));
    const last = all.filter((w) => w.date <= today).pop();
    const doneToday = all.filter((w) => w.date === today).map((w) => compactWorkout(w));
    const week = all.filter((w) => w.date > addDays(today, -7) && w.date <= today).length;
    const out = {
      today,
      done_today: doneToday,
      week: { workouts_last_7_days: week, ...(goals.workouts_per_week !== undefined ? { goal: goals.workouts_per_week, remaining: Math.max(0, goals.workouts_per_week - week) } : {}) },
      consecutive_days_trained_before_today: yesterdayStreak,
      last_workout: last ? { ...compactWorkout(last), days_ago: daysBetween(last.date, today) } : null,
      muscle_groups: groups,
      kinds,
      exercises,
      recent_workouts: recent.slice(-10).reverse().map((w) => compactWorkout(w)),
      recent_prs: events.filter((e) => e.date >= addDays(today, -30)).map(({ workout_id, ...e }) => e).slice(-10),
      guidance:
        'Propose one workout for today. Prioritize muscle groups/activities with the most days_since (null = not in history), avoid groups trained in the last 48h, ' +
        'and keep the owner on pace for the weekly goal. For lifts, base weights on the "last" working sets: add a small increment (about 2.5-5%) when last_effort was 7 or lower or reps were completed, hold otherwise. ' +
        'Suggest rest or light mobility/cardio after 3+ consecutive training days or a last effort of 9-10. If done_today is not empty, suggest something complementary or rest. ' +
        'Ask about available time and equipment if unknown; you may suggest exercises outside the history.',
    };
    if (!all.length) out.note = 'No workouts logged yet: ask about goals, experience and equipment, then suggest a beginner-friendly session.';
    return out;
  },
});

const UPDATE_INPUT = {
  id: { type: 'string', description: 'Entry id from a log/search/day summary result, or "last" for the most recently logged entry (narrow with type)' },
  type: { type: 'string', description: 'meal, workout or weight; used with id "last"' },
  ...WHEN_INPUT,
  notes: { type: ['string', 'null'], description: 'New notes (null clears)' },
  items: { type: 'array', items: ITEM_SCHEMA, description: 'Meal: the FULL corrected item list (replaces all items)' },
  meal: { type: 'string', description: 'Meal: breakfast, lunch, dinner or snack' },
  ...Object.fromEntries(Object.entries(WORKOUT_FIELDS).map(([k, v]) => [k, { ...v, description: `Workout: ${v.description || k}` }])),
  weight: { type: NUMBER_OR_STRING, description: 'Weigh-in: corrected weight' },
  unit: { type: 'string', description: 'Weigh-in: lb or kg' },
  body_fat_pct: { type: NUMBER_OR_STRING, description: 'Weigh-in: body fat %' },
};
const FIELDS_BY_TYPE = {
  meal: ['items', 'meal'],
  workout: Object.keys(WORKOUT_FIELDS),
  weight: ['weight', 'unit', 'body_fat_pct'],
};

const updateEntry = defineTool({
  name: 'fitness_update_entry',
  description:
    'Correct a logged meal, workout or weigh-in ("actually that was 2 slices", "make that 225 not 25", "that was yesterday"). Only the fields given change; ' +
    'for meals pass the full corrected items list (re-estimate calories for changed quantities). Use id "last" (with type) for the entry just logged.',
  input: UPDATE_INPUT,
  required: ['id'],
  handler: async (args, ctx) => {
    const existing = await findEntry(ctx, args.id, args.type);
    const own = new Set(FIELDS_BY_TYPE[existing.type]);
    const wrong = Object.keys(FIELDS_BY_TYPE).filter((t) => t !== existing.type).flatMap((t) => FIELDS_BY_TYPE[t]).filter((k) => args[k] !== undefined && !own.has(k));
    if (wrong.length) throw new ToolError(`${wrong.join(', ')} can't be set on a ${existing.type} entry`);
    const goals = await getGoals(ctx);
    const prefs = prefsFrom(goals);
    const input = { ...args };
    delete input.id;
    delete input.type;
    if (Object.keys(input).every((k) => input[k] === undefined)) throw new ToolError('nothing to change: pass the corrected fields');
    const base = { ...existing };
    if (input.notes === null) {
      delete base.notes; // null clears notes
      delete input.notes;
    }
    const build = { meal: buildMeal, workout: buildWorkout, weight: buildWeight }[existing.type];
    const rec = build(input, ctx, base, prefs);
    const saved = await ctx.store.put(D, rec);
    const out = { entry: compact(saved, { full: true }) };
    if (saved.type === 'meal') {
      out.day = await dayStatus(ctx, saved.date, goals);
      if (existing.date !== saved.date) out.previous_day = await dayStatus(ctx, existing.date, goals);
    }
    out.message = `Updated ${saved.type} ${saved.id}.`;
    return out;
  },
});

const deleteEntry = defineTool({
  name: 'fitness_delete_entry',
  description: 'Delete a logged meal, workout or weigh-in by id (or id "last" with an optional type for the one just logged). Returns what was deleted.',
  input: {
    id: { type: 'string', description: 'Entry id, or "last"' },
    type: { type: 'string', description: 'meal, workout or weight; used with id "last"' },
  },
  required: ['id'],
  handler: async (args, ctx) => {
    const rec = await findEntry(ctx, args.id, args.type);
    await ctx.store.remove(D, rec.id);
    const out = { deleted: compact(rec) };
    if (rec.type === 'meal') out.day = await dayStatus(ctx, rec.date, await getGoals(ctx));
    return out;
  },
});

export default {
  name: 'fitness',
  description:
    'Calorie/macro tracking (log meals with estimated nutrition), workouts with personal records, body weight, goals, daily summaries, trends, history search and workout suggestions.',
  tools: [logMeal, logWorkout, logWeight, setGoals, getGoalsTool, daySummary, stats, searchTool, suggestWorkout, updateEntry, deleteEntry],
};
