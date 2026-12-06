// Lists, trips and occasions: records that other records belong to.
//
// All three are records of the 'lists' domain, a catalog (dozens, not thousands), so matching a
// name loads it whole in one query:
//   list     { name, aliases[], description?, notes? }
//   trip     { name, aliases[], date? (first day), end_date?, place?, notes?, auto_dates? }
//   occasion { the same as a trip: a birthday, a wedding, a dinner party }
// Ids are li_ / tr_ / oc_ plus the name as a slug (like people), so two writers agree.
//
// What belongs to one is links (src/core/links.js), never JSON:
//   item   -in_list->  list            anything: titles, books, places, recipes, dishes, visits.
//                                      position (1, 2, 3...) when the list was put in order;
//                                      items without one follow, in the order they were added.
//                                      data.note: a note on the item ("for Dad", "the 4K one").
//   record -part_of->  trip|occasion   a visit, cook, watch or workout during it, or a place,
//                                      book or title for it.
// Deleting a list or a trip deletes its links (foreign keys), not the things on it.
//
// Tools take them by name, like people (src/core/people.js): `trip` on logging tools and `list`
// on tools that add titles, books, places and recipes. Names match ignoring case, accents,
// punctuation, a leading "the/my/our" and a trailing "trip"/"list" ("tokyo" is "Tokyo trip"),
// by alias, or by a unique part of the name. An unknown name makes a new one. A trip made that
// way has auto_dates: its dates grow to cover what is logged on it, until the owner sets them.
import { ToolError } from './tools.js';
import { newId } from './store.js';

export const LISTS = 'lists';
export const KINDS = ['list', 'trip', 'occasion'];
export const DATED = ['trip', 'occasion'];
const PREFIX = { list: 'li_', trip: 'tr_', occasion: 'oc_' };

/** Comparable form of a name: case, accents, punctuation, "the/my/our" and a trailing "trip"/"list" ignored. */
export function groupKey(name) {
  return String(name ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/^(the|my|our) /, '')
    .replace(/ (trip|list)$/, '');
}

// Names that are occasions rather than trips: "Mom's 60th", "our anniversary", "Sam's wedding".
const OCCASION = /\b(birthday|bday|anniversary|wedding|party|graduation|christmas|xmas|thanksgiving|easter|hanukkah|diwali|new year|nye|reunion|shower|bbq|barbecue|celebration|\d+(st|nd|rd|th))\b/i;

/** The kind a new trip-or-occasion name is: an occasion when it reads like one, else a trip. */
export const datedKind = (name) => (OCCASION.test(String(name ?? '')) ? 'occasion' : 'trip');

/** Lists, trips and occasions (all, or some kinds), whole. One query. */
export function loadGroups(store, types = KINDS) {
  return store.list(LISTS, { type: types, all: true });
}

const keysOf = (g) => [g.name, ...(g.aliases || [])].map(groupKey);

/**
 * The record a name means: an id, the same name or alias, or the only one whose name contains
 * those words ("japan" is "Japan 2026"). Returns { group } or { candidates } or {}.
 */
export function matchGroup(groups, name) {
  const raw = String(name ?? '').trim();
  const byId = groups.find((g) => g.id === raw);
  if (byId) return { group: byId };
  const key = groupKey(raw);
  if (!key) return {};
  const exact = groups.filter((g) => keysOf(g).includes(key));
  if (exact.length) return exact.length === 1 ? { group: exact[0] } : { candidates: exact };
  const part = groups.filter((g) => keysOf(g).some((k) => ` ${k} `.includes(` ${key} `)));
  if (part.length === 1) return { group: part[0] };
  return part.length ? { candidates: part } : {};
}

export const describeGroup = (g) => `${g.name} (${g.type}${g.date ? ` ${g.date}` : ''})`;

/** A ToolError for a name that could be several lists or trips. */
export function ambiguous(name, candidates) {
  return new ToolError(`"${name}" could be ${candidates.map(describeGroup).join(' or ')}: pass the full name or the id (${candidates.map((c) => c.id).join(', ')}).`);
}

/** A new list, trip or occasion (not written). A dated one started from a log covers that day. */
export function newGroup(name, type, groups = [], { day } = {}) {
  const clean = String(name).trim().replace(/\s+/g, ' ').replace(/^(the|my|our)\s+/i, '');
  const slug = groupKey(clean).replace(/ /g, '-').slice(0, 40);
  const id = slug && !groups.some((g) => g.id === `${PREFIX[type]}${slug}`) ? `${PREFIX[type]}${slug}` : newId(PREFIX[type]);
  const rec = { id, type, name: clean.charAt(0).toUpperCase() + clean.slice(1), aliases: [] };
  if (DATED.includes(type) && day) Object.assign(rec, { date: day, end_date: day, auto_dates: true });
  return rec;
}

