// Fitness: calorie/macro tracking, workouts (with personal records), body weight, goals.
//
// Records (domain 'fitness'):
//   meal     { date, time?, meal, items: [{name, quantity?, calories, protein_g?, carbs_g?, fat_g?, fiber_g?, sugar_g?, sat_fat_g?, sodium_mg?,
//              estimated?, grams?, food?, amount?, unit?, src?}], foods: [food ids], totals, estimated?, notes? }
//            Each item's `food` is a food record (domain food, src/domains/food/memory.js) and `amount` its
//            amount in that food's `unit`; nutrition the owner did not give comes from that memory.
//   workout  { date, time?, kind, duration_min?, exercises: [...], distance?, distance_unit?, calories_burned?, effort?, muscle_groups?, notes?,
//              derived at save time: exercise_keys, groups, volume_kg?, distance_km? }
//   weight   { date, time?, weight, unit, body_fat_pct?, notes? }
//   goals    id 'goals': { calories?, protein_g?, carbs_g?, fat_g?, fiber_g?, sugar_g?, sat_fat_g?, sodium_mg?, workouts_per_week?, target_weight?, weight_unit? }
//   pr       id 'pr_<exercise key>_<metric>': the best so far, derived from workouts
//            { date, key, metric: weight|reps|distance, exercise, value, unit, cmp (kg/km/reps), workout_id, previous?, previous_date? }
// `date` is the owner's local day (YYYY-MM-DD); `time` is local HH:MM.
// A workout done with someone is linked `with` them (src/core/people.js); the record has no names.
// A meal logged with a place or recipe is linked `same_event` to the visit or cook it also logged.
//
// Meals, workouts and weigh-ins are logs: they are read by date window, limit, latest or totals
// computed in SQL, never whole (docs/DATA-MODEL.md, section 3). `pr` records and the derived
// workout fields are written in the same batch as the workout, and built for existing hubs by
// the backfills at the bottom of this file.
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { search } from '../../core/search.js';
import { foldBackfill } from '../../core/backfill.js';
import { newId } from '../../core/store.js';
import { withInput, withPeople, putWithPeople, newPeople } from '../../core/people.js';
import { tripInput, onTrip, addedTo } from '../../core/lists.js';
import {
  round, num, bool, str, weightUnit, distanceUnit, weightQty, distanceQty, toKg, toKm, convertWeight, convertDistance,
  localParts, addDays, daysBetween, weekdayMon0, parseDay, resolveWhen, MEALS, mealName, mealFromTime, KINDS, CARDIO_KINDS,
  workoutKind, singularWords, exerciseKey, muscleGroupsFor, normalizeExercise, exerciseVolume, exerciseSummary,
} from './lib.js';
import { remember, forget, undoneMeals, foodsOf, memoryMessage, foodMemoryBackfill, foodKey, perUnitOf, scale, amountIn, parseQuantity } from '../food/memory.js';
import { logVisit, logCooked } from '../food/index.js';
import { recap } from './recap.js';

const D = 'fitness';
const GOALS_ID = 'goals';
const ENTRY_TYPES = ['meal', 'workout', 'weight'];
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
  return { weightUnit: weightUnitPref, distanceUnit: weightUnitPref === 'kg' ? 'km' : 'mi' };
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

/** A day's meal count and totals vs goals; the totals are summed in SQL. */
async function dayStatus(ctx, date, goals) {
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
  const map = { meal: 'meal', food: 'meal', workout: 'workout', exercise: 'workout', weight: 'weight', 'weigh-in': 'weight', 'weigh in': 'weight', all: undefined, any: undefined, entry: undefined, entrie: undefined };
  if (k in map) return map[k];
  throw new ToolError(`type must be meal, workout or weight (got "${v}")`);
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
  return withDerived(rec);
}

/**
 * Fields worked out once at save time so reads can filter and total in SQL:
 * exercise_keys (exercises with a PR metric), groups (muscle groups trained, explicit or
 * inferred), volume_kg (lifting volume) and distance_km (all distances).
 */
