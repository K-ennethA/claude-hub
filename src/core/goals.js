// Goals: how much of something per week, month or year ("read 24 books this year", "cook 3
// times a week", "4 workouts a week", "150 workout minutes a week", "8,000 pages this year"),
// and a target body weight with milestones.
//
// A goal is a record of the 'goals' domain (a catalog of a handful):
//   goal { metric, of: { domain, type }, period: week|month|year, target, measure?, kind?, when?, since }
//   goal { metric: 'weight', of: { domain, type }, unit, milestones[], start? { value, unit, date } }
// `metric` names a kind of record on the timeline: each domain's `timeline` entries (see
// docs/DOMAINS.md) by their `metric`, else their label as a name ("books finished" ->
// books_finished, "meals cooked" -> meals_cooked, "workouts"), so anything on the timeline can
// have a goal. `of` is the record type counted (nested, since `domain` is a column name), `when`
// the field that dates it (a book's finished_date). `measure` sums a field instead of counting records, from the entry's
// `measures` ({ pages: 'pages' } on books, { minutes: 'duration_min' } on workouts); `kind`
// counts only records of that kind ("run" workouts, "movie" watches). The id is
// go_<metric>_<period>[_<kind>][_<measure>], so there is one goal per metric, period, kind and
// measure; the weight goal is go_weight.
//
// A timeline entry may say a domain setting already holds its goal: `goal: { id, type, field,
// period?, unit? }`. Fitness keeps workouts_per_week and target_weight on its goals record. That
// setting is the goal's target and setting the goal writes it, so there is one source of truth;
// the goal record keeps only what the setting has no room for (a weight goal's milestones).
// An entry with `level: { field, unit, current? }` is a level goal (weight): progress is where the
// level stands against the target, not a count: `current` when the entry has one (fitness: the
// trend weight from a bounded window of weigh-ins), else the latest record.
//
// Progress is counted in SQL: one group() per goal over the current period and a few before it
// (8 weeks, 6 months or 2 years), a few dozen rows at most; a level goal is one query (the trend
// weight: the 63 days of weigh-ins fitness reads, a few dozen rows).
import { ToolError, localDate } from './tools.js';

export const GOALS = 'goals';
export const PERIODS = ['week', 'month', 'year'];
const BACK = { week: 8, month: 6, year: 2 };

// ---------- dates (YYYY-MM-DD) ----------
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const monday = (d) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));

/** First day of the period containing `day`. */
export function periodStart(day, period) {
  if (period === 'week') return monday(day);
  return period === 'month' ? `${day.slice(0, 7)}-01` : `${day.slice(0, 4)}-01-01`;
}

/** First day of the period `n` periods before the one starting at `start`. */
function shift(start, period, n) {
  if (period === 'week') return addDays(start, -7 * n);
  const [y, m] = start.split('-').map(Number);
  if (period === 'year') return `${y - n}-01-01`;
  const months = y * 12 + (m - 1) - n;
  return `${Math.floor(months / 12)}-${String((months % 12) + 1).padStart(2, '0')}-01`;
}

/** The key store.group() gives a day for this period: the Monday, 'YYYY-MM' or 'YYYY'. */
const periodKey = (day, period) => (period === 'week' ? monday(day) : period === 'month' ? day.slice(0, 7) : day.slice(0, 4));

// ---------- metrics ----------
const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

/** A timeline entry's metric name: `books_finished`, `meals_cooked`, `workouts`, `weight`... */
export const metricName = (e) => e.metric || slug(e.label || `${e.type}s`);

/** The timeline entry (with `domain`) a metric name means, leniently ("cooking", "books", "workout"). */
export function findMetric(entries, name) {
  const want = slug(name);
  const stem = (w) => w.replace(/(ing|ed|es|s)$/, '');
  const words = (s) => s.split('_').map(stem).filter((w) => w.length > 2);
  const exact = entries.find((e) => metricName(e) === want) || entries.find((e) => stem(slug(e.type)) === stem(want));
  if (exact) return exact;
  // "cooking" is meals_cooked, "reading" is not anything: a word must pick one metric
  const loose = entries.filter((e) => words(metricName(e)).some((w) => words(want).includes(w) && !['meal'].includes(w)));
  if (loose.length === 1) return loose[0];
  throw new ToolError(`Unknown metric "${name}". Use one of: ${entries.map(metricName).join(', ')}.`);
}

