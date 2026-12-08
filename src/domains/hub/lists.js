// hub_lists: the owner's lists, trips and occasions (src/core/lists.js), in one tool.
//
// One tool rather than one per kind: a list and a trip are the same shape (a named record that
// other records point at), and every tool costs context in every conversation. Logging tools
// already put things on trips and lists by name (`trip`, `list`), so this tool is for seeing
// one, starting or editing one, and putting existing things on it or taking them off.
//
// Reads: the lists catalog (one query), then for a list its items in order and a count; for a
// trip what is on it (one related() query), totals (linkCounts), and the records in its dates
// that are not on it yet (timeline() with `unlinked`), plus live names and people for the lines.
//
// Sharing (src/core/grants.js) is here too, rather than in a tool of its own: `share` makes a
// private link to a list or trip, or to the watchlist, reading list or kitchen by those names;
// `unshare` revokes. What was changed through a link is in hub_changes.
import { defineTool, ToolError } from '../../core/tools.js';
import { createGrant, listGrants, revokeGrants, grantsFor, grantLine, grantPowers, SCOPES } from '../../core/grants.js';
import { LISTS, KINDS, DATED, loadGroups, matchGroup, ambiguous, newGroup, datedKind, groupKey, relFor } from '../../core/lists.js';
import { fold } from '../../core/search.js';
import { parseDay, addDays, daysBetween } from '../media/util.js';
import {
  clean, timelineEntries, listableKinds, entryKey, itemEntries, fieldsOf, linesFor, byDay, sortLines, dayLabel,
  itemLine, ITEM_FIELDS, suggestKinds, tripRange,
} from './lines.js';

const MAX_ITEMS = 10; // items added or removed per call
const MAX_LIST = 500; // items read to edit or reorder a list
const SUGGEST_SHOWN = 10;
const SUGGEST_LINKED = 200; // add_suggested links at most this many per call

const ITEMS = {
  type: ['array', 'string'],
  items: { type: ['string', 'object'], properties: { item: { type: 'string' }, note: { type: 'string' } } },
};

/** Comparable form of an item's name: case, accents, punctuation and a leading "the/a/an" ignored. */
const itemKey = (s) => fold(String(s ?? '')).replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^(the|a|an) /, '');
const ref = (r) => `${r.domain}:${r.id}`;

function guessKind(name, dated) {
  if (dated) return datedKind(name);
  if (datedKind(name) === 'occasion') return 'occasion';
  return /\b(trip|vacation|getaway|honeymoon|holiday in|weekend in)\b/i.test(name) ? 'trip' : 'list';
}

function groupView(g, count) {
  return clean({
    id: g.id, name: g.name, kind: g.type, date: g.date, end_date: g.end_date !== g.date ? g.end_date : undefined, place: g.place,
    description: g.description, notes: g.notes, dates: g.auto_dates ? 'from what is logged on it' : undefined, aliases: g.aliases,
    remind: g.remind?.length ? remindText(g.remind) : undefined, count,
  });
}

// ---------------------------------------------------------------- reminders
//
// A trip or occasion with `remind` (days before its date: [14, 1]; 0 = on the day) is a reminder;
// "renew my passport on March 1" is an occasion with remind [0]. `due: true` returns the reminders
// whose day has come and marks them sent (`reminded`, the days-before already sent), so a daily
// check that misses a day still sends each one once, and never twice. Changing the date sends
// them again. One query to read (the catalog), one write when something is due.

const MAX_REMIND = 5;

function parseRemind(v) {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(/[,\s]+/).filter(Boolean);
  const days = raw.map(Number);
  if (days.some((d) => !Number.isInteger(d) || d < 0 || d > 365)) throw new ToolError('remind is days before the date, 0 to 365 (0 = on the day), e.g. [14, 1].');
  const out = [...new Set(days)].sort((a, b) => b - a);
  if (out.length > MAX_REMIND) throw new ToolError(`At most ${MAX_REMIND} reminders for one date.`);
  return out;
}

