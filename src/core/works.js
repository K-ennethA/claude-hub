// What books, shows and movies have in common (docs/DATA-MODEL.md, phase 4): who made them, the
// series they belong to, and which one adapts which. All three are links (src/core/links.js):
//
//   book/title  `by`            -> creator   data.role: author, director or creator
//   book/title  `in_series`     -> series    position: the order in the series (1, 2, 2.5...)
//   title       `adaptation_of` -> book      a movie or show of a book
//
// Creators are `creator` records in their own domain, `creators`, not people: an author is not
// someone the owner eats or watches with, and keeping them apart means "Ted" never matches Ted
// Chiang when the owner logs a dinner. A creator is { name, key }; its id comes from the key
// ("Ursula K. Le Guin" and "Ursula Le Guin" are one creator), so two writers agree without a
// lookup. A series is a `series` record { name, key } in the domain of its members (a book series
// in books, a film franchise in media), with an id from its key too.
//
// The helpers return changes for putWithPeople (src/core/people.js): records to create, links to
// add, links to replace. Each costs at most one query, to see which creators or series exist.
import { fold } from './search.js';
import { newId } from './store.js';

export const CREATORS = 'creators';

/**
 * Comparable form of a book title: case, accents, punctuation and a leading "the/a/an" ignored.
 * Books keep it as `key`, and a title keeps the key of the book it adapts as `based_on_key`, so
 * both are matched in SQL (imports, adaptations) without loading a catalog.
 */
export function titleKey(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/^\s*(the|a|an)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "Dune by Frank Herbert" or "Dune (Frank Herbert)" as { title, author? }. */
export function splitBookRef(ref) {
  const raw = String(ref ?? '').trim();
  const paren = raw.match(/^(.*\S)\s*\(([^)]*[a-z][^)]*)\)$/i);
  if (paren && !/^\d{4}$/.test(paren[2].trim())) return { title: paren[1], author: paren[2].trim() };
  const by = raw.toLowerCase().lastIndexOf(' by ');
  if (by > 0) return { title: raw.slice(0, by).trim(), author: raw.slice(by + 4).trim() };
  return { title: raw };
}

/** Comparable form of a name: no case, accents, punctuation or initials ("J.R.R. Tolkien" -> "tolkien"). */
export function creatorKey(name) {
  return fold(name)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1)
    .join(' ');
}

const slug = (key) => key.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60);

export const creatorId = (name) => {
  const s = slug(creatorKey(name));
  return s ? `cr_${s}` : undefined;
};

/** Creator names from a field: an array, or "A, B" / "A and B" text. */
export function creatorNames(v) {
  if (v === undefined || v === null || v === '') return [];
  const list = Array.isArray(v) ? v : String(v).split(/\s*(?:,|;|&|\band\b)\s*/i);
  const out = [];
  for (const n of list) {
    const name = String(n ?? '').trim();
    if (name && creatorId(name) && !out.some((x) => creatorKey(x) === creatorKey(name))) out.push(name);
  }
  return out;
}

/**
 * Changes that link records to their creators. `items`: [{ from: [domain, id], names, role,
 * replace? }]; `replace` drops the record's earlier `by` links first (an edit). Creators not in
 * the hub yet are created. One query (none without names).
 */
export async function creatorChanges(store, items) {
  const wanted = new Map();
  for (const it of items) for (const n of creatorNames(it.names)) if (!wanted.has(creatorId(n))) wanted.set(creatorId(n), n);
  const have = wanted.size ? new Set((await store.getMany(CREATORS, [...wanted.keys()], { fields: [] })).map((c) => c.id)) : new Set();
  const put = [...wanted].filter(([id]) => !have.has(id)).map(([id, name]) => ({ id, type: 'creator', name, key: creatorKey(name) }));
  const link = [];
  const unlink = [];
  for (const it of items) {
    if (it.replace) unlink.push({ from: it.from, rel: 'by' });
    for (const n of creatorNames(it.names)) link.push({ from: it.from, rel: 'by', to: [CREATORS, creatorId(n)], data: it.role ? { role: it.role } : undefined });
  }
  return { put: put.length ? { [CREATORS]: put } : {}, link, unlink };
}

/**
 * A backfill that links records of `type` to the creators named in `field` (a book's author, a
 * title's creators), 200 records per step in id order. `role`: a role, or (record) -> role. Creators are matched by id before any is
 * made and links are upserts, so it is safe to run twice.
 */