export function goalId(metric, { period, kind, measure } = {}) {
  if (!period) return `go_${metric}`;
  return `go_${metric}_${period}${kind ? `_${slug(kind)}` : ''}${measure && measure !== 'count' ? `_${measure}` : ''}`;
}

// ---------- reading ----------

/**
 * Every goal (of one domain, if given) with the settings that hold targets merged in. One query,
 * plus one per domain setting record.
 */
export async function loadGoals(store, entries, { domain } = {}) {
  const mine = domain ? entries.filter((e) => e.domain === domain) : entries;
  const withSetting = mine.filter((e) => e.goal);
  const settingKeys = [...new Set(withSetting.map((e) => `${e.domain}\n${e.goal.id}`))];
  const [recs, settings] = await Promise.all([
    store.list(GOALS, { type: 'goal', where: domain ? { 'of.domain': domain } : undefined, all: true }),
    Promise.all(settingKeys.map((k) => store.get(...k.split('\n')))),
  ]);
  const settingOf = new Map(settingKeys.map((k, i) => [k, settings[i]]));
  const byId = new Map(recs.map((g) => [g.id, g]));
  for (const e of withSetting) {
    const s = settingOf.get(`${e.domain}\n${e.goal.id}`);
    const metric = metricName(e);
    const id = goalId(metric, { period: e.level ? undefined : e.goal.period });
    if (s?.[e.goal.field] === undefined || s[e.goal.field] === null) {
      byId.delete(id); // the setting was cleared: so is the goal
      continue;
    }
    byId.set(id, {
      ...(byId.get(id) || { id, type: 'goal', metric, of: { domain: e.domain, type: e.type }, ...(e.level ? {} : { period: e.goal.period }) }),
      target: s[e.goal.field],
      ...(e.goal.unit && s[e.goal.unit] ? { unit: s[e.goal.unit] } : {}),
      setting: true,
    });
  }
  return [...byId.values()];
}

const LB_PER_KG = 2.20462;
const convert = (v, from, to) => (!from || !to || from === to ? v : from === 'kg' ? v * LB_PER_KG : v / LB_PER_KG);
const r1 = (n) => Math.round(n * 10) / 10;

/** Describe a goal in a few words: "books finished: 24 a year", "workouts (run): 2 a week". */
export function goalLabel(g) {
  if (!g.period) return `${g.metric}: ${g.target}${g.unit ? ` ${g.unit}` : ''}`;
  const what = `${g.metric.replace(/_/g, ' ')}${g.kind ? ` (${g.kind})` : ''}`;
  return `${what}: ${g.target}${g.measure && g.measure !== 'count' ? ` ${g.measure}` : ''} a ${g.period}`;
}

/**
 * Where a level goal stands on `until`, in the goal's unit: { value, date, latest? }. An entry's
 * `level.current(store, { until, unit })` gives a smoothed value (fitness: the trend weight, with
 * the latest weigh-in as `latest`); without one, or when it has nothing, the latest record. One query.
 */
export async function levelNow(store, g, entry, until) {
  const now = entry.level.current ? await entry.level.current(store, { until, unit: g.unit }) : null;
  if (now) return now;
  const latest = await store.latest(g.of.domain, { type: g.of.type, until, fields: [entry.level.field, entry.level.unit] });
  return latest ? { value: r1(convert(latest[entry.level.field], latest[entry.level.unit], g.unit)), date: String(latest.date).slice(0, 10) } : null;
}

/** Progress of a level goal (weight): where it stands (levelNow) against the target and milestones. One query. */
async function levelProgress(store, g, entry, today) {
  const now = await levelNow(store, g, entry, today);
  const out = { goal: goalLabel(g) };
  if (!now) return { ...out, note: 'Nothing logged yet.' };
  const value = now.value;
  const toGo = r1(value - g.target);
  const at = (v, d) => `${v}${g.unit ? ` ${g.unit}` : ''} on ${d}`;
  if (now.latest) {
    out.trend = at(value, now.date);
    out.latest = at(now.latest.value, now.latest.date);
  } else out.latest = at(value, now.date);
  out.to_go = Math.abs(toGo);
  const start = g.start ? r1(convert(g.start.value, g.start.unit, g.unit)) : undefined;
  const losing = start !== undefined ? start > g.target : value > g.target;
  if (losing ? value <= g.target : value >= g.target) out.status = 'reached';
  if (start !== undefined && start !== g.target) {
    out.start = `${start}${g.unit ? ` ${g.unit}` : ''} on ${g.start.date}`;
    out.done = `${Math.max(0, Math.min(100, Math.round((100 * (start - value)) / (start - g.target))))}%`;
  }
  const ms = (g.milestones || []).map(Number).filter(Number.isFinite).sort((a, b) => (losing ? b - a : a - b));
  if (ms.length) {
    const reached = ms.filter((m) => (losing ? value <= m : value >= m));
    out.milestones = { reached: reached.length ? reached : undefined, next: ms.find((m) => !reached.includes(m)) };
  }
  return out;
}

