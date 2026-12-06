// Importing a library exported from Goodreads or StoryGraph (CSV), a piece at a time: the /books/import
// page reads a file with readCsv() (src/core/csv.js) and hands each piece of rows to importBooks().
//
// A row becomes a book like books_add would make it, and is never a duplicate: it is matched to a
// book already in the hub by its outside ids (ISBN, Goodreads id, StoryGraph id) first, then by
// title (`key`, in SQL) and author. A match is merged: missing details are filled in, genres and
// tags added, the status only moves forward (to read -> reading -> finished or dropped) and the
// rating is set only when the book has none. So importing the same file twice changes nothing.
//
//   Goodreads   Exclusive Shelf read / currently-reading / to-read; a shelf like "dnf" or
//               "abandoned" -> dropped. Other shelves -> genres when they name one, else tags.
//               My Rating 1-5 stars -> 2-10 (0 = not rated). "Title (Series, #2)" -> series.
//   StoryGraph  Read Status read / currently-reading / to-read / did-not-finish (dropped) / paused
//               (reading, tagged paused). Star Rating keeps quarter stars (4.25 -> 8.5).
//               Moods -> moods (StoryGraph's own words; any others -> tags), Pace -> pace,
//               Tags -> tags (or genres).
import { ToolError, localDate } from '../../core/tools.js';
import { newId } from '../../core/store.js';
import { putWithPeople } from '../../core/people.js';
import { asGenre, genreList } from '../../core/genres.js';
import { csvDate, csvList, csvInt } from '../../core/csv.js';
import { titleKey, splitSeriesTitle, seriesChanges } from '../../core/works.js';
import { normIsbn, checkRating, authorFits, normalized, linkChanges } from './index.js';
import { moodList, PACES } from './reading.js';

const D = 'books';
export const BOOK_SOURCES = { goodreads: 'Goodreads', storygraph: 'StoryGraph' };

/** Which export a header comes from: 'goodreads', 'storygraph', or null. */
export function booksSource(columns) {
  const has = (c) => columns.includes(c);
  if (has('Title') && has('Exclusive Shelf')) return 'goodreads';
  if (has('Title') && has('Read Status')) return 'storygraph';
  return null;
}

const DNF = /\b(dnf|did[\s-]*not[\s-]*finish(ed)?|abandon(ed)?|gave[\s-]*up|dropped|unfinished|not[\s-]*finished)\b/i;
const STATUS = { read: 'finished', 'currently-reading': 'reading', 'to-read': 'to_read', paused: 'reading' };
const RANK = { to_read: 0, reading: 1, finished: 2, dropped: 2 };
const MAX_TAGS = 10;

/** Star ratings (0.5-5, quarter stars too) on the 0-10 scale, one decimal: 4.25 -> 8.5. */
const fromStars = (v) => {
  const n = Number(String(v ?? '').trim());
  return String(v ?? '').trim() && Number.isFinite(n) && n > 0 && n <= 5 ? Math.round(n * 20) / 10 : undefined;
};

function formatOf(v) {
  const s = String(v ?? '').toLowerCase();
  if (/audio|audible/.test(s)) return 'audio';
  if (/kindle|ebook|e-book|digital|nook|epub|electronic/.test(s)) return 'ebook';
  if (/paperback|hardcover|hardback|mass market|print|board book|library binding/.test(s)) return 'print';
  return undefined;
}

/** Shelves, moods or tags as { genres, tags }: a value that names a genre is one, the rest are tags. */
function sortTags(values) {
  const genres = [];
  const tags = [];
  for (const v of values) {
    const g = asGenre(v);
    if (g) genres.push(g);
    else tags.push(v.replace(/[-_]+/g, ' ').trim());
  }
  return { genres: genreList(genres), tags: [...new Set(tags)].filter(Boolean).slice(0, MAX_TAGS) };
}

