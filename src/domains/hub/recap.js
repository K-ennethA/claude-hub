// A month or year in review: hub_timeline {recap: "2026" | "2026-11" | "last month" | ...}.
//
// Every domain that declares `recap` on its default export (contract in src/core/recap.js) gets
// the period and a read-only store whose reads are batched (src/core/batch.js); the hooks run in
// parallel and each answers with a headline and a few highlights. The hub adds what crosses
// domains: who the owner did the most with (links), the trips and occasions in the period, and
// how the goals went. Every number is a total in SQL, so the cost does not grow with history:
// all reads go out in two or three batches (queries), a few hundred rows at most for a year.
import { ToolError, localDate } from '../../core/tools.js';
import { batchedReads } from '../../core/batch.js';
import { PEOPLE, splitNames } from '../../core/people.js';
import { LISTS, DATED } from '../../core/lists.js';
import { loadGoals, goalLabel } from '../../core/goals.js';
import { num, listTop } from '../../core/recap.js';
import { clean, timelineEntries, entryKey } from './lines.js';
import { parseDay, addDays, daysBetween } from '../media/util.js';

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const Month = (m) => MONTHS[m - 1].replace(/^./, (c) => c.toUpperCase());
const pad = (n) => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const MAX_DAYS = 366;
const HIGHLIGHTS = 5; // per area, at most

/** The same day a year earlier (Feb 29 becomes Feb 28). */
const yearBefore = (d) => `${Number(d.slice(0, 4)) - 1}${d.slice(4) === '-02-29' ? '-02-28' : d.slice(4)}`;

export const RECAP_HELP = 'recap must be a year ("2026"), a month ("2026-11" or "november"), "this month", "last month", "this year", "last year", or "range" with since/until (at most a year).';

/**
 * The period a recap argument means, in the owner's time zone, and the period before it (same
 * number of days) for comparisons. See src/core/recap.js for its shape.
 */
export function recapPeriod(args, ctx) {
  const today = localDate(ctx);
  const [ty, tm] = today.split('-').map(Number);
  const r = String(args.recap).trim().toLowerCase().replace(/\s+/g, ' ');
  let unit;
  let since;
  let end;
  let y;
  let m;
  const year = (yy) => { unit = 'year'; y = yy; since = `${yy}-01-01`; end = `${yy}-12-31`; };
  const month = (yy, mm) => {
    if (!(mm >= 1 && mm <= 12)) throw new ToolError(RECAP_HELP);
    unit = 'month'; y = yy; m = mm; since = `${yy}-${pad(mm)}-01`; end = `${yy}-${pad(mm)}-${lastDay(yy, mm)}`;
  };
  const named = /^([a-z]{3,})\.?(?: (\d{4}))?$/.exec(r);
  const mi = named ? MONTHS.findIndex((x) => x.startsWith(named[1])) + 1 : 0;
  const custom = args.since !== undefined || args.until !== undefined || args.days !== undefined;
  if (custom && r !== 'range') throw new ToolError(`since, until and days go with recap: "range"; recap "${args.recap}" names its own dates.`);
  if (r === 'year' || r === 'this year') year(ty);
  else if (r === 'last year') year(ty - 1);
  else if (r === 'month' || r === 'this month') month(ty, tm);
  else if (r === 'last month') month(tm === 1 ? ty - 1 : ty, tm === 1 ? 12 : tm - 1);
  else if (/^\d{4}$/.test(r)) year(Number(r));
  else if (/^\d{4}-\d{2}$/.test(r)) month(Number(r.slice(0, 4)), Number(r.slice(5)));
  else if (mi) month(named[2] ? Number(named[2]) : mi > tm ? ty - 1 : ty, mi);
  else if (r === 'range') {
    unit = 'range';
    end = parseDay(args.until, ctx, 'until');
    since = args.since ? parseDay(args.since, ctx, 'since') : addDays(end, -((args.days ?? 30) - 1));
  } else throw new ToolError(RECAP_HELP);

  if (since > today) throw new ToolError(`${since} has not started yet: nothing to review.`);
  const until = end < today ? end : today;
  if (since > until) throw new ToolError(`since (${since}) is after until (${until}).`);
  const days = daysBetween(since, until) + 1;
  if (days > MAX_DAYS) throw new ToolError(`A recap covers at most a year (${MAX_DAYS} days); this range has ${days}.`);
  const partial = end > until;

  let prev;
  if (unit === 'year') prev = { since: yearBefore(since), until: yearBefore(until), label: String(y - 1) };
  else if (unit === 'month') {
    const [py, pm] = m === 1 ? [y - 1, 12] : [y, m - 1];
    const ps = `${py}-${pad(pm)}-01`;
    const pe = `${py}-${pad(pm)}-${lastDay(py, pm)}`;
    // A whole month is compared with the whole month before; one still going with its first days.
    const pu = partial ? addDays(ps, days - 1) : pe;
    prev = { since: ps, until: pu < pe ? pu : pe, label: py === y ? Month(pm) : `${Month(pm)} ${py}` };
  } else prev = { since: addDays(since, -days), until: addDays(since, -1), label: `the ${days} days before` };

  const label = unit === 'year' ? String(y) : unit === 'month' ? `${Month(m)} ${y}` : `${since} to ${until}`;
  return { since, until, days, unit, partial, today, label: partial ? `${label} so far` : label, prev };
}