/** Progress of one goal for the period containing `today`, and how the periods before it went. One query. */
export async function goalProgress(store, g, entry, today) {
  if (entry.level) return levelProgress(store, g, entry, today);
  const { period, target } = g;
  const field = g.measure && g.measure !== 'count' ? entry.measures?.[g.measure] : undefined;
  const start = periodStart(today, period);
  const from = shift(start, period, BACK[period] - 1);
  const where = g.kind ? { kind: g.kind } : {};
  const sum = field ? [field] : [];
  const counts = new Map();
  if (entry.when) {
    const rows = await store.group(g.of.domain, { type: g.of.type, where: { ...where, [entry.when]: { gte: from, lte: today } }, by: entry.when, sum });
    for (const r of rows) {
      const k = periodKey(String(r.key).slice(0, 10), period);
      counts.set(k, (counts.get(k) || 0) + (field ? r.sum[field] || 0 : r.count));
    }
  } else {
    const rows = await store.group(g.of.domain, { type: g.of.type, since: from, until: today, where, by: period, sum });
    for (const r of rows) counts.set(r.key, field ? r.sum[field] || 0 : r.count);
  }
  const done = Math.round(counts.get(periodKey(today, period)) || 0);
  const days = daysBetween(start, shift(start, period, -1));
  const elapsed = daysBetween(start, today) + 1;
  const expected = (target * elapsed) / days;
  const out = { goal: goalLabel(g), [`this_${period}`]: done };
  if (done >= target) out.pace = 'met';
  else {
    const diff = done - expected;
    const tol = field ? target * 0.02 : 1;
    out.expected_by_today = field ? Math.round(expected) : r1(expected);
    out.pace = diff >= tol ? `ahead by ${Math.round(diff)}` : diff <= -tol ? `behind by ${Math.round(-diff)}` : 'on pace';
    out.to_go = target - done;
    out.days_left = days - elapsed;
  }
  const before = Array.from({ length: BACK[period] - 1 }, (_, i) => periodKey(shift(start, period, i + 1), period));
  if (period === 'year') out.last_year = Math.round(counts.get(before[0]) || 0);
  else out.recent = `met ${before.filter((k) => (counts.get(k) || 0) >= target).length} of the last ${before.length} ${period}s`;
  return out;
}

const entryOf = (entries, g) => entries.find((e) => e.domain === g.of?.domain && e.type === g.of?.type);

/** Every goal's progress (of one domain, if given), in a stable order. A query per goal, plus loading them. */
export async function progressAll(store, entries, today, { domain } = {}) {
  const goals = (await loadGoals(store, entries, { domain })).sort((a, b) => a.id.localeCompare(b.id));
  const rows = await Promise.all(goals.map((g) => {
    const e = entryOf(entries, g);
    return e ? goalProgress(store, g, e, today) : { goal: goalLabel(g), note: 'Nothing of this kind is tracked any more.' };
  }));
  return rows;
}

/**
 * For a domain's own answers (books_list, food_history): its goals' progress, or undefined when
 * it has none. `entries` are the domain's timeline entries. One query, plus one per goal.
 */
export async function goalsFor(ctx, domain, entries) {
  const rows = await progressAll(ctx.store, entries.map((e) => ({ domain, ...e })), localDate(ctx), { domain });
  return rows.length ? rows : undefined;
}

// ---------- writing ----------

/** A weight "178 lb", "80 kg" or 178. */
function parseLevel(v, unit) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([a-z]*)/i.exec(String(v ?? ''));
  if (!m) throw new ToolError(`target must be a number, e.g. 178 or "80 kg"; got "${v}"`);
  const u = (m[2] || unit || '').toLowerCase().replace(/^(lbs?|pounds?)$/, 'lb').replace(/^(kgs?|kilos?|kilograms?)$/, 'kg') || undefined;
  return { value: Number(m[1]), unit: u };
}

