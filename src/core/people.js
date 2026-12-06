// People: who the owner eats, watches and cooks with, and who recommends things.
//
// A person is a record of type 'person' in the 'people' domain:
//   person { name, aliases[], relation? household|family|friend|coworker|other, notes? }
// Tools take people by name (`with: ["Sam"]`, `recommended_by: "Sam"`) and link the record to
// them on the server (src/core/links.js): `with` for things done together, `recommended_by`
// for suggestions, `shared_with` for share links. Names match case- and accent-insensitively
// ("zoe" is "Zoë"), by alias, or by a unique first name ("Sam" is "Sam Lee"); new names become
// new people, with a role taken as the relation ("my sister" is Sister, family; see parseName).
// People are a catalog (dozens, not thousands), so matching loads them whole.
//
// During the move from JSON to links (docs/DATA-MODEL.md, section 5) tools still write the old
// field too (companions, with_whom, recommended_by), with the matched people's names.
import { ToolError } from './tools.js';
import { newId } from './store.js';

export const PEOPLE = 'people';
export const RELATIONS = ['household', 'family', 'friend', 'coworker', 'other'];
const FIELDS = ['name', 'aliases', 'relation'];

/** Comparable form of a name: case, accents, punctuation and a leading "the"/"my" ignored. */
export function personKey(name) {
  return String(name ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/^(the|my|our) /, '');
}

// Recommenders that are not people: "TikTok", "Eater list", "NYT review", "book club".
const NOT_A_PERSON = /\b(list|lists|review|reviews|tiktok|instagram|insta|youtube|reddit|podcast|article|blog|newsletter|magazine|trailer|nyt|eater|yelp|google|maps|website|site|app|times|guide|award|awards|ad|ads|club|algorithm|netflix|hulu)\b/i;

// Words for who someone is to the owner. "my sister" is a person named "Sister" (relation
// family) rather than one named "my sister"; "my friend Sam" is "Sam" (friend), who "my friend"
// then also finds. Longest first, so "best friend" wins over "friend".
const ROLES = Object.entries({
  household: ['wife', 'husband', 'spouse', 'partner', 'girlfriend', 'boyfriend', 'fiance', 'fiancee', 'roommate', 'housemate', 'flatmate'],
  family: [
    'mom', 'mother', 'mum', 'dad', 'father', 'parents', 'sister', 'brother', 'sibling', 'siblings', 'son', 'daughter', 'kid', 'kids',
    'children', 'baby', 'grandma', 'grandmother', 'grandpa', 'grandfather', 'grandparents', 'aunt', 'uncle', 'cousin', 'cousins',
    'niece', 'nephew', 'in laws', 'mother in law', 'father in law', 'sister in law', 'brother in law', 'stepmom', 'stepdad', 'family',
  ],
  friend: ['friend', 'friends', 'best friend', 'bff', 'buddy', 'neighbor', 'neighbour'],
  coworker: ['coworker', 'co worker', 'coworkers', 'colleague', 'colleagues', 'boss', 'manager', 'teammate', 'team'],
})
  .flatMap(([relation, words]) => words.map((w) => [w, relation]))
  .sort((a, b) => b[0].length - a[0].length);

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * How a new name should be stored: { name, relation?, role? }. "my sister" -> { name: "Sister",
 * relation: "family", role: "sister" }; "my friend Sam" -> { name: "Sam", relation: "friend",
 * role: "friend" }; "Sam" -> { name: "Sam" }.
 */
export function parseName(raw) {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ').replace(/^(?:my|our)\s+/i, '');
  const key = personKey(s).replace(/-/g, ' ');
  for (const [role, relation] of ROLES) {
    if (key === role) return { name: capitalize(s), relation, role };
    if (key.startsWith(`${role} `)) {
      const words = s.split(' ');
      const rest = words.slice(role.split(' ').length).join(' ').trim();
      // "my sister-in-law Ana": the role may be one hyphenated word in the original
      const name = rest || words.slice(1).join(' ');
      if (name) return { name, relation, role };
    }
  }
  return { name: s };
}

/** Whether a name is plausibly a person (or a group of people, like "the kids"). */
export function isPersonName(name) {
  const s = String(name ?? '').trim();
  if (!s || s.length > 40 || !/\p{L}/u.test(s)) return false;
  return !NOT_A_PERSON.test(s);
}

