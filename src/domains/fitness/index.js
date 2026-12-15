// Fitness: calorie/macro tracking, workouts (with personal records), body weight, goals.
//
// Records (domain 'fitness'):
//   meal     { date, time?, meal, items: [{name, quantity?, calories, protein_g?, carbs_g?, fat_g?, fiber_g?, sugar_g?, sat_fat_g?, sodium_mg?,
//              estimated?, grams?, food?, amount?, unit?, src?, matched?}], foods: [food ids], totals, estimated?, notes? }
//            Each item's `food` is a food record (domain food, src/domains/food/memory.js) and `amount` its
//            amount in that food's `unit`; nutrition the owner did not give comes from that memory.
//            `matched`: the name of the owner's food it was taken for ("bagel" as their Sara Lee bagel).
//   workout  { date, time?, kind, duration_min?, exercises: [...], distance?, distance_unit?, calories_burned?, effort?, muscle_groups?, notes?, routine?,
//              derived at save time: exercise_keys, groups, group_sets, volume_kg?, distance_km? }
//            An exercise: { name, sets?, reps? (number or per set), weight? (heaviest working), unit?, rpe?, superset?, distance?, duration_min?,
//              sets_detail?: [{ reps, weight?, type: warmup|working|drop|failure, rpe? }] }. With sets_detail, sets/reps/weight
//              describe the working sets, so warm-ups never count toward PRs, volume or sets per muscle group.
//   weight   { date, time?, weight, unit, body_fat_pct?, notes? }
//   measurement { date, time?, unit: in|cm, waist?, hips?, chest?, neck?, shoulders?, arm?, forearm?, thigh?, calf?, body_fat_pct?, notes? }
//   routine  id 'rt_<name slug>': a saved workout template { name, kind, exercises: [...] } (a catalog: read whole)
//   goals    id 'goals': { calories?, protein_g?, carbs_g?, fat_g?, fiber_g?, sugar_g?, sat_fat_g?, sodium_mg?, workouts_per_week?, target_weight?, weight_unit?,
//              weekly_rate? (weight change per week wanted, negative to lose), by_weekday?: { sat: { calories: 2600 }, ... },
//              fasting_hours? (a daily fasting target: 16 is 16:8) }
//   pr       id 'pr_<exercise key>_<metric>': the best so far, derived from workouts
//            { date, key, metric: weight|e1rm|reps|distance|pace|speed|time_<race>, exercise, value, unit,
//              cmp (kg/km/reps; km/h for pace, speed and race times, so higher is better), workout_id, previous?, previous_date? }
//            pace ("9:02" per "/mi") and speed (rides, mph) come from distance + duration_min; time_1mi, time_5k,
//            time_10k, time_half and time_marathon from runs within 2.5% of that distance (lib.js RACES).
//            A workout's pace is not stored: answers work it out from distance and duration_min.
// `date` is the owner's local day (YYYY-MM-DD); `time` is local HH:MM.
// A workout done with someone is linked `with` them (src/core/people.js); the record has no names.
// A meal logged with a place or recipe is linked `same_event` to the visit or cook it also logged.
//
// Meals, workouts and weigh-ins are logs: they are read by date window, limit, latest or totals
// computed in SQL, never whole (docs/DATA-MODEL.md, section 3). `pr` records and the derived
// workout fields are written in the same batch as the workout, and built for existing hubs by
// the backfills at the bottom of this file.
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { search, fold } from '../../core/search.js';
import { foldBackfill } from '../../core/backfill.js';
import { newId } from '../../core/store.js';
import { withInput, withPeople, putWithPeople, newPeople } from '../../core/people.js';
import { tripInput, onTrip, addedTo } from '../../core/lists.js';
import {
  round, num, bool, str, weightUnit, distanceUnit, weightQty, distanceQty, toKg, toKm, convertWeight, convertDistance,
  localParts, addDays, daysBetween, weekdayMon0, parseDay, resolveWhen, MEALS, mealName, mealFromTime, KINDS, CARDIO_KINDS,
  workoutKind, singularWords, exerciseKey, muscleGroupsFor, normalizeExercise, exerciseVolume, exerciseSummary,
  bestSet, groupSets, emaTrend, weekdayList, weekdayOf, WEEKDAYS, SET_TYPES, setsLine,
  knownKind, clock as raceClock, paceText, paceOf, paceSeconds, MIN_PACE_KM, RACES, raceFor, MAX_DISTANCE, checkDistance,
  implausiblePace, implausibleBurn, MEAL_KCAL,
} from './lib.js';
import { remember, forget, undoneMeals, foodsOf, memoryMessage, foodMemoryBackfill, foodKey, perUnitOf, scale, amountIn, parseQuantity } from '../food/memory.js';
import { logVisit, logCooked, visitHighlight } from '../food/index.js';
import { recap } from './recap.js';
import { highlight, isMilestone } from '../../core/highlight.js';
import { rankMatches, pickMatch } from '../food/lib.js';

const D = 'fitness';
const GOALS_ID = 'goals';
const ENTRY_TYPES = ['meal', 'workout', 'weight', 'measurement'];
const MACROS = ['calories', 'protein_g', 'carbs_g', 'fat_g', 'fiber_g'];
// Optional nutrients: stored when known, shown only where the owner has a goal for them or asks.
const MICROS = ['sugar_g', 'sat_fat_g', 'sodium_mg'];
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
  return { weightUnit: weightUnitPref, distanceUnit: weightUnitPref === 'kg' ? 'km' : 'mi', lengthUnit: weightUnitPref === 'kg' ? 'cm' : 'in' };
}

/** The goals that apply on one day: the daily targets, with that weekday's own ones (by_weekday) over them. */
function goalsOn(goals, date) {
  const own = goals.by_weekday?.[weekdayOf(date)];
  return own ? { ...goals, ...own } : goals;
}

const byWhenAsc = (a, b) =>
  (a.date || '').localeCompare(b.date || '') || (a.time || '').localeCompare(b.time || '') || (a.created_at || '').localeCompare(b.created_at || '');

