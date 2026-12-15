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
// Distances are numbers up to 1,000,000 (meters or yards) and at most 1000 km in any unit.
export const MAX_DISTANCE = 1000000;
export function checkDistance(value, unit, field) {
  if (toKm(value, unit) > 1000) throw new ToolError(`${field} ${value} ${unit} is out of range (up to 1000 km)`);
}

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
// A plate this big is a meal whatever the hour (a late lunch, not a 1,380 kcal snack).
export const MEAL_KCAL = 400;
/**
 * The meal a local time means when none was said: breakfast 04:00-11:00, lunch to 15:00,
 * dinner 16:30-22:00. Between them, and late at night, a snack, unless it was a meal by its
 * size (`calories` MEAL_KCAL or more) or came from a restaurant (`place`): then the nearer main
 * meal (in the afternoon gap, lunch or dinner by the clock; at night, dinner).
 */
export function mealFromTime(time, { calories, place = false } = {}) {
  const [h, m] = time.split(':').map(Number);
  const t = h * 60 + (m || 0);
  if (t >= 240 && t < 660) return 'breakfast';
  if (t >= 660 && t < 900) return 'lunch';
  if (t >= 990 && t < 1320) return 'dinner';
  if (!place && !(calories >= MEAL_KCAL)) return 'snack';
  if (t >= 900 && t < 990) return t - 900 < 990 - t ? 'lunch' : 'dinner';
  return 'dinner';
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

// ---------- pace ----------

/** The known kind an exercise or activity name stands for ("jog" -> run), or undefined. */
export function knownKind(name) {
  const k = String(name ?? '').trim().toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return KIND_LOOKUP[k] || KIND_LOOKUP[k.replace(/s$/, '')];
}

/** 1597.4 seconds -> "26:37"; over an hour "1:52:10". */
export function clock(sec) {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/**
 * How a kind's pace reads, by the distance unit it was logged in: rides as speed (mph or km/h),
 * swims per 100 yd or m, rows per 500 m, everything else per mile or km. `km` is the length the
 * pace is per (or the speed's unit length).
 */
function paceStyle(kind, unit) {
  const metric = unit === 'km' || unit === 'm';
  if (kind === 'cycle') return metric ? { speed: 'km/h', km: 1 } : { speed: 'mph', km: KM_PER.mi };
  if (kind === 'swim') return unit === 'yd' || unit === 'mi' ? { per: '100 yd', km: 100 * KM_PER.yd } : { per: '100 m', km: 0.1 };
  if (kind === 'row') return { per: '500 m', km: 0.5 };
  return metric ? { per: 'km', km: 1 } : { per: 'mi', km: KM_PER.mi };
}

/** A speed in km/h shown as the kind's pace: { metric: 'pace'|'speed', value ("9:02" or 15.2), unit ("/mi", "mph"), text }. */
export function paceText(kind, unit, kmh) {
  const st = paceStyle(kind, unit);
  if (st.speed) {
    const value = round(kmh / st.km, 1);
    return { metric: 'speed', value, unit: st.speed, text: `${value} ${st.speed}` };
  }
  const value = clock((st.km / kmh) * 3600);
  return { metric: 'pace', value, unit: `/${st.per}`, text: `${value} /${st.per}` };
}

/** Seconds per pace length (per mile, km, 100 m...) at a speed in km/h; null for kinds shown as speed. */
export function paceSeconds(kind, unit, kmh) {
  const st = paceStyle(kind, unit);
  return st.speed ? null : (st.km / kmh) * 3600;
}

/** Pace for a distance done in some minutes: paceText plus kmh, or null without both. */
export function paceOf(kind, distance, unit, minutes) {
  if (!(distance > 0) || !(minutes > 0)) return null;
  const kmh = toKm(distance, unit) / (minutes / 60);
  return { kmh, ...paceText(kind, unit, kmh) };
}

// Speeds (km/h) a kind can be done at: outside them the time or distance was most likely misread
// (a console photo's 71 minutes read as 17). Faster than world class, or slower than a stroll.
export const SPEED_RANGE = { run: [3, 25], walk: [1, 10], hike: [0.5, 10], cycle: [3, 70], swim: [0.3, 8], row: [2, 25] };
// More than this burned a minute is no workout either (a fast run is about 15).
export const MAX_KCAL_PER_MIN = 25;

/** "8 mi in 17:00 is 2:08 /mi" when a distance in some minutes is outside what the kind allows, else null. */
export function implausiblePace(kind, distance, unit, minutes) {
  const range = SPEED_RANGE[kind];
  const p = range ? paceOf(kind, distance, unit, minutes) : null;
  if (!p || (p.kmh >= range[0] && p.kmh <= range[1])) return null;
  return `${distance} ${unit} in ${clock(minutes * 60)} is ${p.text}`;
}

/** "300 kcal in 5:36 is 54 kcal a minute" when that's more than anyone burns, else null. */
export function implausibleBurn(calories, minutes) {
  if (!(calories > 0) || !(minutes > 0) || calories / minutes <= MAX_KCAL_PER_MIN) return null;
  return `${calories} kcal in ${clock(minutes * 60)} is ${Math.round(calories / minutes)} kcal a minute`;
}

// The shortest distance whose pace counts toward a pace record (others: 1 km), so a quick
// 200 m dash doesn't become the run pace to beat.
export const MIN_PACE_KM = { swim: 0.1, row: 0.5, cycle: 3 };

// Race distances with a fastest-time record, for runs that come within 2.5% of one
// (3.1 miles is a 5K; 3 miles is not).
export const RACES = [
  { metric: 'time_1mi', label: 'mile', km: KM_PER.mi },
  { metric: 'time_5k', label: '5K', km: 5 },
  { metric: 'time_10k', label: '10K', km: 10 },
  { metric: 'time_half', label: 'half marathon', km: 21.0975 },
  { metric: 'time_marathon', label: 'marathon', km: 42.195 },
];
export const raceFor = (km) => RACES.find((r) => Math.abs(km - r.km) / r.km <= 0.025);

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
// One set as a string: "225x5", "135 x 5 warmup", "5 @ 225", "225x5 rpe 8", "12".
const SET_STRING = /^(?:(\d+(?:\.\d+)?)\s*(?:lbs?|kgs?)?\s*[x×*]\s*(\d+)|(\d+)\s*(?:@|at)\s*(\d+(?:\.\d+)?)\s*(?:lbs?|kgs?)?|(\d+))\s*(.*)$/i;

/** Kinds of set. Warm-ups count for nothing (PRs, volume, sets per muscle); the others are working sets. */
export const SET_TYPES = ['warmup', 'working', 'drop', 'failure'];
const SET_TYPE_ALIASES = {
  warmup: 'warmup', 'warm up': 'warmup', w: 'warmup', wu: 'warmup', warm: 'warmup',
  working: 'working', work: 'working', normal: 'working', top: 'working', 'top set': 'working', backoff: 'working', 'back off': 'working',
  drop: 'drop', dropset: 'drop', 'drop set': 'drop', d: 'drop',
  failure: 'failure', fail: 'failure', 'to failure': 'failure', amrap: 'failure', f: 'failure',
};
export function setType(v, field = 'type') {
  if (v === undefined || v === null || v === '') return 'working';
  const k = String(v).trim().toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (SET_TYPE_ALIASES[k]) return SET_TYPE_ALIASES[k];
  throw new ToolError(`${field} must be one of ${SET_TYPES.join(', ')} (got "${v}")`);
}
const rpeOf = (v, field) => {
  const n = num(v, field, { min: 1, max: 10 });
  return n === undefined ? undefined : Math.round(n * 2) / 2;
};

/** One set of an exercise's `sets` list: { reps, weight?, unit?, type, rpe? } from an object or "225x5 warmup". */
function normalizeSet(s, field) {
  if (typeof s === 'number') s = { reps: s };
  if (typeof s === 'string') {
    const m = s.trim().match(SET_STRING);
    if (!m) throw new ToolError(`${field} should look like {"reps": 5, "weight": 225} or "225x5" (got "${s}")`);
    const rest = m[6] || '';
    const rpe = rest.match(/rpe\s*(\d+(?:\.\d+)?)/i);
    const unit = s.match(/\d\s*(lbs?|kgs?)\b/i);
    s = {
      reps: m[2] ?? m[3] ?? m[5], weight: m[1] ?? m[4], unit: unit?.[1],
      type: rest.replace(/rpe\s*\d+(?:\.\d+)?/i, '').replace(/\b(lbs?|kgs?)\b/i, '').replace(/[()@,]/g, ' ').trim() || undefined, rpe: rpe?.[1],
    };
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new ToolError(`${field} should be an object like {"reps": 5, "weight": 225, "type": "warmup"}`);
  const out = {};
  const reps = num(s.reps, `${field}.reps`, { min: 0, max: 1000, integer: true });
  if (reps !== undefined) out.reps = reps;
  const w = weightQty(s.weight, `${field}.weight`, { min: 0, max: 2000 });
  if (w.value !== undefined) {
    out.weight = w.value;
    const u = weightUnit(s.unit, `${field}.unit`) || w.unit;
    if (u) out.unit = u;
  }
  const dur = num(s.duration_min, `${field}.duration_min`, { min: 0, max: 1440 });
  if (dur !== undefined) out.duration_min = dur;
  if (out.reps === undefined && out.duration_min === undefined) throw new ToolError(`${field}.reps is required`);
  out.type = setType(s.type ?? s.kind, `${field}.type`);
  const rpe = rpeOf(s.rpe, `${field}.rpe`);
  if (rpe !== undefined) out.rpe = rpe;
  return out;
}

/**
 * Normalize one exercise. Accepts an object or a short string like "bench 3x8 at 185".
 * `sets` may be a list of sets ({reps, weight, type: warmup|working|drop|failure, rpe}), kept as
 * `sets_detail` (weights in the exercise's unit). `sets`, `reps` and `weight` then describe the
 * working sets only (warm-ups left out), so everything that reads them skips warm-ups.
 */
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
  // A list of sets, or the detail of an exercise saved before (an edit or a routine passes it back).
  const setList = Array.isArray(e.sets) ? e.sets : Array.isArray(e.sets_detail) ? e.sets_detail : null;
  if (setList) {
    if (!setList.length) throw new ToolError(`${f('sets')} is an empty list`);
    if (setList.length > 50) throw new ToolError(`${f('sets')}: at most 50 sets`);
    const list = setList.map((s, j) => normalizeSet(s, `${f('sets')}[${j}]`));
    const unit = weightUnit(e.unit ?? e.weight_unit, f('unit')) || list.find((s) => s.unit)?.unit || prefs.weightUnit;
    out.sets_detail = list.map(({ unit: u, ...s }) => (s.weight !== undefined && u && u !== unit ? { ...s, weight: round(convertWeight(s.weight, u, unit), 1) } : s));
    const work = out.sets_detail.filter((s) => s.type !== 'warmup');
    out.sets = work.length;
    const reps = work.filter((s) => s.reps !== undefined).map((s) => s.reps);
    if (reps.length) out.reps = reps.length === work.length && reps.every((r) => r === reps[0]) ? reps[0] : reps;
    if (out.sets_detail.some((s) => s.weight > 0)) {
      out.weight = Math.max(0, ...work.map((s) => s.weight || 0));
      out.unit = unit;
    }
  } else {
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
  }
  const rpe = rpeOf(e.rpe, f('rpe'));
  if (rpe !== undefined) out.rpe = rpe;
  const d = distanceQty(e.distance, f('distance'), { min: 0, max: MAX_DISTANCE });
  if (d.value !== undefined) {
    out.distance = d.value;
    out.distance_unit = distanceUnit(e.distance_unit, f('distance_unit')) || d.unit || prefs.distanceUnit;
    checkDistance(out.distance, out.distance_unit, f('distance'));
  }
  const dur = num(e.duration_min, f('duration_min'), { min: 0, max: 1440 });
  if (dur !== undefined) out.duration_min = dur;
  const ss = str(e.superset, 10);
  if (ss) out.superset = ss.toUpperCase();
  const notes = str(e.notes, 200);
  if (notes) out.notes = notes;
  return out;
}

/** Working sets of an exercise as [{ reps, weight }]: its detail without warm-ups, else sets x reps at its weight. */
export function workingSets(e) {
  if (e.sets_detail) return e.sets_detail.filter((s) => s.type !== 'warmup');
  if (e.reps === undefined) return [];
  if (Array.isArray(e.reps)) return e.reps.map((reps) => ({ reps, weight: e.weight }));
  return Array.from({ length: Math.max(1, e.sets ?? 1) }, () => ({ reps: e.reps, weight: e.weight }));
}

/** Lifting volume (weight x reps of the working sets), in the exercise's unit. */
export function exerciseVolume(e) {
  if (!e.weight) return 0;
  if (e.sets_detail) return workingSets(e).reduce((s, x) => s + (x.weight || 0) * (x.reps || 0), 0);
  if (e.reps === undefined) return 0;
  const reps = Array.isArray(e.reps) ? e.reps.reduce((a, b) => a + b, 0) : e.reps * (e.sets ?? 1);
  return reps * e.weight;
}

// Estimated one-rep max (Epley): weight x (1 + reps / 30); one rep is the weight itself. Past
// about 12 reps the estimate says little, so those sets don't count.
export const E1RM_MAX_REPS = 12;
export const epley = (weight, reps) => (reps === 1 ? weight : weight * (1 + reps / 30));

/** A lift's best working set by estimated 1RM: { e1rm, weight, reps } in its unit, or null. */
export function bestSet(e) {
  let best = null;
  for (const s of workingSets(e)) {
    if (!(s.weight > 0) || !(s.reps >= 1) || s.reps > E1RM_MAX_REPS) continue;
    const v = epley(s.weight, s.reps);
    if (!best || v > best.e1rm) best = { e1rm: v, weight: s.weight, reps: s.reps };
  }
  return best && { ...best, e1rm: round(best.e1rm, 1) };
}

/**
 * Working sets per muscle group: 1 for an exercise's main group, 0.5 for the others it trains
 * (bench: chest 1, triceps 0.5). Saved on each workout, so a period's weekly sets are a SQL sum.
 */
export function groupSets(exercises = []) {
  const out = {};
  for (const e of exercises) {
    const n = e.sets_detail ? workingSets(e).length : e.sets ?? (Array.isArray(e.reps) ? e.reps.length : e.reps !== undefined ? 1 : 0);
    if (!n) continue;
    muscleGroupsFor(e.name).forEach((g, i) => (out[g] = (out[g] || 0) + n * (i ? 0.5 : 1)));
  }
  return out;
}

/** "[A] bench press 3x8 @ 185 lb": an exercise as one line. */
export const exerciseSummary = (e) => [e.superset ? `[${e.superset}] ${e.name}` : e.name, setsLine(e)].filter(Boolean).join(' ');

/** What was done, without the name: "3x8 @ 185 lb", "225x5, 205x8 drop lb (+2 warm-up)", "3.1 mi 28 min". */
export function setsLine(e) {
  const parts = [];
  if (e.sets_detail) {
    // "3x8 @ 185 lb, 1x8 @ 185 lb RPE 9, 1x10 @ 135 lb drop (+2 warm-up)": runs of identical working sets.
    const work = workingSets(e);
    const one = (s) => `x${s.reps ?? `${s.duration_min} min`}${s.weight ? ` @ ${s.weight} ${e.unit}` : ''}${s.type !== 'working' ? ` ${s.type}` : ''}${s.rpe ? ` RPE ${s.rpe}` : ''}`;
    const runs = [];
    for (const s of work) {
      if (runs.at(-1)?.[1] === one(s)) runs.at(-1)[0]++;
      else runs.push([1, one(s)]);
    }
    if (runs.length) parts.push(runs.map(([n, s]) => `${n}${s}`).join(', '));
    const warm = e.sets_detail.length - work.length;
    if (warm) parts.push(`(+${warm} warm-up)`);
  } else {
    if (Array.isArray(e.reps)) parts.push(`${e.reps.join('/')} reps`);
    else if (e.reps !== undefined) parts.push(e.sets ? `${e.sets}x${e.reps}` : `${e.reps} reps`);
    else if (e.sets) parts.push(`${e.sets} sets`);
    if (e.weight !== undefined) parts.push(`@ ${e.weight} ${e.unit}`);
  }
  if (e.rpe) parts.push(`RPE ${e.rpe}`);
  if (e.distance !== undefined) parts.push(`${e.distance} ${e.distance_unit}`);
  if (e.duration_min) parts.push(`${e.duration_min} min`);
  return parts.join(' ');
}

// ---------- body weight trend ----------

// Smoothing per day for the trend weight (Happy Scale, MacroFactor and the Hacker's Diet use about 0.1).
export const TREND_ALPHA = 0.1;

/**
 * Exponential moving average of weigh-ins over days: [{ date, w }] oldest first (one per day, one
 * unit) -> the same with `trend`. A gap of n days weighs the next weigh-in as n daily steps would
 * (1 - (1 - alpha)^n), so after a week away the trend catches up instead of lagging behind.
 */
export function emaTrend(points, alpha = TREND_ALPHA) {
  const out = [];
  let t;
  let prev;
  for (const p of points) {
    if (t === undefined) t = p.w;
    else t += (1 - (1 - alpha) ** Math.max(1, daysBetween(prev, p.date))) * (p.w - t);
    prev = p.date;
    out.push({ ...p, trend: t });
  }
  return out;
}

// ---------- weekdays ----------

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_GROUPS = { weekend: ['sat', 'sun'], weekends: ['sat', 'sun'], weekday: WEEKDAYS.slice(0, 5), weekdays: WEEKDAYS.slice(0, 5), everyday: WEEKDAYS, 'every day': WEEKDAYS, all: WEEKDAYS, daily: WEEKDAYS };
/** "weekends", "sat and sun", ["Saturday", "sunday"], "mon-fri" -> ['sat', 'sun'] (short names, Monday first). */
export function weekdayList(v, field = 'days') {
  const parts = (Array.isArray(v) ? v : String(v ?? '').split(/,|\band\b|&|\//)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const out = new Set();
  for (const p of parts) {
    const range = p.match(/^([a-z]{3})[a-z]*\s*(?:-|to|through)\s*([a-z]{3})[a-z]*$/);
    if (DAY_GROUPS[p]) DAY_GROUPS[p].forEach((d) => out.add(d));
    else if (range && WEEKDAYS.includes(range[1]) && WEEKDAYS.includes(range[2])) {
      for (let i = WEEKDAYS.indexOf(range[1]); ; i = (i + 1) % 7) {
        out.add(WEEKDAYS[i]);
        if (WEEKDAYS[i] === range[2]) break;
      }
    } else if (/^[a-z]+$/.test(p) && WEEKDAYS.includes(p.slice(0, 3))) out.add(p.slice(0, 3));
    else throw new ToolError(`${field}: "${p}" is not a day of the week (say e.g. "sat", "weekends" or "mon-fri")`);
  }
  if (!out.size) throw new ToolError(`${field} is empty: name days like "sat", "weekends" or "mon-fri"`);
  return WEEKDAYS.filter((d) => out.has(d));
}
/** Short weekday name of a day: 'mon' ... 'sun'. */
export const weekdayOf = (date) => WEEKDAYS[weekdayMon0(date)];
