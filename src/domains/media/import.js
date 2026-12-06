// Importing films from a Letterboxd export (CSV), a piece at a time: the /media/import page reads
// a file with readCsv() (src/core/csv.js) and hands each piece of rows to importTitles().
//
// Letterboxd's export is a zip of CSV files; each can be imported on its own, in any order:
//   watched.csv    Name, Year, Letterboxd URI          -> finished films (no date: Letterboxd's
//                                                         Date is when it was logged there)
//   ratings.csv    ... Rating (0.5-5 stars)              -> finished, rated (stars x 2 = 1-10)
//   diary.csv      ... Rating, Rewatch, Tags, Watched Date -> one watch log per row, with its date,
//   reviews.csv                                            rewatch flag, tags and rating
//   watchlist.csv  Name, Year, Letterboxd URI           -> the watchlist
// Letterboxd's import format (Title, Year, tmdbID, imdbID, Directors, Rating or Rating10,
// WatchedDate, Rewatch, Tags), which other apps export to, works too.
//
// A film is never a duplicate: it is matched by its outside ids (TMDB "movie/<id>", IMDb,
// Letterboxd) first, then by name (`key`, in SQL) and year. A match is merged like an import of
// books: gaps filled, tags added, the status only moves forward, a rating set only when the title
// has none. A diary row's watch has an id made from its Letterboxd entry, so importing the same
// diary twice logs nothing new; the title's running totals (watch_count, last_watched) move with
// the watches written.
import { ToolError, localDate } from '../../core/tools.js';
import { newId } from '../../core/store.js';
import { putWithPeople } from '../../core/people.js';
import { asGenre, genreList } from '../../core/genres.js';
import { csvDate, csvList, csvInt } from '../../core/csv.js';
import { creatorChanges } from '../../core/works.js';
import { nameKey } from './index.js';

const D = 'media';
const RANK = { watchlist: 0, watching: 1, paused: 1, finished: 2, dropped: 2 };

/**
 * What a file is: { source: 'letterboxd', file: diary|ratings|watched|watchlist|list }, or null.
 * `as: 'watchlist'` says a file of films is the watchlist (Letterboxd's watched.csv and
 * watchlist.csv have the same columns; the file name usually tells them apart).
 */
export function mediaSource(columns, { filename = '', as } = {}) {
  const has = (c) => columns.includes(c);
  if (has('Name') && has('Letterboxd URI')) {
    if (has('Watched Date')) return { source: 'letterboxd', file: 'diary' };
    if (as === 'watchlist' || /watchlist/i.test(filename)) return { source: 'letterboxd', file: 'watchlist' };
    return { source: 'letterboxd', file: has('Rating') ? 'ratings' : 'watched' };
  }
  if (has('Title') && ['tmdbID', 'imdbID', 'WatchedDate', 'Rating10', 'Directors', 'LetterboxdURI'].some(has)) {
    return { source: 'letterboxd', file: as === 'watchlist' ? 'watchlist' : 'list' };
  }
  return null;
}

const slugOf = (uri) => String(uri ?? '').trim().replace(/\/+$/, '').split('/').pop();

/** A rating: Rating10 (1-10) as is, Rating in stars (0.5-5) doubled. One decimal. */
function ratingOf(r) {
  const ten = Number(String(r.Rating10 ?? '').trim());
  if (String(r.Rating10 ?? '').trim() && Number.isFinite(ten) && ten > 0 && ten <= 10) return Math.round(ten * 10) / 10;
  const stars = Number(String(r.Rating ?? '').trim());
  if (String(r.Rating ?? '').trim() && Number.isFinite(stars) && stars > 0 && stars <= 5) return Math.round(stars * 20) / 10;
  return undefined;
}

/** A short stable hash (FNV-1a), for watch ids of rows without a Letterboxd entry. */
function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36);
}