/**
 * Set, change or remove a goal. `args`: { metric, target, period, measure, kind, milestones,
 * unit, remove }. Returns { goal record or undefined, removed?, previous? }. A few queries.
 */
export async function setGoal(store, entries, args, today) {
  const e = findMetric(entries, args.metric);
  const metric = metricName(e);
  if (e.level) return setLevelGoal(store, e, metric, args);
  const period = args.period || 'week';
  if (!PERIODS.includes(period)) throw new ToolError(`period must be ${PERIODS.join(', ')}`);
  const measure = args.measure && args.measure !== 'count' ? args.measure : undefined;
  if (measure && !e.measures?.[measure]) {
    throw new ToolError(`${metric} can be counted${Object.keys(e.measures || {}).length ? ` or measured in ${Object.keys(e.measures).join(', ')}` : ' only'}.`);
  }
  const kind = args.kind ? String(args.kind).trim().toLowerCase() : undefined;
  const id = goalId(metric, { period, kind, measure });
  const setting = e.goal && e.goal.period === period && !kind && !measure ? e.goal : undefined;
  if (!args.remove && !(Number(args.target) > 0)) throw new ToolError('target must be a number above 0 (or pass remove: true).');
  if (setting) {
    const cur = await store.get(e.domain, setting.id);
    const { device, created_at, updated_at, ...base } = cur || { id: setting.id, type: setting.type };
    const previous = cur?.[setting.field];
    if (args.remove) delete base[setting.field];
    else base[setting.field] = Number(args.target);
    await store.put(e.domain, base);
    return args.remove ? { removed: previous !== undefined } : { goal: { id, type: 'goal', metric, of: { domain: e.domain, type: e.type }, period, target: Number(args.target), setting: true }, previous };
  }
  if (args.remove) return { removed: await store.remove(GOALS, id) };
  const prev = await store.get(GOALS, id);
  const rec = { id, type: 'goal', metric, of: { domain: e.domain, type: e.type }, period, target: Number(args.target), measure, kind, when: e.when, since: prev?.since || today };
  for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
  return { goal: await store.put(GOALS, rec), previous: prev?.target };
}

async function setLevelGoal(store, e, metric, args) {
  const id = goalId(metric);
  const setting = e.goal;
  const [cur, rec, latest] = await Promise.all([store.get(e.domain, setting.id), store.get(GOALS, id), store.latest(e.domain, { type: e.type })]);
  const { device, created_at, updated_at, ...base } = cur || { id: setting.id, type: setting.type };
  if (args.remove) {
    delete base[setting.field];
    await store.commit({ put: { [e.domain]: [base] }, remove: { [GOALS]: [id] } });
    return { removed: cur?.[setting.field] !== undefined || !!rec };
  }
  // The owner's unit; else the one weigh-ins use; else the one the target was given in.
  const unit = base[setting.unit] || latest?.[e.level.unit] || parseLevel(args.target ?? 0, args.unit).unit;
  let target = base[setting.field];
  // Milestones without a unit are in the target's unit ("80 kg", milestones [85, 82]).
  let given = args.unit;
  if (args.target !== undefined) {
    const t = parseLevel(args.target, args.unit);
    given = t.unit || given;
    target = r1(convert(t.value, t.unit || unit, unit));
  }
  if (!(target > 0)) throw new ToolError('Pass target: the goal weight, e.g. 178 or "80 kg".');
  base[setting.field] = target;
  if (unit && setting.unit) base[setting.unit] = unit;
  const milestones = args.milestones !== undefined
    ? (Array.isArray(args.milestones) ? args.milestones : String(args.milestones).split(/[,;]/)).map((m) => {
        const p = parseLevel(m, given);
        return r1(convert(p.value, p.unit || unit, unit));
      }).filter((m) => m > 0)
    : rec?.milestones || [];
  // Where the goal starts from: the latest weigh-in when it is first set (kept on later changes).
  const start = rec?.start || (latest ? { value: latest[e.level.field], unit: latest[e.level.unit], date: String(latest.date).slice(0, 10) } : undefined);
  const goal = { id, type: 'goal', metric, of: { domain: e.domain, type: e.type }, unit, milestones, start };
  for (const k of Object.keys(goal)) if (goal[k] === undefined) delete goal[k];
  await store.commit({ put: { [e.domain]: [base], [GOALS]: [goal] } });
  return { goal: { ...goal, target, setting: true }, previous: cur?.[setting.field] };
}