// ---------------------------------------------------------------- across domains

/** Who the owner did the most with: counts of `with` links in SQL, then the top three by kind. */
async function peopleRecap(store, p, labels) {
  const range = { rel: 'with', since: p.since, until: p.until };
  const [counts, people] = await Promise.all([
    store.linkCounts(PEOPLE, { ...range, by: ['id'] }),
    store.list(PEOPLE, { type: 'person', fields: ['name'], all: true }),
  ]);
  const name = new Map(people.map((x) => [x.id, x.name]));
  const seen = counts.filter((c) => name.has(c.id)).sort((a, b) => b.count - a.count || name.get(a.id).localeCompare(name.get(b.id)));
  if (!seen.length) return undefined;
  const top = seen.slice(0, 3);
  const kinds = await store.linkCounts(PEOPLE, { ...range, ids: top.map((t) => t.id), by: ['id', 'domain', 'type'] });
  const lines = top.map((t) => {
    const mine = kinds.filter((k) => k.id === t.id).map((k) => [labels.get(entryKey(k.domain, k.type)) || `${k.type}s`, k.count]);
    return `${name.get(t.id)}: ${num(t.count)} (${listTop(mine.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])), 4)})`;
  });
  return [`Time with ${seen.length} ${seen.length === 1 ? 'person' : 'people'}; most with:`, ...lines];
}

/** Trips and occasions that overlap the period, with how many things are on each. */
async function tripsRecap(store, p) {
  const all = await store.list(LISTS, { type: DATED, fields: ['name', 'end_date', 'place'], all: true });
  const during = all
    .filter((t) => t.date && t.date <= p.until && (t.end_date || t.date) >= p.since)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 8);
  if (!during.length) return undefined;
  const counts = new Map((await store.linkCounts(LISTS, { ids: during.map((t) => t.id), rel: 'part_of' })).map((c) => [c.id, c.count]));
  return during.map((t) => {
    const end = t.end_date && t.end_date !== t.date ? ` to ${t.end_date}` : '';
    const n = counts.get(t.id) || 0;
    return `${t.name} (${t.type}, ${t.date}${end}${t.place ? `, ${t.place}` : ''}): ${n} ${n === 1 ? 'thing' : 'things'} on it`;
  });
}

const PER = { week: 7, month: 365.25 / 12, year: 365.25 };
const r1 = (n) => Math.round(n * 10) / 10;