/** The trip with its dates grown to cover `day`, or null when they already do (or were set by the owner). */
function widened(g, day) {
  if (!g.auto_dates || !day) return null;
  const start = g.date && g.date <= day ? g.date : day;
  const end = g.end_date && g.end_date >= day ? g.end_date : day;
  if (start === g.date && end === g.end_date) return null;
  const { device, created_at, updated_at, ...rec } = g;
  return { ...rec, date: start, end_date: end };
}

/**
 * The records some names mean, making the unknown ones (not written: pass `put` to the write).
 *   types    which kinds a name may match (default all)
 *   create   the kind to make for an unknown name: 'list', 'dated' (trip or occasion, by the
 *            name) or false (leave it out)
 *   day      a dated record this is for: auto-dated trips grow to cover it
 * Returns { groups: [records, in the order named], put: [new or changed records], created: [names] }.
 * One query (none for no names).
 */
export async function resolveGroups(store, names, { types = KINDS, create = 'list', day, groups } = {}) {
  const out = { groups: [], put: [], created: [] };
  const wanted = (Array.isArray(names) ? names : [names]).map((n) => String(n ?? '').trim()).filter(Boolean);
  if (!wanted.length) return out;
  const known = [...(groups || (await loadGroups(store, types)))];
  const d = day ? String(day).slice(0, 10) : undefined;
  for (const name of wanted) {
    const m = matchGroup(known, name);
    if (m.candidates) throw ambiguous(name, m.candidates);
    let g = m.group;
    if (!g) {
      if (!create) continue;
      g = newGroup(name, create === 'dated' ? datedKind(name) : create, known, { day: d });
      known.push(g);
      out.put.push(g);
      out.created.push(`${g.name} (new ${g.type})`);
    } else {
      const grown = widened(g, d);
      if (grown) {
        Object.assign(g, grown);
        out.put.push(grown);
      }
    }
    if (!out.groups.some((x) => x.id === g.id)) out.groups.push(g);
  }
  return out;
}

/** The relation that puts something in a group: in_list for a list, part_of for a trip or occasion. */
export const relFor = (g) => (g.type === 'list' ? 'in_list' : 'part_of');

/** A change (for putWithPeople) from resolved groups: the new records and one link to each. */
function change(from, r) {
  return {
    put: r.put.length ? { [LISTS]: r.put } : undefined,
    link: r.groups.map((g) => ({ from, rel: relFor(g), to: [LISTS, g.id], keep: true })),
    unlink: [],
    names: r.groups.map((g) => g.name),
    created: r.created,
  };
}

/**
 * What a logged record needs written to be part of a trip or occasion, by name: a change to
 * pass to putWithPeople (src/core/people.js) with the record. `day` is the record's date. One
 * query to match, none without a name.
 */
export async function onTrip(store, from, name, { day } = {}) {
  if (name === undefined || name === null || name === '') return { link: [], unlink: [], names: [], created: [] };
  return change(from, await resolveGroups(store, [name], { types: DATED, create: 'dated', day }));
}

/**
 * What a record needs written to be on some lists (or trips), by name: a change for
 * putWithPeople. Something already on a list keeps its place and note. One query, none without names.
 */
export async function onLists(store, from, names) {
  if (names === undefined || names === null || names === '') return { link: [], unlink: [], names: [], created: [] };
  return change(from, await resolveGroups(store, names, { create: 'list' }));
}

/** For a logging answer: what the record was added to, e.g. ["Tokyo trip (new trip)"]; undefined when nothing. */
export function addedTo(...changes) {
  const out = [];
  for (const c of changes) {
    for (const n of c?.names || []) {
      const made = (c.created || []).find((x) => x.startsWith(`${n} (new `));
      out.push(made || n);
    }
  }
  return out.length ? [...new Set(out)] : undefined;
}

/** Input schema for a `trip` argument on a logging tool. */
export function tripInput() {
  return {
    type: 'string',
    description: 'The trip or occasion this was part of, by name ("Tokyo trip", "Mom\'s 60th"). A new name starts one, dated by what is logged on it.',
  };
}

/** Input schema for a `list` argument on a tool that adds a title, book, place or recipe. */
export function listInput() {
  return {
    type: ['array', 'string'],
    items: { type: 'string' },
    description: 'Also put it on these lists (or a trip it is for), by name, e.g. "date night". New names start new lists.',
  };
}