export const remindText = (days) => days.map((d) => (d === 0 ? 'on the day' : d % 7 === 0 ? `${d / 7} week${d === 7 ? '' : 's'} before` : `${d} day${d === 1 ? '' : 's'} before`)).join(', ');

function whenText(days) {
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  return `in ${days} days`;
}

/** Reminders due today (or missed since), marked sent in one write. */
async function due(ctx) {
  const today = parseDay(undefined, ctx);
  const groups = await loadGroups(ctx.store, DATED);
  const out = [];
  const put = [];
  let next;
  for (const g of groups) {
    if (!g.remind?.length || !g.date || g.date < today) continue;
    const left = daysBetween(today, g.date);
    const sent = new Set(g.reminded || []);
    const now = g.remind.filter((d) => d >= left && !sent.has(d));
    if (now.length) {
      out.push(`${g.name} ${whenText(left)} (${dayLabel(g.date)}${g.place ? `, ${g.place}` : ''})${g.description ? `: ${g.description}` : ''}`);
      const { device, created_at, updated_at, ...rec } = g;
      put.push({ ...rec, reminded: [...sent, ...now].sort((a, b) => b - a) });
    }
    for (const d of g.remind) {
      const day = addDays(g.date, -d);
      if (day > today && (!next || day < next.day)) next = { day, name: g.name };
    }
  }
  if (put.length) await ctx.store.commit({ put: { [LISTS]: put } });
  return clean({
    today,
    due: out,
    next: next ? `${dayLabel(next.day)}: ${next.name}` : undefined,
    note: out.length ? 'Tell the owner these; they are marked sent.' : 'Nothing due today.',
  });
}

function overviewLine(g, n) {
  const dates = g.date ? `${g.date}${g.end_date && g.end_date !== g.date ? ` to ${g.end_date}` : ''}` : '';
  const bits = [dates, g.place, g.description, g.remind?.length ? `remind ${remindText(g.remind)}` : ''].filter(Boolean).join(', ');
  const what = g.type === 'list' ? 'item' : 'thing';
  return `${g.name}${bits ? ` (${bits})` : ''}: ${n || 0} ${what}${n === 1 ? '' : 's'}`;
}

/** Item strings: "Dune", "book: Dune", "food:vi_ab12", or { item, note }. */
function parseItems(v) {
  const list = v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v];
  return list.map((x) => {
    const o = typeof x === 'object' && x !== null ? x : { item: x };
    const s = String(o.item ?? o.name ?? '').trim();
    if (!s) throw new ToolError('Each item needs a name (or "domain:id").');
    const m = /^([a-z_]+):\s*(.+)$/i.exec(s);
    return { raw: s, note: o.note, prefix: m?.[1].toLowerCase(), rest: m?.[2].trim() };
  });
}

/**
 * The records some item strings mean, from the listable catalogs of every domain (titles, books,
 * places, recipes, dishes) or "domain:id". One query per domain for ids, one per name and domain.
 */