/** Names from an argument or an old field: a list, or text like "Alex and Sam" / "Alex, Sam". */
export function splitNames(v) {
  if (v === undefined || v === null || v === '') return [];
  const list = Array.isArray(v) ? v : [v];
  const out = [];
  for (const x of list) {
    for (const part of String(x ?? '').split(/\s*(?:,|;|&|\+|\/|\band\b|\bwith\b)\s*/i)) {
      const name = part.trim().replace(/^(?:recommended by|from)\s+/i, '');
      if (name && !out.some((n) => personKey(n) === personKey(name))) out.push(name);
    }
  }
  return out;
}

/** The people catalog, only the fields matching needs. One query. */
export function loadPeople(store) {
  return store.list(PEOPLE, { type: 'person', fields: FIELDS, all: true });
}

/**
 * The person a name means: an id, the same name or alias, or the only person with that first
 * name. Returns { person } or { candidates } (several first-name matches) or {}.
 */
export function matchPerson(people, name) {
  const raw = String(name ?? '').trim();
  const byId = people.find((p) => p.id === raw);
  if (byId) return { person: byId };
  const key = personKey(raw);
  if (!key) return {};
  const named = (k) => people.filter((p) => personKey(p.name) === k || (p.aliases || []).some((a) => personKey(a) === k));
  const exact = named(key);
  if (exact.length) return { person: exact[0] };
  // "my friend Sam" is Sam
  const parsed = personKey(parseName(raw).name);
  if (parsed && parsed !== key) {
    const byName = named(parsed);
    if (byName.length) return { person: byName[0] };
    return matchPerson(people, parseName(raw).name);
  }
  if (!key.includes(' ')) {
    const first = people.filter((p) => personKey(p.name).split(' ')[0] === key);
    if (first.length === 1) return { person: first[0] };
    if (first.length > 1) return { candidates: first };
  }
  return {};
}

/**
 * A new person record. Ids come from the name, so two writers creating the same person at once
 * agree. "my friend Sam" becomes Sam (friend) with the alias "friend", so "my friend" finds them.
 */
function newPerson(raw, people) {
  const { name, relation, role } = parseName(raw);
  const slug = personKey(name).replace(/ /g, '-').slice(0, 40);
  const id = slug && !people.some((p) => p.id === `pe_${slug}`) ? `pe_${slug}` : newId('pe_');
  const aliases = role && personKey(role) !== personKey(name) ? [role] : [];
  return { id, type: 'person', name, aliases, ...(relation ? { relation } : {}) };
}

/**
 * People for some names, creating the new ones (not written yet: pass `put` to the write).
 * One query to load the catalog unless `people` is given; none when there are no names.
 *   create: false   leave unknown names out instead of making people
 *   strict: false   on an ambiguous first name, make a new person instead of throwing (backfills)
 * Returns { people: [records, in the order named], put: [new person records], created: [names] }.
 */
export async function resolvePeople(store, names, { create = true, strict = true, people } = {}) {
  const out = { people: [], put: [], created: [] };
  const wanted = splitNames(names).filter(isPersonName);
  if (!wanted.length) return out;
  const known = [...(people || (await loadPeople(store)))];
  for (const name of wanted) {
    const m = matchPerson(known, name);
    let p = m.person;
    if (!p && m.candidates && strict) {
      throw new ToolError(`"${name}" could be ${m.candidates.map((c) => c.name).join(' or ')}: pass the full name.`);
    }
    if (!p) {
      if (!create) continue;
      p = newPerson(name, known);
      known.push(p);
      out.put.push(p);
      out.created.push(p.name);
    }
    if (!out.people.some((x) => x.id === p.id)) out.people.push(p);
  }
  return out;
}

/** The person one name means, without creating anyone: the record or null. One query. */
export async function findPerson(store, name) {
  if (!String(name ?? '').trim()) return null;
  const m = matchPerson(await loadPeople(store), name);
  if (m.candidates) throw new ToolError(`"${name}" could be ${m.candidates.map((c) => c.name).join(' or ')}: pass the full name.`);
  return m.person ?? null;
}

/** Links from one record to each person. */
export function linksTo(from, rel, people) {
  return people.map((p) => ({ from, rel, to: [PEOPLE, p.id] }));
}

/**
 * What a record needs written to be linked to people `with` it: { names, created, resolved, link,
 * unlink }, to pass to putWithPeople. `replace` drops its earlier `with` links (an edit). One
 * query to match the names, none when there are none.
 */