function toItem(r, file) {
  const name = String(r.Name ?? r.Title ?? '').trim();
  const year = csvInt(r.Year);
  const tags = [];
  const genres = [];
  for (const t of csvList(r.Tags)) {
    const g = asGenre(t);
    if (g) genres.push(g);
    else tags.push(t);
  }
  const refs = [];
  if (csvInt(r.tmdbID)) refs.push(['tmdb', `movie/${csvInt(r.tmdbID)}`]);
  if (/^tt\d+$/.test(String(r.imdbID ?? '').trim())) refs.push(['imdb', String(r.imdbID).trim()]);
  const uri = r['Letterboxd URI'] ?? r.LetterboxdURI;
  const date = csvDate(r['Watched Date'] ?? r.WatchedDate);
  const logged = Boolean(date) && (file === 'diary' || file === 'list');
  // A diary row's URI names the diary entry, not the film; elsewhere it names the film.
  if (uri && file !== 'diary') refs.push(['letterboxd', slugOf(uri)]);
  return {
    name, year, refs, date, genres, tags: tags.slice(0, 10),
    status: file === 'watchlist' ? 'watchlist' : 'finished',
    rating: file === 'watchlist' ? undefined : ratingOf(r),
    rewatch: /^(yes|true|1)$/i.test(String(r.Rewatch ?? '').trim()) || undefined,
    creators: String(r.Directors ?? '').split(/\s*,\s*/).filter(Boolean),
    added_date: csvDate(r.Date),
    watch: logged ? (uri && file === 'diary' ? `w_lb_${slugOf(uri).replace(/[^\w-]/g, '')}` : `w_lb_${hash(`${name}|${year}|${date}|${r.Rewatch ?? ''}`)}`) : undefined,
  };
}

/** Library titles with these keys. One query per 90 keys. */
async function titlesByKey(store, keys) {
  const chunks = [];
  for (let i = 0; i < keys.length; i += 90) chunks.push(keys.slice(i, i + 90));
  return (await Promise.all(chunks.map((c) => store.list(D, { type: 'title', where: { key: { in: c } }, all: true })))).flat();
}

const strip = ({ created_at, updated_at, device, ...rest }) => rest;
const union = (a = [], b = []) => [...new Set([...a, ...b])];

/** Merge an import row into a title (a copy): gaps filled, the status only forward. */
function merge(t, it, isNew) {
  const out = { ...t };
  if (isNew || RANK[it.status] > (RANK[t.status] ?? 0)) out.status = it.status;
  if (it.rating !== undefined && out.rating === undefined && out.status !== 'watchlist') out.rating = it.rating;
  if (it.year && !out.year) out.year = it.year;
  if (it.creators.length && !(out.creators || []).length) out.creators = it.creators;
  out.genres = genreList([...(out.genres || []), ...it.genres]);
  out.tags = union(out.tags, it.tags);
  return out;
}

/**
 * Imports one piece of a Letterboxd export (rows from readCsv; `file` from mediaSource) in one
 * write. Returns counts: { rows, added, updated, unchanged, watches, skipped }. About seven
 * queries for 100 rows.
 */