async function resolveItems(ctx, parsed) {
  const kinds = await listableKinds();
  const types = new Map(kinds.flatMap(([d, ts]) => ts.map((t) => [t, d])));
  const byRef = new Map();
  for (const p of parsed) {
    if (p.prefix && !types.has(p.prefix) && /^[a-z][a-z0-9_]*$/.test(p.prefix) && !/\s/.test(p.rest)) {
      byRef.set(p.prefix, [...(byRef.get(p.prefix) || []), p.rest]);
    }
  }
  const refs = new Map();
  await Promise.all([...byRef].map(async ([d, ids]) => {
    for (const r of await ctx.store.getMany(d, ids, { fields: ITEM_FIELDS })) refs.set(`${d}:${r.id}`, { ...r, domain: d });
  }));
  return Promise.all(parsed.map(async (p) => {
    if (refs.has(`${p.prefix}:${p.rest}`)) return { ...p, rec: refs.get(`${p.prefix}:${p.rest}`) };
    if (byRef.get(p.prefix)?.includes(p.rest)) throw new ToolError(`Nothing has the id ${p.raw}.`);
    const only = p.prefix && types.has(p.prefix) ? p.prefix : undefined;
    const name = only ? p.rest : p.raw;
    const search = kinds.map(([d, ts]) => [d, only ? ts.filter((t) => t === only) : ts]).filter(([, ts]) => ts.length);
    // Records with every word of the name: few rows however common the words ("the").
    const found = (await Promise.all(search.map(([d, ts]) => ctx.store.find(d, { type: ts, text: name, every: true, fields: ITEM_FIELDS, limit: 50 }).then((rs) => rs.map((r) => ({ ...r, domain: d })))))).flat();
    const q = itemKey(name);
    const key = (r) => itemKey(r.name || r.title);
    let hits = found.filter((r) => key(r) === q);
    if (!hits.length) hits = found.filter((r) => q.length >= 3 && ` ${key(r)} `.includes(` ${q} `));
    if (hits.length > 1 && hits.some((r) => r.type !== 'dish')) hits = hits.filter((r) => r.type !== 'dish'); // a dish is rarely what is meant
    if (hits.length === 1) return { ...p, rec: hits[0] };
    if (hits.length > 1) {
      throw new ToolError(`"${name}" could be: ${hits.slice(0, 5).map((r) => `${itemLine(r)} = "${ref(r)}"`).join('; ')}. Pass the one meant as "domain:id".`);
    }
    const what = [...new Set(kinds.flatMap(([, ts]) => ts))].join(', ');
    throw new ToolError(`Nothing called "${name}" among ${what}. Add it first (media_add_title, books_add, food_add_place, food_save_recipe, places_add), or pass "domain:id" from another tool's answer.`);
  }));
}

/** Which of a group's current items an item string means: by "domain:id", else by name. */
function findCurrent(cur, p) {
  const byRef = cur.find((r) => ref(r) === p.raw || (p.prefix && ref(r) === `${p.prefix}:${p.rest}`) || r.id === p.raw);
  if (byRef) return byRef;
  const q = itemKey(p.prefix && p.rest ? p.rest : p.raw);
  const named = cur.filter((r) => itemKey(r.name || r.title || r.place_name) === q);
  const hits = named.length ? named : cur.filter((r) => q.length >= 3 && itemKey(r.name || r.title || r.place_name).includes(q));
  if (hits.length > 1) throw new ToolError(`"${p.raw}" could be: ${hits.slice(0, 5).map((r) => `${itemLine(r)} = "${ref(r)}"`).join('; ')}.`);
  return hits[0];
}

// ---------------------------------------------------------------- reading

async function overview(ctx, kind, limit) {
  const [groups, counts, grants] = await Promise.all([loadGroups(ctx.store), ctx.store.linkCounts(LISTS, { by: ['id'] }), listGrants(ctx.store)]);
  const all = kind ? groups.filter((g) => g.type === kind) : groups;
  const names = new Map(groups.map((g) => [g.id, g.name]));
  const n = new Map(counts.map((c) => [c.id, c.count]));
  const out = {};
  const more = [];
  for (const k of KINDS) {
    const of = all.filter((g) => g.type === k)
      .sort((a, b) => (k === 'list' ? String(b.updated_at).localeCompare(String(a.updated_at)) : String(b.date || '9999').localeCompare(String(a.date || '9999'))));
    if (!of.length) continue;
    out[`${k}s`] = of.slice(0, limit).map((g) => overviewLine(g, n.get(g.id)));
    if (of.length > limit) more.push(`${k}s: showing ${limit} of ${of.length}`);
  }
  return clean({
    ...out,
    shared: grants.map((g) => grantLine(g, names.get(g.target))),
    more: more.length ? `${more.join('; ')}. Pass kind and a bigger limit for more.` : undefined,
    note: all.length ? 'Pass name to see one with what is on it.' : 'No lists, trips or occasions yet. Start one with name (and kind, or date for a trip), or with the list / trip argument of the logging tools.',
  });
}

