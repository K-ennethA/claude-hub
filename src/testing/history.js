// Three years of realistic history for one owner (2023-12-02 to 2026-12-01), for tests that
// check tools stay fast and their answers stay small as history grows (src/core/budget.test.js).
// Record shapes mirror what tools wrote before phase 1 of docs/DATA-MODEL.md; then every
// domain's backfills run, as they would on an existing hub. Deterministic: same data every run.
import { testContext } from './sqlite-d1.js';
import { summarize } from '../domains/food/lib.js';
import { dealWords, parsePrice } from '../domains/kitchen/deals.js';
import { parseIngredient, ingredientKey } from '../domains/kitchen/lib.js';
import { projectFromCwd } from '../domains/sessions/index.js';
import { runBackfills } from '../core/backfill.js';
import { Store, rowJson } from '../core/store.js';
import { hashToken, GRANTS } from '../core/grants.js';
import { resolvePeople, linksTo, PEOPLE as PEOPLE_DOMAIN } from '../core/people.js';
import { runTool } from '../core/tools.js';
import { TOOLS } from '../registry.js';
import { placesHistory, linkPlaces } from './places-history.js';
import { PREFS_ID, PREFS_TYPE } from '../domains/food/preferences.js';
import { menuFromPlans } from '../domains/kitchen/menus.js';
// ---------- deterministic randomness ----------
let seedState = 1234567;
function rnd() {
  seedState = (seedState * 1103515245 + 12345) & 0x7fffffff;
  return seedState / 0x7fffffff;
}
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const chance = (p) => rnd() < p;
const sample = (arr, n) => {
  const a = [...arr];
  const out = [];
  while (out.length < n && a.length) out.push(a.splice(Math.floor(rnd() * a.length), 1)[0]);
  return out;
};
const r1 = (n) => Math.round(n * 10) / 10;
let idn = 0;
const id = (p) => `${p}${(++idn).toString(36).padStart(6, '0')}seed`;

export const END = '2026-12-01';
export const START = '2023-12-02';
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const days = [];
for (let d = START; d <= END; d = addDays(d, 1)) days.push(d);
const dow = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
const hm = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