/** How one goal went over the period: one group() (a level goal: the latest record). */
async function goalRecap(store, g, e, p) {
  if (e.level) {
    const latest = await store.latest(g.of.domain, { type: g.of.type, until: p.until, fields: [e.level.field, e.level.unit] });
    if (!latest || g.target === undefined) return undefined;
    const lb = 2.20462;
    const from = latest[e.level.unit];
    const v = r1(!from || !g.unit || from === g.unit ? latest[e.level.field] : from === 'kg' ? latest[e.level.field] * lb : latest[e.level.field] / lb);
    const losing = g.start ? g.start.value > g.target : v > g.target;
    const reached = (x) => (losing ? v <= x : v >= x);
    const ms = (g.milestones || []).filter(reached);
    return `${goalLabel(g)}: ${v} on ${String(latest.date).slice(0, 10)}${reached(g.target) ? ', reached' : `, ${r1(Math.abs(v - g.target))} to go`}${ms.length ? `; milestones reached: ${ms.join(', ')}` : ''}`;
  }
  const since = g.since && g.since > p.since ? g.since : p.since;
  if (since > p.until) return undefined; // set after this period
  const field = g.measure && g.measure !== 'count' ? e.measures?.[g.measure] : undefined;
  const where = { ...(g.kind ? { kind: g.kind } : {}), ...(e.when ? { [e.when]: { gte: since, lte: p.until } } : {}) };
  const [row] = await store.group(g.of.domain, { type: g.of.type, ...(e.when ? {} : { since, until: p.until }), where, sum: field ? [field] : [] });
  const done = row ? (field ? row.sum[field] || 0 : row.count) : 0;
  const periods = (daysBetween(since, p.until) + 1) / PER[g.period];
  const from = since > p.since ? ` since ${since}` : '';
  if (periods >= 2) {
    const avg = done / periods;
    return `${goalLabel(g)}: ${num(avg, field ? 0 : 1)} a ${g.period} on average${from} (${num(done)} in all)${avg >= g.target ? ', met' : ''}`;
  }
  const expected = g.target * Math.min(1, periods);
  return `${goalLabel(g)}: ${num(done)}${from}${done >= expected ? ', met' : `, ${num(expected, field ? 0 : 1)} expected for these days`}`;
}

async function goalsRecap(store, p, entries) {
  const goals = (await loadGoals(store, entries)).sort((a, b) => a.id.localeCompare(b.id));
  const rows = await Promise.all(goals.map((g) => {
    const e = entries.find((x) => x.domain === g.of?.domain && x.type === g.of?.type);
    return e ? goalRecap(store, g, e, p) : undefined;
  }));
  const out = rows.filter(Boolean);
  return out.length ? out : undefined;
}

// ---------------------------------------------------------------- the answer

/** hub_timeline {recap}: one compact review of a month, a year or a range, across every area. */
export async function recap(args, ctx) {
  if (args.with || args.trip) throw new ToolError('recap covers everything in the period: leave out with and trip (or call hub_timeline without recap for them).');
  const p = recapPeriod(args, ctx);
  const { DOMAINS } = await import('../../registry.js');
  const hooks = DOMAINS.filter((d) => d.recap);
  const only = splitNames(args.domains).map((d) => d.toLowerCase());
  const bad = only.filter((d) => !hooks.some((h) => h.name === d));
  if (bad.length) throw new ToolError(`Unknown domain ${bad.join(', ')}: use ${hooks.map((h) => h.name).join(', ')}.`);
  const chosen = only.length ? hooks.filter((h) => only.includes(h.name)) : hooks;

  const store = batchedReads(ctx.store);
  const rctx = { ...ctx, store };
  const entries = await timelineEntries();
  const labels = new Map(entries.map((e) => [entryKey(e.domain, e.type), e.label]));
  const all = !only.length;
  const [areas, people, trips, goals] = await Promise.all([
    Promise.all(chosen.map(async (d) => [d.name, await d.recap(rctx, p)])),
    all ? peopleRecap(store, p, labels) : undefined,
    all ? tripsRecap(store, p) : undefined,
    all ? goalsRecap(store, p, entries) : undefined,
  ]);
  const shown = areas.filter(([, a]) => a?.headline);
  if (!shown.length) return { recap: p.label, since: p.since, until: p.until, note: 'Nothing logged in this period.' };
  return clean({
    recap: p.label,
    since: p.since,
    until: p.until,
    compared_with: `${p.prev.label} = ${p.prev.since} to ${p.prev.until}${p.partial ? ' (the same days)' : ''}`,
    areas: Object.fromEntries(shown.map(([name, a]) => [name, clean({ headline: a.headline, highlights: a.highlights?.slice(0, HIGHLIGHTS) })])),
    people,
    trips,
    goals,
  });
}