function withDerived(w) {
  w.exercise_keys = [...new Set(workoutMetrics(w).map((m) => m.key))];
  w.groups = workoutGroups(w).sort();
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

const prId = (key, metric) => `pr_${key}_${metric}`;
// What reads of workouts for PRs need (id, date and created_at always come back).
const PR_FIELDS = ['time', 'kind', 'exercises', 'distance', 'distance_unit'];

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
const prRow = (p) => ({ date: p.date, exercise: p.exercise, metric: p.metric, value: p.value, unit: p.unit, previous: p.previous });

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
 * meals and `kind` only on workouts, so MAX(kind) is non-null exactly on training days.
 * Returns { meals: Map(day -> totals), trained: Set(day) }.
 */
async function dailyActivity(ctx, since, until) {
  const rows = await ctx.store.group(D, { type: ['meal', 'workout'], by: 'day', since, until, sum: MEAL_SUMS, max: ['kind'] });
  const meals = new Map();
  const trained = new Set();
  for (const r of rows) {
    if (r.sum['totals.calories'] !== null) meals.set(r.key, totalsFromSums(r.sum));
    if (r.max.kind !== null) trained.add(r.key);
  }
  return { meals, trained };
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
    calories: { type: 'number', description: 'kcal for this quantity. Omit to use the hub\'s food memory (the owner\'s history, then USDA values for common foods); give it when the owner did, or estimate it for a food the hub may not know' },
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

/**
 * The items of an earlier meal, for "same breakfast as yesterday" / "my usual lunch": `repeat` is
 * "usual" (the most frequent set of foods for this meal slot in the last 30 days), "last", a day
 * or a meal id. Returns { items, meal (its slot), label }. One or two queries.
 */
async function repeatSource(ctx, repeat, slot, date) {
  const r = String(repeat).trim();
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

const logMeal = defineTool({
  name: 'fitness_log_meal',
  description:
    'Log food the owner ate, for calorie/macro tracking ("log 2 eggs and toast for breakfast"). Split it into items. ' +
    'Calories and macros come from the hub\'s food memory when left out: the owner\'s own history of that food scaled to the quantity (or their usual portion), then USDA values for common foods. ' +
    'Give numbers the owner said; for a food the hub may not know (a new dish), ESTIMATE calories (and protein_g, carbs_g, fat_g) and set estimated: true; if memory lacks a food it says so in an error. ' +
    'place: food from a restaurant (logs the visit in food too, items as its dishes); recipe: home cooking (logs the cook too). repeat: the same food as an earlier meal ("same breakfast as yesterday", "my usual lunch"). ' +
    'meal is inferred from the local time when omitted. Returns the saved entry (with id, for corrections via fitness_update_entry), the day\'s running totals vs goals, and a message saying what memory filled in or flagged.',
  input: {
    items: { type: 'array', items: ITEM_SCHEMA, description: 'Foods eaten, one per item' },
    meal: { type: 'string', description: 'breakfast, lunch, dinner or snack (supper, brunch, dessert… are mapped). Default: from the time of day.' },
    ...WHEN_INPUT,
    notes: { type: 'string', description: 'How it felt etc.' },
    repeat: { type: 'string', description: 'Eat again what an earlier meal had: "usual" (most frequent for this meal over 30 days), "last", a day ("yesterday"; with meal for which one) or a meal id. items adds to it' },
    place: { type: 'string', description: 'Restaurant/café it came from (name or id): also logs the visit in food (food_log_visit), items as dishes' },
    new_place: { type: 'boolean', description: 'With place: create a new place even if a similar name exists' },
    recipe: { type: 'string', description: 'Home recipe cooked (name or id): also logs the cook in food (food_log_cooked). Items default to one serving of it' },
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
    let raw = args.items === undefined ? [] : normalizeItems(args.items, { allowEmpty: true });
    let draft = buildMeal(args, ctx, null, []);
    let repeated;
    if (args.repeat !== undefined) {
      repeated = await repeatSource(ctx, args.repeat, mealName(args.meal), draft.date);
      raw = [...normalizeItems(repeated.items), ...raw];
      if (!args.meal) draft = { ...draft, meal: repeated.meal };
    }
    if (!raw.length && args.recipe === undefined) throw new ToolError('items is required (or repeat, or recipe)');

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
  description:
    'Log a workout ("log my workout: bench 3x8 at 185, squats 5x5 at 225", "ran 3 miles in 28 minutes"). ' +
    'Put lifts in exercises (one per exercise, sets/reps/weight/unit); put a run/ride/swim distance in distance. ' +
    'Returns the saved entry, new personal records (heaviest weight, most bodyweight reps, longest distance vs all earlier workouts), and progress toward the weekly workout goal.',
  input: { ...WORKOUT_FIELDS, ...WHEN_INPUT, notes: { type: 'string' }, with: withInput('they trained with'), trip: tripInput() },
  required: ['kind'],
  handler: async (args, ctx) => {
    const goals = await getGoals(ctx);
    const rec = { id: newId(), ...buildWorkout(args, ctx, null, prefsFrom(goals)) };
    const people = await withPeople(ctx.store, [D, rec.id], args.with);
    const trip = await onTrip(ctx.store, [D, rec.id], args.trip, { day: rec.date });
    // PR records of just these exercises; the workout and its new records go in one batch.
    const { put, events: prs, known } = await prChanges(ctx, null, rec);
    const firsts = new Set([...topMetrics(rec).values()].filter((m) => !known.has(m.key)).map((m) => m.name));
    const [entry] = await putWithPeople(ctx.store, D, [rec, ...put], people, trip);
    const today = localDate(ctx);
    const week = await ctx.store.count(D, { type: 'workout', since: addDays(today, -6), until: today });
    const out = { entry: compactWorkout(entry, { full: true }) };
    if (people.names.length) out.with = people.names;
    if (newPeople(people)) out.new_people = newPeople(people);
    if (addedTo(trip)) out.added_to = addedTo(trip);
    out.new_prs = prs;
    if (firsts.size) out.first_time = [...firsts];
    out.week = { workouts_last_7_days: week, ...(goals.workouts_per_week !== undefined ? { goal: goals.workouts_per_week } : {}) };
    let msg = `Logged ${entry.kind}${entry.duration_min ? ` (${entry.duration_min} min)` : ''}${people.names.length ? ` with ${people.names.join(', ')}` : ''}.`;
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
    const before = await lastWeight(ctx, { date: rec.date, time: rec.time });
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
  sugar_g: 'Daily sugar grams (a limit)',
  sat_fat_g: 'Daily saturated fat grams (a limit)',
  sodium_mg: 'Daily sodium mg (a limit)',
  workouts_per_week: 'Workouts per week',
};
const setGoals = defineTool({
  name: 'fitness_set_goals',
  description:
    'Set or change the owner\'s daily nutrition targets (calories, macros, fiber; limits on sugar, saturated fat and sodium, which are only shown once they have a goal), weekly workout target, target body weight and preferred weight unit. ' +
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
      else next[k] = num(args[k], k, { min: 0, max: k === 'workouts_per_week' ? 21 : k === 'calories' ? 20000 : k === 'sodium_mg' ? 50000 : 2000 });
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
    const latest = await lastWeight(ctx);
    if (latest) out.latest_weight = { date: latest.date, weight: latest.weight, unit: latest.unit };
    return out;
  },
});

const daySummary = defineTool({
  name: 'fitness_day_summary',
  description:
    'Everything logged for one day (default today): calories/macros per meal and in total vs goals, remaining calories, workouts and calories burned, weigh-in. ' +
    'Use for "how am I doing today", "what did I eat yesterday", "how many calories do I have left". Entry ids are included for corrections.',
  input: {
    date: { type: 'string', description: 'YYYY-MM-DD, "today" or "yesterday". Default: today.' },
    micros: { type: 'boolean', description: 'Also show sugar, saturated fat and sodium (shown anyway for those with a goal)' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const date = parseDay(args.date, ctx, 'date') || localDate(ctx);
    const goals = await getGoals(ctx);
    const recs = (await ctx.store.list(D, { type: ENTRY_TYPES, since: date, until: date, limit: 200 })).sort(byWhenAsc);
    const meals = recs.filter((r) => r.type === 'meal');
    const workouts = recs.filter((r) => r.type === 'workout');
    const weights = recs.filter((r) => r.type === 'weight');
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
    const isToday = date === localDate(ctx);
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

/** Weight trend for since..until in `prefs.weightUnit`, from SQL min/max per unit and the first and last weigh-ins. */
async function weightTrend(ctx, since, until, goals, prefs) {
  const byUnit = await ctx.store.group(D, { type: 'weight', by: 'unit', since, until, min: ['weight'], max: ['weight'] });
  if (!byUnit.length) return null;
  const u = prefs.weightUnit;
  const conv = (w, unit) => round(convertWeight(w, unit || u, u), 1);
  const ends = async (desc) => (await ctx.store.list(D, { type: 'weight', since, until, order: { by: 'when', desc }, limit: 5 })).sort(byWhenAsc);
  const firstRec = (await ends(false))[0];
  const lastRec = (await ends(true)).at(-1);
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
  return weight;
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
    'Trends over a period: average daily calories/macros on logged days vs goals, days logged and logging streaks, by_day [calories, protein_g, carbs_g, fat_g] for charts (periods up to 31 days), workouts by kind, minutes, lifting volume and distance, workout-week streak, weight trend, and PRs set in the period (newest 10; prs_total when there are more). ' +
    'top_foods: true adds which foods gave the most calories and protein ("where do my calories come from"). ' +
    `period: week (last 7 days), month (last 30), year (last 365), or give since/until for a custom range of up to ${MAX_STATS_DAYS} days (e.g. a calendar month).`,
  input: {
    period: { type: 'string', enum: ['week', 'month', 'year', 'custom'], description: 'Default week' },
    since: { type: 'string', description: 'YYYY-MM-DD (custom range start)' },
    until: { type: 'string', description: 'YYYY-MM-DD (custom range end, inclusive; default today)' },
    top_foods: { type: 'boolean', description: 'Also list the foods that gave the most calories and the most protein in the period' },
    micros: { type: 'boolean', description: 'Also average sugar, saturated fat and sodium (shown anyway for those with a goal)' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const today = localDate(ctx);
    const span = { week: 7, month: 30, year: 365 }[args.period || 'week'] ?? 7;
    const until = parseDay(args.until, ctx, 'until') || today;
    const since = parseDay(args.since, ctx, 'since') || addDays(until, -(span - 1));
    if (since > until) throw new ToolError('since must be on or before until');
    const days = daysBetween(since, until) + 1;
    if (days > MAX_STATS_DAYS) throw new ToolError(`since..until covers ${days} days; ask for at most ${MAX_STATS_DAYS} days per call (e.g. one year at a time)`);
    const goals = await getGoals(ctx);
    const prefs = prefsFrom(goals);

    // Meal totals per day and training days, summed in SQL.
    const activity = await dailyActivity(ctx, since, until);
    const dayTotals = [...activity.meals.values()];
    const nutrition = { days_logged: activity.meals.size, days_in_period: days };
    if (dayTotals.length) {
      const avg = {};
      for (const k of ['calories', 'protein_g', 'carbs_g', 'fat_g', ...MICROS]) avg[k] = dayTotals.reduce((s, t) => s + (t[k] || 0), 0) / dayTotals.length;
      for (const k of MICROS) if (!avg[k]) delete avg[k];
      nutrition.avg_per_logged_day = shown(roundMacros(avg), goals, args.micros);
      if (goals.calories !== undefined) {
        nutrition.days_over_calorie_goal = dayTotals.filter((t) => t.calories > goals.calories).length;
        nutrition.avg_vs_calorie_goal = Math.round(avg.calories - goals.calories);
      }
      if (goals.protein_g !== undefined) nutrition.days_hit_protein_goal = dayTotals.filter((t) => t.protein_g >= goals.protein_g).length;
      // For charts: [calories, protein_g, carbs_g, fat_g] per logged day.
      if (days <= 31) nutrition.by_day = Object.fromEntries([...activity.meals].map(([d, t]) => [d, [t.calories, t.protein_g, t.carbs_g, t.fat_g]]));
    }
    if (Object.keys(goalMacros(goals)).length) nutrition.goals = goalMacros(goals);
    const streaks = await currentStreaks(ctx, today, { since, until, days: activity });
    nutrition.logging_streak = { current: streaks.meal, longest_in_period: longestStreak(new Set(activity.meals.keys()), since, until) };

    // Workouts per kind with their totals, in SQL (volume_kg and distance_km are saved on each workout).
    const kindRows = await ctx.store.group(D, { type: 'workout', by: 'kind', since, until, sum: ['duration_min', 'calories_burned', 'volume_kg', 'distance_km'] });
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
    const weight = await weightTrend(ctx, since, until, goals, prefs);
    return { since, until, nutrition, workouts: training, prs: prs.rows, ...(prs.total > prs.rows.length ? { prs_total: prs.total } : {}), weight };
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
    'Search the owner\'s meals, workouts and weigh-ins by text, type and date range: "when did I last do squats", "pizza this month", "runs over the summer", "weigh-ins since June". ' +
    'Without since/until it searches the last year, then all history if nothing matched. Results are newest first among equally good matches, each with days_ago and its id; ' +
    'total is how many matched (results show the first `limit`). Meal items are one line ("2 slices pizza, 1 apple") with the meal\'s totals.',
  input: {
    query: { type: 'string', description: 'Key words to match in foods, exercises, workout kind, muscle groups, meal name and notes, e.g. "squat" or "pizza". Omit to list by date.' },
    type: { type: 'string', description: 'meal, workout or weight (default all)' },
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
    'weekly goal progress, consecutive training days, PRs from the last 30 days, and recent working sets per exercise with best weights. YOU then propose the workout using the guidance; respect any time, equipment or focus the owner mentions.',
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
    const bests = exMap.size ? await ctx.store.list(D, { type: 'pr', where: { key: { in: [...exMap.keys()] }, metric: 'weight' }, limit: 200 }) : [];
    const bestBy = new Map(bests.map((p) => [p.key, p]));
    const exercises = [...exMap.entries()].map(([key, x]) => {
      const b = bestBy.get(key);
      return b ? { ...x, best_weight: `${b.value} ${b.unit}` } : x;
    }).sort((a, b) => b.last_date.localeCompare(a.last_date)).slice(0, 20);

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
      guidance:
        'Propose one workout for today. Prioritize muscle groups/activities with the most days_since (null = not in history), avoid groups trained in the last 48h, ' +
        'and keep the owner on pace for the weekly goal. For lifts, base weights on the "last" working sets: add a small increment (about 2.5-5%) when last_effort was 7 or lower or reps were completed, hold otherwise. ' +
        'Suggest rest or light mobility/cardio after 3+ consecutive training days or a last effort of 9-10. If done_today is not empty, suggest something complementary or rest. ' +
        'Ask about available time and equipment if unknown; you may suggest exercises outside the history.',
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
  const [given] = normalizeItems([{ name: items[i].name, ...rest }]);
  const cur = items[i];
  const next = { name: cur.name, ...(cur.food ? { food: cur.food } : {}), quantity: given.quantity ?? cur.quantity };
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
  type: { type: 'string', description: 'meal, workout or weight; used with id "last"' },
  ...WHEN_INPUT,
  notes: { type: ['string', 'null'], description: 'New notes (null clears)' },
  items: { type: 'array', items: ITEM_SCHEMA, description: 'Meal: the FULL corrected item list (replaces all items)' },
  item: {
    type: 'object',
    description: 'Meal: fix ONE item and keep the rest. name (or index from 1) picks it; give its new quantity and/or the nutrition the owner gave (saved for that food, so later logs use it too). A new quantity alone rescales its nutrition',
    properties: { name: { type: 'string' }, index: { type: 'integer' }, ...Object.fromEntries(Object.entries(ITEM_SCHEMA.properties).filter(([k]) => k !== 'name' && k !== 'rating')) },
  },
  meal: { type: 'string', description: 'Meal: breakfast, lunch, dinner or snack' },
  ...Object.fromEntries(Object.entries(WORKOUT_FIELDS).map(([k, v]) => [k, { ...v, description: `Workout: ${v.description || k}` }])),
  weight: { type: NUMBER_OR_STRING, description: 'Weigh-in: corrected weight' },
  unit: { type: 'string', description: 'Weigh-in: lb or kg' },
  body_fat_pct: { type: NUMBER_OR_STRING, description: 'Weigh-in: body fat %' },
};
const FIELDS_BY_TYPE = {
  meal: ['items', 'item', 'meal'],
  workout: Object.keys(WORKOUT_FIELDS),
  weight: ['weight', 'unit', 'body_fat_pct'],
};

const updateEntry = defineTool({
  name: 'fitness_update_entry',
  description:
    'Correct a logged meal, workout or weigh-in ("actually that was 2 slices", "make that 225 not 25", "that was yesterday"). Only the fields given change; ' +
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
  description: 'Delete a logged meal, workout or weigh-in by id (or id "last" with an optional type for the one just logged). Returns what was deleted. A restaurant visit or cook logged with a meal stays in food (food_remove deletes it).',
  input: {
    id: { type: 'string', description: 'Entry id, or "last"' },
    type: { type: 'string', description: 'meal, workout or weight; used with id "last"' },
  },
  required: ['id'],
  handler: async (args, ctx) => {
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

/** How fitness appears on the hub timeline (src/domains/hub): workouts and weigh-ins, and meals as one line a day. */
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
    // The weight goal: target_weight (in weight_unit) on the goals record, against the latest weigh-in.
    metric: 'weight',
    level: { field: 'weight', unit: 'unit' },
    goal: { id: GOALS_ID, type: 'goals', field: 'target_weight', unit: 'weight_unit' },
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
  backfills: [workoutFieldsBackfill, prBackfill, foldBackfill('fitness-search-fold', D), foodMemoryBackfill(D)],
  timeline: timelineEntries,
  recap, // a month or year in review (recap.js)
  // Food memory (food_stats) is derived from meals, so an undo of meals updates it (src/core/changes.js).
  undone: undoneMeals,
};