/** Who a list or trip is shared with: "Mom: can edit, last opened ...". */
async function sharedWith(ctx, g) {
  const lines = (await listGrants(ctx.store)).filter((x) => x.target === g.id).map((x) => grantLine(x, g.name, { what: false }));
  return lines.length ? lines : undefined;
}

async function showList(ctx, g, limit) {
  const [items, counts, shared] = await Promise.all([
    ctx.store.related(LISTS, g.id, { dir: 'in', rel: 'in_list', order: 'position', fields: ITEM_FIELDS, limit }),
    ctx.store.linkCounts(LISTS, { ids: [g.id], rel: 'in_list' }),
    sharedWith(ctx, g),
  ]);
  const count = counts[0]?.count || 0;
  return clean({
    list: groupView(g),
    count,
    items: items.map((r, i) => `${i + 1}. ${itemLine(r)}${r.link?.note ? ` - ${r.link.note}` : ''}`),
    shared_with: shared,
    more: count > items.length ? `showing ${items.length} of ${count}; pass limit (up to ${MAX_LIST}) for more` : undefined,
    note: count ? undefined : 'Empty: add things with add (names of titles, books, places, recipes).',
  });
}

async function showTrip(ctx, g, limit) {
  const entries = await timelineEntries();
  const items = itemEntries(entries);
  const kinds = new Set(items.map((e) => entryKey(e.domain, e.type)));
  const label = new Map(entries.map((e) => [entryKey(e.domain, e.type), e.label]));
  const fields = [...new Set([...fieldsOf(items), ...ITEM_FIELDS])];
  const range = tripRange(g);
  const unlinked = { rel: 'part_of', to: [LISTS, g.id] };
  const [linked, counts, suggested, notOn, shared] = await Promise.all([
    ctx.store.related(LISTS, g.id, { dir: 'in', rel: 'part_of', fields, limit: limit + 1 }),
    ctx.store.linkCounts(LISTS, { ids: [g.id], rel: 'part_of', by: ['domain', 'type'] }),
    range ? ctx.store.timeline({ kinds: suggestKinds(entries), ...range, unlinked, fields, limit: SUGGEST_SHOWN }) : [],
    range ? ctx.store.timelineTotals({ kinds: suggestKinds(entries), ...range, unlinked }) : [],
    sharedWith(ctx, g),
  ]);
  // Totals of what happened on it; what is for it (places, books) is listed under for_it.
  const totals = {};
  for (const c of counts.filter((x) => kinds.has(entryKey(x.domain, x.type)))) {
    const k = label.get(entryKey(c.domain, c.type)) || `${c.type}s`;
    totals[k] = (totals[k] || 0) + c.count;
  }
  const shown = linked.slice(0, limit);
  const events = shown.filter((r) => kinds.has(entryKey(r.domain, r.type)));
  const things = shown.filter((r) => !kinds.has(entryKey(r.domain, r.type)));
  // One pass for names and people of what is on it and what is suggested.
  const lines = await linesFor(ctx, [...events, ...suggested], entries);
  const sugRefs = new Set(suggested.map(ref));
  const onIt = lines.filter((l) => !l.refs.some((x) => sugRefs.has(x)));
  const offered = sortLines(lines.filter((l) => l.refs.some((x) => sugRefs.has(x))));
  const total = counts.reduce((n, c) => n + c.count, 0);
  const notOnCount = notOn.reduce((n, c) => n + c.count, 0);
  return clean({
    [g.type]: groupView(g),
    totals,
    days: byDay(onIt),
    for_it: things.map(itemLine),
    shared_with: shared,
    more: total > shown.length ? `showing ${shown.length} of ${total}; hub_timeline {trip: "${g.name}"} lists them all by day` : undefined,
    suggested: notOnCount
      ? {
          count: notOnCount,
          note: `Logged in its dates but not on it. Add all with add_suggested: true, or some with add: ["domain:id", ...].${notOnCount > offered.length ? ` Showing the latest ${suggested.length}.` : ''}`,
          lines: offered.map((l) => `${dayLabel(l.day)} ${l.text} = ${l.refs.join(' ')}`),
        }
      : undefined,
    note: total || notOnCount ? undefined : range ? 'Nothing on it yet.' : 'Nothing on it yet. Give it dates (date, end_date) to see what was logged during it.',
  });
}

