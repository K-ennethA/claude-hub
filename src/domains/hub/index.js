// Hub: tools across every domain. A timeline of a date range, and the people in the owner's life.
//
// Stores nothing of its own: people are records of the 'people' domain (src/core/people.js) and
// connections are rows of `links` (src/core/links.js). The timeline is built from what each
// domain declares as `timeline` on its default export:
//
//   { type, label, fields, line(rec, nameOf) }   one line per record (a visit, a watch);
//       `names: 'place_id'` looks up that id's live name in the same domain, as nameOf(id);
//       line() returns text, or [text, detail] to name the people in between ("Ate at X with Sam: tacos");
//       `group: 'title_id'` and lines(recs, nameOf) make one line of a day's records with the same value
//       (a show's episodes)
//   { type, label, daily: { sum: [...] }, line(group) }   one line per day, totals in SQL (meals)
//   { type, label, when: 'finished_date', fields, line(rec) }   a catalog record dated by a field
//
// `label` is the plural used in totals ("visits"). Everything is read by date window and limit:
// one query for the records of the page, one per daily or dated type, one for live names per
// domain and one for the people of the listed records.
import { defineTool, ToolError } from '../../core/tools.js';
import { PEOPLE, RELATIONS, findPerson, loadPeople, matchPerson, personKey, peopleBackfill, splitNames, isPersonName } from '../../core/people.js';
import { parseDay, addDays } from '../media/util.js';

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayOf = (r) => String(r.date || r.created_at || '').slice(0, 10);
const dayLabel = (d) => `${WEEKDAY[new Date(`${d}T12:00:00Z`).getUTCDay()]} ${d}`;

/** Every domain's timeline declarations, as { domain, ...entry }. */
async function timelineEntries() {
  // Imported when needed: the registry imports this module.
  const { DOMAINS } = await import('../../registry.js');
  return DOMAINS.flatMap((d) => (d.timeline || []).map((e) => ({ domain: d.name, ...e })));
}

const entryKey = (domain, type) => `${domain}:${type}`;

/** The JSON fields the line functions of these entries read. */
const fieldsOf = (items) => [...new Set(items.flatMap((e) => [...(e.fields || []), ...(e.names ? [e.names] : []), ...(e.group ? [e.group] : [])]))];

/**
 * Timeline lines for some records (from Store.timeline or Store.related, newest first), each with
 * `domain`. Looks up live names (one query per domain) and the people each was with (one query).
 * Returns [{ day, order, text }]; `order` puts a day's lines oldest first.
 */
async function linesFor(ctx, recs, entries, { skipPerson } = {}) {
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
    return { day, order, text: `${text}${who.length ? ` with ${who.join(', ')}` : ''}${detail ? `: ${detail}` : ''}` };
  });
}

/** Lines grouped by day: newest day first, and a day's lines in order (daily totals first). */
function byDay(lines) {
  const days = new Map();
  for (const l of [...lines].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.order - b.order))) {
    const k = dayLabel(l.day);
    days.set(k, [...(days.get(k) || []), l.text]);
  }
  return Object.fromEntries(days);
}

/**
 * Keep whole days from a page read newest first with limit + 1 rows. Returns the rows to show and,
 * when there are more, the day to continue from (`until` of the next page).
 */
export function wholeDays(rows, limit) {
  if (rows.length <= limit) return { rows };
  const cut = dayOf(rows[limit]);
  const whole = rows.slice(0, limit).filter((r) => dayOf(r) > cut);
  // One day with more than `limit` records: show the first `limit` of it.
  if (!whole.length) return { rows: rows.slice(0, limit), next: addDays(cut, -1), partial: cut };
  return { rows: whole, next: cut };
}

function dateRange(args, ctx) {
  const until = parseDay(args.until, ctx, 'until');
  const since = args.since ? parseDay(args.since, ctx, 'since') : addDays(until, -((args.days ?? 7) - 1));
  if (since > until) throw new ToolError(`since (${since}) is after until (${until}).`);
  return { since, until };
}

// ---------------------------------------------------------------- hub_timeline

