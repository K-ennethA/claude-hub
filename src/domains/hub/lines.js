// What the hub's tools share: every domain's declarations (timeline entries, listable types)
// and turning records of any domain into short lines for answers.
//
// Each domain declares on its default export how its records read as one line (`timeline`):
//
//   { type, label, fields, line(rec, nameOf) }   one line per record (a visit, a watch);
//       `names: 'place_id'` looks up that id's live name in the same domain, as nameOf(id);
//       line() returns text, or [text, detail] to name the people in between ("Ate at X with Sam: tacos");
//       `group: 'title_id'` and lines(recs, nameOf) make one line of a day's records with the same value
//       (a show's episodes)
//   { type, label, daily: { sum: [...] }, line(group) }   one line per day, totals in SQL (meals)
//   { type, label, when: 'finished_date', fields, line(rec) }   a catalog record dated by a field
//
// `label` is the plural used in totals ("visits"). `suggest: false` keeps a kind out of a trip's
// suggestions; `metric`, `measures`, `goal` and `level` are for goals (src/core/goals.js).
// `listable: ['title']` on a domain names the catalog types hub_lists finds by name.
import { ToolError } from '../../core/tools.js';
import { DATED, loadGroups, matchGroup, ambiguous } from '../../core/lists.js';

export const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const dayOf = (r) => String(r.date || r.created_at || '').slice(0, 10);
export const dayLabel = (d) => `${WEEKDAY[new Date(`${d}T12:00:00Z`).getUTCDay()]} ${d}`;

/** The registered domains. Imported when needed: the registry imports the hub. */
async function domains() {
  const { DOMAINS } = await import('../../registry.js');
  return DOMAINS;
}

/** Every domain's timeline declarations, as { domain, ...entry }. */
export async function timelineEntries() {
  return (await domains()).flatMap((d) => (d.timeline || []).map((e) => ({ domain: d.name, ...e })));
}

/** The catalog types hub_lists can find by name: [[domain, [types]]]. */
export async function listableKinds() {
  return (await domains()).filter((d) => d.listable?.length).map((d) => [d.name, d.listable]);
}

export const entryKey = (domain, type) => `${domain}:${type}`;

/** Timeline entries of one record each (not daily totals, not dated by a field). */
export const itemEntries = (entries) => entries.filter((e) => !e.daily && !e.when);

/** The JSON fields the line functions of these entries read. */
export const fieldsOf = (items) => [...new Set(items.flatMap((e) => [...(e.fields || []), ...(e.names ? [e.names] : []), ...(e.group ? [e.group] : [])]))];

/**
 * Timeline lines for some records (from Store.timeline or Store.related, newest first), each with
 * `domain`. Looks up live names (one query per domain) and the people each was with (one query).
 * Returns [{ day, order, text, refs }]; `order` puts a day's lines oldest first and `refs` are
 * the "domain:id" of the records in the line.
 */
export async function linesFor(ctx, recs, entries, { skipPerson } = {}) {
  if (!recs.length) return [];
  const byKey = new Map(entries.map((e) => [entryKey(e.domain, e.type), e]));
  const wanted = new Map();
  for (const r of recs) {
    const e = byKey.get(entryKey(r.domain, r.type));
    if (e?.names && r[e.names]) wanted.set(r.domain, [...(wanted.get(r.domain) || []), r[e.names]]);
  }
  const [names, people] = await Promise.all([
    Promise.all([...wanted].map(async ([d, ids]) => [d, new Map((await ctx.store.getMany(d, ids, { fields: ['name'] })).map((x) => [x.id, x.name]))])),
    ctx.store.relatedMany(recs.map((r) => [r.domain, r.id]), { rel: 'with', dir: 'out', fields: ['name'] }),
  ]);
  const nameMaps = new Map(names);
  const groups = new Map();
  recs.forEach((r, i) => {
    const e = byKey.get(entryKey(r.domain, r.type));
    const key = e?.group && e.lines && r[e.group] !== undefined ? `${r.domain}:${r.type}:${dayOf(r)}:${r[e.group]}` : `${r.domain}:${r.id}`;
    const g = groups.get(key) || { e, domain: r.domain, day: dayOf(r), recs: [] };
    g.recs.unshift(r); // oldest first
    g.order = -i; // where its oldest record is
    groups.set(key, g);
  });
  return [...groups.values()].map(({ e, domain, day, recs: rs, order }) => {
    const nameOf = (id) => nameMaps.get(domain)?.get(id);
    const out = !e ? `${rs[0].type}${rs[0].name ? `: ${rs[0].name}` : ''}` : rs.length > 1 ? e.lines(rs, nameOf) : e.line(rs[0], nameOf);
    const [text, detail] = Array.isArray(out) ? out : [out];
    const who = [...new Set(rs.flatMap((r) => people.get(`${domain}:${r.id}`) || []).filter((p) => p.id !== skipPerson).map((p) => p.name))];
    return { day, order, text: `${text}${who.length ? ` with ${who.join(', ')}` : ''}${detail ? `: ${detail}` : ''}`, refs: rs.map((r) => `${domain}:${r.id}`) };
  });
}

/** Lines newest day first, a day's lines in order (daily totals first). */
export const sortLines = (lines) => [...lines].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.order - b.order));

/** Lines grouped by day: { "Sat 2026-11-29": [texts] }, newest day first. */
export function byDay(lines) {
  const days = new Map();
  for (const l of sortLines(lines)) {
    const k = dayLabel(l.day);
    days.set(k, [...(days.get(k) || []), l.text]);
  }
  return Object.fromEntries(days);
}

/** A catalog record (a title, book, place, recipe) as a short line: "Dune (movie, 2021, finished, rated 9)". */
export function itemLine(r) {
  const what = r.type === 'title' ? ({ tv: 'show' }[r.kind] || r.kind || 'title') : r.category?.replace(/_/g, ' ') || r.type;
  const bits = [
    r.author && `by ${r.author}`,
    r.year,
    r.area,
    r.type === 'dish' && r.place_name && `at ${r.place_name}`,
    r.status && String(r.status).replace(/_/g, ' '),
    r.rating !== undefined && `rated ${r.rating}`,
  ].filter(Boolean);
  return `${r.name || r.title || r.place_name || r.id} (${[what, ...bits].join(', ')})`;
}

/** Fields itemLine reads. */
export const ITEM_FIELDS = ['name', 'title', 'kind', 'category', 'year', 'author', 'area', 'place_name', 'status', 'rating'];

/** The trip or occasion a name means, or a ToolError. One query. */
export async function requireTrip(ctx, name) {
  const m = matchGroup(await loadGroups(ctx.store, DATED), name);
  if (m.candidates) throw ambiguous(name, m.candidates);
  if (!m.group) throw new ToolError(`No trip or occasion called "${name}". hub_lists lists them.`);
  return m.group;
}

/** Trip kinds offered as suggestions: one record per line, and not opted out (weigh-ins). */
export const suggestKinds = (entries) => itemEntries(entries).filter((e) => e.suggest !== false).map((e) => [e.domain, e.type]);

/** A trip's dates as a range, or null when it has none. */
export const tripRange = (t) => (t.date ? { since: t.date, until: t.end_date && t.end_date > t.date ? t.end_date : t.date } : null);