// ======================================================================= fitness
const FOODS = {
  breakfast: [
    ['scrambled eggs', '2 eggs', 180, 12, 2, 14], ['oatmeal', '1 cup', 300, 10, 54, 6, 8], ['greek yogurt', '1 cup', 150, 20, 9, 4],
    ['toast', '2 slices', 160, 6, 30, 2, 4], ['banana', '1', 105, 1, 27, 0, 3], ['coffee with milk', '1 mug', 40, 2, 3, 2],
    ['protein shake', '1 scoop', 130, 25, 3, 2], ['avocado toast', '1 slice', 250, 6, 22, 15, 7], ['blueberries', '1 cup', 85, 1, 21, 0, 4],
    ['breakfast burrito', '1', 550, 25, 50, 26, 4], ['bagel with cream cheese', '1', 360, 12, 56, 10, 2], ['granola', '1/2 cup', 220, 5, 32, 8, 4],
  ],
  lunch: [
    ['turkey sandwich', '1', 450, 30, 42, 16, 4], ['chicken salad', '1 bowl', 420, 35, 15, 24, 5], ['burrito bowl', '1 bowl', 650, 38, 70, 22, 12],
    ['phở', '1 large bowl', 550, 30, 70, 12, 3], ['leftover chili', '1.5 cups', 480, 32, 40, 18, 12], ['sushi rolls', '2 rolls', 600, 24, 90, 14, 4],
    ['caesar salad', '1', 380, 12, 18, 28, 3], ['chicken teriyaki rice', '1 plate', 700, 40, 90, 16, 3], ['pizza', '2 slices', 560, 24, 66, 22, 4],
    ['fish tacos', '2', 480, 26, 44, 22, 5], ['ramen', '1 bowl', 650, 28, 80, 22, 4], ['apple', '1', 95, 0, 25, 0, 4], ['chips', '1 bag', 160, 2, 15, 10, 1],
  ],
  dinner: [
    ['grilled chicken breast', '8 oz', 370, 70, 0, 8], ['white rice', '1 cup', 205, 4, 45, 0, 1], ['roasted broccoli', '1 cup', 80, 4, 10, 4, 5],
    ['salmon', '6 oz', 350, 34, 0, 22], ['pasta bolognese', '2 cups', 720, 34, 86, 24, 6], ['steak', '8 oz', 600, 56, 0, 40],
    ['baked potato', '1', 160, 4, 37, 0, 4], ['chicken tikka masala', '1.5 cups', 600, 38, 30, 34, 4], ['naan', '1', 260, 9, 45, 5, 2],
    ['carnitas tacos', '3', 620, 36, 48, 30, 6], ['birria tacos', '3', 720, 40, 50, 38, 5], ['pad thai', '1 plate', 750, 28, 95, 28, 4],
    ['green salad', '1 bowl', 120, 3, 10, 8, 4], ['beef stir fry', '1.5 cups', 520, 38, 30, 26, 5], ['margherita pizza', '3 slices', 780, 32, 96, 28, 5],
    ['tofu curry', '1.5 cups', 480, 20, 40, 26, 7], ['burger', '1', 700, 38, 45, 40, 3], ['fries', '1 serving', 365, 4, 48, 17, 4],
  ],
  snack: [
    ['protein bar', '1', 210, 20, 22, 7, 3], ['almonds', '1 oz', 165, 6, 6, 14, 3], ['dark chocolate', '2 squares', 120, 2, 10, 9, 2],
    ['apple with peanut butter', '1', 280, 7, 30, 16, 6], ['string cheese', '2', 160, 14, 2, 12], ['ice cream', '1 cup', 280, 5, 32, 15, 1],
    ['beer', '2', 300, 3, 26, 0], ['popcorn', '3 cups', 100, 3, 19, 1, 3],
  ],
};
function mealItems(meal) {
  const n = meal === 'snack' ? 1 : ri(1, 3);
  return sample(FOODS[meal], n).map(([name, quantity, cal, p, c, f, fib]) => {
    const k = 0.8 + rnd() * 0.5;
    const it = { name, quantity, calories: Math.round(cal * k), protein_g: r1(p * k), carbs_g: r1(c * k), fat_g: r1(f * k) };
    if (fib) it.fiber_g = r1(fib * k);
    if (chance(0.7)) it.estimated = true;
    return it;
  });
}
function sumMacros(list) {
  const t = { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
  let fiber = 0;
  for (const x of list) {
    for (const k of Object.keys(t)) t[k] += x[k] || 0;
    fiber += x.fiber_g || 0;
  }
  if (fiber) t.fiber_g = fiber;
  const out = {};
  for (const [k, v] of Object.entries(t)) out[k] = k === 'calories' ? Math.round(v) : r1(v);
  return out;
}

const LIFTS = {
  push: [['bench press', 135, 225], ['incline dumbbell press', 40, 75], ['overhead press', 85, 135], ['tricep pushdown', 40, 80], ['lateral raises', 15, 30], ['dips', 0, 0]],
  pull: [['deadlift', 185, 335], ['barbell row', 115, 185], ['pull-ups', 0, 0], ['lat pulldown', 100, 160], ['face pulls', 30, 60], ['bicep curls', 25, 45]],
  legs: [['back squat', 155, 275], ['romanian deadlift', 135, 225], ['leg press', 270, 450], ['walking lunges', 30, 60], ['leg curls', 70, 120], ['calf raises', 90, 180], ['plank', 0, 0]],
};
function fitness() {
  const recs = [];
  const total = days.length;
  days.forEach((d, i) => {
    const prog = i / total;
    // Meals: ~92% of days logged, breakfast/lunch/dinner, snack 40%.
    if (d === END || chance(0.92)) {
      const slots = [['breakfast', 7, 9], ['lunch', 12, 13], ['dinner', 18, 20]];
      if (chance(0.4)) slots.push(['snack', 15, 16]);
      for (const [meal, h1, h2] of slots) {
        if (d === END && meal !== 'breakfast') continue; // "today" is at 10:00 local
        if (chance(0.05)) continue;
        const items = mealItems(meal);
        const r = { id: id('fm_'), type: 'meal', date: d, time: hm(ri(h1, h2), ri(0, 59)), meal, items, totals: sumMacros(items) };
        if (items.some((x) => x.estimated)) r.estimated = true;
        if (chance(0.08)) r.notes = pick(['ate out', 'at the office', 'meal prep', 'with Alex', 'post workout']);
        recs.push(r);
      }
    }
    // Workouts: Mon/Tue/Thu/Sat-ish, ~4/week.
    const wd = dow(d);
    if (([1, 2, 4, 6].includes(wd) && chance(0.9)) || (wd === 0 && chance(0.15))) {
      const kindRoll = rnd();
      let w;
      if (kindRoll < 0.6) {
        const split = pick(['push', 'pull', 'legs']);
        const exercises = sample(LIFTS[split], ri(3, 5)).map(([name, lo, hi]) => {
          const e = { name };
          if (lo) {
            const sets = ri(3, 5);
            e.reps = chance(0.3) ? Array.from({ length: sets }, () => ri(5, 10)) : ri(5, 12);
            e.sets = sets;
            e.weight = Math.round((lo + (hi - lo) * prog * (0.8 + rnd() * 0.25)) / 5) * 5;
            e.unit = 'lb';
          } else if (name === 'plank') {
            e.sets = 3; e.duration_min = 1;
          } else {
            e.reps = ri(6, 15); e.sets = 3;
          }
          return e;
        });
        w = { kind: 'strength', duration_min: ri(45, 75), exercises, muscle_groups: undefined };
      } else if (kindRoll < 0.85) {
        const dist = r1(2 + rnd() * 4 + prog * 2);
        w = { kind: 'run', duration_min: Math.round(dist * (9 + rnd() * 1.5)), distance: dist, distance_unit: 'mi', calories_burned: Math.round(dist * 110) };
      } else if (kindRoll < 0.93) {
        const dist = r1(10 + rnd() * 20);
        w = { kind: 'cycle', duration_min: Math.round(dist * 3.5), distance: dist, distance_unit: 'mi', calories_burned: Math.round(dist * 40) };
      } else {
        w = { kind: pick(['yoga', 'hike', 'hiit', 'swim']), duration_min: ri(30, 90) };
      }
      const rec = { id: id('fw_'), type: 'workout', date: d, time: hm(ri(6, 18), ri(0, 59)), ...w };
      if (rec.muscle_groups === undefined) delete rec.muscle_groups;
      if (chance(0.6)) rec.effort = ri(5, 9);
      if (chance(0.1)) rec.notes = pick(['felt strong', 'tired, short sleep', 'gym was packed', 'new shoes', 'with Sam']);
      recs.push(rec);
    }
    // Weight: Mon/Wed/Fri mornings.
    if ([1, 3, 5].includes(wd) && chance(0.95)) {
      const base = 192 - prog * 12 + Math.sin(i / 40) * 2;
      const r = { id: id('fx_'), type: 'weight', date: d, time: hm(6, ri(30, 59)), weight: r1(base + (rnd() - 0.5) * 2), unit: 'lb' };
      if (chance(0.2)) r.body_fat_pct = r1(22 - prog * 4 + rnd());
      recs.push(r);
    }
  });
  recs.push({ id: 'goals', type: 'goals', calories: 2200, protein_g: 160, carbs_g: 220, fat_g: 70, fiber_g: 30, workouts_per_week: 4, target_weight: 178, weight_unit: 'lb' });
  return recs;
}

// Phase 7 of fitness: routines, set details (warm-ups, RPE, drop sets, supersets) on the last half
// year of lifting, body measurements about monthly, and weekend calorie targets. Added to the
// records above with their own random numbers, so everything else in the history stays the same.
function fitnessDetails(recs) {
  let s = 7654321;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const five = (n) => Math.round(n / 5) * 5;
  const NAMES = { push: 'Push day', pull: 'Pull day', legs: 'Leg day' };
  const rid = (split) => `rt_${NAMES[split].toLowerCase().replace(' ', '-')}`;
  const routines = Object.entries(LIFTS).map(([split, lifts]) => ({
    id: rid(split), type: 'routine', name: NAMES[split], kind: 'strength',
    exercises: lifts.slice(0, 4).map(([name, , hi]) => (hi ? { name, sets: 3, reps: 8, weight: five(hi * 0.8), unit: 'lb' } : { name, sets: 3, reps: 10 })),
  }));
  const splitOf = new Map(Object.entries(LIFTS).flatMap(([split, lifts]) => lifts.map(([n]) => [n, split])));
  for (const w of recs) {
    if (w.type !== 'workout' || w.kind !== 'strength' || w.date < addDays(END, -180)) continue;
    if (r() < 0.7) w.routine = rid(splitOf.get(w.exercises[0].name));
    const main = w.exercises.find((e) => e.weight);
    if (main) {
      const reps = Array.isArray(main.reps) ? main.reps : Array.from({ length: main.sets }, () => main.reps);
      main.sets_detail = [
        { reps: 5, weight: five(main.weight * 0.5), type: 'warmup' },
        { reps: 3, weight: five(main.weight * 0.75), type: 'warmup' },
        ...reps.map((n, j) => ({ reps: n, weight: main.weight, type: 'working', ...(j === reps.length - 1 ? { rpe: r() < 0.5 ? 8.5 : 9 } : {}) })),
      ];
      if (r() < 0.3) main.sets_detail.push({ reps: 10, weight: five(main.weight * 0.7), type: 'drop' });
      const work = main.sets_detail.filter((x) => x.type !== 'warmup').map((x) => x.reps);
      main.sets = work.length;
      main.reps = work.every((n) => n === work[0]) ? work[0] : work;
    }
    if (w.exercises.length >= 4 && r() < 0.4) for (const e of w.exercises.slice(-2)) e.superset = 'A';
  }
  // Measurements in inches on the first weigh-in of each month, slowly slimming.
  const measurements = [];
  for (const w of recs) {
    if (w.type !== 'weight' || measurements.at(-1)?.date.slice(0, 7) === w.date.slice(0, 7)) continue;
    const p = days.indexOf(w.date) / days.length;
    const m = { id: `fz_${String(measurements.length).padStart(3, '0')}seed`, type: 'measurement', date: w.date, time: w.time, unit: 'in', waist: r1(38 - 3 * p + r() * 0.4), hips: r1(42 - 1.5 * p + r() * 0.4), chest: r1(42 - p + r() * 0.4), arm: r1(14.5 + 0.7 * p + r() * 0.2) };
    if (r() < 0.5) m.thigh = r1(24 - 0.5 * p + r() * 0.3);
    measurements.push(m);
  }
  const goals = recs.find((x) => x.id === 'goals');
  Object.assign(goals, { weekly_rate: -0.5, by_weekday: { sat: { calories: 2600 }, sun: { calories: 2600 } }, fasting_hours: 12 });
  return [...routines, ...measurements];
}

// ======================================================================= media
const ADJ = ['Silent', 'Broken', 'Northern', 'Hidden', 'Last', 'Golden', 'Midnight', 'Crimson', 'Lost', 'Electric', 'Quiet', 'Burning', 'Frozen', 'Wild', 'Hollow', 'Iron', 'Velvet', 'Paper', 'Glass', 'Secret', 'Distant', 'Final', 'Bright', 'Restless', 'Savage'];
const NOUN = ['Harbor', 'Signal', 'Kingdom', 'Protocol', 'Garden', 'Frontier', 'Station', 'Empire', 'Detective', 'Orchard', 'River', 'Mirror', 'Highway', 'Island', 'Witness', 'Season', 'Code', 'Crown', 'Engine', 'Lighthouse', 'Valley', 'Hotel', 'Diner', 'Academy', 'Heist'];
const GENRES_TV = [['drama'], ['comedy'], ['sitcom', 'comedy'], ['thriller', 'crime'], ['sci-fi', 'drama'], ['mystery', 'thriller'], ['fantasy', 'adventure'], ['documentary'], ['true crime', 'documentary'], ['dark comedy', 'drama'], ['animation', 'comedy'], ['reality']];
const GENRES_MOVIE = [['action', 'thriller'], ['comedy'], ['romantic comedy'], ['drama'], ['horror'], ['sci-fi', 'action'], ['animation', 'family'], ['documentary'], ['crime', 'drama'], ['fantasy', 'adventure'], ['mystery', 'thriller'], ['musical']];
const PLATFORMS = ['Netflix', 'HBO Max', 'Apple TV+', 'Hulu', 'Prime Video', 'Disney+', 'theater', 'Peacock'];
const PEOPLE = ['Greta Gerwig', 'Denis Villeneuve', 'Rian Johnson', 'Bong Joon-ho', 'Taika Waititi', 'Ava DuVernay', 'Jordan Peele', 'Mike Flanagan', 'Phoebe Waller-Bridge', 'Noah Hawley', 'Vince Gilligan', 'Jesse Armstrong'];
const CAST = ['Florence Pugh', 'Pedro Pascal', 'Zendaya', 'Oscar Isaac', 'Ayo Edebiri', 'Jeremy Allen White', 'Adam Scott', 'Rhea Seehorn', 'Steven Yeun', 'Anya Taylor-Joy', 'Dev Patel', 'Emma Stone'];

function titleName(i) {
  const a = ADJ[i % ADJ.length];
  const n = NOUN[(i * 7 + Math.floor(i / ADJ.length)) % NOUN.length];
  const form = i % 5;
  if (form === 0) return `The ${a} ${n}`;
  if (form === 1) return `${a} ${n}`;
  if (form === 2) return `${n} of the ${a} ${NOUN[(i * 3) % NOUN.length]}`;
  if (form === 3) return `${a} ${n} ${i % 3 === 0 ? 'II' : ''}`.trim();
  return `${n}: ${a}`;
}

function media() {
  const titles = [];
  const watches = [];
  const names = new Set();
  for (let i = 0; titles.length < 150; i++) {
    const name = titleName(i);
    if (names.has(name)) continue;
    names.add(name);
    const kind = titles.length < 60 ? 'tv' : 'movie';
    const genres = [...pick(kind === 'tv' ? GENRES_TV : GENRES_MOVIE)];
    const t = {
      id: id('t_'), type: 'title', name, kind, genres, tags: chance(0.3) ? sample(['cozy', 'mind-bending', 'date night', 'comfort', 'slow burn', 'funny', 'twisty'], ri(1, 2)) : [],
      year: ri(1995, 2026), creators: chance(0.6) ? [pick(PEOPLE)] : [], cast: chance(0.5) ? sample(CAST, 2) : [],
      platform: chance(0.85) ? pick(PLATFORMS.filter((p) => kind === 'tv' ? p !== 'theater' : true)) : undefined,
      runtime_min: chance(0.85) ? (kind === 'tv' ? pick([22, 30, 45, 55, 60]) : ri(85, 170)) : undefined,
    };
    if (kind === 'tv') t.seasons = ri(3, 7);
    if (chance(0.15)) t.added_from = pick(['recommended by Sam', 'recommended by Alex', 'trailer', 'Reddit thread', 'podcast']);
    if (chance(0.15)) t.notes = pick(['Sam says the second season is better', 'watch with Alex', 'heard the ending is great', 'skip season 1 filler']);
    titles.push(t);
  }
  const statusesTv = [...Array(10).fill('watchlist'), ...Array(32).fill('finished'), ...Array(10).fill('watching'), ...Array(3).fill('paused'), ...Array(5).fill('dropped')];
  const statusesMovie = [...Array(30).fill('watchlist'), ...Array(56).fill('finished'), ...Array(2).fill('watching'), ...Array(2).fill('dropped')];
  let ti = 0;
  let mi = 0;
  for (const t of titles) {
    t.status = t.kind === 'tv' ? statusesTv[ti++] : statusesMovie[mi++];
    const startIdx = ri(0, days.length - 60);
    t.added_date = days[Math.max(0, startIdx - ri(0, 60))];
    if (t.status === 'watchlist') {
      t.added_date = days[ri(0, days.length - 1)];
      if (chance(0.2)) t.priority = pick(['high', 'low']);
      continue;
    }
    t.started_date = days[startIdx];
    if (t.kind === 'movie') {
      const d = days[startIdx];
      const rating = ri(3, 10);
      watches.push({ id: id('w_'), type: 'watch', date: d, title_id: t.id, title_name: t.name, kind: 'movie', finished: t.status === 'finished' ? true : undefined, rating: t.status === 'finished' ? rating : undefined, with_whom: chance(0.35) ? pick(['Alex', 'Sam', 'kids']) : undefined });
      if (t.status === 'finished') {
        t.rating = rating; t.finished_date = d;
        if (rating >= 8 && chance(0.4)) {
          const d2 = days[Math.min(days.length - 1, startIdx + ri(90, 400))];
          watches.push({ id: id('w_'), type: 'watch', date: d2, title_id: t.id, title_name: t.name, kind: 'movie', finished: true, rewatch: true });
        }
      }
      continue;
    }
    // TV: episodes in order.
    const seasons = t.seasons;
    const eps = Array.from({ length: seasons }, () => ri(8, 13));
    let stopAt = eps.reduce((a, b) => a + b, 0);
    if (t.status === 'watching') stopAt = Math.max(3, Math.floor(stopAt * (0.3 + rnd() * 0.6)));
    if (t.status === 'paused' || t.status === 'dropped') stopAt = Math.max(2, Math.floor(stopAt * (0.1 + rnd() * 0.4)));
    let dayIdx = startIdx;
    let watched = 0;
    let progress;
    outer: for (let s = 1; s <= seasons; s++) {
      for (let e = 1; e <= eps[s - 1];) {
        if (watched >= stopAt) break outer;
        const binge = chance(0.08) ? Math.min(ri(2, 3), eps[s - 1] - e + 1) : 1;
        const last = e + binge - 1;
        const seasonDone = last === eps[s - 1];
        const isWatchingNow = t.status === 'watching';
        // Shows in progress get their recent episodes in the last few weeks.
        const d = days[Math.min(days.length - 1, dayIdx)];
        const w = { id: id('w_'), type: 'watch', date: d, title_id: t.id, title_name: t.name, kind: 'tv', season: s, episode: last, episodes: binge };
        if (seasonDone) { w.finished_season = true; w.rating = ri(5, 10); }
        if (chance(0.3)) w.with_whom = pick(['Alex', 'Sam']);
        watches.push(w);
        watched += binge;
        progress = seasonDone ? { season: s, season_done: true } : { season: s, episode: last };
        e = last + 1;
        dayIdx += isWatchingNow ? ri(2, 7) : ri(1, 5);
      }
    }
    t.progress = progress;
    const rated = watches.filter((w) => w.title_id === t.id && w.rating !== undefined);
    if (rated.length) t.rating = rated.at(-1).rating;
    if (t.status === 'finished') {
      const lastW = watches.filter((w) => w.title_id === t.id).at(-1);
      if (lastW) { lastW.finished = true; t.finished_date = lastW.date; }
    }
  }
  // Shift "watching" shows so their latest watches are recent.
  for (const t of titles.filter((x) => x.status === 'watching' && x.kind === 'tv')) {
    const ws = watches.filter((w) => w.title_id === t.id);
    if (!ws.length) continue;
    const lastIdx = days.indexOf(ws.at(-1).date);
    const shift = days.length - 1 - ri(0, 75) - lastIdx;
    for (const w of ws) w.date = days[Math.max(0, Math.min(days.length - 1, days.indexOf(w.date) + shift))];
    t.started_date = ws[0].date;
  }
  for (const w of watches) for (const k of Object.keys(w)) if (w[k] === undefined) delete w[k];
  for (const t of titles) for (const k of Object.keys(t)) if (t[k] === undefined) delete t[k];
  return { titles, watches };
}

// ======================================================================= books
const AUTHORS = ['Ursula K. Le Guin', 'Kazuo Ishiguro', 'N. K. Jemisin', 'Ted Chiang', 'Sally Rooney', 'Andy Weir', 'Emily St. John Mandel', 'Tana French', 'Brandon Sanderson', 'Ann Patchett', 'Martha Wells', 'Becky Chambers', 'Colson Whitehead', 'Donna Tartt', 'Liu Cixin', 'Michael Lewis', 'Mary Roach', 'Robin Wall Kimmerer', 'Erik Larson', 'Celeste Ng'];
const BOOK_GENRES = [['sci-fi'], ['fantasy'], ['literary fiction'], ['mystery', 'thriller'], ['non-fiction', 'history'], ['non-fiction', 'science'], ['memoir'], ['romance'], ['horror'], ['sci-fi', 'literary fiction']];
const BOOK_W1 = ['The', 'A', '', '', 'Children of the', 'Notes on the'];
const BOOK_W2 = ['Glass', 'Salt', 'Winter', 'Starlight', 'Paper', 'Iron', 'Hollow', 'Ninth', 'Remembered', 'Sunken', 'Clockwork', 'Wandering', 'Last', 'Quiet', 'Ember'];
const BOOK_W3 = ['Library', 'Orchard', 'Machine', 'Cartographer', 'Sea', 'Garden', 'Archive', 'House', 'Mountain', 'Gate', 'Lighthouse', 'Harvest', 'Republic', 'Tide'];
function books() {
  const out = [];
  const seen = new Set();
  const statuses = [...Array(72).fill('finished'), ...Array(3).fill('reading'), ...Array(38).fill('to_read'), ...Array(7).fill('dropped')];
  for (let i = 0; out.length < 120; i++) {
    const title = `${pick(BOOK_W1)} ${pick(BOOK_W2)} ${pick(BOOK_W3)}`.trim();
    if (seen.has(title)) continue;
    seen.add(title);
    const status = statuses[out.length];
    const b = { id: id('bk_'), type: 'book', title, author: pick(AUTHORS), status, pages: chance(0.9) ? ri(180, 720) : undefined, format: pick(['print', 'ebook', 'audio']), genres: pick(BOOK_GENRES), tags: chance(0.25) ? [pick(['book club', 'cozy', 're-read', 'vacation', 'gift'])] : [] };
    const di = ri(0, days.length - 30);
    b.added_date = days[Math.max(0, di - ri(0, 100))];
    if (chance(0.2)) b.recommended_by = pick(['Sam', 'Alex', 'book club', 'NYT review', 'Mom']);
    if (chance(0.1)) b.notes = pick(['loved the ending', 'slow start', 'great audiobook narrator', 'reread someday']);
    if (status === 'finished') {
      b.started_date = days[di];
      b.finished_date = days[Math.min(days.length - 1, di + ri(7, 40))];
      b.rating = ri(3, 10);
      b.times_read = chance(0.05) ? 2 : 1;
    } else if (status === 'reading') {
      b.started_date = days[days.length - ri(5, 40)];
      b.page = b.pages ? ri(20, b.pages - 10) : ri(20, 200);
    } else if (status === 'dropped') {
      b.started_date = days[di];
      if (chance(0.5)) b.rating = ri(2, 5);
    } else if (chance(0.2)) b.priority = pick(['high', 'low']);
    for (const k of Object.keys(b)) if (b[k] === undefined || (Array.isArray(b[k]) && !b[k].length)) delete b[k];
    out.push(b);
  }
  return out;
}

// Phase 7: moods and pace on most books, a reading log (a progress record per page update, then
// the finish or drop) for most books read in the hub, and saved quotes. Its own random numbers,
// so the rest of the history stays exactly as it was.
const QUOTE_LINES = ['Every map is a promise that the world will hold still.', 'The tide keeps no calendar but its own.', 'We were never lost, only early.', 'A library is a room full of patient voices.', 'Nothing rusts faster than a plan left in the rain.', 'Some doors are only doors from one side.', 'She counted the lighthouses the way other people count sheep.', 'Memory is an archive with a careless librarian.', 'The machine hummed like it was trying to remember a song.', 'Winter is a long sentence with very little punctuation.', 'Hope is the habit of setting an extra place at the table.', 'He kept his courage in his coat pocket, next to the receipts.'];
function readingHistory(bks) {
  let s = 7654321;
  const r = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const between = (a, b) => a + Math.floor(r() * (b - a + 1));
  const MOOD_SET = ['adventurous', 'challenging', 'dark', 'emotional', 'funny', 'hopeful', 'informative', 'inspiring', 'lighthearted', 'mysterious', 'reflective', 'relaxing', 'sad', 'tense'];
  for (const b of bks) {
    if (r() < 0.75) b.moods = [...new Set(Array.from({ length: between(1, 3) }, () => MOOD_SET[between(0, MOOD_SET.length - 1)]))];
    if (r() < 0.7) b.pace = ['slow', 'medium', 'fast'][between(0, 2)];
  }
  const log = [];
  let n = 0;
  const add = (b, date, page, read, status) => log.push(Object.fromEntries(Object.entries({ id: `pg${(++n).toString(36).padStart(5, '0')}seed`, type: 'progress', date, parent: b.id, title: b.title, page, read: read > 0 ? read : undefined, status }).filter(([, v]) => v !== undefined)));
  for (const b of bks) {
    if (!b.started_date || r() < 0.2) continue; // some books were never tracked page by page
    const pages = b.pages || 300;
    const last = b.status === 'finished' ? b.finished_date : b.status === 'reading' ? END : addDays(b.started_date, between(5, 30));
    const target = b.status === 'reading' ? b.page : b.status === 'dropped' ? Math.floor(pages * (0.1 + r() * 0.4)) : pages;
    if (b.status === 'dropped') Object.assign(b, { page: target, dropped_date: last });
    add(b, b.started_date, undefined, undefined, 'reading');
    let day = b.started_date;
    let page = 0;
    const span = Math.max(1, Math.round((Date.parse(last) - Date.parse(day)) / 86400000));
    while (true) {
      day = addDays(day, b.status === 'reading' ? 1 : between(1, 4)); // the books being read now: every day lately
      if (day >= last) break;
      const step = b.status === 'reading' ? Math.max(1, Math.floor(target / span)) : Math.max(5, Math.round((target / span) * between(1, 4)));
      const next = Math.min(target - 1, page + step);
      if (next <= page) continue;
      add(b, day, next, next - page);
      page = next;
    }
    if (b.status === 'finished') add(b, last, b.pages, b.pages ? b.pages - page : undefined, 'finished');
    if (b.status === 'dropped') add(b, last, target, target - page, 'dropped');
    if (b.status === 'reading') add(b, END, b.page, b.page - page);
  }
  // Quotes: a few from about a fifth of the finished books.
  let q = 0;
  for (const b of bks.filter((x) => x.status === 'finished' && r() < 0.22)) {
    for (let k = between(1, 4); k > 0; k--) {
      const quote = { id: `qt${(++q).toString(36).padStart(4, '0')}seed`, type: 'quote', date: b.finished_date, parent: b.id, text: QUOTE_LINES[between(0, QUOTE_LINES.length - 1)], page: between(5, (b.pages || 300) - 1) };
      if (r() < 0.3) quote.note = 'reread this one';
      log.push(quote);
    }
  }
  return log;
}

// ======================================================================= across books and media
// Phase 4 data, made without drawing random numbers so the rest of the history stays the same:
// some titles adapt library books (old-shaped: based_on text only, so the backfills add the keys
// and links), a few book series and a film franchise, and outside ids (ISBN, TMDB).

/** Titles 63, 73, 83... adapt books: loved ones first, then some still to read. */
function adaptations(titles, bks) {
  const loved = bks.filter((b) => b.status === 'finished' && b.rating >= 8).slice(0, 5);
  const toRead = bks.filter((b) => b.status === 'to_read').slice(0, 4);
  [...loved, ...toRead].forEach((b, n) => {
    const t = titles[63 + n * 10];
    if (t) t.based_on = `${b.title} by ${b.author}`;
  });
}

/**
 * Owned media (phase 7 leftovers): about a third of the finished or highly rated movies and a few
 * shows are owned on disc or digitally. Its own random numbers, so the rest of the history stays the same.
 */
function ownedMedia(titles) {
  let s = 2468013;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const FORMATS = [['blu-ray'], ['digital'], ['dvd'], ['4k', 'blu-ray'], ['4k'], ['blu-ray', 'digital']];
  for (const t of titles) {
    const odds = t.kind === 'movie' ? (t.rating >= 8 ? 0.5 : t.status === 'finished' ? 0.25 : 0.03) : t.status === 'finished' ? 0.08 : 0;
    if (r() < odds) t.owned = FORMATS[Math.floor(r() * FORMATS.length)];
  }
}

const isbnFor = (i) => {
  const core = `978000${String(i).padStart(6, '0')}`;
  return core + ((10 - ([...core].reduce((n, d, k) => n + Number(d) * (k % 2 ? 3 : 1), 0) % 10)) % 10);
};

/** Series (books 5-40-80 and 12-76-77, 20-30-114 ending in a dropped one; films 61-65-70) and outside ids. */
function works(titles, bks) {
  const put = { books: [], media: [] };
  const link = [];
  const series = (domain, sid, name, members) => {
    put[domain].push({ id: sid, type: 'series', name, key: name.toLowerCase() });
    members.forEach((rec, n) => rec && link.push({ from: [domain, rec.id], rel: 'in_series', to: [domain, sid], position: n + 1 }));
  };
  series('books', 'se_ember-cycle', 'Ember Cycle', [bks[5], bks[40], bks[80]]);
  series('books', 'se_starlight-saga', 'Starlight Saga', [bks[12], bks[76], bks[77]]);
  series('books', 'se_salt-archive', 'Salt Archive', [bks[20], bks[30], bks[114]]);
  series('media', 'se_hollow-gate', 'Hollow Gate', [titles[61], titles[65], titles[70]]);
  const ids = [
    ...bks.slice(0, 30).map((b, i) => ({ source: 'isbn', ext_id: isbnFor(i + 1), to: ['books', b.id] })),
    ...titles.filter((t) => t.kind === 'movie').slice(0, 30).map((t, i) => ({ source: 'tmdb', ext_id: `movie/${100001 + i}`, to: ['media', t.id] })),
  ];
  return { put, link, ids };
}

// ======================================================================= food
const CUISINES = {
  mexican: { names: ['Tacos El Gordo', 'Taqueria {n}', 'La {n} Cocina', 'Tacos {n}', '{n} Mariscos', 'Birrieria {n}'], dishes: ['birria tacos', 'carnitas tacos', 'al pastor tacos', 'fish tacos', 'carne asada burrito', 'chile relleno', 'quesabirria', 'elote', 'shrimp ceviche', 'chilaquiles', 'pozole', 'enchiladas verdes'] },
  vietnamese: { names: ['Phở {n}', '{n} Bánh Mì', 'Phở Hòa {n}'], dishes: ['phở tái', 'pho dac biet', 'bánh mì thịt', 'bún bò Huế', 'spring rolls', 'broken rice', 'vermicelli bowl', 'egg rolls'] },
  thai: { names: ['{n} Thai Kitchen', 'Thai Basil {n}', 'Siam {n}'], dishes: ['pad thai', 'pad see ew', 'green curry', 'khao soi', 'drunken noodles', 'tom yum', 'mango sticky rice', 'larb'] },
  japanese: { names: ['{n} Ramen', 'Sushi {n}', '{n} Izakaya', 'Ramen {n}'], dishes: ['tonkotsu ramen', 'spicy miso ramen', 'chirashi bowl', 'salmon nigiri', 'karaage', 'gyoza', 'katsu curry', 'takoyaki', 'shoyu ramen'] },
  italian: { names: ['Trattoria {n}', '{n} Pizzeria', 'Osteria {n}'], dishes: ['margherita pizza', 'cacio e pepe', 'lasagna', 'carbonara', 'burrata', 'tiramisu', 'pepperoni pizza', 'gnocchi'] },
  indian: { names: ['{n} Indian Cuisine', 'Tandoor {n}', '{n} Curry House'], dishes: ['chicken tikka masala', 'garlic naan', 'lamb vindaloo', 'saag paneer', 'samosas', 'butter chicken', 'biryani', 'dal makhani'] },
  korean: { names: ['{n} BBQ', 'Seoul {n}', '{n} Tofu House'], dishes: ['bulgogi', 'kimchi jjigae', 'bibimbap', 'korean fried chicken', 'soondubu', 'japchae', 'galbi'] },
  american: { names: ['{n} Burger Co', '{n} Diner', 'The {n} Tap', '{n} BBQ Pit'], dishes: ['smash burger', 'fries', 'brisket plate', 'mac and cheese', 'fried chicken sandwich', 'wings', 'milkshake', 'pulled pork sandwich'] },
  chinese: { names: ['{n} Dumpling House', 'Golden {n}', '{n} Noodle Bar'], dishes: ['xiao long bao', 'dan dan noodles', 'mapo tofu', 'kung pao chicken', 'scallion pancake', 'beef noodle soup', 'pork buns'] },
  mediterranean: { names: ['{n} Grill', 'Olive {n}', '{n} Kitchen'], dishes: ['chicken shawarma plate', 'falafel wrap', 'hummus', 'lamb gyro', 'fattoush', 'baklava'] },
  cafe: { names: ['{n} Coffee', 'Café {n}', '{n} Bakery'], dishes: ['cortado', 'almond croissant', 'breakfast sandwich', 'avocado toast', 'oat latte', 'cinnamon roll'] },
};
const PN = ['Sol', 'Luna', 'Rosa', 'Kim', 'Lotus', 'Jade', 'Maple', 'Cedar', 'Pacific', 'Harbor', 'Coral', 'Saigon', 'Bangkok', 'Tokyo', 'Napoli', 'Delhi', 'Mission', 'Ocean', 'Sunset', 'Golden Gate', 'Old Town', 'Lucky', 'Happy', 'Little', 'Corner', 'Marisol', 'Paloma', 'Nonna', 'Sakura', 'Bodhi', 'Kona', 'Tia', 'Chino', 'Rojo', 'Verde', 'Azul', 'Bombay', 'Hanoi', 'Osaka', 'Seoul'];
const AREAS = ['downtown', 'North Park', 'Hillcrest', 'Little Italy', 'Convoy', 'Barrio Logan', 'Pacific Beach', 'La Jolla', 'Kearny Mesa', 'Normal Heights', 'Ocean Beach', 'Chula Vista'];
const COMPANIONS = ['Alex', 'Sam', 'Jordan', 'Mom', 'Priya', 'the team'];
const RECIPE_BASES = [
  ['Chicken Tikka', 'indian', ['1.5 lb chicken thighs', '1 cup yogurt', '2 tbsp garam masala', '1 onion, diced', '3 cloves garlic', '1 can (15 oz) tomato sauce', '1/2 cup heavy cream', '1 tbsp ginger', 'salt']],
  ['Weeknight Chili', 'american', ['1 lb ground beef', '1 onion, diced', '2 cans kidney beans', '1 can crushed tomatoes', '2 tbsp chili powder', '1 tsp cumin', '1 bell pepper', 'salt']],
  ['Carnitas Tacos', 'mexican', ['3 lb pork shoulder', '1 orange', '1 onion', '4 cloves garlic', '12 corn tortillas', '1 bunch cilantro', '2 limes', '1 tsp cumin']],
  ['Shrimp Pad Thai', 'thai', ['8 oz rice noodles', '1 lb shrimp', '2 eggs', '3 tbsp fish sauce', '2 tbsp tamarind paste', '1 cup bean sprouts', '1/4 cup peanuts', '2 limes', '3 green onions']],
  ['Miso Salmon', 'japanese', ['4 salmon fillets', '3 tbsp white miso', '1 tbsp soy sauce', '1 tbsp mirin', '1 tbsp honey', '2 cups white rice', '1 lb broccoli']],
  ['Spaghetti Bolognese', 'italian', ['1 lb spaghetti', '1 lb ground beef', '1 onion', '1 carrot', '1 celery stalk', '1 can crushed tomatoes', '1/2 cup red wine', '1/2 cup parmesan', '2 tbsp olive oil']],
  ['Bibimbap', 'korean', ['2 cups white rice', '8 oz ground beef', '1 zucchini', '1 carrot', '2 cups spinach', '4 eggs', '2 tbsp gochujang', '1 tbsp sesame oil']],
  ['Chickpea Curry', 'indian', ['2 cans chickpeas', '1 can coconut milk', '1 onion', '3 cloves garlic', '2 tbsp curry powder', '1 can diced tomatoes', '4 cups spinach', '1 tbsp ginger']],
  ['Sheet Pan Chicken Fajitas', 'mexican', ['1.5 lb chicken breast', '3 bell peppers', '1 onion', '2 tbsp fajita seasoning', '8 flour tortillas', '1 avocado', '1/2 cup sour cream', '2 tbsp olive oil']],
  ['Beef and Broccoli', 'chinese', ['1 lb flank steak', '1 lb broccoli', '3 tbsp soy sauce', '2 tbsp oyster sauce', '1 tbsp cornstarch', '3 cloves garlic', '2 cups white rice']],
  ['Pho Ga', 'vietnamese', ['3 lb chicken', '1 onion', '3 inch ginger', '2 star anise', '1 cinnamon stick', '1 lb rice noodles', '1 bunch basil', '2 limes', '3 tbsp fish sauce']],
  ['Greek Chicken Bowls', 'mediterranean', ['1.5 lb chicken thighs', '1 cucumber', '1 pint cherry tomatoes', '1/2 red onion', '1 cup feta', '1 cup tzatziki', '2 cups white rice', '2 tbsp olive oil', '1 lemon']],
  ['Black Bean Soup', 'mexican', ['3 cans black beans', '1 onion', '1 jalapeno', '4 cups chicken broth', '1 tsp cumin', '1 lime', '1/2 cup sour cream']],
  ['Margherita Pizza', 'italian', ['1 lb pizza dough', '1 can san marzano tomatoes', '8 oz fresh mozzarella', '1 bunch basil', '2 tbsp olive oil']],
  ['Kimchi Fried Rice', 'korean', ['3 cups cooked rice', '1 cup kimchi', '4 oz bacon', '2 eggs', '1 tbsp gochujang', '2 green onions', '1 tbsp sesame oil']],
  ['Lemon Herb Roast Chicken', 'american', ['1 whole chicken', '2 lemons', '1 bunch thyme', '6 cloves garlic', '2 lb potatoes', '3 tbsp butter']],
];
const VARIANTS = ['', 'Easy ', 'Spicy ', 'Instant Pot ', 'Grandma\'s ', 'Quick ', 'Slow Cooker ', 'Vegetarian ', 'Smoky ', 'Crispy '];
const STEP_TEMPLATES = ['Prep and chop the vegetables.', 'Season the protein and let it rest 15 minutes.', 'Heat oil in a large pan over medium-high heat.', 'Brown the protein in batches.', 'Add aromatics and cook until fragrant, about 1 minute.', 'Add the sauce ingredients and simmer 20 minutes.', 'Taste and adjust seasoning.', 'Serve over rice or with tortillas, topped with herbs.'];

function food() {
  const places = [];
  const dishes = [];
  const visits = [];
  const recipes = [];
  const cooks = [];
  const usedNames = new Set();
  const cuisineKeys = Object.keys(CUISINES);
  for (let i = 0; places.length < 150; i++) {
    const c = cuisineKeys[i % cuisineKeys.length];
    const name = pick(CUISINES[c].names).replace('{n}', pick(PN));
    if (usedNames.has(name)) continue;
    usedNames.add(name);
    const idx = places.length;
    const status = idx < 110 ? 'visited' : idx < 140 ? 'want_to_try' : idx < 146 ? 'closed' : 'avoid';
    const p = {
      id: id('pl_'), type: 'place', name, area: pick(AREAS), city: 'San Diego', cuisine: c === 'cafe' ? ['cafe', 'coffee'] : [c], price: ri(1, 4),
      tags: chance(0.5) ? sample(['date night', 'quick lunch', 'patio', 'late night', 'kid friendly', 'group dinner', 'takeout'], ri(1, 2)) : [],
      status, history: [],
    };
    if (chance(0.25)) p.notes = pick(['get there before 6, no reservations', 'cash only', 'great patio', 'parking is rough', 'ask for the off-menu salsa']);
    if (chance(0.2)) p.recommended_by = pick(['Sam', 'Eater list', 'TikTok', 'Alex', 'coworker']);
    if (status === 'want_to_try') p.wishlist_added = days[ri(0, days.length - 1)];
    places.push(p);
  }
  // Dishes: each visited/closed/avoid place gets 2-6 known dishes.
  const placeDishes = new Map();
  for (const p of places.filter((x) => x.status !== 'want_to_try')) {
    const c = p.cuisine[0] === 'cafe' ? 'cafe' : p.cuisine[0];
    const list = sample(CUISINES[c].dishes, ri(2, 5)).map((n) => ({ id: id('di_'), type: 'dish', name: n, place_id: p.id, place_name: p.name, source: 'place', cuisine: [], tags: [], history: [] }));
    placeDishes.set(p.id, list);
    dishes.push(...list);
  }
  // Visits: ~600, popular places visited more.
  const visitable = places.filter((x) => x.status !== 'want_to_try');
  const weights = visitable.map((_, i) => 1 / (1 + i * 0.08));
  const wsum = weights.reduce((a, b) => a + b, 0);
  const pickPlace = () => {
    let r = rnd() * wsum;
    for (let i = 0; i < visitable.length; i++) if ((r -= weights[i]) <= 0) return visitable[i];
    return visitable.at(-1);
  };
  const visitDays = [];
  for (let k = 0; k < 600; k++) visitDays.push(days[ri(0, days.length - 1)]);
  visitDays.sort();
  for (const d of visitDays) {
    const p = pickPlace();
    const pd = placeDishes.get(p.id);
    const had = sample(pd, ri(1, Math.min(3, pd.length)));
    const vid = id('vi_');
    const vd = had.map((dish) => {
      const rating = chance(0.25) ? ri(p.status === 'avoid' ? 2 : 5, p.status === 'avoid' ? 5 : 10) : undefined;
      const again = rating !== undefined && chance(0.5) ? rating >= 7 : undefined;
      const notes = chance(0.1) ? pick(['extra spicy', 'a bit salty', 'huge portion', 'perfect']) : undefined;
      dish.history.push(Object.fromEntries(Object.entries({ date: d, rating, again, visit_id: vid, via: 'visit', notes }).filter(([, v]) => v !== undefined)));
      return Object.fromEntries(Object.entries({ dish_id: dish.id, name: dish.name, rating, would_order_again: again, notes }).filter(([, v]) => v !== undefined));
    });
    const visitRating = chance(0.4) ? ri(p.status === 'avoid' ? 2 : 5, p.status === 'avoid' ? 5 : 10) : undefined;
    const dr = vd.map((x) => x.rating).filter((x) => x !== undefined);
    const dm = dr.length ? Math.round((dr.reduce((a, b) => a + b, 0) / dr.length) * 10) / 10 : undefined;
    const eff = visitRating ?? dm;
    p.history.push(Object.fromEntries(Object.entries({ date: d, rating: eff, explicit: eff === undefined ? undefined : visitRating !== undefined, visit_id: vid, via: 'visit' }).filter(([, v]) => v !== undefined)));
    const v = { id: vid, type: 'visit', date: d, place_id: p.id, place_name: p.name, place_area: p.area, dishes: vd, companions: chance(0.6) ? sample(COMPANIONS, ri(1, 2)) : [] };
    if (visitRating !== undefined) v.rating = visitRating;
    if (chance(0.25)) v.occasion = pick(['date night', 'birthday', 'work lunch', 'quick lunch', 'anniversary']);
    if (chance(0.5)) v.how = pick(['dine_in', 'dine_in', 'takeout', 'delivery']);
    if (chance(0.4)) v.spend = ri(15, 160);
    if (chance(0.15)) v.notes = pick(['long wait', 'service was slow', 'sat on the patio', 'new menu', 'busy friday night']);
    visits.push(v);
  }
  // Extra standalone dish ratings (via 'rate') to reach ~400 dish ratings beyond visits.
  for (let k = 0; k < 120; k++) {
    const dish = pick(dishes);
    dish.history.push({ date: days[ri(0, days.length - 1)], rating: ri(4, 10), via: 'rate' });
  }
  // Home dishes.
  for (const n of ['mom\'s lasagna', 'dad\'s pancakes', 'grandma\'s tamales', 'Alex\'s guacamole']) {
    dishes.push({ id: id('di_'), type: 'dish', name: n, source: 'home', place_name: 'home', cuisine: [], tags: [], history: [{ date: days[ri(0, days.length - 1)], rating: ri(8, 10), via: 'rate' }] });
  }
  // Recipes: 80.
  const rnames = new Set();
  for (let k = 0; recipes.length < 80; k++) {
    const [base, cuisine, ingredients] = RECIPE_BASES[k % RECIPE_BASES.length];
    const name = `${VARIANTS[Math.floor(k / RECIPE_BASES.length) % VARIANTS.length]}${base}`;
    if (rnames.has(name)) continue;
    rnames.add(name);
    const ings = [...ingredients];
    if (chance(0.5)) ings.push(pick(['1 tbsp olive oil', '1 tsp smoked paprika', '1 cup chicken broth', '2 tbsp butter', '1 jalapeno']));
    const r = { id: id('rc_'), type: 'recipe', name, cuisine: [cuisine], tags: chance(0.6) ? sample(['weeknight', 'meal prep', 'vegetarian', 'date night', 'freezer friendly', 'one pot', 'kid friendly'], ri(1, 3)) : [], ingredients: ings, steps: sample(STEP_TEMPLATES, ri(4, 6)), time_min: pick([20, 30, 40, 45, 60, 90, 180]), servings: pick([2, 4, 4, 6]), history: [] };
    if (chance(0.3)) r.source_url = `https://example.com/recipes/${name.toLowerCase().replace(/[^a-z]+/g, '-')}`;
    if (chance(0.2)) r.notes = pick(['double the garlic', 'kids love it', 'freezes well', 'use thighs not breasts']);
    recipes.push(r);
  }
  // 300 cooks over ~55 recipes; the rest are untried.
  const cooked = recipes.slice(0, 55);
  const cookDays = Array.from({ length: 300 }, () => days[ri(0, days.length - 1)]).sort();
  for (const d of cookDays) {
    const r = pick(cooked);
    const cid = id('ck_');
    const rating = chance(0.75) ? ri(5, 10) : undefined;
    const again = rating !== undefined && chance(0.4) ? rating >= 6 : undefined;
    const tweaks = chance(0.2) ? pick(['less cream', 'added spinach', 'doubled garlic', 'used chicken thighs', 'extra lime']) : undefined;
    r.history.push(Object.fromEntries(Object.entries({ date: d, rating, again, cook_id: cid, via: 'cook', notes: tweaks }).filter(([, v]) => v !== undefined)));
    if (tweaks) r.last_tweaks = tweaks;
    cooks.push(Object.fromEntries(Object.entries({ id: cid, type: 'cook', date: d, recipe_id: r.id, recipe_name: r.name, rating, would_make_again: again, tweaks, notes: chance(0.1) ? 'made for friends' : undefined, companions: chance(0.3) ? [pick(COMPANIONS)] : [] }).filter(([, v]) => v !== undefined)));
  }
  const all = [...places, ...dishes, ...recipes].map((r) => summarize(r));
  for (const r of all) for (const k of Object.keys(r)) if (r[k] === undefined) delete r[k];
  return { entities: all, visits, cooks, recipes: all.filter((r) => r.type === 'recipe'), counts: { places: places.length, dishes: dishes.length, dish_ratings: dishes.reduce((n, d) => n + d.history.filter((h) => h.rating !== undefined).length, 0), visits: visits.length, recipes: recipes.length, cooks: cooks.length } };
}

// ======================================================================= kitchen
const STORES = ['Albertsons', 'Vons', 'Sprouts', 'Trader Joe\'s'];
const MISC_GROCERIES = ['paper towels', 'dish soap', 'trash bags', 'sparkling water', 'peanut butter', 'strawberry jam', 'frozen peas', 'frozen dumplings', 'tortilla chips', 'salsa', 'hot sauce', 'maple syrup', 'pancake mix', 'cereal', 'almond milk', 'orange juice', 'string cheese', 'hummus', 'pita bread', 'bagels', 'cream cheese', 'deli turkey', 'swiss cheese', 'pickles', 'mustard', 'mayonnaise', 'ketchup', 'granola bars', 'trail mix', 'dark chocolate', 'ice cream', 'frozen pizza', 'coffee filters', 'tea bags', 'honeycrisp apples', 'grapes', 'pears', 'kiwi', 'celery', 'romaine lettuce', 'kale', 'sweet potatoes', 'ginger root', 'shallots', 'jalapenos', 'parsley', 'mint', 'parmesan', 'ricotta', 'yeast', 'brown sugar', 'vanilla extract', 'baking soda', 'canned tuna', 'sardines', 'quinoa', 'lentils', 'farro'];
const DEAL_ITEMS = ['Fresh Lean Ground Beef', 'Boneless Skinless Chicken Thighs', 'Boneless Chicken Breast', 'Atlantic Salmon Fillets', 'Pork Shoulder Roast', 'Flank Steak', 'Large Shrimp', 'Yellow Onions', 'Red Bell Peppers', 'Broccoli Crowns', 'Baby Spinach', 'Hass Avocados', 'Limes', 'Lemons', 'Russet Potatoes', 'Roma Tomatoes', 'Cucumbers', 'Zucchini', 'Carrots', 'Cilantro', 'Fresh Mozzarella', 'Feta Cheese', 'Greek Yogurt', 'Large Eggs', 'Heavy Cream', 'Sour Cream', 'Butter', 'Corn Tortillas', 'Flour Tortillas', 'Rice Noodles', 'Spaghetti', 'Kidney Beans', 'Black Beans', 'Chickpeas', 'Crushed Tomatoes', 'Coconut Milk', 'Chicken Broth', 'Kimchi', 'Strawberries', 'Blueberries', 'Bananas', 'Apples', 'Sourdough Bread', 'Coffee Beans', 'Oat Milk', 'Cheddar Cheese', 'Bacon', 'Tofu', 'Mushrooms', 'Green Onions'];
function kitchen(recipes) {
  const recs = [];
  // Pantry staples.
  const pantry = ['salt', 'black pepper', 'olive oil', 'garlic', 'soy sauce', 'cumin', 'chili powder', 'garam masala', 'curry powder', 'sesame oil', 'fish sauce', 'honey', 'butter', 'all-purpose flour', 'sugar', 'rice vinegar', 'smoked paprika', 'cornstarch', 'oregano', 'cinnamon stick', 'star anise', 'white rice', 'chicken broth', 'mirin', 'tamarind paste'];
  for (const n of pantry) recs.push({ id: id('pn_'), type: 'pantry', name: n, key: ingredientKey(n) });
  // Plan entries: ~500 from mid-2024 to a week ahead (dinners, some lunches).
  const planStart = addDays(END, -500);
  const planDays = [];
  for (let d = planStart; d <= addDays(END, 6); d = addDays(d, 1)) planDays.push(d);
  let planned = 0;
  for (const d of planDays) {
    if (planned >= 500) break;
    if (!chance(0.95)) continue;
    const r = pick(recipes);
    recs.push({ id: id('pl_'), type: 'plan', date: d, meal: 'dinner', name: chance(0.85) ? r.name : pick(['leftovers', 'eat out', 'pizza night']), ...(chance(0.85) ? { recipe_id: r.id } : {}), ...(chance(0.2) ? { servings: 4 } : {}) });
    planned++;
  }
  // fix: free-text entries must not carry recipe_id; re-normalise
  for (const p of recs) if (p.type === 'plan' && p.recipe_id && !recipes.find((r) => r.id === p.recipe_id && r.name === p.name)) delete p.recipe_id;
  // Groceries: 150 current items, ~40 checked.
  const grocerySrc = [...new Set(recipes.flatMap((r) => r.ingredients))];
  const gseen = new Set();
  let g = 0;
  for (const line of [...sample(grocerySrc, grocerySrc.length), ...MISC_GROCERIES, ...DEAL_ITEMS.map((x) => x.toLowerCase())]) {
    if (g >= 150) break;
    const parsed = parseIngredient(line);
    if (!parsed.key || gseen.has(parsed.key)) continue;
    gseen.add(parsed.key);
    const rec = { id: id('gr_'), type: 'grocery', name: parsed.name, key: parsed.key };
    if (parsed.quantity) rec.quantity = parsed.quantity;
    if (chance(0.5)) rec.for = sample(recipes, ri(1, 2)).map((r) => r.name);
    if (g < 40) rec.checked = true;
    if (chance(0.05)) rec.added_by = 'Alex';
    recs.push(rec);
    g++;
  }
  // Deals: 300 current across 4 stores.
  for (const [si, store] of STORES.entries()) {
    const from = addDays(END, -ri(0, 4));
    const until = addDays(from, 6);
    for (let k = 0; k < 75; k++) {
      const base = DEAL_ITEMS[(k + si * 11) % DEAL_ITEMS.length];
      const item = `${pick(['', 'Organic ', 'Signature Select ', 'Family Pack ', 'Fresh '])}${base}${k >= DEAL_ITEMS.length ? ` ${pick(['12 oz', '16 oz', '2 lb bag', 'per lb', '6 ct'])}` : ''}`.trim();
      const deal = pick([`$${ri(1, 9)}.${ri(10, 99)} lb`, `${ri(2, 4)} for $${ri(5, 10)}`, `$${ri(1, 6)}.99 ea`, 'Buy one get one free', `$${ri(2, 12)}.49 Member Price`]);
      recs.push({ id: id('dl_'), type: 'deal', date: from, valid_until: until, store, item, deal, ...parsePrice(deal), words: dealWords(item) });
    }
  }
  // Requests from share links.
  const reqTexts = ['can we do tacos Friday?', 'we are out of eggs', 'more vegetarian dinners please', 'could we have pho this week', 'add oat milk', 'pizza night Saturday?', 'no fish on Monday please', 'can you get strawberries'];
  for (let k = 0; k < 40; k++) {
    const status = k < 4 ? 'open' : pick(['done', 'done', 'dismissed']);
    const r = { id: id('rq_'), type: 'request', date: days[days.length - 1 - ri(0, 400)], text: pick(reqTexts), from: pick(['Alex', 'Sam']), link_id: pick(['sh_a', 'sh_b']), status };
    if (status !== 'open' && chance(0.5)) r.reply = pick(['done!', 'added to the list', 'next week', 'sure']);
    recs.push(r);
  }
  return recs;
}

// ======================================================================= sessions
const PROJECTS = ['claude-hub', 'forge-kit', 'portfolio-site', 'budget-app', 'dotfiles', 'pathfinder', 'recipe-scraper', 'home-automation', 'blog', 'ml-notebooks', 'chess-engine', 'photo-sorter', 'api-gateway', 'mobile-app', 'infra'];
const MACHINES = ['desktop', 'laptop', 'work-mac'];
const VERBS = ['fix', 'add', 'refactor', 'debug', 'write tests for', 'speed up', 'document', 'review', 'clean up', 'migrate'];
const THINGS = ['the pathing bug', 'login flow', 'grocery list sorting', 'the deploy script', 'dark mode', 'the search index', 'unit tests', 'the D1 migration', 'rate limiting', 'the chart widget', 'flaky CI', 'the settings page', 'OAuth callback', 'the importer', 'memory leak in the worker'];
function sessions() {
  const out = [];
  for (let k = 0; k < 1000; k++) {
    const d = days[ri(0, days.length - 1)];
    const project = pick(PROJECTS);
    const machine = pick(MACHINES);
    const wt = chance(0.2) ? `/.claude/worktrees/${pick(['feat', 'fix', 'exp'])}-${ri(1, 99)}` : '';
    const cwd = `C:/Users/owner/code/${project}${wt}`;
    const started = `${d}T${hm(ri(8, 22), ri(0, 59))}:00.000Z`;
    const prompts = ri(1, 60);
    const fp = `${pick(VERBS)} ${pick(THINGS)} in ${project}${chance(0.5) ? ', and make sure the tests still pass before you commit anything' : ''}`;
    const s = {
      id: `sess-${k.toString(36)}-${Math.floor(rnd() * 1e9).toString(36)}`, type: 'session', date: d, started, prompts, machine, cwd, project: projectFromCwd(cwd),
      branch: pick(['main', `feat/${pick(['search', 'charts', 'deals', 'auth'])}`, `fix/${pick(['ci', 'paths', 'tz'])}`]), title: `${pick(VERBS)} ${pick(THINGS)}`.replace(/^./, (c) => c.toUpperCase()),
      entrypoint: pick(['cli', 'claude-desktop']), last_active: started.replace(/T(\d\d)/, (m, h) => `T${String(Math.min(23, Number(h) + 1)).padStart(2, '0')}`),
      first_prompt: fp, last_prompt: `${pick(['ok now', 'great, next', 'hmm, that broke', 'looks good,'])} ${pick(VERBS)} ${pick(THINGS)}`, status: d >= addDays(END, -2) ? pick(['active', 'idle']) : 'ended',
    };
    if (wt) s.worktree = wt.split('/').pop();
    if (chance(0.05)) s.archived = true;
    if (chance(0.05)) s.tags = [pick(['important', 'follow-up', 'blocked'])];
    out.push(s);
  }
  return out;
}

// ======================================================================= food memory
// Portions vary the way people eat (a bigger bowl some days), a usual breakfast repeats, and
// some items carry sodium and sugar, so food memory has typical portions, ranges and a "usual
// breakfast" to work with (src/domains/food/memory.js). Edits the meals made above in place,
// without drawing random numbers, and keeps their totals right.
function foodVariety(meals) {
  const [oatmeal, banana] = ['oatmeal', 'banana'].map((n) => FOODS.breakfast.find((f) => f[0] === n));
  const item = ([name, quantity, cal, p, c, f, fib], k = 1) => ({
    name, quantity, calories: Math.round(cal * k), protein_g: r1(p * k), carbs_g: r1(c * k), fat_g: r1(f * k), ...(fib ? { fiber_g: r1(fib * k) } : {}), estimated: true,
  });
  meals.forEach((m, i) => {
    if (m.type !== 'meal') return;
    if (m.meal === 'breakfast' && m.date >= addDays(END, -90) && i % 3 === 0) m.items = [item(oatmeal), item(banana)];
    m.items = m.items.map((it, j) => {
      if ((i + j) % 6 === 0 && /^1 (cup|bowl)$/.test(it.quantity)) {
        const k = 1.5;
        const out = { ...it, quantity: it.quantity.replace('1 ', '1.5 ').replace(/(cup|bowl)$/, '$1s') };
        for (const n of ['calories', 'protein_g', 'carbs_g', 'fat_g', 'fiber_g']) if (out[n] !== undefined) out[n] = n === 'calories' ? Math.round(out[n] * k) : r1(out[n] * k);
        return out;
      }
      if (it.name === 'ramen' || it.name === 'phở') return { ...it, sodium_mg: 1800 + 10 * (i % 30) };
      if (it.name === 'ice cream') return { ...it, sugar_g: 28, sat_fat_g: 9 };
      return it;
    });
    m.totals = sumMacros(m.items);
    for (const n of ['sodium_mg', 'sugar_g', 'sat_fat_g']) {
      const v = m.items.reduce((s, it) => s + (it[n] || 0), 0);
      if (v) m.totals[n] = v;
    }
  });
}

// ======================================================================= people
// Names as people really type them, so the people backfills have to match them: the same
// person in another case or without an accent, several names in one with_whom, and "my mom".
// Edits records made above in place, without drawing random numbers (the rest stays as it was).
// Returns the share links (named for who they are for), as the kitchen's requests expect.
function people(med, fd) {
  med.watches.forEach((w, i) => {
    if (!w.with_whom) return;
    if (i % 9 === 0) w.with_whom = 'Alex and Sam';
    else if (i % 13 === 0) w.with_whom = w.with_whom.toLowerCase();
  });
  fd.visits.forEach((v, i) => {
    if (i % 10 === 0) v.companions = [...v.companions, i % 20 === 0 ? 'Zoë' : 'zoe'];
    if (i % 17 === 0) v.companions = v.companions.map((c) => (c === 'Mom' ? 'my mom' : c));
  });
  fd.cooks.forEach((c, i) => {
    if (i % 12 === 0) c.companions = [...(c.companions || []), 'ZOE'];
  });
  return [
    { id: 'sh_a', type: 'link', name: 'Alex', hash: 'seed-hash-a', can_edit: true, scope: 'kitchen' },
    { id: 'sh_b', type: 'link', name: 'Sam', hash: 'seed-hash-b', can_edit: false, scope: 'kitchen' },
  ];
}

// ======================================================================= lists, trips and goals
// Made after the backfills, from what is already there, without random numbers (so the rest of
// the seed stays the same): two past trips with part of what happened on them linked (the rest
// is what hub_lists suggests), a planned trip, an occasion, three lists and a few goals.
async function occasions(store) {
  const kinds = [['food', 'visit'], ['food', 'cook'], ['media', 'watch'], ['fitness', 'workout']];
  const during = (since, until) => store.timeline({ kinds, since, until, fields: [], limit: 200 });
  const put = [];
  const link = [];
  const on = (recs, to, every = 1) => recs.forEach((r, i) => { if (i % every === 0) link.push({ from: [r.domain, r.id], rel: 'part_of', to: ['lists', to] }); });
  put.push({ id: 'tr_tokyo', type: 'trip', name: 'Tokyo trip', aliases: ['Japan'], date: '2026-04-02', end_date: '2026-04-11', place: 'Tokyo' });
  on(await during('2026-04-02', '2026-04-11'), 'tr_tokyo', 2);
  put.push({ id: 'tr_portland-weekend', type: 'trip', name: 'Portland weekend', aliases: [], date: '2025-08-15', end_date: '2025-08-17', place: 'Portland' });
  on(await during('2025-08-15', '2025-08-17'), 'tr_portland-weekend');
  const [bday] = await store.list('food', { type: 'visit', since: '2026-06-01', order: { by: 'when', desc: false }, fields: [], limit: 1 });
  put.push({ id: 'oc_moms-60th', type: 'occasion', name: "Mom's 60th", aliases: [], date: bday.date, end_date: bday.date });
  link.push({ from: ['food', bday.id], rel: 'part_of', to: ['lists', 'oc_moms-60th'] });
  put.push({ id: 'tr_lisbon', type: 'trip', name: 'Lisbon trip', aliases: [], date: '2027-03-10', end_date: '2027-03-20', place: 'Lisbon' });
  const [book] = await store.list('books', { type: 'book', where: { status: 'to_read' }, order: { by: 'id', desc: false }, fields: [], limit: 1 });
  link.push({ from: ['books', book.id], rel: 'part_of', to: ['lists', 'tr_lisbon'] });

  const list = (id, name, recs, domain, { description, ranked = 0, notes = {} } = {}) => {
    put.push({ id, type: 'list', name, aliases: [], ...(description ? { description } : {}) });
    recs.forEach((r, i) => link.push({ from: [domain, r.id], rel: 'in_list', to: ['lists', id], position: i < ranked ? i + 1 : undefined, data: notes[i] ? { note: notes[i] } : undefined }));
  };
  const comfort = await store.list('media', { type: 'title', where: { kind: 'movie', status: 'finished', rating: { gte: 8 } }, order: { by: 'id', desc: false }, fields: ['name'], limit: 12 });
  const dateNight = await store.list('food', { type: 'place', where: { status: 'visited' }, order: { by: 'visit_count' }, fields: ['name'], limit: 8 });
  list('li_comfort-movies', 'Comfort movies', comfort, 'media', { ranked: 5, notes: { 0: 'the one for sick days' } });
  list('li_date-night', 'Date night', dateNight, 'food', { description: 'places for the two of us' });
  list('li_books-to-gift', 'Books to gift', await store.list('books', { type: 'book', where: { status: 'finished', rating: { gte: 8 } }, order: { by: 'id', desc: false }, fields: [], limit: 5 }), 'books', { notes: { 0: 'for Dad', 2: 'for Sam' } });
  await store.commit({ put: { lists: put }, link });
  const samples = { listMovie: comfort[3].name, listPlace: dateNight[2].name };

  // Goals. Workouts per week (4) and the target weight (178 lb) are already fitness settings.
  await store.putMany('goals', [
    { id: 'go_books_finished_year', type: 'goal', metric: 'books_finished', of: { domain: 'books', type: 'book' }, when: 'finished_date', period: 'year', target: 24, since: '2026-01-01' },
    { id: 'go_books_finished_year_pages', type: 'goal', metric: 'books_finished', of: { domain: 'books', type: 'book' }, when: 'finished_date', period: 'year', target: 8000, measure: 'pages', since: '2026-01-01' },
    { id: 'go_meals_cooked_week', type: 'goal', metric: 'meals_cooked', of: { domain: 'food', type: 'cook' }, period: 'week', target: 3, since: '2026-01-01' },
    { id: 'go_workouts_week_run', type: 'goal', metric: 'workouts', of: { domain: 'fitness', type: 'workout' }, period: 'week', target: 2, kind: 'run', since: '2026-01-01' },
    { id: 'go_workouts_month_minutes', type: 'goal', metric: 'workouts', of: { domain: 'fitness', type: 'workout' }, period: 'month', target: 900, measure: 'minutes', since: '2026-01-01' },
    { id: 'go_weight', type: 'goal', metric: 'weight', of: { domain: 'fitness', type: 'weight' }, unit: 'lb', milestones: [188, 184, 180], start: { value: 192, unit: 'lb', date: '2023-12-04' } },
  ]);
  return samples;
}

// ======================================================================= share links and changes
// The seed above is the past, written without logging. Then: two share links made in phase 6
// (Sam can see the watchlist; Alex can add to the comfort movies), 88 days of logged changes
// (about 6,000 log rows in 2,400 tool calls, as a busy owner makes in the 90 days the log
// keeps), and a few real tool calls today, by the owner and through two links, ending with a
// place deleted with its visits and dishes (the owner's last change, for "undo that").

/** Tokens of the seeded share links, so tests can open their pages. */
export const GUEST_TOKENS = { watchlist: 'seed-watchlist-token-0000000000000000', list: 'seed-list-token-000000000000000000000000' };

async function changeLog(ctx) {
  const store = ctx.store;
  const db = store.db.db;
  const grant = async (rec, token, who) => {
    const p = await resolvePeople(store, [who], { strict: false });
    await store.commit({ put: { [PEOPLE_DOMAIN]: p.put, [GRANTS]: [{ ...rec, type: 'grant', name: who, hash: await hashToken(token) }] }, link: linksTo([GRANTS, rec.id], 'shared_with', p.people) });
  };
  await grant({ id: 'sh_w', scope: 'watchlist', can_edit: false }, GUEST_TOKENS.watchlist, 'Sam');
  await grant({ id: 'sh_l', scope: 'list', target: 'li_comfort-movies', can_edit: true }, GUEST_TOKENS.list, 'Alex');
  store.log = true;

  // 88 days of changes to real records: mostly new ones (logs), some edits, a few through the
  // kitchen link. Written straight into the log: what matters here is its size.
  const recs = db.prepare("SELECT domain, id FROM records WHERE domain IN ('fitness', 'media', 'books', 'food', 'kitchen') ORDER BY rowid").all();
  const byDomain = {};
  for (const r of recs) (byDomain[r.domain] ||= []).push(r);
  const TOOL = { fitness: 'fitness_log_meal', media: 'media_log_watch', books: 'books_update', food: 'food_log_visit', kitchen: 'kitchen_groceries' };
  const ins = db.prepare(`INSERT INTO changes (tx, at, actor, tool, op, domain, id, before)
    SELECT ?, ?, ?, ?, 'put', r.domain, r.id, CASE WHEN ? THEN json_set(${rowJson('r')}, '$.data.notes', 'an earlier note') END FROM records r WHERE r.domain = ? AND r.id = ?`);
  const end = Date.parse(`${END}T00:00:00Z`);
  let n = 0;
  db.exec('BEGIN');
  for (let day = 88; day >= 1; day--) {
    const calls = ri(18, 36);
    for (let c = 0; c < calls; c++) {
      const at = new Date(end - day * 86400_000 + Math.floor((c + 0.5) * (86400_000 / calls))).toISOString();
      const actor = chance(0.03) ? 'grant:sh_a' : chance(0.12) ? 'web' : 'claude';
      const first = pick(actor === 'grant:sh_a' ? byDomain.kitchen : recs);
      const tx = `c_seed${String(n++).padStart(5, '0')}`;
      ins.run(tx, at, actor, TOOL[first.domain], chance(0.3) ? 1 : 0, first.domain, first.id);
      for (let k = ri(0, 3); k > 0; k--) {
        const r = pick(byDomain[first.domain]);
        ins.run(tx, at, actor, TOOL[first.domain], chance(0.5) ? 1 : 0, r.domain, r.id);
      }
    }
  }
  db.exec('COMMIT');

  // Today: real calls, logged as tools log them.
  const as = (actor, device = 'claude') => ({ ...ctx, store: new Store(store.db, { device, actor, now: ctx.now }) });
  const lastTx = () => db.prepare('SELECT tx FROM changes ORDER BY seq DESC LIMIT 1').get().tx;
  const call = (c, name, args) => runTool(TOOLS.get(name), args, c);
  const owner = as('claude');
  await call(owner, 'media_add_title', { title: 'The Quiet Orchard', kind: 'movie', year: 2025 });
  await call(owner, 'kitchen_groceries', { add: ['oat milk', '2 lb chicken thighs'] });
  await call(as('grant:sh_l', 'share'), 'media_add_title', { title: 'Lanterns at Dusk', kind: 'movie', list: ['li_comfort-movies'], recommended_by: 'Alex' });
  const guest = lastTx();
  await call(as('grant:sh_a', 'share'), 'kitchen_groceries', { check: ['oat milk'] });
  const place = (await store.list('food', { type: 'place', where: { status: 'visited' }, order: { by: 'visit_count' }, fields: ['name'], limit: 13 }))[12];
  await call(owner, 'food_remove', { id: place.id, cascade: true });
  return { changes: { guest, placeRemoved: lastTx(), placeName: place.name } };
}

// ======================================================================= pantry stock and prices
// Phase 8: amounts and use-by days in the pantry (some past, some this week), two items used up,
// the owner's price on a few grocery items and a weekly budget. Written last, with no random
// numbers, ids of their own and without logging, so nothing else in the history changes.
async function pantryStock(ctx) {
  const store = new Store(ctx.store.db, { log: false, now: ctx.now });
  const [pantry, groceries] = await Promise.all([store.list('kitchen', { type: 'pantry', all: true }), store.list('kitchen', { type: 'grocery', all: true })]);
  const strip = ({ device, created_at, updated_at, ...r }) => r;
  const out = [];
  const edit = (list, name, changes) => {
    const r = list.find((x) => x.name === name);
    if (r) out.push({ ...strip(r), ...changes });
  };
  edit(pantry, 'soy sauce', { out: true });
  edit(pantry, 'butter', { qty: 2, unit: 'stick', expires: addDays(END, 20) });
  edit(pantry, 'chicken broth', { qty: 1, unit: 'carton', expires: addDays(END, 5), opened: addDays(END, -2) });
  const STOCK = [
    ['baby spinach', 10, 'oz', 1], ['whole milk', 1, 'gallon', 3, -2], ['eggs', 12, undefined, 9], ['greek yogurt', 32, 'oz', 2, -3],
    ['chicken thighs', 2, 'lb', 1], ['cilantro', 1, 'bunch', -1], ['corn tortillas', 30, undefined, 12], ['heavy cream', 1, 'pint', 4, -2],
    ['feta', 6, 'oz', 6, -5], ['mushrooms', 8, 'oz', 2], ['lemons', 3, undefined, 10], ['tofu', 14, 'oz', 6], ['sour cream', 8, 'oz', 5, -4],
    ['broccoli', 1, 'lb', 3], ['ground beef', 1, 'lb', 0], ['kimchi', 16, 'oz', 30, -10],
  ];
  STOCK.forEach(([name, qty, unit, days, opened], i) => {
    const r = { id: `pn_stock${String(i).padStart(2, '0')}seed`, type: 'pantry', name, key: ingredientKey(name), qty, unit, expires: addDays(END, days), opened: opened === undefined ? undefined : addDays(END, opened) };
    out.push(Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)));
  });
  out.push({ id: 'pn_stock_outseed', type: 'pantry', name: 'oat milk', key: 'oat milk', out: true });
  for (const [name, price] of [['paper towels', 12.99], ['dish soap', 3.49], ['coffee filters', 4.29], ['trash bags', 8.99], ['maple syrup', 9.49], ['parmesan', 6.99]]) edit(groceries, name, { price });
  out.push({ id: 'kb_budget', type: 'budget', weekly: 175 });
  await store.putMany('kitchen', out);
}