const timeline = defineTool({
  name: 'hub_timeline',
  description:
    'Everything the owner did in a date range, across all domains, by day: meals out and cooked, shows and movies watched, ' +
    'workouts, weigh-ins, daily calories, books finished, Claude Code sessions. Use for "what did we do last weekend?", ' +
    '"what did I do with Sam this month?" (with), or a year in review (totals cover the whole range). Default: the last 7 days. ' +
    'Returns { since, until, totals (per kind, whole range), days: { "Sat 2026-11-29": [lines, in time order] }, more? }. ' +
    'Days are listed newest first up to `limit` entries; `more` says which `until` gives earlier days. Details: the domain tools.',
  input: {
    since: { type: 'string', description: 'First day (YYYY-MM-DD, "yesterday", "N days ago"). Default: 6 days before until.' },
    until: { type: 'string', description: 'Last day, inclusive. Default today.' },
    days: { type: 'integer', minimum: 1, maximum: 3660, description: 'Instead of since: the last N days up to until.' },
    with: { type: 'string', description: 'Only things done with this person (name or id).' },
    domains: { type: ['array', 'string'], items: { type: 'string' }, description: 'Only these: food, media, fitness, books, sessions.' },
    limit: { type: 'integer', minimum: 1, maximum: 80, description: 'Entries listed (default 40); daily totals lines are extra.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const { since, until } = dateRange(args, ctx);
    const limit = Math.min(args.limit ?? 40, 80);
    let entries = await timelineEntries();
    const domains = splitNames(args.domains).map((d) => d.toLowerCase());
    if (domains.length) {
      const known = [...new Set(entries.map((e) => e.domain))];
      const bad = domains.filter((d) => !known.includes(d));
      if (bad.length) throw new ToolError(`Unknown domain ${bad.join(', ')}: use ${known.join(', ')}.`);
      entries = entries.filter((e) => domains.includes(e.domain));
    }
    const items = entries.filter((e) => !e.daily && !e.when);
    const fields = fieldsOf(items);
    const label = new Map(entries.map((e) => [entryKey(e.domain, e.type), e.label]));
    const totals = {};
    const count = (domain, type, n) => {
      const k = label.get(entryKey(domain, type)) || `${type}s`;
      totals[k] = (totals[k] || 0) + n;
    };

    let person;
    let rows;
    if (args.with) {
      person = await findPerson(ctx.store, args.with);
      if (!person) throw new ToolError(`No one called "${args.with}". hub_people lists the people the hub knows.`);
      const kinds = new Set(items.map((e) => entryKey(e.domain, e.type)));
      const [found, counts] = await Promise.all([
        ctx.store.related(PEOPLE, person.id, { dir: 'in', rel: 'with', domains: [...new Set(items.map((e) => e.domain))], since, until, fields, limit: limit * 2 + 1 }),
        ctx.store.linkCounts(PEOPLE, { ids: [person.id], rel: 'with', since, until, by: ['domain', 'type'] }),
      ]);
      rows = found.filter((r) => kinds.has(entryKey(r.domain, r.type))).slice(0, limit + 1);
      for (const c of counts) if (kinds.has(entryKey(c.domain, c.type))) count(c.domain, c.type, c.count);
    } else {
      // The page of records, and totals over the whole range for them and the daily kinds.
      const kinds = items.map((e) => [e.domain, e.type]);
      const counted = entries.filter((e) => !e.when).map((e) => [e.domain, e.type]);
      const [found, counts] = await Promise.all([
        kinds.length ? ctx.store.timeline({ kinds, since, until, fields, limit: limit + 1 }) : [],
        counted.length ? ctx.store.timelineTotals({ kinds: counted, since, until }) : [],
      ]);
      rows = found;
      for (const c of counts) count(c.domain, c.type, c.count);
    }

    const page = wholeDays(rows, limit);
    const from = page.next ? (page.partial ?? dayOf(page.rows.at(-1))) : since;
    const lines = await linesFor(ctx, page.rows, entries, { skipPerson: person?.id });

    if (!person) {
      // Daily lines (meals) for the days shown; records dated by a field (books finished) for the
      // whole range, to count them, shown for the days shown.
      const extra = entries.filter((e) => e.daily || e.when);
      const results = await Promise.all(extra.map((e) => (e.daily
        ? ctx.store.group(e.domain, { type: e.type, since: from, until, by: 'day', ...e.daily })
        : ctx.store.list(e.domain, { type: e.type, where: { [e.when]: { gte: since, lte: until } }, fields: [e.when, ...(e.fields || [])], limit: 100 }))));
      extra.forEach((e, i) => {
        const res = results[i];
        if (e.daily) {
          for (const g of res) lines.push({ day: g.key, order: -Infinity, text: e.line(g) });
        } else {
          count(e.domain, e.type, res.length);
          for (const r of res) if (r[e.when] >= from) lines.push({ day: r[e.when], order: Infinity, text: e.line(r) });
        }
      });
    }

    return clean({
      since,
      until,
      with: person?.name,
      totals: Object.fromEntries(Object.entries(totals).filter(([, n]) => n)),
      days: byDay(lines),
      more: page.next
        ? `Showing ${page.partial ? `part of ${page.partial}` : `${from} to ${until}`}. For earlier days call again with until "${page.next}" and since "${since}".`
        : undefined,
      note: lines.length ? undefined : 'Nothing logged in this range.',
    });
  },
});

// ---------------------------------------------------------------- hub_people

const plural = (label, type) => label || `${type}s`;

/** A catalog record someone recommended, as a short line. */
function recLine(r) {
  const what = r.type === 'title' ? r.kind || 'title' : r.type;
  const bits = [r.status, r.rating !== undefined ? `rated ${r.rating}` : undefined].filter(Boolean).join(', ');
  return `${what}: ${r.name || r.title}${bits ? ` (${bits})` : ''}`;
}

const personView = (p) => clean({ id: p.id, name: p.name, relation: p.relation, aliases: p.aliases, notes: p.notes });

const people = defineTool({
  name: 'hub_people',
  description:
    'The people in the owner\'s life, as the hub knows them from who they ate, watched, cooked or trained with and who recommended ' +
    'things. Without name: everyone, most recently seen first, with how often (with = times together, recommended = suggestions). ' +
    'With name: that person, totals by kind, the latest things done together (dates and ratings: use for "what does Sam like?") and ' +
    'what they recommended. Also edits a person: rename, relation, notes, aliases, or merge_into another person when one was ' +
    'logged under two names (moves everything over). Logging tools add people by themselves (their `with` argument).',
  input: {
    name: { type: 'string', description: 'A person (name, alias or id). Omit to list everyone.' },
    rename: { type: 'string', description: 'New name; the old one is kept as an alias.' },
    relation: { type: 'string', enum: RELATIONS },
    notes: { type: 'string', description: 'Replaces notes ("" clears), e.g. "vegetarian, loves horror".' },
    aliases: { type: ['array', 'string'], items: { type: 'string' }, description: 'Other names to match, added to the list.' },
    merge_into: { type: 'string', description: 'Merge this person into that one (name or id): links, aliases and notes move over.' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'People listed, or things listed for one person. Default 20 / 10.' },
  },
  handler: async (args, ctx) => {
    const edits = ['rename', 'relation', 'notes', 'aliases', 'merge_into'].filter((k) => args[k] !== undefined);
    if (!args.name) {
      if (edits.length) throw new ToolError('Pass name: the person to change.');
      return listPeople(ctx, args.limit ?? 20);
    }
    if (edits.length) return editPerson(ctx, args);
    return showPerson(ctx, args.name, args.limit ?? 10);
  },
});

async function listPeople(ctx, limit) {
  const [all, counts] = await Promise.all([
    ctx.store.list(PEOPLE, { type: 'person', fields: ['name', 'relation'], all: true }),
    ctx.store.linkCounts(PEOPLE, { by: ['id', 'rel'] }),
  ]);
  const stats = new Map();
  for (const c of counts) {
    const s = stats.get(c.id) || { last: '' };
    const k = c.rel === 'with' ? 'with' : c.rel === 'recommended_by' ? 'recommended' : 'other';
    s[k] = (s[k] || 0) + c.count;
    if (c.rel === 'with' && c.last > s.last) s.last = c.last;
    stats.set(c.id, s);
  }
  const rows = all
    .map((p) => ({ p, s: stats.get(p.id) || { last: '' } }))
    .sort((a, b) => b.s.last.localeCompare(a.s.last) || (b.s.with || 0) - (a.s.with || 0) || a.p.name.localeCompare(b.p.name));
  return clean({
    count: all.length,
    people: rows.slice(0, limit).map(({ p, s }) => clean({ name: p.name, relation: p.relation, with: s.with, recommended: s.recommended, last: s.last.slice(0, 10) || undefined })),
    more: all.length > limit ? `showing ${limit} of ${all.length}; pass limit for more` : undefined,
    note: all.length ? undefined : 'No people yet: they are added when logging with `with` (who was there) or `recommended_by`.',
  });
}

async function requirePerson(ctx, name) {
  const p = await findPerson(ctx.store, name);
  if (!p) throw new ToolError(`No one called "${name}". Call hub_people without name to list everyone.`);
  return ctx.store.get(PEOPLE, p.id);
}

async function showPerson(ctx, name, limit) {
  const person = await requirePerson(ctx, name);
  const entries = await timelineEntries();
  const items = entries.filter((e) => !e.daily && !e.when);
  const label = new Map(entries.map((e) => [entryKey(e.domain, e.type), e.label]));
  const fields = fieldsOf(items);
  const [counts, together, recommended] = await Promise.all([
    ctx.store.linkCounts(PEOPLE, { ids: [person.id], by: ['rel', 'domain', 'type'] }),
    ctx.store.related(PEOPLE, person.id, { dir: 'in', rel: 'with', fields, limit }),
    ctx.store.related(PEOPLE, person.id, { dir: 'in', rel: 'recommended_by', fields: ['name', 'title', 'kind', 'status', 'rating'], limit }),
  ]);
  const sum = (rel) => {
    const out = {};
    for (const c of counts.filter((x) => x.rel === rel)) {
      const k = rel === 'with' ? plural(label.get(entryKey(c.domain, c.type)), c.type) : `${c.type}s`;
      out[k] = (out[k] || 0) + c.count;
    }
    return Object.keys(out).length ? out : undefined;
  };
  const lines = await linesFor(ctx, together, entries, { skipPerson: person.id });
  const withCount = counts.filter((c) => c.rel === 'with').reduce((n, c) => n + c.count, 0);
  return clean({
    person: personView(person),
    together: sum('with'),
    recommended_counts: sum('recommended_by'),
    shared: counts.some((c) => c.rel === 'shared_with') ? 'has a kitchen share link' : undefined,
    latest_together: lines.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.order - b.order)).map((l) => `${l.day} ${l.text}`),
    recommended: recommended.map(recLine),
    more: withCount > together.length ? `latest ${together.length} of ${withCount}; hub_timeline with: "${person.name}" and a date range lists more` : undefined,
  });
}