function goodreadsRow(r) {
  const { title, series, position } = splitSeriesTitle(r.Title);
  const exclusive = String(r['Exclusive Shelf'] || '').trim().toLowerCase();
  const shelves = csvList(r.Bookshelves);
  const dnf = DNF.test(exclusive) || shelves.some((s) => DNF.test(s));
  const status = dnf ? 'dropped' : STATUS[exclusive] || 'to_read';
  const stars = csvInt(r['My Rating']);
  const date = csvDate(r['Date Read']);
  return {
    title, series, series_position: position, status,
    author: r.Author,
    isbn: normIsbn(r.ISBN13) || normIsbn(r.ISBN),
    ext: r['Book Id'] ? [['goodreads', String(r['Book Id']).trim()]] : [],
    rating: stars && stars <= 5 ? stars * 2 : undefined,
    pages: csvInt(r['Number of Pages']),
    year: csvInt(r['Original Publication Year']) || csvInt(r['Year Published']),
    format: formatOf(r.Binding),
    added_date: csvDate(r['Date Added']),
    date,
    times_read: csvInt(r['Read Count']),
    ...sortTags([...shelves, exclusive].filter((s) => s && !STATUS[s] && !DNF.test(s))),
  };
}

function storygraphRow(r) {
  const { title, series, position } = splitSeriesTitle(r.Title);
  const readStatus = String(r['Read Status'] || '').trim().toLowerCase();
  const status = DNF.test(readStatus) ? 'dropped' : STATUS[readStatus] || 'to_read';
  const uid = String(r['ISBN/UID'] || '').trim();
  const isbn = normIsbn(uid);
  const { moods, other } = moodList(csvList(r.Moods));
  const sorted = sortTags([...csvList(r.Tags), ...other]);
  if (readStatus === 'paused') sorted.tags = [...new Set(['paused', ...sorted.tags])];
  const pace = String(r.Pace || '').trim().toLowerCase();
  return {
    title, series, series_position: position, status,
    author: String(r.Authors || '').split(/\s*,\s*/)[0],
    isbn,
    ext: uid && !isbn ? [['storygraph', uid]] : [],
    rating: fromStars(r['Star Rating']),
    format: formatOf(r.Format),
    added_date: csvDate(r['Date Added']),
    date: csvDate(r['Last Date Read']),
    times_read: csvInt(r['Read Count']),
    moods,
    pace: PACES.includes(pace) ? pace : undefined,
    ...sorted,
  };
}

const ROW = { goodreads: goodreadsRow, storygraph: storygraphRow };

/** The outside ids of an import row, as [source, ext_id] pairs. */
const refsOf = (it) => [...(it.isbn ? [['isbn', it.isbn]] : []), ...it.ext];

/** Library books with these title keys. One query per 90 keys. */
async function booksByKey(store, keys) {
  const chunks = [];
  for (let i = 0; i < keys.length; i += 90) chunks.push(keys.slice(i, i + 90));
  return (await Promise.all(chunks.map((c) => store.list(D, { type: 'book', where: { key: { in: c } }, all: true })))).flat();
}

/** Merge an import row into a book (a copy). The status only moves forward; a rating only fills a gap. */
function merge(book, it, today, isNew) {
  const b = { ...book };
  const forward = isNew || RANK[it.status] > RANK[b.status];
  if (forward) {
    b.status = it.status;
    if (it.status === 'finished') {
      delete b.page;
      if (it.date) b.finished_date = it.date;
      b.times_read = Math.max(b.times_read || 0, it.times_read || 1);
    }
    if (it.status === 'dropped' && it.date) b.dropped_date = it.date;
  } else if (it.status === b.status) {
    if (b.status === 'finished') {
      if (it.date && !b.finished_date) b.finished_date = it.date;
      if (it.times_read > (b.times_read || 0)) b.times_read = it.times_read;
    }
    if (b.status === 'dropped' && it.date && !b.dropped_date) b.dropped_date = it.date;
  }
  if (it.rating !== undefined && b.rating === undefined && b.status !== 'to_read') b.rating = checkRating(it.rating);
  for (const k of ['author', 'pages', 'year', 'format']) if (it[k] && !b[k]) b[k] = typeof it[k] === 'string' ? it[k].replace(/s+/g, ' ').trim() : it[k];
  if (isNew) b.added_date = it.added_date || today;
  b.genres = genreList([...(b.genres || []), ...it.genres]);
  b.tags = [...new Set([...(b.tags || []), ...it.tags])];
  if (it.moods?.length) b.moods = [...new Set([...(b.moods || []), ...it.moods])];
  if (it.pace && !b.pace) b.pace = it.pace;
  return normalized(b);
}