export async function importTitles(ctx, rows, file) {
  if (!['diary', 'ratings', 'watched', 'watchlist', 'list'].includes(file)) throw new ToolError(`Unknown Letterboxd file "${file}".`);
  if (rows.length > 200) throw new ToolError('Too many rows at once (200 at most).');
  const { store } = ctx;
  const today = localDate(ctx);
  const items = rows.map((r) => toItem(r, file)).filter((it) => it.name);

  const keys = [...new Set(items.map((it) => nameKey(it.name)).filter(Boolean))];
  const watchIds = items.map((it) => it.watch).filter(Boolean);
  const [byRef, sameKey, seen] = await Promise.all([
    store.findExternal(items.flatMap((it) => it.refs)),
    titlesByKey(store, keys),
    watchIds.length ? store.getMany(D, watchIds, { fields: [] }) : [],
  ]);
  const pool = new Map(sameKey.map((t) => [t.id, strip(t)]));
  const missing = [...byRef.values()].filter(([d, id]) => d === D && !pool.has(id)).map(([, id]) => id);
  if (missing.length) for (const t of await store.getMany(D, missing)) pool.set(t.id, strip(t));
  const refIds = new Map([...byRef].filter(([, [d]]) => d === D).map(([k, [, id]]) => [k, id]));
  const logged = new Set(seen.map((w) => w.id));
  const byKey = new Map();
  const addKey = (t) => byKey.set(t.key || nameKey(t.name), [...(byKey.get(t.key || nameKey(t.name)) || []), t.id]);
  for (const t of pool.values()) addKey(t);
  const fits = (t, year) => t.kind !== 'tv' && (!year || !t.year || t.year === year);

  const counts = { rows: rows.length, added: 0, updated: 0, unchanged: 0, watches: 0, skipped: rows.length - items.length };
  const before = new Map();
  const created = new Set();
  const watches = [];
  const ids = [];
  for (const it of items) {
    let id = it.refs.map(([s, x]) => refIds.get(`${s}:${x}`)).find((x) => x && pool.has(x));
    if (!id) {
      const candidates = (byKey.get(nameKey(it.name)) || []).map((x) => pool.get(x)).filter((t) => fits(t, it.year));
      id = (candidates.find((t) => t.year === it.year) || candidates[0])?.id;
    }
    let t;
    if (!id) {
      const name = it.name.replace(/\s*\(\d{4}\)$/, '');
      t = { id: newId('t_'), type: 'title', name, key: nameKey(name), kind: 'movie', genres: [], tags: [], added_date: it.added_date || today, imported_from: 'letterboxd' };
      created.add(t.id);
      counts.added++;
      addKey(t);
    } else {
      t = pool.get(id);
      if (!before.has(id) && !created.has(id)) before.set(id, JSON.stringify(t));
    }
    t = merge(t, it, created.has(t.id) && !pool.has(t.id));
    if (it.watch && !logged.has(it.watch)) {
      logged.add(it.watch);
      watches.push({
        id: it.watch, type: 'watch', date: it.date, parent: t.id, title_id: t.id, title_name: t.name, kind: t.kind || 'movie', finished: true,
        ...(it.rewatch ? { rewatch: true } : {}), ...(it.rating !== undefined ? { rating: it.rating } : {}), ...(it.tags.length ? { tags: it.tags } : {}),
        imported_from: 'letterboxd',
      });
      counts.watches++;
      t.watch_count = (t.watch_count || 0) + 1;
      if (!t.last_watched || it.date > t.last_watched) t.last_watched = it.date;
      if (!t.started_date || it.date < t.started_date) t.started_date = it.date;
      if (!it.rewatch && (!t.finished_date || it.date < t.finished_date) && t.status === 'finished') {
        t.finished_date = it.date;
        delete t.date_estimated;
      }
    }
    pool.set(t.id, t);
    for (const [s, x] of it.refs) {
      if (refIds.has(`${s}:${x}`)) continue;
      refIds.set(`${s}:${x}`, t.id);
      ids.push({ source: s, ext_id: x, to: [D, t.id] });
    }
  }
  const recs = [];
  for (const id of created) recs.push(pool.get(id));
  for (const [id, json] of before) {
    if (JSON.stringify(pool.get(id)) === json) counts.unchanged++;
    else {
      counts.updated++;
      recs.push(pool.get(id));
    }
  }
  const byCreator = recs.filter((t) => t.creators?.length && (created.has(t.id) || !JSON.parse(before.get(t.id) || '{}').creators?.length));
  const creators = byCreator.length ? await creatorChanges(store, byCreator.map((t) => ({ from: [D, t.id], names: t.creators, role: 'director' }))) : undefined;
  if (recs.length || watches.length || ids.length) await putWithPeople(store, D, [...recs, ...watches], creators, { ids });
  return counts;
}