const show = (ctx, g, limit) => (g.type === 'list' ? showList(ctx, g, limit ?? 25) : showTrip(ctx, g, limit ?? 25));

// ---------------------------------------------------------------- the tool

export const lists = defineTool({
  name: 'hub_lists',
  description:
    'The owner\'s lists (comfort movies, books to gift, date-night places, a holiday menu), trips and occasions (a birthday, a wedding). ' +
    'Without name: all of them with how much is on each. With name: one list in order (with notes), or one trip with what was done on it by day, ' +
    'what is for it (places, books, titles), and `suggested`: things logged in its dates that are not on it yet (offer them; add_suggested adds them). ' +
    'With name and changes: starts it if new (kind, or dates for a trip), renames, sets dates/place/description, adds or removes items ' +
    '(names of titles, books, places, recipes or dishes; "book: Dune" when a name is both; "domain:id" for anything else), reorders (move), or deletes it. ' +
    'Logging tools add to trips and lists themselves (their trip / list arguments). ' +
    'share: {with: "Mom", edit?} makes a private link to it for someone, shown once in the answer; name may also be "watchlist", "reading list" or "kitchen" (meal plan and grocery list). ' +
    'View links only see it; edit links can add to it (and tick groceries, mark watchlist titles watched). unshare: who (or "all") revokes. hub_changes {by} shows what a link changed. ' +
    'Reminders: remind (days before) on a trip or occasion; "remind me to X on a day" is an occasion with remind [0]. due: true returns what is due today and marks it sent.',
  input: {
    name: { type: 'string', description: 'A list, trip or occasion (name or id). Omit to see them all.' },
    kind: { type: 'string', enum: KINDS, description: 'For a new one (default: from the name and dates), or to see only these.' },
    date: { type: 'string', description: 'Trip/occasion: first day (YYYY-MM-DD).' },
    end_date: { type: 'string', description: 'Trip: last day.' },
    place: { type: 'string', description: 'Trip/occasion: where, e.g. "Tokyo" ("" clears).' },
    description: { type: 'string', description: 'What it is for ("" clears).' },
    rename: { type: 'string', description: 'New name; the old one still finds it.' },
    add: { ...ITEMS, description: 'Things to put on it: names, "book: Dune", "food:vi_ab12", or {item, note} (a note on a list item, e.g. "for Dad"). At most 10.' },
    remove: { ...ITEMS, description: 'Things to take off it (names or "domain:id"). They stay in the hub.' },
    move: {
      type: 'object',
      properties: { item: { type: 'string' }, to: { type: 'integer', minimum: 1 } },
      description: 'List: put one item at a place, 1 = top, e.g. {item: "Dune", to: 1}.',
    },
    add_suggested: { type: 'boolean', description: 'Trip/occasion: put everything logged in its dates on it.' },
    remind: { type: ['array', 'string'], items: { type: 'integer' }, description: 'Trip/occasion: remind this many days before its date, e.g. [14, 1]; 0 = on the day; [] stops reminding.' },
    due: { type: 'boolean', description: 'Without name: the reminders due today (and any missed), marked sent. For a daily check.' },
    delete: { type: 'boolean', description: 'Delete the list, trip or occasion itself (what was on it stays in the hub).' },
    share: {
      type: 'object',
      properties: { with: { type: 'string' }, edit: { type: 'boolean' } },
      description: 'Make a private link: {with: who it is for, edit: true to let them add (default view only)}.',
    },
    unshare: { type: 'string', description: 'Revoke the links to it for this person (or a link id, or "all").' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_LIST, description: 'Items or lines shown (default 25; 20 per kind without name).' },
  },
  handler: async (args, ctx) => {
    const editing = ['date', 'end_date', 'place', 'description', 'rename', 'add', 'remove', 'move', 'add_suggested', 'delete', 'remind'].filter((k) => args[k] !== undefined && args[k] !== false);
    const sharing = args.share !== undefined || args.unshare !== undefined;
    if (args.due) {
      if (args.name || editing.length || sharing) throw new ToolError('due is a call of its own: no name or changes.');
      return due(ctx);
    }
    if (!args.name) {
      if (editing.length || sharing) throw new ToolError('Pass name: the list, trip or occasion to change.');
      return overview(ctx, args.kind, args.limit ?? 20);
    }
    if (sharing && editing.length) throw new ToolError('Share or unshare in a call of its own.');
    const all = await loadGroups(ctx.store);
    const m = matchGroup(args.kind ? all.filter((g) => g.type === args.kind) : all, args.name);
    if (m.candidates) throw ambiguous(args.name, m.candidates);
    const builtin = m.group ? undefined : builtinScope(args.name);
    if (sharing) return share(ctx, m.group, builtin, args);
    if (builtin) throw new ToolError(`The ${SCOPES[builtin].label} is not a list here: hub_lists only shares it (share / unshare). Its own tools show and change it.`);
    let g = m.group;
    const created = !g;
    if (created) {
      const nothing = `No list, trip or occasion called "${args.name}".`;
      if (['rename', 'remove', 'move', 'add_suggested', 'delete'].some((k) => editing.includes(k))) throw new ToolError(`${nothing} Call hub_lists without name to see them all.`);
      if (!editing.length && !args.kind) throw new ToolError(`${nothing} To start one, pass kind (and date / end_date for a trip) or things to add.`);
      g = newGroup(args.name, args.kind || (args.remind !== undefined ? 'occasion' : guessKind(args.name, args.date || args.end_date)), all);
    }
    if (!editing.length && !created) return show(ctx, g, args.limit);
    if (args.delete) {
      await ctx.store.remove(LISTS, g.id);
      return { deleted: `${g.name} (${g.type})`, note: 'What was on it is still in the hub.' };
    }
    return edit(ctx, g, all, args, created);
  },
});