function sumMacros(list) {
  const t = { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
  const extra = { fiber_g: 0, ...Object.fromEntries(MICROS.map((k) => [k, 0])) };
  for (const x of list) {
    for (const k of ['calories', 'protein_g', 'carbs_g', 'fat_g']) t[k] += x[k] || 0;
    for (const k of Object.keys(extra)) extra[k] += x[k] || 0;
  }
  for (const [k, v] of Object.entries(extra)) if (v) t[k] = v;
  return roundMacros(t);
}
function roundMacros(t) {
  const out = {};
  for (const [k, v] of Object.entries(t)) out[k] = k === 'calories' || k === 'sodium_mg' ? Math.round(v) : round(v, 1);
  return out;
}
/** Totals without sugar, saturated fat and sodium unless the owner has a goal for them (or `all`). */
function shown(totals, goals, all = false) {
  const out = { ...totals };
  for (const k of MICROS) if (!all && goals[k] === undefined) delete out[k];
  return out;
}

// Meal totals summed in SQL by store.group(), and turned back into the shape sumMacros returns.
const MEAL_SUMS = ['totals.calories', 'totals.protein_g', 'totals.carbs_g', 'totals.fat_g', 'totals.fiber_g', ...MICROS.map((k) => `totals.${k}`)];
function totalsFromSums(sum = {}) {
  const t = {};
  for (const k of ['calories', 'protein_g', 'carbs_g', 'fat_g']) t[k] = sum[`totals.${k}`] || 0;
  for (const k of ['fiber_g', ...MICROS]) if (sum[`totals.${k}`]) t[k] = sum[`totals.${k}`];
  return roundMacros(t);
}

function goalMacros(goals) {
  const out = {};
  for (const k of [...MACROS, ...MICROS]) if (goals[k] !== undefined) out[k] = goals[k];
  return out;
}
function remainingOf(totals, goals) {
  const out = {};
  for (const [k, g] of Object.entries(goalMacros(goals))) out[k] = k === 'calories' || k === 'sodium_mg' ? Math.round(g - (totals[k] || 0)) : round(g - (totals[k] || 0), 1);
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
  const pace = workoutPace(r);
  if (pace) out.pace = pace;
  if (full) {
    // Each lift with its estimated 1RM (best working set, Epley); sets listed one by one as a line;
    // distance work with its pace.
    if (r.exercises?.length) out.exercises = r.exercises.map((e) => {
      const b = bestSet(e);
      const row = e.sets_detail ? { name: e.name, ...(e.superset ? { superset: e.superset } : {}), sets: setsLine(e) } : { ...e };
      const p = paceOf(knownKind(e.name) || r.kind, e.distance, e.distance_unit, e.duration_min);
      return { ...row, ...(b ? { e1rm: b.e1rm } : {}), ...(p ? { pace: p.text } : {}) };
    });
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

function compactMeasurement(r) {
  const out = { id: r.id, type: 'measurement', date: r.date };
  if (r.time) out.time = r.time;
  for (const k of [...MEASURE_SITES, 'unit', 'body_fat_pct', 'notes']) if (r[k] !== undefined) out[k] = r[k];
  return out;
}

const compact = (r, opts) =>
  r.type === 'meal' ? compactMeal(r) : r.type === 'workout' ? compactWorkout(r, opts) : r.type === 'measurement' ? compactMeasurement(r) : compactWeight(r);

/** Muscle groups a workout trained: explicit ones, else inferred from exercise names and kind. */
function workoutGroups(w) {
  const set = new Set((w.muscle_groups || []).map((g) => String(g).toLowerCase()));
  if (!set.size) for (const e of w.exercises || []) for (const g of muscleGroupsFor(e.name)) set.add(g);
  if (CARDIO_KINDS.has(w.kind)) set.add('cardio');
  return [...set];
}

/** A day's meal count and totals vs goals; the totals are summed in SQL. */
async function dayStatus(ctx, date, allGoals) {
  const goals = goalsOn(allGoals, date);
  const [g] = await ctx.store.group(D, { type: 'meal', since: date, until: date, sum: MEAL_SUMS });
  const totals = shown(totalsFromSums(g?.sum), goals);
  const out = { date, meals_logged: g?.count ?? 0, totals };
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
  if (t === 'routine') throw new ToolError('a routine changes by saving it again (fitness_log_workout save_routine) and is deleted with fitness_delete_entry {type: "routine"}');
  if (/^(last|latest|previous|recent)$/i.test(String(id).trim())) {
    const last = await ctx.store.latest(D, { type: t || ENTRY_TYPES, by: 'created' });
    if (!last) throw new ToolError(`no ${t || 'fitness'} entries logged yet`);
    return last;
  }
  const rec = await ctx.store.get(D, id);
  if (!rec || !ENTRY_TYPES.includes(rec.type)) throw new ToolError(`no meal, workout or weight entry with id "${id}"; use fitness_search or fitness_day_summary to find ids, or id "last"`);
  if (t && rec.type !== t) throw new ToolError(`entry ${id} is a ${rec.type}, not a ${t}`);
  return rec;
}

/**
 * The newest weigh-in by date and time; with `date` (and `time`), the last one at or before it.
 * Reads the newest few and sorts them, since same-day weigh-ins are ordered by `time`.
 */
async function lastWeight(ctx, { date, time } = {}) {
  const recent = await ctx.store.list(D, { type: 'weight', until: date, limit: 10 });
  const ok = recent.filter((w) => !date || !time || w.date < date || (w.time || '') <= time).sort(byWhenAsc);
  if (ok.length || recent.length < 10) return ok.pop() ?? null;
  return lastWeight(ctx, { date: addDays(date, -1) }); // ten later weigh-ins that same day: look before it
}

function entryType(v) {
  const k = String(v).trim().toLowerCase().replace(/s$/, '');
  const map = {
    meal: 'meal', food: 'meal', workout: 'workout', exercise: 'workout', weight: 'weight', 'weigh-in': 'weight', 'weigh in': 'weight',
    measurement: 'measurement', measure: 'measurement', 'body measurement': 'measurement', routine: 'routine', template: 'routine',
    all: undefined, any: undefined, entry: undefined, entrie: undefined,
  };
  if (k in map) return map[k];
  throw new ToolError(`type must be meal, workout, weight or measurement (got "${v}")`);
}

// ---------- normalizers (shared by log + update) ----------

// Calories may be left out: food memory (src/domains/food/memory.js) fills them, or says what is missing.
function normalizeItems(items, { allowEmpty = false } = {}) {
  if (allowEmpty && Array.isArray(items) && !items.length) return [];
  if (!Array.isArray(items) || !items.length) throw new ToolError('items must be a non-empty list like [{"name": "toast", "quantity": "2 slices"}]');
  return items.map((it, i) => {
    const f = (k) => `items[${i}].${k}`;
    if (typeof it === 'string') throw new ToolError(`${f('')} should be an object like {"name": "${it}", "quantity": "1"}`);
    if (!it || typeof it !== 'object') throw new ToolError(`${f('')} should be an object`);
    const name = str(it.name ?? it.food, 120);
    if (!name) throw new ToolError(`${f('name')} is required`);
    const out = { name };
    const q = str(it.quantity ?? it.amount ?? it.serving, 60);
    if (q) out.quantity = q;
    const kcal = num(it.calories ?? it.kcal ?? it.cal, f('calories'), { min: 0, max: 10000 });
    if (kcal !== undefined) out.calories = Math.round(kcal);
    for (const [k, aliases] of NUTRIENT_ALIASES) {
      const v = num(it[k] ?? aliases.map((a) => it[a]).find((x) => x !== undefined), f(k), { min: 0, max: k === 'sodium_mg' ? 50000 : 2000 });
      if (v !== undefined) out[k] = k === 'sodium_mg' ? Math.round(v) : round(v, 1);
    }
    if (out.calories === undefined && Object.keys(out).some((k) => NUTRIENT_ALIASES.some(([n]) => n === k))) {
      throw new ToolError(`${f('calories')} is missing for "${name}": give calories with the macros, or leave all nutrition out`);
    }
    if (bool(it.estimated)) out.estimated = true;
    const grams = num(it.grams, f('grams'), { min: 0, max: 10000 });
    if (grams) out.grams = round(grams, 1);
    if (it.rating !== undefined && it.rating !== null) out.rating = it.rating; // a dish rating, for place
    if (typeof it.food === 'string' && /^fd_/.test(it.food)) out.food = it.food; // from repeat
    return out;
  });
}

const NUTRIENT_ALIASES = [
  ['protein_g', ['protein']], ['carbs_g', ['carbs', 'carbohydrates']], ['fat_g', ['fat']], ['fiber_g', ['fiber']],
  ['sugar_g', ['sugar', 'sugars']], ['sat_fat_g', ['saturated_fat', 'sat_fat']], ['sodium_mg', ['sodium']],
];

/** A meal's items with what they add up to (items already filled from food memory). */
function withItems(rec, items) {
  const out = { ...rec, items, totals: sumMacros(items) };
  delete out.estimated;
  if (items.some((i) => i.estimated)) out.estimated = true;
  out.foods = foodsOf(items);
  return out;
}

function buildMeal(input, ctx, existing, filled) {
  const when = resolveWhen(ctx, input, existing);
  let meal = mealName(input.meal) || existing?.meal;
  if (!meal) {
    if (!when.time) throw new ToolError(`which meal was it? pass meal (${MEALS.join(', ')}) or a time when logging a past day`);
    meal = mealFromTime(when.time);
  }
  const items = filled ?? (input.items !== undefined ? normalizeItems(input.items) : existing.items);
  const rec = withItems({ ...(existing ? { id: existing.id } : {}), type: 'meal', date: when.date, time: when.time, meal }, items);
  const notes = input.notes !== undefined ? str(input.notes) : existing?.notes;
  if (notes) rec.notes = notes;
  return rec;
}

function buildWorkout(input, ctx, existing, prefs) {
  const when = resolveWhen(ctx, input, existing);
  const rec = { ...(existing ? { id: existing.id } : {}), type: 'workout', date: when.date, time: when.time };
  rec.kind = input.kind !== undefined ? workoutKind(input.kind) : existing?.kind;
  if (!rec.kind) throw new ToolError(`kind is required, e.g. ${KINDS.join(', ')} (or routine, to do a saved one)`);
  if (existing?.routine) rec.routine = existing.routine;
  const pick = (k) => (input[k] !== undefined ? input[k] : existing?.[k]);
  const dur = num(pick('duration_min'), 'duration_min', { min: 0, max: 1440 });
  if (dur !== undefined) rec.duration_min = dur;
  const ex = pick('exercises');
  if (ex !== undefined && ex !== null) {
    if (!Array.isArray(ex)) throw new ToolError('exercises must be a list');
    rec.exercises = ex.map((e, i) => normalizeExercise(e, i, prefs));
  }
  const d = distanceQty(pick('distance'), 'distance', { min: 0, max: MAX_DISTANCE });
  if (d.value !== undefined) {
    rec.distance = d.value;
    rec.distance_unit = distanceUnit(input.distance_unit) || d.unit || existing?.distance_unit || prefs.distanceUnit;
    checkDistance(rec.distance, rec.distance_unit, 'distance');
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
  return withDerived(rec);
}

/**
 * Fields worked out once at save time so reads can filter and total in SQL:
 * exercise_keys (exercises with a PR metric), groups (muscle groups trained, explicit or
 * inferred), group_sets (working sets per muscle group, {} without lifts), volume_kg (lifting
 * volume of working sets) and distance_km (all distances).
 */
function withDerived(w) {
  w.exercise_keys = [...new Set(workoutMetrics(w).map((m) => m.key))];
  w.groups = workoutGroups(w).sort();
  w.group_sets = groupSets(w.exercises);
  let kg = 0;
  let km = 0;
  for (const e of w.exercises || []) {
    kg += toKg(exerciseVolume(e), e.unit);
    if (e.distance) km += toKm(e.distance, e.distance_unit);
  }
  if (w.distance) km += toKm(w.distance, w.distance_unit);
  delete w.volume_kg;
  delete w.distance_km;
  if (kg) w.volume_kg = round(kg, 3);
  if (km) w.distance_km = round(km, 4);
  return w;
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

// Body measurements: where, and names people say for them.
const MEASURE_SITES = ['waist', 'hips', 'chest', 'neck', 'shoulders', 'arm', 'forearm', 'thigh', 'calf'];
const SITE_ALIASES = {
  waist: 'waist', belly: 'waist', stomach: 'waist', tummy: 'waist', hip: 'hips', hips: 'hips', glutes: 'hips', butt: 'hips', chest: 'chest', bust: 'chest',
  neck: 'neck', shoulder: 'shoulders', shoulders: 'shoulders', arm: 'arm', arms: 'arm', bicep: 'arm', biceps: 'arm', upper_arm: 'arm',
  forearm: 'forearm', forearms: 'forearm', thigh: 'thigh', thighs: 'thigh', leg: 'thigh', calf: 'calf', calves: 'calf',
};
const LENGTH_UNITS = { in: 'in', inch: 'in', inches: 'in', '"': 'in', cm: 'cm', cms: 'cm', centimeter: 'cm', centimeters: 'cm', centimetre: 'cm', centimetres: 'cm' };
const CM_PER = { in: 2.54, cm: 1 };
const lengthUnit = (u, field) => {
  if (u === undefined || u === null || u === '') return undefined;
  const k = String(u).trim().toLowerCase();
  if (LENGTH_UNITS[k]) return LENGTH_UNITS[k];
  throw new ToolError(`${field} must be in or cm (got "${u}")`);
};
const convertLength = (v, from, to) => (from === to ? v : (v * CM_PER[from]) / CM_PER[to]);

/**
 * A measurement record from `measurements` ({waist: 34, hips: "101 cm", ...}) and `measure_unit`
 * (in or cm; default in for lb users, cm for kg users). With `existing`, given sites change and
 * a site set to null is removed. Returns null when no site is given.
 */
function buildMeasurement(input, ctx, existing, prefs) {
  const m = input.measurements;
  if (m !== undefined && (m === null || typeof m !== 'object' || Array.isArray(m))) throw new ToolError('measurements should be an object like {"waist": 34, "hips": 40}');
  const given = lengthUnit(input.measure_unit ?? m?.unit, 'measure_unit');
  const unit = given || existing?.unit || prefs.lengthUnit;
  const rec = { ...(existing ? { id: existing.id } : {}), type: 'measurement', ...resolveWhen(ctx, input, existing), unit };
  for (const k of MEASURE_SITES) if (existing?.[k] !== undefined) rec[k] = round(convertLength(existing[k], existing.unit, unit), 1);
  for (const [raw, v] of Object.entries(m || {})) {
    if (raw === 'unit') continue;
    const site = SITE_ALIASES[raw.trim().toLowerCase().replace(/[\s-]+/g, '_')];
    if (raw === 'body_fat_pct' || raw === 'body_fat') {
      if (input.body_fat_pct === undefined) input = { ...input, body_fat_pct: v };
      continue;
    }
    if (!site) throw new ToolError(`measurements.${raw}: not a body measurement; use ${MEASURE_SITES.join(', ')} or body_fat_pct`);
    if (v === null) {
      delete rec[site];
      continue;
    }
    const value = num(v, `measurements.${raw}`, { min: 1, max: 400 });
    const vu = typeof v === 'string' ? lengthUnit(v.toLowerCase().match(/[\d.]\s*(in|inch|inches|"|cm|cms)\s*$/)?.[1], `measurements.${raw}`) : undefined;
    rec[site] = round(convertLength(value, vu || unit, unit), 1);
  }
  const bf = num(input.body_fat_pct !== undefined ? input.body_fat_pct : existing?.body_fat_pct, 'body_fat_pct', { min: 1, max: 75 });
  if (bf !== undefined) rec.body_fat_pct = round(bf, 1);
  const notes = str(input.notes !== undefined ? input.notes : existing?.notes);
  if (notes) rec.notes = notes;
  return MEASURE_SITES.some((k) => rec[k] !== undefined) || rec.body_fat_pct !== undefined ? rec : null;
}

// ---------- personal records ----------

/**
 * Distance work in a workout, each with the kind its pace reads as and the minutes it took when
 * known: its exercises with a distance, and the workout's own distance. The workout's minutes
 * only count for its distance when it has no exercises (a lifting session's hour is not a pace).
 */
function distanceParts(w) {
  const out = [];
  for (const e of w.exercises || []) if (e.distance > 0) out.push({ name: e.name, kind: knownKind(e.name) || w.kind, distance: e.distance, unit: e.distance_unit, minutes: e.duration_min });
  if (w.distance > 0) out.push({ name: w.kind, kind: w.kind, distance: w.distance, unit: w.distance_unit, minutes: w.exercises?.length ? undefined : w.duration_min });
  return out;
}

/**
 * What looks misread in a workout (a pace or speed outside what its kind allows, more kcal a
 * minute than anyone burns), as phrases for the answer; [] when nothing does.
 */
function workoutChecks(w) {
  const out = distanceParts(w).filter((p) => p.minutes > 0).map((p) => implausiblePace(p.kind, p.distance, p.unit, p.minutes));
  out.push(implausibleBurn(w.calories_burned, w.duration_min));
  return out.filter(Boolean);
}

/** "9:02 /mi" for a workout done over one distance in a known time, else undefined. */
function workoutPace(w) {
  const parts = distanceParts(w).filter((p) => p.minutes > 0);
  return parts.length === 1 ? paceOf(parts[0].kind, parts[0].distance, parts[0].unit, parts[0].minutes)?.text : undefined;
}

/**
 * Comparable metrics in a workout: heaviest working weight, best estimated 1RM (Epley, from the
 * best working set of 12 reps or fewer), most reps (bodyweight), longest distance; with a time,
 * fastest pace (or speed, for rides) over at least MIN_PACE_KM, and for runs the fastest time
 * at a race distance it matches.
 */
function workoutMetrics(w) {
  const list = [...(w.exercises || [])];
  if (w.distance !== undefined) list.push({ name: w.kind, distance: w.distance, distance_unit: w.distance_unit });
  const out = [];
  for (const d of distanceParts(w)) {
    const p = paceOf(d.kind, d.distance, d.unit, d.minutes);
    if (!p || implausiblePace(d.kind, d.distance, d.unit, d.minutes)) continue; // a misread time sets no pace record
    const key = exerciseKey(d.name);
    const km = toKm(d.distance, d.unit);
    const cmp = round(p.kmh, 4);
    if (km >= (MIN_PACE_KM[d.kind] ?? 1)) out.push({ key, name: d.name, metric: p.metric, value: p.value, unit: p.unit, cmp, kind: d.kind, dunit: d.unit });
    const race = d.kind === 'run' && raceFor(km);
    if (race) out.push({ key, name: d.name, metric: race.metric, value: raceClock((race.km / p.kmh) * 3600), unit: race.label, cmp });
  }
  for (const e of list) {
    const key = exerciseKey(e.name);
    if (e.weight > 0) {
      out.push({ key, name: e.name, metric: 'weight', value: e.weight, unit: e.unit, cmp: toKg(e.weight, e.unit) });
      const b = bestSet(e);
      if (b) out.push({ key, name: e.name, metric: 'e1rm', value: b.e1rm, unit: e.unit, cmp: toKg(b.e1rm, e.unit) });
    } else if (e.reps !== undefined) {
      const reps = Array.isArray(e.reps) ? Math.max(0, ...e.reps) : e.reps;
      if (reps > 0) out.push({ key, name: e.name, metric: 'reps', value: reps, unit: 'reps', cmp: reps });
    }
    if (e.distance > 0) out.push({ key, name: e.name, metric: 'distance', value: e.distance, unit: e.distance_unit, cmp: toKm(e.distance, e.distance_unit) });
  }
  return out;
}

function convertMetric(m, cmpValue) {
  if (m.metric === 'weight' || m.metric === 'e1rm') return round(convertWeight(cmpValue, 'kg', m.unit), 1);
  if (m.metric === 'distance') return round(convertDistance(cmpValue, 'km', m.unit), 2);
  if (m.metric === 'pace' || m.metric === 'speed') return paceText(m.kind, m.dunit, cmpValue).value;
  const race = RACES.find((r) => r.metric === m.metric);
  if (race) return raceClock((race.km / cmpValue) * 3600);
  return cmpValue;
}

/** A PR in words: "run 5K in 26:40 (was 27:12)", "run pace 8:45 /mi", "bench press est. 1RM 205 lb". */
function prText(p) {
  const was = p.previous !== undefined ? ` (was ${p.previous})` : '';
  if (p.metric?.startsWith('time_')) return `${p.exercise} ${p.unit} in ${p.value}${was}`;
  const label = { e1rm: ' est. 1RM', pace: ' pace', speed: ' speed' }[p.metric] || '';
  return `${p.exercise}${label} ${p.value} ${p.unit}${was}`;
}

const prId = (key, metric) => `pr_${key}_${metric}`;
// What reads of workouts for PRs need (id, date and created_at always come back).
const PR_FIELDS = ['time', 'kind', 'exercises', 'distance', 'distance_unit', 'duration_min'];

/** The best value per exercise+metric within one workout, by pr id. */
function topMetrics(w) {
  const top = new Map();
  for (const m of workoutMetrics(w)) {
    const id = prId(m.key, m.metric);
    if (!top.has(id) || top.get(id).cmp < m.cmp) top.set(id, m);
  }
  return top;
}

/**
 * Applies one workout to PR state (pr id -> pr record), as if it were logged after everything
 * already in it. Returns the records it beat (events, for answers) and the ids it changed.
 * Rebuilding replays workouts oldest first through this same function.
 */
function applyWorkout(state, w) {
  const events = [];
  const changed = [];
  for (const [id, m] of topMetrics(w)) {
    const prev = state.get(id);
    if (prev && !(m.cmp > prev.cmp + 1e-9)) continue;
    const rec = { id, type: 'pr', date: w.date, key: m.key, metric: m.metric, exercise: m.name, value: m.value, unit: m.unit, cmp: m.cmp, workout_id: w.id };
    if (prev) {
      rec.previous = convertMetric(m, prev.cmp);
      rec.previous_date = prev.date;
      events.push({ exercise: m.name, metric: m.metric, value: m.value, unit: m.unit, previous: rec.previous, previous_date: prev.date });
    }
    state.set(id, rec);
    changed.push(id);
  }
  return { events, changed };
}

/** A PR as answers show it. */
const prRow = (p) => ({ date: p.date, exercise: p.exercise, metric: p.metric, value: p.value, unit: p.unit, previous: p.previous, text: prText(p) });

/** PRs set (an earlier best beaten) between since and until, newest first, plus how many there are. */
async function prsBetween(ctx, since, until, limit = 10) {
  const q = { type: 'pr', since, until, where: { previous: { exists: true } } };
  const rows = await ctx.store.list(D, { ...q, limit });
  const total = rows.length < limit ? rows.length : await ctx.store.count(D, q);
  return { rows: rows.map(prRow), total };
}

/**
 * PR records changed by saving a workout (`after`) in place of `before` (null when logging a
 * new one; `after` is null when deleting). Records held by `before` are rebuilt from the other
 * workouts with that exercise. Returns records to put, ids to remove, the PRs `after` beat, and
 * the exercise keys that already had records (to spot first-time exercises).
 */
async function prChanges(ctx, before, after) {
  const keys = new Set([...topMetrics(before || {}).values(), ...topMetrics(after || {}).values()].map((m) => m.key));
  const out = { put: [], remove: [], events: [], known: new Set() };
  if (!keys.size) return out;
  const current = await ctx.store.list(D, { type: 'pr', where: { key: { in: [...keys] } }, limit: 200 });
  const state = new Map(current.map((p) => [p.id, p]));
  out.known = new Set(current.map((p) => p.key));
  const changed = new Set();
  const held = before ? current.filter((p) => p.workout_id === before.id) : [];
  if (held.length) {
    const rebuilt = await rebuildPrs(ctx, [...new Set(held.map((p) => p.key))], before.id, after);
    for (const p of held) {
      if (rebuilt.has(p.id)) {
        state.set(p.id, rebuilt.get(p.id));
        changed.add(p.id);
      } else {
        state.delete(p.id);
        out.remove.push(p.id);
      }
    }
  }
  if (after) {
    const applied = applyWorkout(state, after);
    out.events = applied.events;
    for (const id of applied.changed) changed.add(id);
  }
  out.put = [...changed].filter((id) => state.has(id)).map((id) => state.get(id));
  return out;
}

/** PR state for some exercises replayed from their workouts, with workout `replacedId` swapped for `replacement`. */
async function rebuildPrs(ctx, keys, replacedId, replacement) {
  const byId = new Map();
  for (const key of keys) {
    const ws = await ctx.store.list(D, { type: 'workout', where: { exercise_keys: { has: key } }, fields: PR_FIELDS, limit: 500 });
    for (const w of ws) byId.set(w.id, w);
  }
  byId.delete(replacedId);
  if (replacement) byId.set(replacement.id, replacement);
  const state = new Map();
  for (const w of [...byId.values()].sort(byWhenAsc)) applyWorkout(state, w);
  return state;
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

/**
 * One row per day with anything logged, computed in SQL: meal totals (null when no meal) and
 * whether there was a workout. Meals and workouts share one query: `totals.*` only exists on
 * meals and `kind` only on workouts, so MAX(kind) is non-null exactly on training days. The
 * first and last meal times of each day come from the same rows (MIN/MAX of meals' `time`).
 * Returns { meals: Map(day -> totals), trained: Set(day), times: Map(day -> { first, last }) }.
 */
async function dailyActivity(ctx, since, until) {
  const rows = await ctx.store.group(D, { type: ['meal', 'workout'], by: 'day', since, until, sum: MEAL_SUMS, min: [MEAL_TIME.first], max: ['kind', MEAL_TIME.last] });
  const meals = new Map();
  const trained = new Set();
  const times = new Map();
  for (const r of rows) {
    if (r.sum['totals.calories'] !== null) meals.set(r.key, totalsFromSums(r.sum));
    if (r.max.kind !== null) trained.add(r.key);
    if (r.min.first_meal) times.set(r.key, { first: r.min.first_meal, last: r.max.last_meal });
  }
  return { meals, trained, times };
}

// ---------- fasting window ----------

// Each day's first and last meal time, totalled in SQL over meals only.
const MEAL_TIME = { first: { field: 'time', type: 'meal', as: 'first_meal' }, last: { field: 'time', type: 'meal', as: 'last_meal' } };
const minutesOf = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`;
const hoursOf = (min) => round(min / 60, 1);
const fastingLabel = (h) => `${h}:${round(24 - h, 1)}`;

/**
 * A day's eating window from its first and last meal times, or null unless they differ (it
 * needs two timed meals), and the fast before its first meal from the day before's last meal,
 * when that day has a window too: { first, last, window, fast? } (minutes).
 */
function eatingWindow(day, prev) {
  if (!day?.first || !day.last || day.first >= day.last) return null;
  const out = { first: minutesOf(day.first), last: minutesOf(day.last) };
  out.window = out.last - out.first;
  if (prev?.first && prev.last && prev.first < prev.last) out.fast = 24 * 60 - minutesOf(prev.last) + out.first;
  return out;
}
/** Whether a day met the fasting target (hours fasting a day): the fast before its first meal, else its eating window. */
const fastMet = (w, target) => (w.fast !== undefined ? w.fast >= target * 60 : w.window <= (24 - target) * 60);

/**
 * Fasting over a period's days (fitness_stats): the averages of each counted day's first and
 * last meal, eating window and fast before the first meal, from dailyActivity's times. Days
 * with meals but fewer than two meal times are not counted and are said so (today only once it is over).
 */
function fastingStats(activity, since, until, goals, today) {
  const days = [];
  for (let d = since; d <= until; d = addDays(d, 1)) {
    const w = eatingWindow(activity.times.get(d), activity.times.get(addDays(d, -1)));
    if (w) days.push(w);
  }
  const open = activity.meals.has(today) && !eatingWindow(activity.times.get(today)) ? 1 : 0; // today, still eating
  const missing = activity.meals.size - days.length - open;
  if (!days.length) return missing > 0 ? { days: 0, note: 'meal times needed: at least two meals a day with a time' } : null;
  const avg = (k) => days.reduce((s, w) => s + w[k], 0) / days.length;
  const fasts = days.filter((w) => w.fast !== undefined);
  const out = { days: days.length, avg_first_meal: clock(avg('first')), avg_last_meal: clock(avg('last')), avg_eating_window_h: hoursOf(avg('window')) };
  if (fasts.length) out.avg_fasted_h = hoursOf(fasts.reduce((s, w) => s + w.fast, 0) / fasts.length);
  if (goals.fasting_hours !== undefined) Object.assign(out, { target: fastingLabel(goals.fasting_hours), days_met: days.filter((w) => fastMet(w, goals.fasting_hours)).length });
  if (missing > 0) out.days_without_times = missing;
  return out;
}

/**
 * One day's fasting (fitness_day_summary): its first and last meal, eating window, and the fast
 * before its first meal since the day before's last meal (one group() for that day, read only
 * when this day has a meal time; the day before needs two). A past day needs two meal times;
 * today shows its first meal and fast as soon as one is logged. A note when times are missing.
 */
async function dayFasting(ctx, date, meals, goals, isToday) {
  const times = meals.map((m) => m.time).filter(Boolean).sort();
  const whole = times.length > 1 && times[0] < times.at(-1);
  if (!whole && !(isToday && times.length)) return meals.length > 1 ? { note: 'meal times needed: at least two meals with a time' } : null;
  const prevDay = addDays(date, -1);
  const [prev] = await ctx.store.group(D, { type: 'meal', since: prevDay, until: prevDay, min: ['time'], max: ['time'] });
  const w = whole
    ? eatingWindow({ first: times[0], last: times.at(-1) }, prev && { first: prev.min.time, last: prev.max.time })
    : { first: minutesOf(times[0]), ...(prev?.min.time && prev.min.time < prev.max.time ? { fast: 24 * 60 - minutesOf(prev.max.time) + minutesOf(times[0]) } : {}) };
  const out = { first_meal: times[0] };
  if (whole) Object.assign(out, { last_meal: times.at(-1), eating_window_h: hoursOf(w.window) });
  if (w.fast !== undefined) out.fasted_h = hoursOf(w.fast);
  if (goals.fasting_hours !== undefined) {
    out.target = fastingLabel(goals.fasting_hours);
    if (w.fast !== undefined || !isToday) out.met = fastMet(w, goals.fasting_hours);
  }
  return out;
}

/**
 * Current meal-logging and training streaks (days in a row ending today, or yesterday if today
 * has nothing yet). Reads a bounded window of days ending today, reusing `known` (activity for
 * since..until) when it reaches today, and looks further back only while a streak runs into
 * the window's first day.
 */
async function currentStreaks(ctx, today, known) {
  const streakOf = (set) => {
    const n = currentStreak(set, today);
    return { n, start: addDays(set.has(today) ? today : addDays(today, -1), -(n - 1)) };
  };
  let since = known && known.until >= today && known.since <= addDays(today, -1) ? known.since : null;
  let days = since ? known.days : null;
  let meal;
  let workout;
  for (const span of [0, 60, 400, 1500]) {
    if (span) {
      if (since && since <= addDays(today, -(span - 1))) continue; // already covered
      since = addDays(today, -(span - 1));
      days = await dailyActivity(ctx, since, today);
    }
    if (!days) continue;
    meal = streakOf(new Set(days.meals.keys()));
    workout = streakOf(days.trained);
    if ((!meal.n || meal.start > since) && (!workout.n || workout.start > since)) break;
  }
  return { meal: meal.n, workout: workout.n };
}

// ---------- trend weight and expenditure ----------

// The trend is read from a bounded window of weigh-ins, never all of them: 28 days for its weekly
// rate and expenditure, plus 35 before for the average to settle (0.9^35 = 2.5% left of where it
// started). Same-day weigh-ins are averaged.
const RATE_DAYS = 28;
const TREND_WINDOW = RATE_DAYS + 35;
const KCAL_PER = { lb: 3500, kg: 7700 }; // energy in a pound or kilo of body weight change
const TDEE_MIN_DAYS = 14; // days with meals logged in the 28
const TDEE_MIN_WEIGHINS = 6;

/**
 * Weigh-ins of from..until (one query, at most a few per day) as one point per day in unit `u`,
 * oldest first, each with its trend: { recs (sorted), points: [{ date, w, trend, bf? }] }.
 */
async function weightSeries(ctx, from, until, u) {
  const recs = (await ctx.store.list(D, { type: 'weight', since: from, until, fields: ['weight', 'unit', 'time', 'body_fat_pct'], limit: 4 * TREND_WINDOW })).sort(byWhenAsc);
  return { from, recs, points: dailyTrend(recs, u) };
}
export function dailyTrend(recs, u) {
  const days = new Map();
  for (const r of recs) {
    const d = days.get(r.date) || { sum: 0, n: 0 };
    d.sum += convertWeight(r.weight, r.unit || u, u);
    d.n++;
    if (r.body_fat_pct !== undefined) d.bf = r.body_fat_pct;
    days.set(r.date, d);
  }
  return emaTrend([...days].map(([date, d]) => ({ date, w: d.sum / d.n, ...(d.bf !== undefined ? { bf: d.bf } : {}) })));
}

/** The trend point at or before a day (the trend holds between weigh-ins). */
const trendAt = (points, day) => points.filter((p) => p.date <= day).at(-1);

/**
 * The trend as answers show it: { weight (as of date), date, per_week?, to_go?, eta? | eta_note? | reached? }.
 * per_week compares the trend now with 28 days before (or the first weigh-in, if 14+ days back),
 * and needs 4 weigh-ins in that span. The ETA to target_weight assumes that rate goes on.
 */
export function trendSummary(points, goals, u) {
  const last = points.at(-1);
  if (!last) return null;
  const out = { weight: round(last.trend, 1), date: last.date };
  const refDay = addDays(last.date, -RATE_DAYS);
  let ref = trendAt(points, refDay);
  if (!ref && daysBetween(points[0].date, last.date) >= 14) ref = points[0];
  if (ref && points.filter((p) => p.date > ref.date).length >= 4) out.per_week = round(((last.trend - ref.trend) / daysBetween(ref.date, last.date)) * 7, 2);
  if (goals.target_weight !== undefined) {
    const target = convertWeight(goals.target_weight, goals.weight_unit || 'lb', u);
    const gap = target - last.trend;
    out.to_go = round(-gap, 1);
    if (Math.abs(gap) < (u === 'kg' ? 0.25 : 0.5)) out.reached = true;
    else if (out.per_week === undefined) out.eta_note = 'not enough weigh-ins in the last 4 weeks for a rate';
    else if (Math.sign(out.per_week) !== Math.sign(gap) || Math.abs(out.per_week) < 0.05) out.eta_note = 'not moving toward the target at the current rate';
    else {
      const weeks = gap / out.per_week;
      if (weeks > 104) out.eta_note = 'over 2 years at the current rate';
      else out.eta = addDays(last.date, Math.round(weeks * 7));
    }
  }
  return out;
}
/** "Trend 181.2 lb (-0.4 lb/week), 3.2 lb to target, around 2027-03-01." */
function trendMessage(t, u) {
  if (!t) return '';
  let s = `Trend ${t.weight} ${u}${t.per_week !== undefined ? ` (${t.per_week > 0 ? '+' : ''}${t.per_week} ${u}/week)` : ''}`;
  if (t.reached) s += ', at target';
  else if (t.to_go !== undefined) s += `, ${Math.abs(t.to_go)} ${u} to target${t.eta ? `, around ${t.eta}` : ''}`;
  return `${s}.`;
}

/**
 * Adaptive expenditure (TDEE) over the 28 days ending `end`: average intake on days with meals
 * logged, minus the energy of the trend weight's change (3,500 kcal a pound, 7,700 a kilo) per
 * day. Needs 14 logged days and 6 weigh-ins; days logged are taken as complete. Also daily
 * calories for some weekly rates: the goal's weekly_rate when set, else toward target_weight.
 * `intake` is a Map(day -> totals) covering the window; `points` the trend series.
 */
function expenditure({ intake, points, end, goals, u }) {
  const since = addDays(end, -(RATE_DAYS - 1));
  const days = [...intake].filter(([d]) => d >= since && d <= end).map(([, t]) => t.calories);
  const weighIns = points.filter((p) => p.date >= since && p.date <= end);
  const out = { since, until: end, days_logged: days.length, weigh_ins: weighIns.length };
  const startPt = trendAt(points, addDays(since, -1)) ?? weighIns[0];
  const endPt = weighIns.at(-1);
  if (days.length < TDEE_MIN_DAYS || weighIns.length < TDEE_MIN_WEIGHINS || daysBetween(startPt.date, endPt.date) < 14) {
    out.needs_more_data = `log meals on at least ${TDEE_MIN_DAYS} of these 28 days and weigh in at least ${TDEE_MIN_WEIGHINS} times`;
    return out;
  }
  const avg = days.reduce((a, b) => a + b, 0) / days.length;
  const perDay = (endPt.trend - startPt.trend) / daysBetween(startPt.date, endPt.date);
  const tdee = avg - perDay * KCAL_PER[u];
  Object.assign(out, {
    calories: Math.round(tdee / 10) * 10,
    avg_intake: Math.round(avg),
    trend_change: round(endPt.trend - startPt.trend, 1),
    confidence: days.length >= 24 && weighIns.length >= 12 ? 'high' : 'medium',
  });
  const step = u === 'kg' ? 0.25 : 0.5;
  let rates = [0];
  if (goals.weekly_rate !== undefined) rates = [convertWeight(goals.weekly_rate, goals.weight_unit || 'lb', u), 0];
  else if (goals.target_weight !== undefined) {
    const gap = convertWeight(goals.target_weight, goals.weight_unit || 'lb', u) - endPt.trend;
    if (Math.abs(gap) >= step) rates = gap < 0 ? [-step, -2 * step, 0] : [step / 2, step, 0];
  }
  out.targets = rates.map((r) => {
    const calories = Math.round((tdee + (r * KCAL_PER[u]) / 7) / 10) * 10;
    return { per_week: round(r, 2), calories, ...(calories < 1200 ? { too_low: true } : {}) };
  });
  return out;
}

// ---------- routines ----------

const routineSlug = (name) => fold(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const ROUTINE_FIELDS = ['name', 'kind', 'exercises'];
/** An exercise as a routine keeps it: what was done, without notes. */
const routineExercise = ({ notes, e1rm, ...e }) => e;

/** The saved routine a name means (all routines are one catalog read), or null with `optional`. */
async function findRoutine(ctx, name, { optional = false } = {}) {
  const all = await ctx.store.list(D, { type: 'routine', all: true, fields: ROUTINE_FIELDS });
  const hit = /^rt_/.test(name) ? all.find((r) => r.id === name) : pickMatch(rankMatches(all, name, { reverse: false }), name, { what: 'routine', label: (r) => r.name, allowFuzzy: false }).rec;
  if (hit || optional) return { routine: hit ?? null, all };
  throw new ToolError(all.length
    ? `no routine named "${name}"; saved routines: ${all.map((r) => r.name).join(', ')}`
    : `no routines saved yet: log a workout with save_routine "${name}" to save one`);
}

/**
 * A routine's exercises filled with what was last done for each (sets, reps, weights, set
 * details), from the newest workouts with any of them (one query); exercises never done keep the
 * routine's own. `given` exercises replace the routine's of the same lift, or are added.
 */
async function fromRoutine(ctx, routine, given = []) {
  const keys = [...new Set(routine.exercises.map((e) => exerciseKey(e.name)))];
  const recent = await ctx.store.list(D, { type: 'workout', where: { exercise_keys: { hasAny: keys } }, fields: ['exercises'], limit: 30 });
  const last = new Map();
  for (const w of recent) for (const e of w.exercises || []) if (!last.has(exerciseKey(e.name))) last.set(exerciseKey(e.name), e);
  const byKey = new Map(given.map((e) => [exerciseKey(e.name), e]));
  const out = routine.exercises.map((e) => {
    const k = exerciseKey(e.name);
    if (byKey.has(k)) {
      const g = byKey.get(k);
      byKey.delete(k);
      return { ...g, ...(e.superset && !g.superset ? { superset: e.superset } : {}) };
    }
    const done = last.get(k);
    if (!done) return routineExercise(e);
    const { name, notes, superset, ...sets } = done;
    return { name: e.name, ...sets, ...(e.superset ? { superset: e.superset } : {}) };
  });
  return [...out, ...byKey.values()];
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
    quantity: { type: 'string', description: 'Amount as said, e.g. "2", "1 cup", "2 slices", "8 oz"; omit for the usual portion' },
    calories: { type: 'number', description: 'kcal for this quantity. Omit to use the hub\'s food memory (the owner\'s history, then USDA values for common foods); give it when the owner did, or estimate it for a food the hub may not know. Numbers given are always logged as given' },
    protein_g: { type: 'number' },
    carbs_g: { type: 'number' },
    fat_g: { type: 'number' },
    fiber_g: { type: 'number' },
    sugar_g: { type: 'number' },
    sat_fat_g: { type: 'number' },
    sodium_mg: { type: 'number' },
    grams: { type: 'number', description: 'Weight of this portion if known (teaches the hub the food\'s weight)' },
    rating: { type: ['number', 'string'], description: 'With place: this dish\'s rating 0-10' },
    estimated: { type: 'boolean', description: 'true when you estimated the numbers rather than the owner/label giving them' },
  },
  required: ['name'],
};
const RATING_INPUT = { type: ['number', 'string'], description: 'With place or recipe: overall rating of the visit or the cooking, 0-10' };
const EXERCISE_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'e.g. "bench press", "back squat", "pull-ups", "run"' },
    sets: {
      type: ['integer', 'array'],
      items: { type: ['object', 'string'] },
      description: `Number of sets, or each set: [{reps, weight, type, rpe}] or "135x5 warmup", "225x5 rpe 8". type: ${SET_TYPES.join('|')} (warm-ups count for nothing)`,
    },
    reps: { type: ['integer', 'array'], items: { type: 'integer' }, description: 'Reps per set, or a list of reps for each set, e.g. [8, 8, 6]' },
    weight: { type: 'number', description: 'Working (heaviest) weight; omit for bodyweight' },
    unit: { type: 'string', enum: ['lb', 'kg'], description: 'Weight unit (default: the owner\'s preferred unit, lb unless set)' },
    rpe: { type: 'number', description: 'Effort of the working sets, RPE 1-10' },
    superset: { type: 'string', description: 'Same label (e.g. "A") on exercises done as a superset' },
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

/**
 * The items of an earlier meal, for "same breakfast as yesterday" / "my usual lunch": `repeat` is
 * "usual" (the most frequent set of foods for this meal slot in the last 30 days), "last", a day
 * or a meal id. Returns { items, meal (its slot), label }. One or two queries.
 */
async function repeatSource(ctx, repeat, slot, date) {
  let r = String(repeat).trim();
  // "yesterday's breakfast", "last lunch", "breakfast on 2026-12-13": the meal named is the one to copy.
  if (/\s/.test(r)) {
    const words = r.toLowerCase().replace(/['’]s\b/g, '').split(/\s+/);
    const at = words.findIndex((w) => { try { return !!mealName(w); } catch { return false; } });
    if (at >= 0) {
      slot = mealName(words[at]);
      r = words.filter((w, i) => i !== at && !/^(on|from|of|for|the|my)$/.test(w)).join(' ') || 'last';
    }
  }
  const copy = (m) => m.items.map(({ amount, unit, src, ...it }) => it);
  if (/^(the |my )?usual$/i.test(r)) {
    if (!slot) throw new ToolError('repeat "usual" needs meal (breakfast, lunch, dinner or snack)');
    const recent = await ctx.store.list(D, { type: 'meal', since: addDays(date, -30), until: date, where: { meal: slot }, fields: ['meal', 'items', 'foods'], limit: 60 });
    const counts = new Map();
    for (const m of recent) if (m.foods?.length) counts.set(m.foods.join(' '), (counts.get(m.foods.join(' ')) || 0) + 1);
    const [best, n] = [...counts].reduce((a, b) => (b[1] > a[1] ? b : a), [null, 0]);
    if (n < 2) throw new ToolError(`no usual ${slot} yet: nothing was eaten for ${slot} twice in the last 30 days. Give the items instead`);
    const m = recent.find((x) => x.foods?.join(' ') === best);
    return { items: copy(m), meal: slot, label: `your usual ${slot}` };
  }
  if (/^(last|latest|previous)$/i.test(r)) {
    const m = await ctx.store.latest(D, { type: 'meal', ...(slot ? { where: { meal: slot } } : {}), fields: ['meal', 'items'] });
    if (!m) throw new ToolError(`no ${slot || 'meal'} logged yet`);
    return { items: copy(m), meal: m.meal, label: `${m.meal} of ${m.date}` };
  }
  let day;
  try {
    day = parseDay(r, ctx, 'repeat');
  } catch {
    day = undefined;
  }
  if (day) {
    const meals = (await ctx.store.list(D, { type: 'meal', since: day, until: day, ...(slot ? { where: { meal: slot } } : {}), fields: ['meal', 'time', 'items'], limit: 20 })).sort(byWhenAsc);
    if (!meals.length) throw new ToolError(`no ${slot || 'meal'} logged on ${day}`);
    const slots = [...new Set(meals.map((m) => m.meal))];
    if (slots.length > 1) throw new ToolError(`${day} has ${slots.join(', ')}: pass meal to say which to repeat`);
    return { items: meals.flatMap(copy), meal: slots[0], label: `${slots[0]} of ${day}` };
  }
  const m = await ctx.store.get(D, r);
  if (!m || m.type !== 'meal') throw new ToolError(`repeat must be "usual", "last", a day like "yesterday", or a meal id (got "${r}")`);
  return { items: copy(m), meal: m.meal, label: `${m.meal} of ${m.date}` };
}

/** "Protein goal reached." when this meal took the day past its protein goal. */
function proteinReached(day, entry) {
  const goal = day.goals?.protein_g;
  const now = day.totals?.protein_g ?? 0;
  return goal !== undefined && now >= goal && now - (entry.totals?.protein_g ?? 0) < goal ? `That reaches your ${goal} g protein goal for the day` : '';
}

/** On the day's first meal: "That's 30 days in a row of logging meals." at a milestone, else ''. One query. */
async function loggingStreak(ctx, date) {
  const run = (await ctx.store.runs(D, { type: 'meal', until: date }))?.last;
  return run && run.last === date && isMilestone(run.days, [7, 14, 21, 30, 50, 75, 100, 150, 200, 250, 365]) ? `That's ${run.days} days in a row of logging meals` : '';
}

const logMeal = defineTool({
  name: 'fitness_log_meal',
  echo: ['entry', 'day'],
  description:
    'Log food the owner ate, for calorie/macro tracking ("log 2 eggs and toast for breakfast"). Split it into items, one food each ("half bagel with 1 tbsp peanut butter" is two items). ' +
    'Calories and macros come from the hub\'s food memory when left out: the owner\'s own history of that food scaled to the quantity (or their usual portion), then USDA values for common foods. ' +
    'Give numbers the owner said (they are logged as given, even with estimated: true); for a food the hub may not know (a new dish), ESTIMATE calories (and protein_g, carbs_g, fat_g) and set estimated: true; if memory lacks a food it says so in an error. ' +
    'place: food from a restaurant (logs the visit in food too, items as its dishes); recipe: home cooking (logs the cook too). repeat: the same food as an earlier meal ("same breakfast as yesterday", "my usual lunch"). ' +
    'Pass meal for real meals (a late lunch at 15:30 is lunch); left out it is worked out from the time and size. Returns a message (what was logged, what memory filled in or flagged, the day\'s totals vs goals, anything notable) and the entry id for fixes.',
  input: {
    items: { type: 'array', items: ITEM_SCHEMA, description: 'Foods eaten, one per item' },
    meal: { type: 'string', description: `breakfast, lunch, dinner or snack (supper, brunch, dessert… are mapped). Pass breakfast, lunch or dinner for a real meal whatever the hour, snack only for a snack. Left out: breakfast before 11:00, lunch to 15:00, dinner 16:30-22:00; between those a plate of ${MEAL_KCAL}+ kcal or a restaurant meal is the nearer main meal, else a snack.` },
    ...WHEN_INPUT,
    notes: { type: 'string', description: 'How it felt etc.' },
    repeat: { type: 'string', description: 'Eat again what an earlier meal had, with the numbers it was logged with: "usual" (most frequent for this meal over 30 days), "last", a day ("yesterday"), a day and meal ("yesterday\'s breakfast", "last lunch") or a meal id. meal sets where the copy is filed; items adds to it' },
    same_as: { type: 'string', description: 'Same as repeat ("same as yesterday\'s breakfast")' },
    place: { type: 'string', description: 'Restaurant/café it came from (name or id): also logs the visit in food (food_log_visit), items as dishes' },
    new_place: { type: 'boolean', description: 'With place: create a new place even if a similar name exists' },
    recipe: { type: 'string', description: 'Home recipe cooked (name or id): also logs the cook in food (food_log_cooked). Items default to one serving of it; leave out its calories to use memory, else the recipe\'s nutrition per serving from its ingredients' },
    new_recipe: { type: 'boolean', description: 'With recipe: create a new recipe even if a similar name exists' },
    rating: RATING_INPUT,
    with: withInput('they ate with (with place or recipe)'),
    trip: { ...tripInput(), description: 'With place or recipe: the trip or occasion the meal was part of ("dinner in Tokyo", "the cake for the 60th"); the visit or cook goes on it. A new name starts one.' },
  },
  handler: async (args, ctx) => {
    if (args.place !== undefined && args.recipe !== undefined) throw new ToolError('a meal comes from a place or a recipe, not both');
    if ((args.rating !== undefined || args.with !== undefined || args.trip !== undefined) && args.place === undefined && args.recipe === undefined) {
      throw new ToolError('rating, with and trip go with place or recipe (they are saved on the visit or cook in food): name where it came from');
    }
    const goals = await getGoals(ctx);
    if (args.repeat !== undefined && args.same_as !== undefined) throw new ToolError('give repeat or same_as, not both (they are the same thing)');
    const again = args.repeat ?? args.same_as;
    let raw = args.items === undefined ? [] : normalizeItems(args.items, { allowEmpty: true });
    let draft = buildMeal(args, ctx, null, []);
    let repeated;
    if (again !== undefined) {
      repeated = await repeatSource(ctx, again, mealName(args.meal), draft.date);
      raw = [...normalizeItems(repeated.items), ...raw];
      if (!args.meal) draft = { ...draft, meal: repeated.meal };
    }
    if (!raw.length && args.recipe === undefined) throw new ToolError('items is required (or repeat / same_as, or recipe)');

    // The visit or cook is staged with the meal, so everything lands in one batch.
    const tx = ctx.store.stage();
    const sub = { ...ctx, store: tx };
    const link = [];
    const mealId = newId();
    let visit;
    let cooked;
    let dishIds = [];
    let recipe;
    if (args.place !== undefined) {
      const dishes = raw.map((it) => ({ name: it.name, ...(it.rating !== undefined ? { rating: it.rating } : {}) }));
      visit = await logVisit.handler({ place: args.place, new_place: args.new_place, date: draft.date, rating: args.rating, with: args.with, trip: args.trip, dishes }, sub);
      dishIds = visit.visit.dishes.map((d) => d.dish_id);
      link.push({ from: [D, mealId], rel: 'same_event', to: ['food', visit.visit.id] });
    } else if (args.recipe !== undefined) {
      cooked = await logCooked.handler({ recipe: args.recipe, new_recipe: args.new_recipe, date: draft.date, rating: args.rating, with: args.with, trip: args.trip }, sub);
      recipe = { id: cooked.recipe.id, name: cooked.recipe.name };
      if (!raw.length) raw = [{ name: recipe.name }];
      link.push({ from: [D, mealId], rel: 'same_event', to: ['food', cooked.cooked.id] });
    }
    raw = raw.map(({ rating, ...it }) => it);
    const mem = await remember(tx, raw, { date: draft.date, mealId, dishIds, placeId: visit?.visit.place_id, recipe });
    // No meal said: the time decides, with the size and a restaurant settling the hours between meals.
    if (args.meal === undefined && !repeated && draft.time) draft = { ...draft, meal: mealFromTime(draft.time, { calories: sumMacros(mem.items).calories, place: !!visit }) };
    const rec = withItems({ ...draft, id: mealId }, mem.items);
    const res = await tx.apply({ put: { [D]: [rec], ...(mem.foods.length ? { food: mem.foods } : {}) }, link, foodStats: mem.stats });
    const entry = res.put[D][0];

    const day = await dayStatus(ctx, entry.date, goals);
    const isToday = entry.date === localDate(ctx);
    const from = repeated ? ` (as ${repeated.label})` : visit ? ` at ${visit.place.name}` : cooked ? ` (cooked ${recipe.name})` : '';
    const msg = [
      `Logged ${entry.meal}${from}: ${entry.items.map(itemLabel).join(', ')} (${entry.totals.calories} kcal${entry.estimated ? ', estimated' : ''}).`,
      memoryMessage(mem.notes),
      visit?.place_created ? `New place ${visit.place.name} added.` : '',
      cooked?.recipe_created ? `New recipe ${recipe.name} added.` : '',
      `${isToday ? 'Today' : entry.date}: ${dayMessage(day)}`,
      highlight(proteinReached(day, entry), isToday && day.meals_logged === 1 ? await loggingStreak(ctx, entry.date) : '', visit && visitHighlight(visit)),
    ].filter(Boolean).join(' ');
    const out = { entry: compactMeal(entry), day, message: msg };
    if (visit) out.visit = { id: visit.visit.id, place_id: visit.visit.place_id };
    if (cooked) out.cooked = { id: cooked.cooked.id, recipe_id: recipe.id };
    const people = visit?.new_people ?? cooked?.new_people;
    if (people) out.new_people = people;
    const addedToTrip = visit?.added_to ?? cooked?.added_to;
    if (addedToTrip) out.added_to = addedToTrip;
    return out;
  },
});

const logWorkout = defineTool({
  name: 'fitness_log_workout',
  echo: ['entry', 'week'],
  description:
    'Log a workout ("log my workout: bench 3x8 at 185, squats 5x5 at 225", "ran 3 miles in 28 minutes"). ' +
    'Put lifts in exercises (one per exercise, sets/reps/weight/unit; sets may list each set with its type and RPE); put a run/ride/swim distance in distance, with duration_min for its pace (a timed run is also checked against fastest pace and the mile, 5K, 10K, half and marathon times). ' +
    'routine: do a saved routine ("log push day"): its exercises are filled with what was last done for each (exercises given replace or add to them). save_routine: save this workout\'s exercises as a routine ("save this as push day"); with save_only, save it without logging a workout. ' +
    'From a treadmill or bike console photo: cross-check the time you read against the distance and the speed or pace the console shows, and ask only if they disagree; a pace, speed or burn no one could do is flagged under check and sets no pace record. ' +
    'Returns a message (new personal records vs all earlier workouts, workouts in the last 7 days vs the weekly goal, anything notable), new_prs and the entry id.',
  input: {
    ...WORKOUT_FIELDS, ...WHEN_INPUT, notes: { type: 'string' }, with: withInput('they trained with'), trip: tripInput(),
    routine: { type: 'string', description: 'A saved routine done, by name ("push day"); fitness_suggest_workout lists them' },
    save_routine: { type: 'string', description: 'Save the exercises as a routine with this name (replaces one of the same name)' },
    save_only: { type: 'boolean', description: 'With save_routine: only save the routine, log no workout' },
  },
  handler: async (args, ctx) => {
    const goals = await getGoals(ctx);
    const prefs = prefsFrom(goals);
    let routine = null;
    let routines = null;
    const input = { ...args };
    if (args.routine !== undefined) {
      ({ routine, all: routines } = await findRoutine(ctx, String(args.routine).trim()));
      const given = Array.isArray(args.exercises) ? args.exercises.map((e, i) => normalizeExercise(e, i, prefs)) : [];
      input.exercises = await fromRoutine(ctx, routine, given);
      input.kind ??= routine.kind || 'strength';
    }
    if (args.save_only && args.save_routine === undefined) throw new ToolError('save_only goes with save_routine (the name to save it as)');
    if (args.save_only) input.kind ??= 'strength';
    const rec = { id: newId(), ...buildWorkout(input, ctx, null, prefs) };
    let saved = null;
    if (args.save_routine !== undefined) {
      const name = str(args.save_routine, 60);
      if (!name) throw new ToolError('save_routine needs a name, e.g. "push day"');
      if (!rec.exercises?.length) throw new ToolError('a routine needs exercises');
      routines ??= await ctx.store.list(D, { type: 'routine', all: true, fields: ROUTINE_FIELDS });
      const same = rankMatches(routines, name).find((m) => m.level === 3)?.rec;
      saved = { id: same?.id ?? `rt_${routineSlug(name) || newId()}`, type: 'routine', name: same?.name ?? name, kind: rec.kind, exercises: rec.exercises.map(routineExercise) };
      if (args.save_only) {
        const [r] = await ctx.store.putMany(D, [saved]);
        return { routine: { id: r.id, name: r.name, exercises: r.exercises.map(exerciseSummary) }, message: `Saved routine ${r.name}: ${r.exercises.map((e) => e.name).join(', ')}.` };
      }
    }
    const done = routine ?? saved;
    if (done) rec.routine = done.id;
    const people = await withPeople(ctx.store, [D, rec.id], args.with);
    const trip = await onTrip(ctx.store, [D, rec.id], args.trip, { day: rec.date });
    // PR records of just these exercises; the workout, its new records and a saved routine go in one batch.
    const { put, events: prs, known } = await prChanges(ctx, null, rec);
    const firsts = new Set([...topMetrics(rec).values()].filter((m) => !known.has(m.key)).map((m) => m.name));
    const [entry] = await putWithPeople(ctx.store, D, [rec, ...put, ...(saved ? [saved] : [])], people, trip);
    const today = localDate(ctx);
    const week = await ctx.store.count(D, { type: 'workout', since: addDays(today, -6), until: today });
    const out = { entry: compactWorkout(entry, { full: true }) };
    if (routine) out.routine = routine.name;
    if (saved) out.routine_saved = saved.name;
    if (people.names.length) out.with = people.names;
    if (newPeople(people)) out.new_people = newPeople(people);
    if (addedTo(trip)) out.added_to = addedTo(trip);
    out.new_prs = prs;
    if (firsts.size) out.first_time = [...firsts];
    out.week = { workouts_last_7_days: week, ...(goals.workouts_per_week !== undefined ? { goal: goals.workouts_per_week } : {}) };
    const pace = workoutPace(entry);
    const facts = [entry.distance !== undefined ? `${entry.distance} ${entry.distance_unit}` : '', entry.duration_min ? `${entry.duration_min} min` : '', pace || ''].filter(Boolean);
    let msg = `Logged ${entry.kind}${routine ? ` (${routine.name})` : ''}${facts.length ? ` (${facts.join(', ')})` : ''}${people.names.length ? ` with ${people.names.join(', ')}` : ''}.`;
    if (routine) msg += ' Sets and weights from the last time you did each exercise.';
    if (saved) msg += ` Saved as routine ${saved.name}.`;
    if (prs.length) msg += ` New PR${prs.length > 1 ? 's' : ''}: ${prs.map(prText).join(', ')}.`;
    const check = workoutChecks(entry);
    if (check.length) {
      out.check = check;
      msg += ` Check: ${check.join('; ')}. The time, distance or calories may be misread; no pace record was set from it (fitness_update_entry fixes it).`;
    }
    const goal = goals.workouts_per_week;
    msg += ` ${week} workout${week === 1 ? '' : 's'} in the last 7 days${goal !== undefined && week !== goal ? ` (goal ${goal})` : ''}.`;
    const met = goal !== undefined && week === goal ? `That meets your goal of ${goal} a week` : '';
    const first = firsts.size ? `First time logging ${[...firsts].join(', ')}` : '';
    const h = highlight(met, first);
    out.message = h ? `${msg} ${h}` : msg;
    return out;
  },
});

const logWeight = defineTool({
  name: 'fitness_log_weight',
  echo: ['entry', 'previous', 'change', 'trend', 'measurement'],
  description:
    'Log a body-weight weigh-in ("I weighed 182.4 this morning"), body measurements ("waist 34 inches"), or both. weight may be a number or "182 lbs"/"82.5 kg"; unit accepts lb/lbs/pounds/kg (default: the owner\'s preferred unit, lb unless set in goals). ' +
    'Returns a message (the change since the last weigh-in, the trend weight with its weekly rate, distance to the target and when it would be reached; for measurements, the change of each) and the entry id.',
  input: {
    weight: { type: NUMBER_OR_STRING, description: 'e.g. 182.4 or "82.5 kg"; optional when measurements are given' },
    unit: { type: 'string', description: 'lb or kg (lbs, pounds, kilos accepted)' },
    body_fat_pct: { type: NUMBER_OR_STRING, description: 'Optional body fat %' },
    measurements: { type: 'object', description: `Body measurements, e.g. {"waist": 34, "hips": "101 cm"}: ${MEASURE_SITES.join(', ')}` },
    measure_unit: { type: 'string', description: 'in or cm for measurements (default: in if the owner uses lb, else cm)' },
    ...WHEN_INPUT,
    notes: { type: 'string' },
  },
  handler: async (args, ctx) => {
    const goals = await getGoals(ctx);
    const prefs = prefsFrom(goals);
    if (args.weight === undefined && args.measurements === undefined) throw new ToolError('give weight, measurements or both');
    // Body fat belongs to the weigh-in when there is one.
    const measured = args.measurements !== undefined || args.weight === undefined
      ? buildMeasurement(args.weight === undefined ? args : { ...args, body_fat_pct: undefined, notes: undefined }, ctx, null, prefs)
      : null;
    if (args.weight === undefined && !measured) throw new ToolError('measurements is empty: give e.g. {"waist": 34}');
    const rec = args.weight !== undefined ? buildWeight(args, ctx, null, prefs) : null;
    const out = {};
    const msg = [];
    // The trend's window of weigh-ins (one query) also gives the previous weigh-in.
    const today = localDate(ctx);
    const from = addDays(today, -(TREND_WINDOW - 1));
    const series = rec ? await weightSeries(ctx, from, today, prefs.weightUnit) : null;
    let before = null;
    if (rec) {
      const earlier = series.recs.filter((w) => w.date < rec.date || (w.date === rec.date && (!rec.time || (w.time || '') <= rec.time)));
      before = earlier.at(-1) ?? (await lastWeight(ctx, rec.date < from ? { date: rec.date, time: rec.time } : { date: addDays(from, -1) }));
    }
    const prevMeasure = measured ? await ctx.store.latest(D, { type: 'measurement', until: measured.date }) : null;
    const saved = await ctx.store.putMany(D, [rec, measured].filter(Boolean));
    const entry = rec ? saved[0] : null;
    if (entry) {
      out.entry = compactWeight(entry);
      msg.push(`Logged ${entry.weight} ${entry.unit}.`);
      if (before) {
        const change = round(entry.weight - convertWeight(before.weight, before.unit, entry.unit), 1);
        out.previous = { date: before.date, weight: round(convertWeight(before.weight, before.unit, entry.unit), 1), unit: entry.unit };
        out.change = change;
        msg.push(`${change > 0 ? '+' : ''}${change} ${entry.unit} since ${before.date}.`);
      }
      const trend = trendSummary(dailyTrend([...series.recs, ...(entry.date >= from ? [entry] : [])].sort(byWhenAsc), prefs.weightUnit), goals, prefs.weightUnit);
      if (goals.target_weight !== undefined) {
        const target = round(convertWeight(goals.target_weight, prefs.weightUnit, entry.unit), 1);
        out.target = target;
        out.to_go = round(entry.weight - target, 1);
      }
      if (trend) out.trend = { ...trend, unit: prefs.weightUnit };
      msg.push(trendMessage(trend, prefs.weightUnit));
      // Only when the target says which way is good: reaching it, or a new low while losing.
      if (out.target !== undefined && before) {
        const prev = convertWeight(before.weight, before.unit, entry.unit);
        const reached = (prev > out.target && entry.weight <= out.target) || (prev < out.target && entry.weight >= out.target);
        // The series was read before saving, so it is the window's earlier weigh-ins.
        const earlier = series.recs.map((w) => convertWeight(w.weight, w.unit || entry.unit, entry.unit));
        const low = out.target < prev && earlier.length >= 5 && entry.weight < Math.min(...earlier);
        msg.push(highlight(reached ? `That reaches your target of ${out.target} ${entry.unit}` : '', low ? `Lowest weigh-in in the last ${TREND_WINDOW} days` : ''));
      }
    }
    if (measured) {
      const m = saved.at(-1);
      out.measurement = compactMeasurement(m);
      const changes = measurementChanges(m, prevMeasure);
      if (changes) out.measurement_change = changes;
      // "Measured waist 34.6 in (-0.5), arm 15.3 in (+0.1), body fat 17.5%; changes since 2026-11-02."
      const sites = MEASURE_SITES.filter((k) => m[k] !== undefined).map((k) => `${k} ${m[k]} ${m.unit}${changes?.[k] !== undefined ? ` (${changes[k] > 0 ? '+' : ''}${changes[k]})` : ''}`);
      if (m.body_fat_pct !== undefined) sites.push(`body fat ${m.body_fat_pct}%`);
      msg.push(`Measured ${sites.join(', ')}${changes ? `; changes since ${changes.since}` : ''}.`);
    }
    out.message = msg.filter(Boolean).join(' ');
    return out;
  },
});

/** Each site's change from an earlier measurement record, in `m`'s unit: { since, waist: -0.5, ... } or null. */
function measurementChanges(m, prev) {
  if (!prev) return null;
  const out = { since: prev.date };
  for (const k of [...MEASURE_SITES, 'body_fat_pct']) {
    if (m[k] === undefined || prev[k] === undefined) continue;
    out[k] = round(m[k] - (k === 'body_fat_pct' ? prev[k] : convertLength(prev[k], prev.unit, m.unit)), 1);
  }
  return Object.keys(out).length > 1 ? out : null;
}

const GOAL_FIELDS = {
  calories: 'Daily calories (kcal)',
  protein_g: 'Daily protein grams',
  carbs_g: 'Daily carb grams',
  fat_g: 'Daily fat grams',
  fiber_g: 'Daily fiber grams',
  sugar_g: 'Daily sugar grams (a limit)',
  sat_fat_g: 'Daily saturated fat grams (a limit)',
  sodium_mg: 'Daily sodium mg (a limit)',
  workouts_per_week: 'Workouts per week',
};
/** A fasting target, "16:8", "16 hours" or 16, as the hours fasting a day. */
function fastingHours(v) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:(?::|\/)\s*(\d+(?:\.\d+)?))?\s*(h|hours?)?\s*$/i.exec(String(v));
  const h = m ? Number(m[1]) : NaN;
  if (!(h >= 1 && h <= 23) || (m[2] !== undefined && Math.abs(h + Number(m[2]) - 24) > 0.01)) throw new ToolError(`fasting must be like "16:8" or 16 (hours fasting a day, 1-23); got "${v}"`);
  return round(h, 1);
}
const setGoals = defineTool({
  name: 'fitness_set_goals',
  description:
    'Set or change the owner\'s daily nutrition targets (calories, macros, fiber; limits on sugar, saturated fat and sodium, which are only shown once they have a goal), weekly workout target, target body weight, the weekly weight change wanted, a daily fasting target ("16:8") and preferred weight unit. ' +
    'days: the nutrition targets given apply only on those weekdays ("2,600 calories on weekends": {calories: 2600, days: "weekends"}); day summaries and remaining use each day\'s own targets. ' +
    'Only the fields given change; pass null to clear one (with days: that day\'s own target, back to the daily one). Returns all goals.',
  input: {
    ...Object.fromEntries(Object.entries(GOAL_FIELDS).map(([k, d]) => [k, { type: ['number', 'string', 'null'], description: d }])),
    target_weight: { type: ['number', 'string', 'null'], description: 'Target body weight, e.g. 175 or "80 kg"' },
    weekly_rate: { type: ['number', 'string', 'null'], description: 'Weight change wanted per week in weight_unit, negative to lose ("lose half a pound a week" = -0.5); fitness_stats suggests calories for it' },
    weight_unit: { type: 'string', description: 'Preferred unit for body weight and lifts: lb or kg' },
    fasting: { type: ['number', 'string', 'null'], description: 'Daily fasting target: "16:8" or the hours fasting (16); day summaries and stats show the eating window against it' },
    days: { type: ['string', 'array'], items: { type: 'string' }, description: 'Weekdays the nutrition targets given are for: "sat", ["sat", "sun"], "weekends", "weekdays", "mon-fri"' },
  },
  handler: async (args, ctx) => {
    const current = await getGoals(ctx);
    const next = { ...current };
    if (args.weight_unit !== undefined) {
      const u = weightUnit(args.weight_unit, 'weight_unit');
      for (const k of ['target_weight', 'weekly_rate']) {
        if (next[k] !== undefined && current.weight_unit && current.weight_unit !== u) next[k] = round(convertWeight(next[k], current.weight_unit, u), k === 'weekly_rate' ? 2 : 1);
      }
      next.weight_unit = u;
    }
    const limits = (k) => ({ min: 0, max: k === 'workouts_per_week' ? 21 : k === 'calories' ? 20000 : k === 'sodium_mg' ? 50000 : 2000 });
    if (args.days !== undefined) {
      // Targets for some weekdays only, over the daily ones.
      const days = weekdayList(args.days);
      const given = [...MACROS, ...MICROS].filter((k) => args[k] !== undefined);
      const other = Object.keys(args).filter((k) => k !== 'days' && args[k] !== undefined && !given.includes(k));
      if (!given.length) throw new ToolError('days goes with the daily nutrition targets it changes, e.g. {"calories": 2600, "days": "weekends"}');
      if (other.length) throw new ToolError(`days applies to daily nutrition targets only; set ${other.join(', ')} in a separate call`);
      const by = structuredClone(next.by_weekday || {});
      for (const d of days) {
        const own = by[d] || {};
        for (const k of given) {
          if (args[k] === null) delete own[k];
          else own[k] = num(args[k], k, limits(k));
        }
        if (Object.keys(own).length) by[d] = own;
        else delete by[d];
      }
      if (Object.keys(by).length) next.by_weekday = Object.fromEntries(WEEKDAYS.filter((d) => by[d]).map((d) => [d, by[d]]));
      else delete next.by_weekday;
      const saved = await ctx.store.put(D, { ...next, id: GOALS_ID, type: 'goals' });
      return { goals: await getGoals(ctx), updated_at: saved.updated_at };
    }
    for (const k of Object.keys(GOAL_FIELDS)) {
      if (args[k] === undefined) continue;
      if (args[k] === null) delete next[k];
      else next[k] = num(args[k], k, limits(k));
    }
    if (args.weekly_rate === null) delete next.weekly_rate;
    else if (args.weekly_rate !== undefined) {
      const w = weightQty(args.weekly_rate, 'weekly_rate', { min: -5, max: 5, required: true });
      // "lose 0.5 lb" is negative, "gain 0.25 kg" positive.
      const lose = typeof args.weekly_rate === 'string' && /\b(lose|losing|loss|cut|drop|down)\b/i.test(args.weekly_rate);
      const unit = next.weight_unit || w.unit || 'lb';
      if (!next.weight_unit) next.weight_unit = unit;
      next.weekly_rate = round(convertWeight(lose ? -Math.abs(w.value) : w.value, w.unit || unit, unit), 2);
      if (Math.abs(convertWeight(next.weekly_rate, unit, 'kg')) > 1) throw new ToolError(`weekly_rate ${next.weekly_rate} ${unit} a week is more than 1 kg (2.2 lb): too fast to plan for`);
    }
    if (args.fasting === null) delete next.fasting_hours;
    else if (args.fasting !== undefined) next.fasting_hours = fastingHours(args.fasting);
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
  description:
    'The owner\'s fitness goals (daily calories/macros and any by weekday, workouts per week, target weight, weekly rate, preferred unit), their latest weigh-in, ' +
    'and the trend weight with its weekly rate and when the target would be reached at that rate (eta). fitness_stats has their measured expenditure and calories for a weekly rate.',
  input: {},
  readOnly: true,
  handler: async (_args, ctx) => {
    const goals = await getGoals(ctx);
    const prefs = prefsFrom(goals);
    const out = { goals: Object.keys(goals).length ? goals : null };
    if (!out.goals) out.hint = 'No goals set yet. Use fitness_set_goals.';
    const today = localDate(ctx);
    const { recs, points } = await weightSeries(ctx, addDays(today, -(TREND_WINDOW - 1)), today, prefs.weightUnit);
    const latest = recs.at(-1) ?? (await lastWeight(ctx));
    if (latest) out.latest_weight = { date: latest.date, weight: latest.weight, unit: latest.unit };
    const trend = trendSummary(points, goals, prefs.weightUnit);
    if (trend) out.trend = { ...trend, unit: prefs.weightUnit };
    return out;
  },
});

const daySummary = defineTool({
  name: 'fitness_day_summary',
  description:
    'Everything logged for one day (default today): calories/macros per meal and in total vs goals, remaining calories, workouts and calories burned, weigh-in, and fasting (first and last meal, eating window, hours fasted since the last meal the day before, vs the fasting target). ' +
    'Use for "how am I doing today", "what did I eat yesterday", "how many calories do I have left". Entry ids are included for corrections.',
  input: {
    date: { type: 'string', description: 'YYYY-MM-DD, "today" or "yesterday". Default: today.' },
    micros: { type: 'boolean', description: 'Also show sugar, saturated fat and sodium (shown anyway for those with a goal)' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const date = parseDay(args.date, ctx, 'date') || localDate(ctx);
    const goals = goalsOn(await getGoals(ctx), date);
    const recs = (await ctx.store.list(D, { type: ENTRY_TYPES, since: date, until: date, limit: 200 })).sort(byWhenAsc);
    const meals = recs.filter((r) => r.type === 'meal');
    const workouts = recs.filter((r) => r.type === 'workout');
    const weights = recs.filter((r) => r.type === 'weight');
    const measured = recs.filter((r) => r.type === 'measurement');
    const byMeal = {};
    for (const m of MEALS) {
      const list = meals.filter((x) => x.meal === m);
      if (list.length) byMeal[m] = { ...shown(sumMacros(list.map((x) => x.totals)), goals, args.micros), entries: list.map(mealLine) };
    }
    const totals = shown(sumMacros(meals.map((m) => m.totals)), goals, args.micros);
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
    if (measured.length) out.measurement = compactMeasurement(measured.at(-1));
    const isToday = date === localDate(ctx);
    const fasting = await dayFasting(ctx, date, meals, goals, isToday);
    if (fasting) out.fasting = fasting;
    out.message = `${isToday ? 'Today' : date}: ${meals.length} meal entr${meals.length === 1 ? 'y' : 'ies'}, ${dayMessage(out)}` +
      (workouts.length ? ` ${workouts.length} workout${workouts.length > 1 ? 's' : ''}: ${workouts.map((w) => w.kind).join(', ')}.` : ' No workouts.');
    return out;
  },
});

// Stats need one row per day, so a custom range is capped (rows returned to the Worker).
const MAX_STATS_DAYS = 366;

/** Workouts per Monday-start week, counted in SQL: Map(monday -> count). */
async function workoutsPerWeek(ctx, since, until) {
  const rows = await ctx.store.group(D, { type: 'workout', by: 'week', since, until });
  return new Map(rows.map((r) => [r.key, r.count]));
}

/**
 * Weight over since..until in `prefs.weightUnit`: SQL min/max per unit, the first and last
 * weigh-ins, and the trend from `series` (the trend window ending at until; its weigh-ins also
 * give the first and last when the period fits in it). The trend's change over the period is
 * given when the window covers the period's start; longer periods have the plain change, where
 * daily swings matter little. Body fat: the latest in the window, and its change.
 */
async function weightTrend(ctx, since, until, goals, prefs, series) {
  const byUnit = await ctx.store.group(D, { type: 'weight', by: 'unit', since, until, min: ['weight'], max: ['weight'] });
  if (!byUnit.length) return null;
  const u = prefs.weightUnit;
  const conv = (w, unit) => round(convertWeight(w, unit || u, u), 1);
  const ends = async (desc) => (await ctx.store.list(D, { type: 'weight', since, until, order: { by: 'when', desc }, limit: 5 })).sort(byWhenAsc);
  const covered = series.from <= since;
  const inPeriod = series.recs.filter((r) => r.date >= since);
  const firstRec = covered && inPeriod.length ? inPeriod[0] : (await ends(false))[0];
  const lastRec = inPeriod.at(-1) ?? (await ends(true)).at(-1);
  const first = { date: firstRec.date, v: conv(firstRec.weight, firstRec.unit) };
  const last = { date: lastRec.date, v: conv(lastRec.weight, lastRec.unit) };
  const weight = {
    unit: u, entries: byUnit.reduce((n, r) => n + r.count, 0), start: { date: first.date, weight: first.v }, latest: { date: last.date, weight: last.v },
    change: round(last.v - first.v, 1), min: Math.min(...byUnit.map((r) => conv(r.min.weight, r.key))), max: Math.max(...byUnit.map((r) => conv(r.max.weight, r.key))),
  };
  const spanDays = daysBetween(first.date, last.date);
  if (spanDays >= 7) weight.per_week = round(((last.v - first.v) / spanDays) * 7, 2);
  if (goals.target_weight !== undefined) {
    weight.target = goals.target_weight;
    weight.to_go = round(last.v - goals.target_weight, 1);
  }
  const trend = trendSummary(series.points, goals, u);
  if (trend) {
    const before = trendAt(series.points, addDays(since, -1)) ?? series.points.find((p) => p.date >= since);
    if (covered && before) trend.change = round(series.points.at(-1).trend - before.trend, 1);
    weight.trend = trend;
  }
  const bf = inPeriod.filter((r) => r.body_fat_pct !== undefined);
  if (bf.length) weight.body_fat_pct = { latest: bf.at(-1).body_fat_pct, date: bf.at(-1).date, ...(covered && bf.length > 1 ? { change: round(bf.at(-1).body_fat_pct - bf[0].body_fat_pct, 1) } : {}) };
  return weight;
}

/** Body measurements in since..until (one query; they are few): each site's latest and its change in the period, in the latest one's unit. */
async function measurementStats(ctx, since, until) {
  const recs = (await ctx.store.list(D, { type: 'measurement', since, until, limit: 100 })).sort(byWhenAsc);
  if (!recs.length) return null;
  const last = recs.at(-1);
  const out = { unit: last.unit, entries: recs.length };
  for (const k of [...MEASURE_SITES, 'body_fat_pct']) {
    const has = recs.filter((r) => r[k] !== undefined);
    if (!has.length) continue;
    const v = (r) => (k === 'body_fat_pct' ? r[k] : round(convertLength(r[k], r.unit, last.unit), 1));
    out[k] = { latest: v(has.at(-1)), date: has.at(-1).date, ...(has.length > 1 ? { change: round(v(has.at(-1)) - v(has[0]), 1) } : {}) };
  }
  return out;
}

// Muscle groups counted for weekly sets (each workout keeps its working sets per group, group_sets).
const SET_GROUPS = MUSCLE_GROUPS.filter((g) => g !== 'cardio');
const MAX_PROGRESS_ROWS = 60;

/**
 * Progress at a distance activity (fitness_stats exercise "run", "rowing", "bike"): per session
 * its distance (in the owner's unit), minutes and pace; weekly totals past 60 sessions; the
 * fastest session in the period and pace_change (first vs last timed session, in seconds per
 * unit, negative = faster, or speed for rides); all-time bests from its pr records.
 */
async function distanceProgress(ctx, key, prs, since, until, prefs) {
  const u = prefs.distanceUnit;
  const ws = (await ctx.store.list(D, { type: 'workout', since, until, where: { exercise_keys: { has: key } }, fields: PR_FIELDS, limit: 400 })).sort(byWhenAsc);
  let kind = null;
  const sessions = [];
  for (const w of ws) {
    const parts = distanceParts(w).filter((p) => exerciseKey(p.name) === key);
    if (!parts.length) continue;
    kind ??= parts[0].kind;
    const km = parts.reduce((s, p) => s + toKm(p.distance, p.unit), 0);
    const timed = parts.every((p) => p.minutes > 0);
    sessions.push({ date: w.date, km, minutes: timed ? parts.reduce((s, p) => s + p.minutes, 0) : null });
  }
  let rows = sessions;
  let per = 'session';
  if (sessions.length > MAX_PROGRESS_ROWS) {
    const weeks = new Map();
    for (const s of sessions) {
      const mon = addDays(s.date, -weekdayMon0(s.date));
      const cur = weeks.get(mon) ?? { date: mon, km: 0, minutes: 0, untimed: false };
      cur.km += s.km;
      if (s.minutes === null) cur.untimed = true;
      else cur.minutes += s.minutes;
      weeks.set(mon, cur);
    }
    rows = [...weeks.values()].map((s) => ({ ...s, minutes: s.untimed ? null : s.minutes }));
    per = 'week';
  }
  const paceAt = (s) => (s.minutes ? paceText(kind, u, s.km / (s.minutes / 60)) : null);
  const name = prs.find((p) => p.metric === 'distance')?.exercise ?? key;
  const out = { name, unit: u, sessions: sessions.length, per, columns: ['date', 'distance', 'minutes', 'pace'] };
  out.rows = rows.map((s) => [s.date, round(convertDistance(s.km, 'km', u), 2), s.minutes === null ? null : round(s.minutes, 1), paceAt(s)?.text ?? null]);
  const timed = sessions.filter((s) => s.minutes);
  if (timed.length) {
    const top = timed.reduce((a, s) => (s.km / s.minutes > a.km / a.minutes ? s : a));
    out.best_in_period = { date: top.date, distance: round(convertDistance(top.km, 'km', u), 2), minutes: top.minutes, pace: paceAt(top).text };
  }
  if (timed.length > 1) {
    // First timed session vs the last: faster or slower, in the pace's own terms.
    const kmh = (s) => s.km / (s.minutes / 60);
    const [a, b] = [timed[0], timed.at(-1)];
    const pb = paceText(kind, u, kmh(b));
    if (pb.metric === 'speed') {
      const d = round(pb.value - paceText(kind, u, kmh(a)).value, 1);
      out.pace_change = { value: d, text: d === 0 ? 'same speed' : `${Math.abs(d)} ${pb.unit} ${d > 0 ? 'faster' : 'slower'}` };
    } else {
      const d = Math.round(paceSeconds(kind, u, kmh(b)) - paceSeconds(kind, u, kmh(a)));
      out.pace_change = { seconds: d, text: d === 0 ? 'same pace' : `${raceClock(Math.abs(d))} ${pb.unit} ${d < 0 ? 'faster' : 'slower'}` };
    }
  }
  const allTime = {};
  for (const p of prs) allTime[p.metric] = { value: p.value, unit: p.unit, date: p.date, text: prText({ ...p, previous: undefined }) };
  out.all_time = allTime;
  if (!sessions.length) out.note = `not done between ${since} and ${until}; widen the period`;
  return out;
}

/**
 * One lift's progress over since..until (fitness_stats exercise): per session its best working
 * set by estimated 1RM, the 1RM itself, working sets and volume; weekly bests when there are
 * more than 60 sessions. Workouts with the lift are found in SQL by exercise_keys, so only those
 * are read; all-time bests come from its pr records. Names match like PRs ("bench" is bench
 * press), else a unique lift whose name contains the words.
 */
async function exerciseProgress(ctx, name, since, until, prefs) {
  const kind = knownKind(name);
  let key = exerciseKey(kind && CARDIO_KINDS.has(kind) ? kind : name); // "running" is the run kind
  let prs = await ctx.store.list(D, { type: 'pr', where: { key }, limit: 20 });
  const lifts = ['weight', 'e1rm', 'reps'];
  if (prs.length && !prs.some((p) => lifts.includes(p.metric))) return distanceProgress(ctx, key, prs, since, until, prefs);
  if (!prs.length) {
    const known = [...new Map((await ctx.store.list(D, { type: 'pr', where: { metric: { in: ['weight', 'reps'] } }, fields: ['key', 'exercise'], limit: 300 })).map((p) => [p.key, p])).values()];
    const hits = known.filter((p) => p.key.includes(key) || key.includes(p.key));
    if (hits.length !== 1) {
      throw new ToolError(hits.length
        ? `"${name}" could be ${hits.slice(0, 8).map((p) => p.exercise).join(', ')}: say which`
        : `no lift called "${name}" has been logged${known.length ? `; lifts: ${known.slice(0, 15).map((p) => p.exercise).join(', ')}` : ''}`);
    }
    key = hits[0].key;
    prs = await ctx.store.list(D, { type: 'pr', where: { key }, limit: 10 });
  }
  const u = prefs.weightUnit;
  const conv = (w, unit) => round(convertWeight(w, unit || u, u), 1);
  const ws = (await ctx.store.list(D, { type: 'workout', since, until, where: { exercise_keys: { has: key } }, fields: ['time', 'exercises'], limit: 400 })).sort(byWhenAsc);
  const sessions = [];
  for (const w of ws) {
    const lifts = (w.exercises || []).filter((e) => exerciseKey(e.name) === key);
    let best = null;
    let sets = 0;
    let volume = 0;
    let reps = 0;
    for (const e of lifts) {
      const b = bestSet(e);
      if (b && (!best || conv(b.e1rm, e.unit) > best.e1rm)) best = { weight: conv(b.weight, e.unit), reps: b.reps, e1rm: conv(b.e1rm, e.unit) };
      const work = (e.sets_detail ? e.sets_detail.filter((s) => s.type !== 'warmup') : null);
      sets += work ? work.length : e.sets ?? (Array.isArray(e.reps) ? e.reps.length : 1);
      volume += convertWeight(exerciseVolume(e), e.unit || u, u);
      reps = Math.max(reps, ...(work ? work.map((s) => s.reps || 0) : [].concat(e.reps ?? 0)));
    }
    sessions.push({ date: w.date, best, sets, volume: Math.round(volume), reps });
  }
  const lifted = sessions.some((s) => s.best);
  let rows = sessions;
  let per = 'session';
  if (sessions.length > MAX_PROGRESS_ROWS) {
    // Weekly bests (keyed by the Monday), so a year of a lift trained daily still fits.
    const weeks = new Map();
    for (const s of sessions) {
      const mon = addDays(s.date, -weekdayMon0(s.date));
      const cur = weeks.get(mon);
      const better = lifted ? (s.best?.e1rm || 0) > (cur?.best?.e1rm || 0) : s.reps > (cur?.reps || 0);
      weeks.set(mon, { ...(better || !cur ? s : cur), date: mon, sets: (cur?.sets || 0) + s.sets, volume: (cur?.volume || 0) + s.volume });
    }
    rows = [...weeks.values()];
    per = 'week';
  }
  const pr = (metric) => prs.find((p) => p.metric === metric);
  const out = { name: pr('weight')?.exercise ?? pr('reps')?.exercise ?? name, unit: u, sessions: sessions.length, per };
  if (lifted) {
    out.columns = ['date', 'weight', 'reps', 'e1rm', 'sets', 'volume'];
    out.rows = rows.map((s) => [s.date, s.best?.weight ?? null, s.best?.reps ?? null, s.best?.e1rm ?? null, s.sets, s.volume]);
    const withBest = sessions.filter((s) => s.best);
    if (withBest.length > 1) out.e1rm_change = round(withBest.at(-1).best.e1rm - withBest[0].best.e1rm, 1);
    const top = withBest.reduce((a, s) => (!a || s.best.e1rm > a.best.e1rm ? s : a), null);
    if (top) out.best_in_period = { date: top.date, weight: top.best.weight, reps: top.best.reps, e1rm: top.best.e1rm };
  } else {
    out.columns = ['date', 'max_reps', 'sets'];
    out.rows = rows.map((s) => [s.date, s.reps, s.sets]);
  }
  const allTime = {};
  for (const p of prs) if (p.metric !== 'distance') allTime[p.metric] = { value: p.metric === 'reps' ? p.value : conv(p.value, p.unit), date: p.date };
  if (Object.keys(allTime).length) out.all_time = allTime;
  if (!sessions.length) out.note = `not done between ${since} and ${until}; widen the period`;
  return out;
}

const TOP_FOODS = 8;

/**
 * The foods that gave the most calories and the most protein over a period, summed per food over
 * meal items in SQL (two bounded groups) and named with one read: [{ food, calories|protein_g,
 * pct (of the period's total), times }]. Items logged before food memory have no food and are left out.
 */
async function topFoods(ctx, since, until, dayTotals) {
  const q = { type: 'meal', since, until, each: 'items', by: 'food', sum: ['calories', 'protein_g'], top: TOP_FOODS + 1 };
  const byCal = (await ctx.store.group(D, { ...q, rank: 'calories' })).filter((r) => r.key).slice(0, TOP_FOODS);
  const byProt = (await ctx.store.group(D, { ...q, rank: 'protein_g' })).filter((r) => r.key).slice(0, TOP_FOODS);
  const names = new Map((await ctx.store.getMany('food', [...byCal, ...byProt].map((r) => r.key), { fields: ['name'] })).map((f) => [f.id, f.name]));
  const total = (k) => dayTotals.reduce((s, t) => s + (t[k] || 0), 0);
  const rows = (list, k) => list.map((r) => {
    const v = r.sum[k] || 0;
    return { food: names.get(r.key) ?? r.key, [k]: k === 'calories' ? Math.round(v) : round(v, 1), pct: total(k) ? Math.round((100 * v) / total(k)) : 0, times: r.count };
  });
  return { by_calories: rows(byCal, 'calories'), by_protein: rows(byProt, 'protein_g') };
}

const stats = defineTool({
  name: 'fitness_stats',
  description:
    'Trends over a period: average daily calories/macros on logged days vs goals (each day against its own target), days logged and logging streaks, by_day [calories, protein_g, carbs_g, fat_g] for charts (periods up to 31 days), workouts by kind, minutes, lifting volume, distance, working sets per week by muscle group, workout-week streak, ' +
    'fasting (average first and last meal, eating window and hours fasted, from meal times; days met vs the fasting target), weight (with the trend weight, its weekly rate and ETA to the target), body fat and measurements, PRs set in the period (newest 10; prs_total when there are more), and expenditure: maintenance calories measured from intake and the trend weight over the last 28 days, with daily calories for a weekly rate (the goal\'s weekly_rate, or toward target_weight), or what data it still needs. ' +
    'top_foods: true adds which foods gave the most calories and protein ("where do my calories come from"). exercise: one lift\'s progress instead ("how has my bench progressed"): best set, estimated 1RM, sets and volume per session (default the last year); for a run, ride, swim or row ("is my running getting faster"): distance, minutes and pace per session, the change in pace and its best times. ' +
    `period: week (last 7 days), month (last 30), year (last 365), or give since/until for a custom range of up to ${MAX_STATS_DAYS} days (e.g. a calendar month).`,
  input: {
    period: { type: 'string', enum: ['week', 'month', 'year', 'custom'], description: 'Default week (year with exercise)' },
    since: { type: 'string', description: 'YYYY-MM-DD (custom range start)' },
    until: { type: 'string', description: 'YYYY-MM-DD (custom range end, inclusive; default today)' },
    top_foods: { type: 'boolean', description: 'Also list the foods that gave the most calories and the most protein in the period' },
    micros: { type: 'boolean', description: 'Also average sugar, saturated fat and sodium (shown anyway for those with a goal)' },
    exercise: { type: 'string', description: 'A lift ("bench", "squat") or a distance activity ("run", "bike"): answer with its progress over the period only' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const today = localDate(ctx);
    const span = { week: 7, month: 30, year: 365 }[args.period || (args.exercise ? 'year' : 'week')] ?? 7;
    const until = parseDay(args.until, ctx, 'until') || today;
    const since = parseDay(args.since, ctx, 'since') || addDays(until, -(span - 1));
    if (since > until) throw new ToolError('since must be on or before until');
    const days = daysBetween(since, until) + 1;
    if (days > MAX_STATS_DAYS) throw new ToolError(`since..until covers ${days} days; ask for at most ${MAX_STATS_DAYS} days per call (e.g. one year at a time)`);
    const goals = await getGoals(ctx);
    const prefs = prefsFrom(goals);
    if (args.exercise !== undefined) {
      const name = str(args.exercise, 80);
      if (!name) throw new ToolError('exercise needs a lift name, e.g. "bench"');
      return { since, until, exercise: await exerciseProgress(ctx, name, since, until, prefs) };
    }

    // Meal totals per day and training days, summed in SQL.
    const activity = await dailyActivity(ctx, since, until);
    const dayTotals = [...activity.meals.values()];
    const nutrition = { days_logged: activity.meals.size, days_in_period: days };
    if (dayTotals.length) {
      const avg = {};
      for (const k of ['calories', 'protein_g', 'carbs_g', 'fat_g', ...MICROS]) avg[k] = dayTotals.reduce((s, t) => s + (t[k] || 0), 0) / dayTotals.length;
      for (const k of MICROS) if (!avg[k]) delete avg[k];
      nutrition.avg_per_logged_day = shown(roundMacros(avg), goals, args.micros);
      // Each day against its own targets (by_weekday).
      const vs = (k) => [...activity.meals].map(([d, t]) => [t[k], goalsOn(goals, d)[k]]).filter(([, g]) => g !== undefined);
      const cal = vs('calories');
      if (cal.length) {
        nutrition.days_over_calorie_goal = cal.filter(([v, g]) => v > g).length;
        nutrition.avg_vs_calorie_goal = Math.round(cal.reduce((s, [v, g]) => s + v - g, 0) / cal.length);
      }
      const prot = vs('protein_g');
      if (prot.length) nutrition.days_hit_protein_goal = prot.filter(([v, g]) => v >= g).length;
      // For charts: [calories, protein_g, carbs_g, fat_g] per logged day.
      if (days <= 31) nutrition.by_day = Object.fromEntries([...activity.meals].map(([d, t]) => [d, [t.calories, t.protein_g, t.carbs_g, t.fat_g]]));
    }
    const fasting = fastingStats(activity, since, until, goals, today);
    if (fasting) nutrition.fasting = fasting;
    if (Object.keys(goalMacros(goals)).length) nutrition.goals = goalMacros(goals);
    if (goals.by_weekday) nutrition.goals_by_weekday = goals.by_weekday;
    const streaks = await currentStreaks(ctx, today, { since, until, days: activity });
    nutrition.logging_streak = { current: streaks.meal, longest_in_period: longestStreak(new Set(activity.meals.keys()), since, until) };

    // Workouts per kind with their totals and working sets per muscle group, in SQL (volume_kg,
    // distance_km and group_sets are saved on each workout).
    const setSums = SET_GROUPS.map((g) => `group_sets.${g}`);
    const kindRows = await ctx.store.group(D, { type: 'workout', by: 'kind', since, until, sum: ['duration_min', 'calories_burned', 'volume_kg', 'distance_km', ...setSums] });
    const total = (f) => kindRows.reduce((s, r) => s + (r.sum[f] || 0), 0);
    const count = kindRows.reduce((n, r) => n + r.count, 0);
    const training = {
      count,
      by_kind: Object.fromEntries(kindRows.sort((a, b) => b.count - a.count).map((r) => [r.key, r.count])),
      days_trained: activity.trained.size,
      total_minutes: Math.round(total('duration_min')),
      avg_per_week: round((count / days) * 7, 1),
    };
    const volumeKg = total('volume_kg');
    const distanceKm = total('distance_km');
    const burned = total('calories_burned');
    if (volumeKg) training.lifting_volume = { value: Math.round(volumeKg / toKg(1, prefs.weightUnit)), unit: prefs.weightUnit };
    if (distanceKm) training.distance = { value: round(convertDistance(distanceKm, 'km', prefs.distanceUnit), 1), unit: prefs.distanceUnit };
    if (burned) training.calories_burned = burned;
    // Working sets a week per muscle group (main group 1, others it trains 0.5), to the half set.
    const weekly = SET_GROUPS.map((g) => [g, Math.round(((total(`group_sets.${g}`) / days) * 7) * 2) / 2]).filter(([, n]) => n > 0);
    if (weekly.length) training.sets_per_week = Object.fromEntries(weekly.sort((a, b) => b[1] - a[1]));
    training.consecutive_days_streak = streaks.workout;
    if (goals.workouts_per_week !== undefined) {
      training.goal_per_week = goals.workouts_per_week;
      // Complete Mon-Sun weeks in a row meeting the goal, counting back from last week: half a
      // year of weekly counts first, ten years only if the streak runs past that.
      const thisMonday = addDays(today, -weekdayMon0(today));
      let floor = addDays(thisMonday, -7 * 26);
      const weeks = await workoutsPerWeek(ctx, floor, today);
      training.this_week_so_far = weeks.get(thisMonday) || 0;
      let streak = 0;
      for (let mon = addDays(thisMonday, -7); streak < 520; mon = addDays(mon, -7)) {
        if (mon < floor) {
          if (floor < addDays(thisMonday, -7 * 26)) break;
          const older = addDays(thisMonday, -7 * 521);
          for (const [k, n] of await workoutsPerWeek(ctx, older, addDays(floor, -1))) weeks.set(k, n);
          floor = older;
        }
        if ((weeks.get(mon) || 0) < goals.workouts_per_week) break;
        streak++;
      }
      training.weeks_meeting_goal_streak = streak;
    }
    if (args.top_foods) nutrition.top_foods = await topFoods(ctx, since, until, dayTotals);
    const prs = await prsBetween(ctx, since, until);
    // One window of weigh-ins ending at until gives the trend, its rate and the expenditure.
    const series = await weightSeries(ctx, addDays(until, -(TREND_WINDOW - 1)), until, prefs.weightUnit);
    const weight = await weightTrend(ctx, since, until, goals, prefs, series);
    const measurements = await measurementStats(ctx, since, until);
    // Expenditure over the 28 days ending yesterday (today is not over) or at until; its intake
    // comes from the period's daily totals when they cover it, else one more group.
    const end = until < today ? until : addDays(today, -1);
    const start = addDays(end, -(RATE_DAYS - 1));
    const intake = start >= since && end <= until ? activity.meals : (await dailyActivity(ctx, start, end)).meals;
    const spent = expenditure({ intake, points: series.points, end, goals, u: prefs.weightUnit });
    return {
      since, until, nutrition, workouts: training, prs: prs.rows, ...(prs.total > prs.rows.length ? { prs_total: prs.total } : {}),
      weight, ...(measurements ? { measurements } : {}), expenditure: spent,
    };
  },
});

// Search ranks at most this many candidates found by SQL; without dates it looks at the last year first.
const SEARCH_CANDIDATES = 200;
const SEARCH_DEFAULT_DAYS = 365;

/** A search result row: meals list their items as one line, with calories and the three main macros (no time: the meal says it). */
function searchRow(r) {
  if (r.type !== 'meal') return compact(r);
  const out = { id: r.id, type: 'meal', date: r.date, meal: r.meal };
  out.items = (r.items || []).map(itemLabel).join(', ');
  const { calories, protein_g, carbs_g, fat_g } = r.totals || {};
  out.totals = { calories, protein_g, carbs_g, fat_g };
  if (r.estimated) out.estimated = true;
  if (r.notes) out.notes = r.notes;
  return out;
}

const searchTool = defineTool({
  name: 'fitness_search',
  description:
    'Search the owner\'s meals, workouts, weigh-ins and measurements by text, type and date range: "when did I last do squats", "pizza this month", "runs over the summer", "weigh-ins since June". ' +
    'Without since/until it searches the last year, then all history if nothing matched. Results are newest first among equally good matches, each with days_ago and its id; ' +
    'total is how many matched (results show the first `limit`). Meal items are one line ("2 slices pizza, 1 apple") with the meal\'s totals.',
  input: {
    query: { type: 'string', description: 'Key words to match in foods, exercises, workout kind, muscle groups, meal name and notes, e.g. "squat" or "pizza". Omit to list by date.' },
    type: { type: 'string', description: 'meal, workout, weight or measurement (default all)' },
    since: { type: 'string', description: 'YYYY-MM-DD or "yesterday". Default: one year ago' },
    until: { type: 'string', description: 'YYYY-MM-DD, inclusive' },
    meal: { type: 'string', description: 'Only this meal: breakfast, lunch, dinner, snack' },
    kind: { type: 'string', description: 'Only this workout kind, e.g. run, strength' },
    sort: { type: 'string', enum: ['relevance', 'newest', 'oldest'] },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 20, at most 100' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const type = args.type ? entryType(args.type) : undefined;
    const since = parseDay(args.since, ctx, 'since');
    const until = parseDay(args.until, ctx, 'until');
    const today = localDate(ctx);
    const limit = Math.min(Math.max(Math.round(args.limit ?? 20), 1), 100);
    const where = {};
    if (args.meal) where.meal = mealName(args.meal);
    if (args.kind) where.kind = workoutKind(args.kind);
    const types = type ? [type] : where.meal ? ['meal'] : where.kind ? ['workout'] : ENTRY_TYPES;
    const textOf = (r) => {
      const parts = [r.type, r.meal, r.kind, r.notes];
      for (const it of r.items || []) parts.push(it.name, it.quantity);
      for (const e of r.exercises || []) parts.push(e.name, e.notes);
      for (const g of r.type === 'workout' ? workoutGroups(r) : []) parts.push(g);
      const s = parts.filter(Boolean).join(' ');
      return `${s} ${singularWords(s).join(' ')}`;
    };
    const query = args.query ? singularWords(args.query).join(' ') : undefined;
    const order = args.sort === 'oldest' ? { by: 'when', desc: false } : undefined;
    const run = async (from) => {
      const q = { type: types, since: from, until, where, order };
      if (!query) {
        const recs = await ctx.store.list(D, { ...q, limit });
        return { hits: recs, total: recs.length < limit ? recs.length : await ctx.store.count(D, q) };
      }
      // SQL keeps entries containing a query word (workouts store their muscle groups, so "legs"
      // finds squats); code ranks them.
      const recs = await ctx.store.find(D, { ...q, text: query, limit: SEARCH_CANDIDATES });
      const hits = search(recs.map((r) => ({ ...r, _text: textOf(r) })), { query, fields: ['_text'], limit: Infinity, sort: args.sort });
      return { hits: hits.slice(0, limit), total: hits.length, capped: recs.length === SEARCH_CANDIDATES };
    };
    const windowed = !since && !until;
    let from = windowed ? addDays(today, -(SEARCH_DEFAULT_DAYS - 1)) : since;
    let res = await run(from);
    if (windowed && !res.total) {
      from = undefined;
      res = await run(undefined);
    }
    // One type searched: say it once instead of on every row.
    const results = res.hits.map((r) => {
      const { type: t, ...row } = searchRow(r);
      return { ...(types.length > 1 ? { type: t } : {}), ...row, days_ago: daysBetween(r.date, today) };
    });
    const out = { ...(types.length === 1 ? { type: types[0] } : {}), count: results.length, total: res.total };
    const notes = [];
    if (windowed && from) {
      out.since = from;
      notes.push('searched the last year; pass since for older entries');
    }
    if (res.capped) notes.push(`only the newest ${SEARCH_CANDIDATES} entries containing these words were ranked; narrow with since/until, type, meal or kind`);
    if (results.length < res.total) notes.push(`showing ${results.length} of ${res.total}`);
    if (notes.length) out.note = `${notes.join('; ')}.`;
    out.results = results;
    return out;
  },
});

const suggestWorkout = defineTool({
  name: 'fitness_suggest_workout',
  description:
    'Gather the owner\'s recent training to recommend today\'s workout ("what should I do today?", "plan my leg day"). Returns recent workouts, days since each muscle group and activity was trained (over all history), ' +
    'weekly goal progress, consecutive training days, PRs from the last 30 days, recent working sets per exercise with best weight and estimated 1RM, and the saved routines with when each was last done ("what routines do I have"). YOU then propose the workout using the guidance; respect any time, equipment or focus the owner mentions.',
  input: {
    focus: { type: 'string', description: 'Optional focus, e.g. "legs", "cardio", "upper body": filters the exercise history' },
    lookback_days: { type: 'integer', minimum: 7, maximum: 180, description: 'History window for recent workouts and exercises, default 28' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const today = localDate(ctx);
    const lookback = Math.min(Math.max(Math.round(args.lookback_days ?? 28), 7), 180);
    const since = addDays(today, -(lookback - 1));
    const goals = await getGoals(ctx);
    const recent = (await ctx.store.list(D, { type: 'workout', since, until: today, limit: 200 })).sort(byWhenAsc);
    // "Last trained" over all history, in SQL: per kind, and per combination of muscle groups
    // (a workout's sorted `groups`; there are few distinct combinations).
    const kindRows = await ctx.store.group(D, { type: 'workout', by: 'kind', until: today, max: ['date'] });
    const groupRows = await ctx.store.group(D, { type: 'workout', by: 'groups', until: today, max: ['date'] });

    const blank = () => ({ last: null, days_since: null, sessions_7d: 0 });
    const groups = {};
    for (const g of MUSCLE_GROUPS) groups[g] = blank();
    for (const r of groupRows) {
      let list;
      try {
        list = JSON.parse(r.key);
      } catch {
        continue;
      }
      for (const g of Array.isArray(list) ? list : []) {
        groups[g] ??= blank();
        if (!groups[g].last || r.max.date > groups[g].last) {
          groups[g].last = r.max.date;
          groups[g].days_since = daysBetween(r.max.date, today);
        }
      }
    }
    const kinds = {};
    for (const r of kindRows) kinds[r.key] = { last: r.max.date, days_since: daysBetween(r.max.date, today), count_in_window: 0 };
    for (const w of recent) {
      if (kinds[w.kind]) kinds[w.kind].count_in_window++;
      if (daysBetween(w.date, today) < 7) for (const g of w.groups || workoutGroups(w)) (groups[g] ??= blank()).sessions_7d++;
    }

    // Latest working set per exercise in the window, most recently trained first, with the best weight from its PR record.
    const matchesFocus = focusMatcher(args.focus);
    const exMap = new Map();
    for (const w of recent) {
      for (const e of w.exercises || []) {
        const key = exerciseKey(e.name);
        if (!matchesFocus(e.name)) continue;
        const prev = exMap.get(key);
        exMap.set(key, { exercise: e.name, last_date: w.date, last: exerciseSummary(e), times_in_window: (prev?.times_in_window || 0) + 1, ...(w.effort ? { last_effort: w.effort } : {}) });
      }
    }
    const bests = exMap.size ? await ctx.store.list(D, { type: 'pr', where: { key: { in: [...exMap.keys()] }, metric: { in: ['weight', 'e1rm'] } }, limit: 400 }) : [];
    const bestBy = new Map(bests.map((p) => [`${p.key} ${p.metric}`, p]));
    const exercises = [...exMap.entries()].map(([key, x]) => {
      const b = bestBy.get(`${key} weight`);
      const e = bestBy.get(`${key} e1rm`);
      return { ...x, ...(b ? { best_weight: `${b.value} ${b.unit}` } : {}), ...(e ? { best_e1rm: `${e.value} ${e.unit}` } : {}) };
    }).sort((a, b) => b.last_date.localeCompare(a.last_date)).slice(0, 20);
    // Saved routines (a catalog) and when each was last done (in SQL, by the workouts' routine).
    const routineRecs = await ctx.store.list(D, { type: 'routine', all: true, fields: ROUTINE_FIELDS });
    const lastDone = routineRecs.length ? new Map((await ctx.store.group(D, { type: 'workout', by: 'routine', until: today, max: ['date'] })).map((r) => [r.key, r.max.date])) : new Map();

    let yesterdayStreak = currentStreak(new Set(recent.map((w) => w.date)), addDays(today, -1));
    if (yesterdayStreak >= lookback - 2) yesterdayStreak = currentStreak((await dailyActivity(ctx, addDays(today, -400), today)).trained, addDays(today, -1));
    const last = recent.at(-1) ?? (kindRows.length ? await ctx.store.latest(D, { type: 'workout', until: today }) : null);
    const week = recent.filter((w) => w.date > addDays(today, -7)).length;
    const recentPrs = await ctx.store.list(D, { type: 'pr', since: addDays(today, -30), until: today, where: { previous: { exists: true } }, limit: 10 });
    const out = {
      today,
      done_today: recent.filter((w) => w.date === today).map((w) => compactWorkout(w)),
      week: { workouts_last_7_days: week, ...(goals.workouts_per_week !== undefined ? { goal: goals.workouts_per_week, remaining: Math.max(0, goals.workouts_per_week - week) } : {}) },
      consecutive_days_trained_before_today: yesterdayStreak,
      last_workout: last ? { ...compactWorkout(last), days_ago: daysBetween(last.date, today) } : null,
      muscle_groups: groups,
      kinds,
      exercises,
      recent_workouts: recent.slice(-10).reverse().map((w) => compactWorkout(w)),
      recent_prs: recentPrs.map(prRow),
      ...(routineRecs.length ? {
        routines: routineRecs.map((r) => ({ name: r.name, exercises: r.exercises.map((e) => e.name).join(', '), last_done: lastDone.get(r.id) ?? null }))
          .sort((a, b) => (a.last_done ?? '').localeCompare(b.last_done ?? '')),
      } : {}),
      guidance:
        'Propose one workout for today. Prioritize muscle groups/activities with the most days_since (null = not in history), avoid groups trained in the last 48h, ' +
        'and keep the owner on pace for the weekly goal. For lifts, base weights on the "last" working sets: add a small increment (about 2.5-5%) when last_effort was 7 or lower or reps were completed, hold otherwise. ' +
        'Suggest rest or light mobility/cardio after 3+ consecutive training days or a last effort of 9-10. If done_today is not empty, suggest something complementary or rest. ' +
        'Ask about available time and equipment if unknown; you may suggest exercises outside the history. When one of the routines fits (least recently done first), suggest it by name: fitness_log_workout {routine} logs it.',
    };
    if (!kindRows.length) out.note = 'No workouts logged yet: ask about goals, experience and equipment, then suggest a beginner-friendly session.';
    return out;
  },
});

/**
 * A meal's items with one fixed (fitness_update_entry item): picked by index (from 1) or name.
 * Nutrition given replaces the item's (as the owner's numbers unless estimated); a new quantity
 * alone leaves the numbers to food memory, or scales the old ones when memory can't. The other
 * items keep their numbers (`keep`).
 */
function fixItem(items, fix) {
  if (!fix || typeof fix !== 'object') throw new ToolError('item must be an object like {"name": "rice", "quantity": "1.5 cups"}');
  let i = -1;
  if (fix.index !== undefined) i = Number(fix.index) - 1;
  else if (fix.name) {
    const key = foodKey(fix.name);
    i = items.findIndex((it) => foodKey(it.name) === key);
    if (i < 0) i = items.findIndex((it) => it.name.toLowerCase().includes(String(fix.name).toLowerCase()) || String(fix.name).toLowerCase().includes(it.name.toLowerCase()));
  }
  if (!items[i]) throw new ToolError(`which item? this meal has: ${items.map((it, n) => `${n + 1}. ${it.name}`).join(', ')}; pass item.name or item.index`);
  const { name, index, ...rest } = fix;
  const cur = items[i];
  // Macros alone ("that bar has 10 g protein"): added to the calories and nutrients the item has.
  const has = (n, aliases = []) => [n, ...aliases].some((a) => rest[a] !== undefined && rest[a] !== null);
  const kept = {};
  if (!has('calories', ['kcal', 'cal']) && NUTRIENT_ALIASES.some(([n, al]) => has(n, al)) && cur.calories !== undefined) {
    kept.calories = cur.calories;
    for (const [n, al] of NUTRIENT_ALIASES) if (!has(n, al) && cur[n] !== undefined) kept[n] = cur[n];
    if (cur.estimated && rest.estimated === undefined) kept.estimated = true;
  }
  const [given] = normalizeItems([{ name: cur.name, ...kept, ...rest }]);
  // An item matched to a similar food (`matched`) that gets its own numbers is its own food after all.
  const own = given.calories !== undefined && cur.matched;
  const next = { name: cur.name, ...(cur.food && !own ? { food: cur.food, ...(cur.matched ? { matched: cur.matched } : {}) } : {}), quantity: given.quantity ?? cur.quantity };
  if (next.quantity === undefined) delete next.quantity;
  if (given.grams) next.grams = given.grams;
  if (given.calories !== undefined) {
    for (const [k, v] of Object.entries(given)) if (k === 'calories' || k === 'estimated' || NUTRIENT_ALIASES.some(([n]) => n === k)) next[k] = v;
  } else if (given.quantity !== undefined && cur.amount > 0 && cur.unit) {
    // Fallback for when memory has nothing on this food: the old numbers, scaled.
    const amt = amountIn(parseQuantity(given.quantity), { unit: cur.unit, name: cur.name, typical: cur.amount, grams: given.grams });
    if (amt !== null) Object.assign(next, scale(perUnitOf(cur, cur.amount), amt), { estimated: true });
  }
  return items.map((it, n) => (n === i ? next : it));
}

const UPDATE_INPUT = {
  id: { type: 'string', description: 'Entry id from a log/search/day summary result, or "last" for the most recently logged entry (narrow with type)' },
  type: { type: 'string', description: 'meal, workout, weight or measurement; used with id "last"' },
  ...WHEN_INPUT,
  notes: { type: ['string', 'null'], description: 'New notes (null clears)' },
  items: { type: 'array', items: ITEM_SCHEMA, description: 'Meal: the FULL corrected item list (replaces all items)' },
  item: {
    type: 'object',
    description: 'Meal: fix ONE item and keep the rest. name (or index from 1) picks it; give its new quantity and/or nutrition (kept as given; without estimated, saved for that food so later logs use it too). Macros alone (protein_g...) are added to its calories. A new quantity alone rescales its nutrition',
    properties: { name: { type: 'string' }, index: { type: 'integer' }, ...Object.fromEntries(Object.entries(ITEM_SCHEMA.properties).filter(([k]) => k !== 'name' && k !== 'rating')) },
  },
  meal: { type: 'string', description: 'Meal: breakfast, lunch, dinner or snack' },
  ...Object.fromEntries(Object.entries(WORKOUT_FIELDS).map(([k, v]) => [k, { ...v, description: `Workout: ${v.description || k}` }])),
  weight: { type: NUMBER_OR_STRING, description: 'Weigh-in: corrected weight' },
  unit: { type: 'string', description: 'Weigh-in: lb or kg' },
  body_fat_pct: { type: NUMBER_OR_STRING, description: 'Weigh-in or measurement: body fat %' },
  measurements: { type: 'object', description: 'Measurement: sites to change, e.g. {"waist": 33.5}; null removes one' },
  measure_unit: { type: 'string', description: 'Measurement: in or cm' },
};
const FIELDS_BY_TYPE = {
  meal: ['items', 'item', 'meal'],
  workout: Object.keys(WORKOUT_FIELDS),
  weight: ['weight', 'unit', 'body_fat_pct'],
  measurement: ['measurements', 'measure_unit', 'body_fat_pct'],
};

const updateEntry = defineTool({
  name: 'fitness_update_entry',
  description:
    'Correct a logged meal, workout, weigh-in or measurement ("actually that was 2 slices", "make that 225 not 25", "that was yesterday"). Only the fields given change; ' +
    'for one meal item use item {name, quantity?, calories?...} (nutrition the owner gives is remembered for that food); to change several, pass the full corrected items list. Use id "last" (with type) for the entry just logged.',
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
    let saved;
    let note = '';
    if (existing.type === 'meal') {
      // Items go through food memory; items not being changed keep their numbers.
      const { item, ...rest } = input;
      let raw = (existing.items || []).map((it) => ({ ...it, keep: true }));
      if (rest.items !== undefined) raw = normalizeItems(rest.items).map(({ rating, ...it }) => it);
      else if (item !== undefined) raw = fixItem(raw, item);
      const draft = buildMeal(rest, ctx, base, []);
      const mem = await remember(ctx.store, raw, { date: draft.date, mealId: existing.id, previous: existing });
      const res = await ctx.store.commit({ put: { [D]: [withItems(draft, mem.items)], ...(mem.foods.length ? { food: mem.foods } : {}) }, foodStats: mem.stats });
      [saved] = res.put[D];
      note = memoryMessage(mem.notes);
    } else if (existing.type === 'workout') {
      // Keep PR records right: the workout and its records in one batch.
      const rec = buildWorkout(input, ctx, base, prefs);
      const prs = await prChanges(ctx, existing, rec);
      [saved] = (await ctx.store.write(D, { put: [rec, ...prs.put], remove: prs.remove })).put;
    } else if (existing.type === 'measurement') {
      const rec = buildMeasurement(input, ctx, base, prefs);
      if (!rec) throw new ToolError('that would leave the measurement empty; delete it with fitness_delete_entry instead');
      saved = await ctx.store.put(D, rec);
    } else saved = await ctx.store.put(D, buildWeight(input, ctx, base, prefs));
    const out = { entry: compact(saved, { full: true }) };
    if (saved.type === 'meal') {
      out.day = await dayStatus(ctx, saved.date, goals);
      if (existing.date !== saved.date) out.previous_day = await dayStatus(ctx, existing.date, goals);
    }
    out.message = `Updated ${saved.type} ${saved.id}.${note ? ` ${note}` : ''}`;
    return out;
  },
});

const deleteEntry = defineTool({
  name: 'fitness_delete_entry',
  description: 'Delete a logged meal, workout, weigh-in or measurement by id (or id "last" with an optional type for the one just logged), or a saved routine (type "routine", id its name). Returns what was deleted. A restaurant visit or cook logged with a meal stays in food (food_remove deletes it).',
  input: {
    id: { type: 'string', description: 'Entry id, or "last"; for a routine, its name' },
    type: { type: 'string', description: 'meal, workout, weight, measurement or routine; used with id "last"' },
  },
  required: ['id'],
  handler: async (args, ctx) => {
    if ((args.type && entryType(args.type) === 'routine') || /^rt_/.test(args.id)) {
      // Workouts done from it keep their routine id, which then names nothing.
      const { routine } = await findRoutine(ctx, String(args.id).trim());
      await ctx.store.remove(D, routine.id);
      return { deleted: { id: routine.id, type: 'routine', name: routine.name } };
    }
    const rec = await findEntry(ctx, args.id, args.type);
    if (rec.type === 'workout') {
      // PR records this workout held are rebuilt from the other workouts, or removed.
      const prs = await prChanges(ctx, rec, null);
      await ctx.store.write(D, { put: prs.put, remove: [rec.id, ...prs.remove] });
    } else if (rec.type === 'meal') {
      // The meal leaves its foods' stats in the same batch.
      await ctx.store.commit({ remove: { [D]: [rec.id] }, foodStats: await forget(ctx.store, rec) });
    } else await ctx.store.remove(D, rec.id);
    const out = { deleted: compact(rec) };
    if (rec.type === 'meal') out.day = await dayStatus(ctx, rec.date, await getGoals(ctx));
    return out;
  },
});

// ---------- backfills (existing hubs; see src/core/backfill.js) ----------

/** Sets the derived workout fields (withDerived) on workouts saved before they existed, 200 per step. */
const workoutFieldsBackfill = {
  name: 'fitness-workout-fields',
  async step({ store }) {
    const recs = await store.list(D, { type: 'workout', where: { exercise_keys: { exists: false } }, limit: 200 });
    await store.putMany(D, recs.map((r) => withDerived(r)));
    return recs.length < 200 ? { done: true } : {};
  },
};

/** Phase 7: working sets per muscle group (group_sets) on workouts saved before, 200 per step. */
const workoutSetsBackfill = {
  name: 'fitness-workout-sets',
  async step({ store }) {
    const recs = await store.list(D, { type: 'workout', where: { group_sets: { exists: false } }, limit: 200 });
    await store.putMany(D, recs.map((r) => withDerived(r)));
    return recs.length < 200 ? { done: true } : {};
  },
};

/**
 * Builds `pr` records by replaying workouts oldest first through applyWorkout, the same rule
 * fitness_log_workout uses, 200 workouts per step. The cursor is a day: a step stops before the
 * last day of its page so a day is never split. Replaying a workout twice changes nothing.
 */
const prBackfill = {
  name: 'fitness-prs',
  async step({ store }, cursor) {
    const page = await store.list(D, { type: 'workout', since: cursor?.date, order: { by: 'when', desc: false }, fields: PR_FIELDS, limit: 200 });
    let todo = page;
    let next;
    if (page.length === 200) {
      next = page.at(-1).date;
      todo = page.filter((w) => w.date < next);
      if (!todo.length) {
        todo = page; // 200 workouts in one day: move on
        next = addDays(next, 1);
      }
    }
    const state = new Map((await store.list(D, { type: 'pr', all: true })).map((p) => [p.id, p]));
    const changed = new Set();
    for (const w of todo.sort(byWhenAsc)) for (const id of applyWorkout(state, w).changed) changed.add(id);
    await store.putMany(D, [...changed].map((id) => state.get(id)));
    return next ? { cursor: { date: next } } : { done: true };
  },
};

/**
 * The weight goal's level (src/core/goals.js `level.current`): the trend weight on `until` from
 * the 63 days of weigh-ins ending then (one query, as fitness reads it), in the goal's unit, with
 * the latest weigh-in as context: { value, date, latest: { value, date } }, or null without
 * weigh-ins in that window (the goal then reads the latest weigh-in).
 */
async function trendLevel(store, { until, unit }) {
  const recs = (await store.list(D, { type: 'weight', since: addDays(until, -(TREND_WINDOW - 1)), until, fields: ['weight', 'unit', 'time'], limit: 4 * TREND_WINDOW })).sort(byWhenAsc);
  if (!recs.length) return null;
  const u = unit || recs.at(-1).unit || 'lb';
  const trend = dailyTrend(recs, u).at(-1);
  const last = recs.at(-1);
  return { value: round(trend.trend, 1), date: trend.date, latest: { value: round(convertWeight(last.weight, last.unit || u, u), 1), date: last.date } };
}

/** "Measured waist 34 in, hips 40 in, body fat 18%" (the sites measured, in the order of MEASURE_SITES). */
function measurementLine(m) {
  const sites = MEASURE_SITES.filter((k) => m[k] !== undefined).map((k) => `${k} ${m[k]} ${m.unit || ''}`.trim());
  if (m.body_fat_pct !== undefined) sites.push(`body fat ${m.body_fat_pct}%`);
  return `Measured ${sites.join(', ') || 'body'}`;
}

/** How fitness appears on the hub timeline (src/domains/hub): workouts, weigh-ins and measurements, and meals as one line a day. */
const timelineEntries = [
  {
    type: 'workout',
    label: 'workouts',
    // Goals (src/core/goals.js): minutes as well as a count; the weekly count is fitness_set_goals' workouts_per_week.
    measures: { minutes: 'duration_min' },
    goal: { id: GOALS_ID, type: 'goals', field: 'workouts_per_week', period: 'week' },
    fields: ['kind', 'duration_min', 'distance', 'distance_unit', 'exercises'],
    line: (w) => {
      const names = (w.exercises || []).slice(0, 3).map((e) => e.name);
      const more = (w.exercises || []).length > 3 ? ', ...' : '';
      const size = [w.duration_min && `${w.duration_min} min`, w.distance !== undefined && `${w.distance} ${w.distance_unit || ''}`.trim()].filter(Boolean).join(', ');
      return `Workout: ${w.kind}${size ? `, ${size}` : ''}${names.length ? ` (${names.join(', ')}${more})` : ''}`;
    },
  },
  {
    type: 'weight',
    label: 'weigh-ins',
    fields: ['weight', 'unit'],
    line: (w) => `Weighed ${w.weight} ${w.unit}`,
    suggest: false, // not offered for a trip (hub_lists)
    // The weight goal: target_weight (in weight_unit) on the goals record, against the trend weight.
    metric: 'weight',
    level: { field: 'weight', unit: 'unit', current: trendLevel },
    goal: { id: GOALS_ID, type: 'goals', field: 'target_weight', unit: 'weight_unit' },
  },
  {
    type: 'measurement',
    label: 'measurements',
    fields: ['unit', ...MEASURE_SITES, 'body_fat_pct'],
    line: measurementLine,
    suggest: false,
  },
  {
    type: 'meal',
    label: 'meals logged',
    daily: { sum: ['totals.calories', 'totals.protein_g'] },
    line: (g) => `Food: ${g.count} meal${g.count === 1 ? '' : 's'}, ${Math.round(g.sum['totals.calories'] || 0)} kcal, ${Math.round(g.sum['totals.protein_g'] || 0)} g protein`,
  },
];

export default {
  name: 'fitness',
  description:
    'Calorie/macro tracking (log meals with estimated nutrition), workouts with personal records, body weight, goals, daily summaries, trends, history search and workout suggestions.',
  tools: [logMeal, logWorkout, logWeight, setGoals, getGoalsTool, daySummary, stats, searchTool, suggestWorkout, updateEntry, deleteEntry],
  // fitness-prs-e1rm replays the same way on hubs that built their records before estimated 1RMs:
  // the records they have are never beaten by replaying, so only the new e1rm ones are made.
  backfills: [workoutFieldsBackfill, prBackfill, foldBackfill('fitness-search-fold', D), foodMemoryBackfill(D), workoutSetsBackfill, { ...prBackfill, name: 'fitness-prs-e1rm' }, { ...prBackfill, name: 'fitness-prs-pace' }],
  timeline: timelineEntries,
  recap, // a month or year in review (recap.js)
  // Food memory (food_stats) is derived from meals, so an undo of meals updates it (src/core/changes.js).
  undone: undoneMeals,
};
