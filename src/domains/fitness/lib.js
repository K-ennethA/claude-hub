// Parsing and math helpers for the fitness domain. Everything here is pure (no store access),
// and lenient with voice-style input: "185 lbs", "two", "7:30pm", "yesterday", "squats".
import { ToolError, localDate } from '../../core/tools.js';

export const round = (n, d = 0) => {
  const f = 10 ** d;
  return Math.round(n * f) / f;
};

const WORD_NUMBERS = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, half: 0.5, 'a half': 0.5, couple: 2, 'a couple': 2,
};

/** First number in a value: 250, "250", "250 kcal", "1,200", "about 300", "two". undefined if empty. */
export function num(v, field, { min = 0, max = Infinity, integer = false, required = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(`${field} is required`);
    return undefined;
  }
  let n = v;
  if (typeof v === 'string') {
    const m = v.replace(/,/g, '').match(/-?\d+(\.\d+)?/);
    n = m ? Number(m[0]) : WORD_NUMBERS[v.trim().toLowerCase()];
  }
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new ToolError(`${field} should be a number, got ${JSON.stringify(v)}`);
  if (integer) n = Math.round(n);
  if (n < min || n > max) throw new ToolError(`${field} ${n} is out of range (${min} to ${max})`);
  return n;
}

export function bool(v) {
  if (typeof v === 'string') return /^(true|yes|y|1|est|estimated)$/i.test(v.trim());
  return Boolean(v);
}

export function str(v, max = 500) {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim().slice(0, max);
  return s || undefined;
}

// ---------- units ----------

const WEIGHT_UNITS = {
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb', '#': 'lb',
  kg: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg', kilogram: 'kg', kilograms: 'kg', kilogramme: 'kg', kilogrammes: 'kg',
};
const DISTANCE_UNITS = {
  mi: 'mi', mile: 'mi', miles: 'mi',
  km: 'km', k: 'km', kms: 'km', kilometer: 'km', kilometers: 'km', kilometre: 'km', kilometres: 'km',
  m: 'm', meter: 'm', meters: 'm', metre: 'm', metres: 'm',
  yd: 'yd', yds: 'yd', yard: 'yd', yards: 'yd',
};
const KG_PER = { kg: 1, lb: 0.45359237 };
const KM_PER = { km: 1, mi: 1.609344, m: 0.001, yd: 0.0009144 };

function unitOf(u, table, field, allowed) {
  if (u === undefined || u === null || u === '') return undefined;
  const k = String(u).trim().toLowerCase().replace(/\.$/, '');
  if (table[k]) return table[k];
  throw new ToolError(`${field} must be ${allowed} (got "${u}")`);
}
export const weightUnit = (u, field = 'unit') => unitOf(u, WEIGHT_UNITS, field, 'lb or kg');
export const distanceUnit = (u, field = 'distance_unit') => unitOf(u, DISTANCE_UNITS, field, 'mi, km, m or yd');