async function edit(ctx, g, all, args, created) {
  const { device, created_at, updated_at, ...next } = g;
  next.aliases = [...(next.aliases || [])];
  const changed = [];
  const dated = DATED.includes(next.type);
  if (args.rename !== undefined) {
    const name = String(args.rename).trim();
    if (!name) throw new ToolError('rename cannot be empty.');
    const clash = all.find((x) => x.id !== g.id && [x.name, ...(x.aliases || [])].some((n) => groupKey(n) === groupKey(name)));
    if (clash) throw new ToolError(`"${clash.name}" (${clash.type}) already has that name.`);
    if (!created && groupKey(next.name) !== groupKey(name) && !next.aliases.some((a) => groupKey(a) === groupKey(next.name))) next.aliases.push(next.name);
    next.name = name;
    next.aliases = next.aliases.filter((a) => groupKey(a) !== groupKey(name));
    changed.push('name');
  }
  for (const k of ['date', 'end_date']) {
    if (args[k] === undefined) continue;
    if (!dated) throw new ToolError(`A list has no dates: ${k} is for trips and occasions.`);
    next[k] = parseDay(args[k], ctx, k);
    delete next.auto_dates; // the owner's dates are kept from now on
    changed.push(k);
  }
  if (dated && next.date && (!next.end_date || next.end_date < next.date)) {
    if (args.end_date !== undefined && next.end_date < next.date) throw new ToolError(`end_date (${next.end_date}) is before date (${next.date}).`);
    next.end_date = next.date;
  }
  if (dated && !next.date && next.end_date) next.date = next.end_date;
  if (changed.includes('date')) delete next.reminded; // a new date: remind again
  if (args.remind !== undefined) {
    if (!dated) throw new ToolError('remind is for trips and occasions: give it a date.');
    const days = parseRemind(args.remind);
    if (days.length) next.remind = days;
    else delete next.remind;
    if (next.reminded) next.reminded = next.reminded.filter((d) => days.includes(d));
    if (!next.reminded?.length) delete next.reminded;
    changed.push('remind');
  }
  if (next.remind?.length && !next.date) throw new ToolError(`${next.name} has no date to remind about: pass date.`);
  for (const k of ['place', 'description']) {
    if (args[k] === undefined) continue;
    if (k === 'place' && !dated) throw new ToolError('place is for trips and occasions.');
    const v = String(args[k]).trim();
    if (v) next[k] = v;
    else delete next[k];
    changed.push(k);
  }

  const rel = relFor(next);
  const to = [LISTS, next.id];
  const adds = parseItems(args.add);
  const removes = parseItems(args.remove);
  if (adds.length + removes.length > MAX_ITEMS) throw new ToolError(`At most ${MAX_ITEMS} items per call: split them up.`);
  if (args.move && next.type !== 'list') throw new ToolError('move is for lists: a trip is in date order.');
  if (args.add_suggested && !dated) throw new ToolError('add_suggested is for trips and occasions.');
  const needCurrent = !created && (removes.length || args.move || adds.some((a) => a.note !== undefined));
  const [resolved, cur] = await Promise.all([
    adds.length ? resolveItems(ctx, adds) : [],
    needCurrent ? ctx.store.related(LISTS, next.id, { dir: 'in', rel, order: 'position', fields: ITEM_FIELDS, limit: MAX_LIST }) : [],
  ]);
  const link = [];
  const unlink = [];
  const added = [];
  for (const { rec, note } of resolved) {
    const was = cur.find((r) => ref(r) === ref(rec));
    if (note === undefined) link.push({ from: [rec.domain, rec.id], rel, to, keep: true });
    else link.push({ from: [rec.domain, rec.id], rel, to, position: was?.position, data: { ...(was?.link || {}), note: String(note) } });
    added.push(itemLine(rec));
  }
  const removed = [];
  for (const p of removes) {
    const r = findCurrent(cur, p);
    if (!r) throw new ToolError(`"${p.raw}" is not on ${next.name}.`);
    unlink.push({ from: [r.domain, r.id], to, rel });
    removed.push(itemLine(r));
  }
  let moved;
  if (args.move) {
    if (!args.move.item || !(args.move.to >= 1)) throw new ToolError('move needs {item, to}: to is the place, 1 = top.');
    const order = cur.filter((r) => !unlink.some((u) => u.from[0] === r.domain && u.from[1] === r.id));
    const r = findCurrent(order, parseItems([args.move.item])[0]);
    if (!r) throw new ToolError(`"${args.move.item}" is not on ${next.name}.`);
    const rest = order.filter((x) => x !== r);
    rest.splice(Math.min(args.move.to, rest.length + 1) - 1, 0, r);
    // Number the whole list so the order holds; notes stay.
    rest.forEach((x, i) => {
      const own = link.find((l) => l.from[0] === x.domain && l.from[1] === x.id);
      if (own) Object.assign(own, { position: i + 1, keep: false, data: own.data ?? x.link });
      else link.push({ from: [x.domain, x.id], rel, to, position: i + 1, data: x.link });
    });
    moved = `${itemLine(r)} is now number ${rest.indexOf(r) + 1}`;
  }
  let linkedSuggested;
  if (args.add_suggested) {
    const range = tripRange(next);
    if (!range) throw new ToolError(`${next.name} has no dates: set date and end_date first.`);
    const recs = await ctx.store.timeline({ kinds: suggestKinds(await timelineEntries()), ...range, unlinked: { rel: 'part_of', to }, fields: [], limit: SUGGEST_LINKED });
    for (const r of recs) link.push({ from: [r.domain, r.id], rel, to, keep: true });
    linkedSuggested = recs.length;
  }
  const put = created || changed.length ? { [LISTS]: [next] } : {};
  await ctx.store.commit({ put, unlink, link });
  const [count] = await ctx.store.linkCounts(LISTS, { ids: [next.id], rel });
  return clean({
    [next.type]: groupView(next, count?.count || 0),
    created: created || undefined,
    changed,
    added,
    removed,
    moved,
    added_suggested: linkedSuggested,
    more_suggested: linkedSuggested === SUGGEST_LINKED ? 'There may be more: call again with add_suggested.' : undefined,
  });
}