async function editPerson(ctx, args) {
  const person = await requirePerson(ctx, args.name);
  const all = await loadPeople(ctx.store);
  const others = all.filter((p) => p.id !== person.id);
  const next = { ...person, aliases: [...(person.aliases || [])] };
  const addAlias = (a) => {
    const k = personKey(a);
    if (k && k !== personKey(next.name) && !next.aliases.some((x) => personKey(x) === k)) next.aliases.push(String(a).trim());
  };
  const changed = [];
  if (args.merge_into !== undefined) {
    const target = matchPerson(others, args.merge_into).person;
    if (!target) throw new ToolError(`No other person called "${args.merge_into}" to merge into.`);
    const into = await ctx.store.get(PEOPLE, target.id);
    const merged = { ...into, aliases: [...(into.aliases || [])] };
    for (const a of [person.name, ...(person.aliases || [])]) {
      const k = personKey(a);
      if (k !== personKey(merged.name) && !merged.aliases.some((x) => personKey(x) === k)) merged.aliases.push(a);
    }
    if (person.notes && !(merged.notes || '').includes(person.notes)) merged.notes = merged.notes ? `${merged.notes}\n${person.notes}` : person.notes;
    if (!merged.relation && person.relation) merged.relation = person.relation;
    const { device, created_at, updated_at, ...rec } = merged;
    // Links move first, then the old person goes (with its links), all in one batch.
    const out = await ctx.store.commit({ move: [{ from: [PEOPLE, person.id], to: [PEOPLE, into.id] }], remove: { [PEOPLE]: [person.id] }, put: { [PEOPLE]: [rec] } });
    return { merged: person.name, into: personView(out.put[PEOPLE][0]) };
  }
  if (args.rename !== undefined) {
    const name = String(args.rename).trim();
    if (!name) throw new ToolError('rename cannot be empty.');
    const clash = others.find((p) => personKey(p.name) === personKey(name));
    if (clash) throw new ToolError(`${clash.name} already exists: use merge_into "${clash.name}" if they are the same person.`);
    const old = next.name;
    next.name = name;
    next.aliases = next.aliases.filter((a) => personKey(a) !== personKey(name));
    addAlias(old);
    changed.push('name');
  }
  if (args.relation !== undefined) {
    next.relation = args.relation;
    changed.push('relation');
  }
  if (args.notes !== undefined) {
    next.notes = String(args.notes).trim() || undefined;
    changed.push('notes');
  }
  if (args.aliases !== undefined) {
    for (const a of splitNames(args.aliases).filter(isPersonName)) {
      const owner = others.find((p) => personKey(p.name) === personKey(a) || (p.aliases || []).some((x) => personKey(x) === personKey(a)));
      if (owner) throw new ToolError(`"${a}" is already ${owner.name}: use merge_into if they are the same person.`);
      addAlias(a);
    }
    changed.push('aliases');
  }
  const { device, created_at, updated_at, ...rec } = next;
  const saved = await ctx.store.put(PEOPLE, clean(rec));
  return { person: personView(saved), changed };
}

// ---------------------------------------------------------------- backfills

/**
 * Share links (domain 'shares', type 'link') are named for who they are for: those names become
 * people, linked with `shared_with`.
 */
export const sharePeopleBackfill = peopleBackfill('hub-share-people', 'shares', 'link', [{ field: 'name', rel: 'shared_with' }]);

export default {
  name: 'hub',
  description: 'Across everything: a timeline of any date range, and the people they spend time with.',
  tools: [timeline, people],
  backfills: [sharePeopleBackfill],
};