export function creatorsBackfill(name, domain, type, field, role) {
  const PAGE = 200;
  return {
    name,
    async step({ store }, cursor) {
      const recs = await store.list(domain, { type, where: cursor ? { id: { gt: cursor } } : undefined, order: { by: 'id', desc: false }, fields: [field, 'kind'], limit: PAGE });
      const c = await creatorChanges(store, recs.filter((r) => r[field]).map((r) => ({ from: [domain, r.id], names: r[field], role: typeof role === 'function' ? role(r) : role })));
      await store.commit({ put: c.put, link: c.link });
      return recs.length < PAGE ? { done: true } : { cursor: recs.at(-1).id };
    },
  };
}

// ---------------------------------------------------------------- series

/** Comparable form of a series name: case, accents, punctuation and a leading "the" ignored. */
export const seriesKey = (name) => fold(name).replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '');
export const seriesId = (name) => {
  const s = slug(seriesKey(name));
  return s ? `se_${s}` : newId('se_');
};

/** A series position from user input: a positive number (1, 2, 2.5), or undefined. */
export function seriesPosition(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(String(v).replace(/^#/, ''));
  return Number.isFinite(n) && n > 0 && n < 10000 ? n : undefined;
}

/**
 * "The Way of Kings (The Stormlight Archive, #1)", as Goodreads writes titles, split into
 * { title, series, position }. Anything else comes back as { title }. An omnibus ("#1-3") keeps
 * its whole title.
 */
export function splitSeriesTitle(raw) {
  const s = String(raw ?? '').trim();
  const m = s.match(/^(.*\S)\s*\(([^()#]*?\S),?\s*#(\d+(?:\.\d+)?)\)$/);
  if (!m) return { title: s };
  return { title: m[1], series: m[2].trim(), position: Number(m[3]) };
}

/**
 * Changes that put records into series, in `domain`. `items`: [{ from: [domain, id], name,
 * position }]. An empty name only takes the record out of its series. Series not in the hub yet
 * are created. One query (none without names).
 */
export async function seriesChanges(store, domain, items) {
  const wanted = new Map();
  for (const it of items) if (it.name && String(it.name).trim()) wanted.set(seriesId(it.name), String(it.name).trim());
  const have = wanted.size ? new Set((await store.getMany(domain, [...wanted.keys()], { fields: [] })).map((s) => s.id)) : new Set();
  const put = [...wanted].filter(([id]) => !have.has(id)).map(([id, name]) => ({ id, type: 'series', name, key: seriesKey(name) }));
  const link = [];
  const unlink = [];
  for (const it of items) {
    unlink.push({ from: it.from, rel: 'in_series' });
    if (it.name && String(it.name).trim()) link.push({ from: it.from, rel: 'in_series', to: [domain, seriesId(it.name)], position: seriesPosition(it.position) });
  }
  return { put: put.length ? { [domain]: put } : {}, link, unlink };
}

/**
 * The series of some records: Map from record id to { series, name, position }. One query over
 * the in_series links of `domain` (joined to the series names).
 */
export async function seriesOf(store, domain) {
  const links = await store.linksOf({ rel: 'in_series', from: domain, fields: ['name'] });
  return new Map(links.map((l) => [l.from[1], { series: l.to[1], name: l.record?.name, position: l.position }]));
}

/**
 * What comes next in each series the owner has been reading or watching. `members` is
 * seriesOf(); `byId` the loaded catalog; `done(rec)` says whether a member is finished. Returns
 * [{ series, last: rec (latest finished), next?: rec (the first unfinished after it), next_position }],
 * newest series first, skipping series whose latest finished member was rated 4 or lower, and
 * series with nothing finished yet.
 */
export function nextInSeries(members, byId, { done, when, limit = 5 }) {
  const groups = new Map();
  for (const [id, m] of members) {
    const rec = byId.get(id);
    if (!rec) continue;
    const g = groups.get(m.series) || { name: m.name, items: [] };
    g.items.push({ rec, position: m.position ?? Infinity });
    groups.set(m.series, g);
  }
  const out = [];
  for (const g of groups.values()) {
    g.items.sort((a, b) => a.position - b.position);
    const finished = g.items.filter((x) => done(x.rec));
    if (!finished.length) continue;
    const last = finished.at(-1);
    if (last.rec.rating !== undefined && last.rec.rating <= 4) continue;
    const next = g.items.find((x) => x.position > last.position && !done(x.rec) && x.rec.status !== 'dropped');
    if (!next && g.items.some((x) => x.position > last.position)) continue; // the rest were dropped
    out.push({ series: g.name, last: last.rec, last_position: Number.isFinite(last.position) ? last.position : undefined, next: next?.rec, next_position: next && Number.isFinite(next.position) ? next.position : undefined, when: when(last.rec) || '' });
  }
  return out.sort((a, b) => b.when.localeCompare(a.when)).slice(0, limit);
}