// ---------------------------------------------------------------- sharing

// Names that mean something shared that is not a list record.
const BUILTIN = [
  [/^(my |our |the )?(watch ?list|shows and movies to watch)$/i, 'watchlist'],
  [/^(my |our |the )?(reading list|to[- ]read( list)?|books to read|tbr)$/i, 'reading'],
  [/^(my |our |the )?(kitchen|meal plan|meal plan (and|&) (grocery list|groceries)|grocery list|groceries|shopping list)$/i, 'kitchen'],
];

/** The scope a name means when it is not a list, trip or occasion: watchlist, reading or kitchen. */
export function builtinScope(name) {
  const n = String(name ?? '').trim().replace(/\s+/g, ' ');
  return BUILTIN.find(([re]) => re.test(n))?.[1];
}

/** share / unshare: a private link to a list, trip or occasion (`g`), or to a built-in scope. */
async function share(ctx, g, scope, args) {
  if (!g && !scope) throw new ToolError(`No list, trip or occasion called "${args.name}". To share the watchlist, reading list or meal plan, use those names.`);
  const s = g ? (g.type === 'list' ? 'list' : 'trip') : scope;
  const what = g ? `${g.name} (${g.type})` : `the ${SCOPES[s].label}`;
  const mine = (await listGrants(ctx.store)).filter((x) => x.scope === s && (!g || x.target === g.id));
  if (args.unshare !== undefined) {
    const who = String(args.unshare).trim();
    const found = /^all$/i.test(who) ? mine : grantsFor(mine, who);
    if (!found.length) throw new ToolError(`No link to ${what} for "${who}".${mine.length ? ` Links: ${mine.map((x) => x.name).join(', ')}.` : ''}`);
    await revokeGrants(ctx, found.map((x) => x.id));
    return { revoked: found.map((x) => `${x.name}'s link to ${what}`), note: 'They stop working right away.' };
  }
  const who = String(args.share?.with ?? '').trim();
  if (!who) throw new ToolError('share needs with: who the link is for, e.g. {with: "Mom"}.');
  const { grant, token } = await createGrant(ctx, { name: who, scope: s, target: g, canEdit: args.share.edit === true });
  return {
    shared: `${what} with ${grant.name}: they can ${grantPowers(grant)}`,
    link: `${ctx.origin || ''}/s/${token}`,
    note:
      `Shown only this once: give the link to ${grant.name} privately (anyone with it can open it, no sign-in).` +
      `${ctx.origin ? '' : ' It goes after your hub\'s address.'} Revoke it with unshare; hub_changes {by: "${grant.name}"} shows what they change.`,
    others: mine.length ? mine.map((x) => grantLine(x, g?.name)) : undefined,
  };
}