/** "185 lbs" -> { value: 185, unit: 'lb' }; 185 -> { value: 185 }. */
function qty(v, field, table, opts) {
  const value = num(v, field, opts);
  let unit;
  if (typeof v === 'string') {
    const m = v.toLowerCase().match(/[\d.]\s*([a-z#]+)\.?\s*$/);
    if (m && table[m[1]]) unit = table[m[1]];
  }
  return { value, unit };
}
export const weightQty = (v, field, opts) => qty(v, field, WEIGHT_UNITS, opts);
export const distanceQty = (v, field, opts) => qty(v, field, DISTANCE_UNITS, opts);

export const toKg = (w, unit) => w * KG_PER[unit || 'lb'];
export const convertWeight = (w, from, to) => (from === to ? w : (w * KG_PER[from]) / KG_PER[to]);
export const toKm = (d, unit) => d * KM_PER[unit || 'km'];
export const convertDistance = (d, from, to) => (from === to ? d : (d * KM_PER[from]) / KM_PER[to]);

// ---------- dates and times (owner's time zone) ----------

/** { date: 'YYYY-MM-DD', time: 'HH:MM' } for an instant in the owner's zone. */
export function localParts(ctx, instant = ctx.now()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: ctx.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
      .formatToParts(instant)
      .map((x) => [x.type, x.value])
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
}

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
/** 0 = Monday … 6 = Sunday */
export const weekdayMon0 = (date) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;

function validDay(s) {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** "07:30", "7:30pm", "7pm", "19.30", "noon", "now" -> "HH:MM" */
export function parseTime(v, ctx) {
  const s = String(v).trim().toLowerCase();
  if (s === 'now') return localParts(ctx).time;
  if (s === 'noon') return '12:00';
  if (s === 'midnight') return '00:00';
  const m = s.match(/^(\d{1,2})(?:[:.h](\d{2}))?(?::\d{2})?\s*(a\.?m\.?|p\.?m\.?)?$/);
  if (!m) throw new ToolError(`time should look like 07:30 or 7:30pm (got "${v}")`);
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  const ap = m[3]?.[0];
  if (ap === 'p' && h < 12) h += 12;
  if (ap === 'a' && h === 12) h = 0;
  if (h > 23 || min > 59) throw new ToolError(`time "${v}" is not a valid time of day`);
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

/**
 * "today" | "yesterday" | "YYYY-MM-DD" | ISO date-time (with or without offset) -> { date, time? }.
 * Times with an offset/Z are converted to the owner's zone; without one they are taken as local.
 */
export function parseDate(v, ctx, field = 'date') {
  const s = String(v).trim();
  const lower = s.toLowerCase();
  if (lower === 'today' || lower === 'now' || lower === 'tonight' || lower === 'this morning') return { date: localDate(ctx) };
  if (lower === 'yesterday' || lower === 'last night') return { date: localDate(ctx, -1) };
  let m = s.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (m) {
    if (!validDay(m[1])) throw new ToolError(`${field} "${v}" is not a real date`);
    return { date: m[1] };
  }
  m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (m) {
    if (!validDay(m[1])) throw new ToolError(`${field} "${v}" is not a real date`);
    if (m[4]) {
      const instant = new Date(s.replace(' ', 'T'));
      if (Number.isNaN(instant.getTime())) throw new ToolError(`${field} "${v}" is not a valid date-time`);
      return localParts(ctx, instant);
    }
    return { date: m[1], time: `${m[2]}:${m[3]}` };
  }
  throw new ToolError(`${field} should be YYYY-MM-DD, an ISO date-time, "today" or "yesterday" (got "${v}")`);
}

/** A date-only bound for queries (since/until). */
export function parseDay(v, ctx, field) {
  if (v === undefined || v === null || v === '') return undefined;
  return parseDate(v, ctx, field).date;
}

/**
 * Resolve when an entry happened. New entries default to now; an existing entry keeps its own
 * date/time for whatever isn't given. Dates more than a day ahead are rejected (voice slips).
 */
export function resolveWhen(ctx, { date, time }, existing) {
  let d;
  let t;
  if (date !== undefined && date !== null && date !== '') ({ date: d, time: t } = parseDate(date, ctx));
  if (time !== undefined && time !== null && time !== '') t = parseTime(time, ctx);
  const today = localDate(ctx);
  if (!d) d = existing ? existing.date : today;
  if (!t) t = existing ? existing.time : d === today ? localParts(ctx).time : undefined;
  if (d > addDays(today, 1)) throw new ToolError(`date ${d} is in the future (today is ${today})`);
  return { date: d, time: t };
}

// ---------- meals ----------

export const MEALS = ['breakfast', 'lunch', 'dinner', 'snack'];
const MEAL_ALIASES = {
  breakfast: 'breakfast', brekkie: 'breakfast', brunch: 'breakfast', morning: 'breakfast',
  lunch: 'lunch', luncheon: 'lunch',
  dinner: 'dinner', supper: 'dinner', evening: 'dinner',
  snack: 'snack', snacks: 'snack', dessert: 'snack', drink: 'snack', drinks: 'snack',
  'pre workout': 'snack', 'post workout': 'snack', 'late night': 'snack',
};
export function mealName(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const k = String(v).trim().toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (MEAL_ALIASES[k]) return MEAL_ALIASES[k];
  throw new ToolError(`meal must be one of: ${MEALS.join(', ')} (got "${v}")`);
}
export function mealFromTime(time) {
  const h = Number(time.slice(0, 2));
  if (h >= 4 && h < 11) return 'breakfast';
  if (h >= 11 && h < 15) return 'lunch';
  if (h >= 17 && h < 22) return 'dinner';
  return 'snack';
}

// ---------- workouts ----------

const KIND_ALIASES = {
  strength: ['strength', 'lifting', 'lift', 'weights', 'weightlifting', 'weight lifting', 'weight training', 'gym', 'resistance', 'powerlifting', 'bodybuilding', 'calisthenics'],
  run: ['run', 'running', 'jog', 'jogging', 'treadmill', 'sprint', 'sprints'],
  walk: ['walk', 'walking'],
  hike: ['hike', 'hiking'],
  cycle: ['cycle', 'cycling', 'bike', 'biking', 'ride', 'bike ride', 'spin', 'spinning', 'peloton'],
  swim: ['swim', 'swimming'],
  row: ['row', 'rowing', 'erg'],
  hiit: ['hiit', 'crossfit', 'circuit', 'bootcamp', 'boot camp', 'interval', 'intervals'],
  yoga: ['yoga'],
  pilates: ['pilates'],
  mobility: ['mobility', 'stretch', 'stretching', 'foam rolling'],
  sport: ['sport', 'sports', 'basketball', 'soccer', 'football', 'tennis', 'pickleball', 'volleyball', 'hockey', 'squash', 'racquetball', 'golf', 'baseball', 'softball'],
  other: ['other'],
};
const KIND_LOOKUP = Object.fromEntries(Object.entries(KIND_ALIASES).flatMap(([k, list]) => list.map((a) => [a, k])));
export const KINDS = Object.keys(KIND_ALIASES);
export const CARDIO_KINDS = new Set(['run', 'walk', 'hike', 'cycle', 'swim', 'row', 'hiit']);

/** Known aliases map to a canonical kind; anything else is kept (lowercased) so new activities work. */
export function workoutKind(v) {
  const k = String(v ?? '').trim().toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!k) throw new ToolError(`kind is required, e.g. ${KINDS.join(', ')}`);
  return KIND_LOOKUP[k] || KIND_LOOKUP[k.replace(/s$/, '')] || k.slice(0, 40);
}

function singular(t) {
  return t.length > 3 && t.endsWith('s') && !/(ss|us|is)$/.test(t) ? t.slice(0, -1) : t;
}
/** Tokens with plural endings dropped, for matching "squats" with "squat". */
export function singularWords(s) {
  return String(s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(singular);
}

const EXERCISE_ALIASES = {
  bench: 'benchpress', ohp: 'overheadpress', rdl: 'romaniandeadlift', dl: 'deadlift', squat: 'backsquat',
  militarypress: 'overheadpress', shoulderpress: 'overheadpress', chinup: 'chinup', pushup: 'pushup', pullup: 'pullup',
};
/** Key used to recognise the same exercise across sessions: "Pull-ups" == "pullup", "bench" == "Bench Press". */
export function exerciseKey(name) {
  const k = singular(singularWords(name).join('')); // "pull ups" -> "pullup"
  return EXERCISE_ALIASES[k] || k;
}

// First matching rule wins; specific names come before generic words.
const MUSCLE_RULES = [
  [/\b(plank|crunch|sit ?ups?|abs?|core|russian twist|leg raises?|hollow|dead ?bugs?|mountain climbers?|ab wheel|v ?ups?)\b/, ['core']],
  [/\b(leg curls?|hamstring curls?|nordic)/, ['legs']],
  [/\b(hip thrusts?|glute|bridges?|kickbacks? glute)/, ['glutes', 'legs']],
  [/\b(deadlifts?|rdls?|romanian|good mornings?)\b/, ['legs', 'glutes', 'back']],
  [/\b(squats?|lunges?|leg press|leg extensions?|step ?ups?|calf|calves|legs?|split squat|hack)\b/, ['legs', 'glutes']],
  [/\b(bench|chest|push ?ups?|pecs?|fly|flyes|flies|incline|decline)\b/, ['chest', 'triceps']],
  [/\b(dips?)\b/, ['triceps', 'chest']],
  [/\b(tricep|triceps|skull ?crushers?|push ?downs?|kickbacks?|close grip)\b/, ['triceps']],
  [/\b(overhead|ohp|shoulders?|military|lateral raises?|arnold|delts?|face pulls?|upright rows?|front raises?)\b/, ['shoulders']],
  [/\b(pull ?ups?|chin ?ups?|pull ?downs?|lats?|rows?|back|shrugs?|pullovers?)\b/, ['back', 'biceps']],
  [/\b(curls?|biceps?|hammer)\b/, ['biceps']],
  [/\bpress\b/, ['shoulders']],
];
export function muscleGroupsFor(exerciseName) {
  const s = String(exerciseName ?? '').toLowerCase().replace(/[^a-z]+/g, ' ');
  for (const [re, groups] of MUSCLE_RULES) if (re.test(s)) return groups;
  return [];
}

// "bench 3x8 at 185 lb" / "squat 5x5 @ 100kg" / "pullups 3x10"
const EXERCISE_STRING = /^(.*?)\s+(\d+)\s*[x×*]\s*(\d+)(?:\s*(?:@|at)\s*(\d+(?:\.\d+)?)\s*([a-z#]+)?)?\s*$/i;

/** Normalize one exercise. Accepts an object or a short string like "bench 3x8 at 185". */
export function normalizeExercise(e, i, prefs) {
  const f = (k) => `exercises[${i}].${k}`;
  if (typeof e === 'string') {
    const m = e.trim().match(EXERCISE_STRING);
    e = m ? { name: m[1], sets: m[2], reps: m[3], weight: m[4], unit: m[5] } : { name: e };
  }
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw new ToolError(`${f('')} should be an object like {"name": "bench press", "sets": 3, "reps": 8, "weight": 185, "unit": "lb"}`);
  const name = str(e.name ?? e.exercise, 80);
  if (!name) throw new ToolError(`${f('name')} is required`);
  const out = { name };
  let sets = num(e.sets, f('sets'), { min: 0, max: 100, integer: true });
  if (Array.isArray(e.reps)) {
    out.reps = e.reps.map((r, j) => num(r, `${f('reps')}[${j}]`, { min: 0, max: 1000, integer: true, required: true }));
    if (sets === undefined) sets = out.reps.length;
  } else {
    const reps = num(e.reps, f('reps'), { min: 0, max: 1000, integer: true });
    if (reps !== undefined) out.reps = reps;
  }
  if (sets !== undefined) out.sets = sets;
  const w = weightQty(e.weight, f('weight'), { min: 0, max: 2000 });
  if (w.value !== undefined) {
    out.weight = w.value;
    out.unit = weightUnit(e.unit ?? e.weight_unit, f('unit')) || w.unit || prefs.weightUnit;
  }
  const d = distanceQty(e.distance, f('distance'), { min: 0, max: 1000 });
  if (d.value !== undefined) {
    out.distance = d.value;
    out.distance_unit = distanceUnit(e.distance_unit, f('distance_unit')) || d.unit || prefs.distanceUnit;
  }
  const dur = num(e.duration_min, f('duration_min'), { min: 0, max: 1440 });
  if (dur !== undefined) out.duration_min = dur;
  const notes = str(e.notes, 200);
  if (notes) out.notes = notes;
  return out;
}

export function exerciseVolume(e) {
  if (!e.weight || e.reps === undefined) return 0;
  const reps = Array.isArray(e.reps) ? e.reps.reduce((a, b) => a + b, 0) : e.reps * (e.sets ?? 1);
  return reps * e.weight;
}

export function exerciseSummary(e) {
  const parts = [e.name];
  if (Array.isArray(e.reps)) parts.push(`${e.reps.join('/')} reps`);
  else if (e.reps !== undefined) parts.push(e.sets ? `${e.sets}x${e.reps}` : `${e.reps} reps`);
  else if (e.sets) parts.push(`${e.sets} sets`);
  if (e.weight !== undefined) parts.push(`@ ${e.weight} ${e.unit}`);
  if (e.distance !== undefined) parts.push(`${e.distance} ${e.distance_unit}`);
  if (e.duration_min) parts.push(`${e.duration_min} min`);
  return parts.join(' ');
}