export async function withPeople(store, from, names, { replace = false } = {}) {
  const r = await resolvePeople(store, names);
  return { names: namesOf(r), created: r.created, resolved: r, link: linksTo(from, 'with', r.people), unlink: replace ? [{ from, rel: 'with' }] : [] };
}

/**
 * The same for who recommended a record. A new value replaces the earlier recommender; one that
 * is not a person ("TikTok", "Eater list") or empty only removes the old link.
 */
export async function recommendedBy(store, from, name) {
  if (name === undefined) return { names: [], created: [], link: [], unlink: [] };
  const r = isPersonName(name) ? await resolvePeople(store, [name]) : { people: [], put: [], created: [] };
  return { names: namesOf(r), created: r.created, resolved: r, link: linksTo(from, 'recommended_by', r.people), unlink: [{ from, rel: 'recommended_by' }] };
}

/**
 * Records of one domain written with their people in one batch (one query): new people first,
 * then the records, then the old links removed, then the new ones. `changes` are withPeople() /
 * recommendedBy() results, or any change of the same shape that also carries other records to
 * write (`put: { domain: [records] }`, e.g. new creators, series, trips or lists) and outside ids (`ids`).
 * Returns the stored records of `domain`, in order.
 */
export async function putWithPeople(store, domain, records, ...changes) {
  const people = new Map();
  const extra = {};
  for (const c of changes) {
    for (const p of c?.resolved?.put || []) people.set(p.id, p);
    for (const [d, recs] of Object.entries(c?.put || {})) for (const r of recs) (extra[d] ||= new Map()).set(r.id, r);
  }
  if (people.size) extra[PEOPLE] = new Map([...(extra[PEOPLE] || []), ...people]);
  const put = Object.fromEntries(Object.entries(extra).map(([d, m]) => [d, [...m.values()]]));
  put[domain] = [...records, ...(put[domain] || [])];
  const out = await store.commit({
    put,
    unlink: changes.flatMap((c) => c?.unlink || []),
    link: changes.flatMap((c) => c?.link || []),
    ids: changes.flatMap((c) => c?.ids || []),
  });
  return out.put[domain].slice(0, records.length);
}

/** Names of resolved people, for the old JSON fields and for answers. */
export const namesOf = (resolved) => resolved.people.map((p) => p.name);

/** Who was added as a new person by some changes, for a logging answer (undefined if nobody). */
export function newPeople(...changes) {
  const created = [...new Set(changes.flatMap((c) => c?.created || []))];
  return created.length ? created : undefined;
}

/**
 * Records linked to a person with `rel` (default 'with'), newest first, or null when no person
 * has that name (so callers can fall back to the old text fields). One or two queries.
 */
export async function recordsWith(store, name, { rel = 'with', domain, type, since, until, fields, limit = 50 } = {}) {
  const person = await findPerson(store, name);
  if (!person) return null;
  return store.related(PEOPLE, person.id, { dir: 'in', rel, domains: domain, type, since, until, fields, limit });
}

/** Input schema for a `with` argument on a logging tool. */
export function withInput(what) {
  return {
    type: ['array', 'string'],
    items: { type: 'string' },
    description: `Who ${what}, by name, e.g. ["Sam", "Alex"]. Matched to their people ignoring case and accents; new names are added as people.`,
  };
}

/**
 * A backfill that turns names in old JSON fields into people and links, 200 records per step
 * in id order. `fields`: [{ field, rel, names? (value) -> names }]. Safe to run twice: people
 * are matched by name before any is created, and links are upserts.
 */
export function peopleBackfill(name, domain, type, fields) {
  const PAGE = 200;
  return {
    name,
    async step({ store }, cursor) {
      const recs = await store.list(domain, {
        type,
        where: cursor ? { id: { gt: cursor } } : undefined,
        order: { by: 'id', desc: false },
        fields: fields.map((f) => f.field),
        limit: PAGE,
      });
      if (!recs.length) return { done: true };
      const people = await loadPeople(store);
      const put = [];
      const link = [];
      for (const r of recs) {
        for (const f of fields) {
          const names = f.names ? f.names(r[f.field]) : r[f.field];
          if (!names || (Array.isArray(names) && !names.length)) continue;
          const got = await resolvePeople(store, names, { strict: false, people: [...people, ...put] });
          put.push(...got.put);
          link.push(...linksTo([domain, r.id], f.rel, got.people));
        }
      }
      await store.commit({ put: { [PEOPLE]: put }, link });
      return recs.length < PAGE ? { done: true } : { cursor: recs.at(-1).id };
    },
  };
}