/**
 * Imports one piece of an export (rows from readCsv) into the library, in one write.
 * Returns counts: { rows, added, updated, unchanged, skipped }. About ten queries for 100 rows.
 */
export async function importBooks(ctx, rows, source) {
  const toItem = ROW[source];
  if (!toItem) throw new ToolError(`Unknown export "${source}": Goodreads or StoryGraph.`);
  if (rows.length > 200) throw new ToolError('Too many rows at once (200 at most).');
  const { store } = ctx;
  const today = localDate(ctx);
  const items = rows.map(toItem).filter((it) => it.title);

  // Who is already in the library: by outside id, then by title key.
  const keys = [...new Set(items.map((it) => titleKey(it.title)).filter(Boolean))];
  const [byRef, sameKey] = await Promise.all([store.findExternal(items.flatMap(refsOf)), booksByKey(store, keys)]);
  const pool = new Map(sameKey.map((b) => [b.id, b]));
  const missing = [...byRef.values()].filter(([d, id]) => d === D && !pool.has(id)).map(([, id]) => id);
  if (missing.length) for (const b of await store.getMany(D, missing)) pool.set(b.id, b);
  const byKey = new Map();
  const addKey = (b) => byKey.set(b.key || titleKey(b.title), [...(byKey.get(b.key || titleKey(b.title)) || []), b.id]);
  for (const b of pool.values()) addKey(b);
  const refIds = new Map([...byRef].filter(([, [d]]) => d === D).map(([k, [, id]]) => [k, id]));

  const counts = { rows: rows.length, added: 0, updated: 0, unchanged: 0, skipped: rows.length - items.length };
  const changed = new Map();
  const created = new Set();
  const ids = [];
  const series = [];
  for (const it of items) {
    const refs = refsOf(it);
    const key = titleKey(it.title);
    let id = refs.map(([s, x]) => refIds.get(`${s}:${x}`)).find((x) => x && pool.has(x));
    if (!id) id = (byKey.get(key) || []).find((x) => authorFits(pool.get(x), it.author));
    const isNew = !id;
    const current = isNew ? { id: newId('bk_'), type: 'book', title: it.title.trim(), imported_from: source } : pool.get(id);
    const { created_at, updated_at, device, ...plain } = current;
    const next = merge(plain, it, today, isNew);
    const same = !isNew && JSON.stringify(next) === JSON.stringify(normalized(plain));
    if (isNew) {
      created.add(next.id);
      counts.added++;
      addKey(next);
    } else if (same) {
      if (!changed.has(next.id)) counts.unchanged++;
    } else if (!created.has(next.id) && !changed.has(next.id)) counts.updated++;
    pool.set(next.id, next);
    if (!same || isNew) changed.set(next.id, next);
    for (const [s, x] of refs) {
      if (refIds.has(`${s}:${x}`)) continue; // known already (first wins)
      refIds.set(`${s}:${x}`, next.id);
      ids.push({ source: s, ext_id: x, to: [D, next.id] });
    }
    if (it.series && (!same || isNew)) series.push({ from: [D, next.id], name: it.series, position: it.series_position });
  }
  const recs = [...changed.values()];
  const [links, inSeries] = await Promise.all([recs.length ? linkChanges(store, recs) : [], series.length ? seriesChanges(store, D, series) : undefined]);
  if (recs.length || ids.length) await putWithPeople(store, D, recs, ...links, inSeries, { ids });
  return counts;
}