// ======================================================================= phase 8 planning
// Written last, without random numbers and without logging (so the rest of the history, the
// changes log and its "undo last" stay as they were): the household's food preferences (a peanut
// allergy, a dislike) and a reusable menu saved from this week's plan.
async function planning(store) {
  const log = store.log;
  store.log = false;
  const plans = await store.list('kitchen', { type: 'plan', since: END, until: addDays(END, 6), limit: 50 });
  await store.putMany('food', [{ id: PREFS_ID, type: PREFS_TYPE, diet: [], allergies: ['peanuts'], dislikes: ['cilantro'] }]);
  await store.putMany('kitchen', [menuFromPlans('Our usual week', END, addDays(END, 6), plans)]);
  store.log = log;
}

// ======================================================================= main
export async function historyContext() {
  seedState = 1234567; // same data on every call
  idn = 0;
  const ctx = testContext();
  ctx.store.log = false; // the past, before the changes log (changeLog() turns it on)
  const fit = fitness();
  const med = media();
  const bks = books();
  const fd = food();
  const kit = kitchen(fd.recipes);
  const ses = sessions();
  const shares = people(med, fd);
  adaptations(med.titles, bks);
  ownedMedia(med.titles);
  foodVariety(fit);
  const readingLog = readingHistory(bks);
  fit.push(...fitnessDetails(fit));
  await ctx.store.putMany('shares', shares);
  await ctx.store.putMany('fitness', fit);
  await ctx.store.putMany('media', [...med.titles, ...med.watches]);
  await ctx.store.putMany('books', bks);
  await ctx.store.putMany('books', readingLog);
  await ctx.store.putMany('food', [...fd.entities, ...fd.visits, ...fd.cooks]);
  await ctx.store.putMany('kitchen', kit);
  await ctx.store.putMany('sessions', ses);
  await ctx.store.commit(works(med.titles, bks));

  // Before phase 1 fixes, rows had no folded words for accent-insensitive search: the fold
  // backfills below add them, as on an existing hub.
  ctx.store.db.db.exec("UPDATE records SET data = json_remove(data, '$._f') WHERE json_extract(data, '$._f') IS NOT NULL");
  // Places came after those fixes (no backfills), so they keep their folded words.
  const plc = placesHistory(START, END);
  await ctx.store.putMany('places', plc.records);

  // Realistic created_at/updated_at (putMany stamps everything with "now").
  const db = ctx.store.db.db;
  const rows = db.prepare('SELECT rowid, domain, type, date, data FROM records').all();
  const upd = db.prepare('UPDATE records SET created_at = ?, updated_at = ? WHERE rowid = ?');
  db.exec('BEGIN');
  for (const r of rows) {
    const x = JSON.parse(r.data);
    let created = r.date
      ? (r.date.length === 10 ? `${r.date}T${x.time ? `${x.time}:00` : '20:00:00'}.000Z` : r.date)
      : x.started || x.added_date || x.wishlist_added || x.first_visited || x.history?.[0]?.date || '2024-06-01';
    if (created.length === 10) created = `${created}T12:00:00.000Z`;
    const last = [x.last_visited, x.last_had, x.last_cooked, x.finished_date, x.last_active, x.started_date].filter(Boolean).sort().at(-1);
    let updated = last && last > created ? last : created;
    if (updated.length === 10) updated = `${updated}T21:00:00.000Z`;
    upd.run(created, updated, r.rowid);
  }
  db.exec('COMMIT');

  // Bring the old-shaped data up to date the way a real hub does: run every backfill to the end.
  for (let r = await runBackfills(ctx.store.db, { maxSteps: 50 }); r.pending || r.errors.length; r = await runBackfills(ctx.store.db, { maxSteps: 50 })) {
    if (r.errors.length) throw new Error(`backfill failed: ${JSON.stringify(r.errors)}`);
  }

  const listed = await occasions(ctx.store);
  Object.assign(listed, await linkPlaces(ctx.store, plc));
  const logged = await changeLog(ctx);
  await pantryStock(ctx);
  await planning(ctx.store);

  const count = (dom) => Object.fromEntries(db.prepare('SELECT type, COUNT(*) n FROM records WHERE domain = ? GROUP BY type').all(dom).map((r) => [r.type, r.n]));
  const volumes = {};
  for (const dom of ['fitness', 'media', 'books', 'food', 'kitchen', 'sessions', 'people', 'shares', 'lists', 'goals', 'places']) volumes[dom] = count(dom);
  volumes.links = Object.fromEntries(db.prepare('SELECT rel, COUNT(*) n FROM links GROUP BY rel').all().map((r) => [r.rel, r.n]));
  volumes.food_dish_ratings = fd.counts.dish_ratings;
  volumes.media_episodes = med.watches.filter((w) => w.kind === 'tv').reduce((n, w) => n + (w.episodes || 1), 0);
  volumes.total_rows = db.prepare('SELECT COUNT(*) n FROM records').get().n;
  volumes.changes = db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT tx) txs FROM changes').get();
  volumes.total_data_bytes = db.prepare('SELECT SUM(LENGTH(data)) n FROM records').get().n;
  const samples = {
    tvWatching: med.titles.find((t) => t.kind === 'tv' && t.status === 'watching'),
    movieFinished: med.titles.find((t) => t.kind === 'movie' && t.status === 'finished'),
    tvFinished: med.titles.find((t) => t.kind === 'tv' && t.status === 'finished'),
    watchlistTitle: med.titles.filter((t) => t.status === 'watchlist').at(-1),
    bookReading: bks.find((b) => b.status === 'reading'),
    bookToRead: bks.filter((b) => b.status === 'to_read').at(-1),
    place: fd.entities.filter((r) => r.type === 'place' && r.status === 'visited').sort((a, b) => (b.visit_count || 0) - (a.visit_count || 0))[0],
    recipe: fd.recipes[0],
    visit: fd.visits.at(-1),
    session: ses[0],
    adaptation: med.titles.find((t) => t.based_on),
    quote: readingLog.find((x) => x.type === 'quote'),
    bookQuoted: bks.find((b) => b.id === readingLog.find((x) => x.type === 'quote').parent),
    isbn: isbnFor(1),
  };
  Object.assign(samples, listed, logged);
  samples.placeDish = fd.entities.find((r) => r.type === 'dish' && r.place_id === samples.place.id);
  return { ctx, volumes, samples };
}

