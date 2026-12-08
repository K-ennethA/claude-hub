// Books: a reading list, what's being read (with page progress), finished books with 0-10
// ratings, and a taste profile for "what should I read next".
//
// Records (domain 'books'):
//   book { title, key, author?, status: to_read|reading|finished|dropped, rating?, pages?, page?, format? print|ebook|audio,
//          genres[], tags[], notes?, recommended_by?, priority? high|normal|low, year?, imported_from?,
//          added_date, started_date?, finished_date?, dropped_date?, date_estimated?, times_read?,
//          moods[]? (StoryGraph's vocabulary, ./reading.js), pace? slow|medium|fast }
//   series { name, key }   a book series (src/core/works.js); books are linked to it `in_series`
//   progress { date, parent, title, page?, read?, status? }   the reading log: one per update (./reading.js)
//   quote { date, parent, text, page?, note? }   a quote or highlight saved from the book
// progress and quote records are children of their book (`parent`): read by children with a
// limit, or grouped in SQL, never loaded whole; deleted with the book.
// key: titleKey(title), kept on every save so imports and adaptations match books in SQL.
// date_estimated: true when finished_date is a guess (the intake page's "read it recently").
// A book read before the owner used the hub has no finished_date and the tag READ_BEFORE_HUB.
// A dropped book (did not finish) keeps the page reached and dropped_date.
// Links: recommended_by -> a person (src/core/people.js); by -> its author, a creator; a series;
// titles in media point at a book with adaptation_of. Outside ids (external_ids): isbn (ISBN-13),
// goodreads, storygraph.
// Books are a catalog, so the tools that match names load them whole; books_list reads only the
// rows it shows, filtered and sorted in SQL. Answers stay small however big it gets: lists are
// capped per section with counts, and books_recommend checks ideas (`check`) instead of sending
// the library.
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { newId } from '../../core/store.js';
import { fold, search } from '../../core/search.js';
import { recommendedBy, putWithPeople, newPeople, peopleBackfill } from '../../core/people.js';
import { listInput, onLists, addedTo } from '../../core/lists.js';
import { goalsFor } from '../../core/goals.js';
import { canonGenre, genreList, genreMatches, genreBackfill } from '../../core/genres.js';
import { titleKey, splitBookRef, creatorChanges, seriesChanges, seriesOf, seriesPosition, nextInSeries, creatorsBackfill } from '../../core/works.js';
import { loadShelves, tasteProfile, lovedCreatorOf, bookLabel, titleLabel } from '../../core/taste.js';
import { recap } from './recap.js';
import { highlight, ordinal } from '../../core/highlight.js';
import { MOODS, PACES, moodList, moodsIn, dayOf, progressRecord, statsTool } from './reading.js';

export { titleKey };
export { readingStats, readingSummary } from './reading.js';

const D = 'books';
const STATUSES = ['to_read', 'reading', 'finished', 'dropped'];
const FORMATS = ['print', 'ebook', 'audio'];
const PRIORITIES = ['high', 'normal', 'low'];

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));
const toList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : String(v).split(/[,;\n]/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
const union = (a = [], b = []) => [...new Set([...a, ...b])];

/** A rating on the 0-10 scale, kept to one decimal (StoryGraph's 4.25 stars is 8.5). */
export function checkRating(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 10) throw new ToolError(`rating must be 0-10 (convert other scales: 4/5 stars = 8), got "${v}"`);
  return Math.round(n * 10) / 10;
}

export function checkPositive(v, field) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new ToolError(`${field} must be a whole number, got "${v}"`);
  return n;
}

/**
 * An ISBN as ISBN-13 digits, or undefined when it is not one (check digit included, so another
 * kind of id with 10 or 13 digits is not taken for one). Accepts ISBN-10 (converted), hyphens and
 * spaces, and Goodreads' ="0441172717" spreadsheet quoting.
 */
export function normIsbn(v) {
  const s = String(v ?? '').toUpperCase().replace(/[^0-9X]/g, '');
  const check13 = (core) => (10 - ([...core].reduce((n, d, i) => n + Number(d) * (i % 2 ? 3 : 1), 0) % 10)) % 10;
  if (/^97[89]\d{10}$/.test(s)) return check13(s.slice(0, 12)) === Number(s[12]) ? s : undefined;
  if (/^\d{9}[\dX]$/.test(s)) {
    const sum = [...s].reduce((n, d, i) => n + (d === 'X' ? 10 : Number(d)) * (10 - i), 0);
    if (sum % 11) return undefined;
    const core = `978${s.slice(0, 9)}`;
    return core + check13(core);
  }
  return undefined;
}

const loadBooks = (ctx) => ctx.store.list(D, { type: 'book', all: true });

/** The library, for pages that show it next to other books. `fields` keeps the rows small. */
export const loadLibrary = (ctx, fields) => ctx.store.list(D, { type: 'book', all: true, fields });

/** Whether a book's author fits the one asked for (either missing fits; partial names fit). */
export const authorFits = (b, author) => !author || !b.author || titleKey(b.author).includes(titleKey(author)) || titleKey(author).includes(titleKey(b.author));

/** Find one book by id or title (partial ok). Throws with candidates when ambiguous; null when nothing is close. */
export function findBook(books, query, { author } = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new ToolError('Say which book (a title or id).');
  const byId = books.find((b) => b.id === q);
  if (byId) return byId;
  const k = titleKey(q);
  const fits = (b) => authorFits(b, author);
  const exact = books.filter((b) => titleKey(b.title) === k && fits(b));
  if (exact.length === 1) return exact[0];
  const partial = exact.length ? exact : books.filter((b) => k.length >= 3 && titleKey(b.title).includes(k) && fits(b));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new ToolError(`"${q}" matches ${partial.length} books: ${partial.slice(0, 6).map((b) => `${b.title}${b.author ? ` by ${b.author}` : ''} (id ${b.id})`).join('; ')}. Use the id.`);
  }
  return null;
}

const hasPage = (b) => (b.status === 'reading' || b.status === 'dropped') && b.page;

function progressOf(b) {
  if (!hasPage(b)) return undefined;
  const where = b.pages ? `page ${b.page} of ${b.pages} (${Math.min(100, Math.round((100 * b.page) / b.pages))}%)` : `page ${b.page}`;
  return b.status === 'dropped' ? `stopped at ${where}` : where;
}

const percentOf = (b) => (hasPage(b) && b.pages ? Math.min(100, Math.round((100 * b.page) / b.pages)) : undefined);

export function bookView(b) {
  return clean({
    id: b.id, title: b.title, author: b.author, status: b.status, rating: b.rating, pages: b.pages, page: hasPage(b) ? b.page : undefined,
    progress: progressOf(b), percent: percentOf(b),
    format: b.format, genres: b.genres, tags: b.tags, moods: b.moods, pace: b.pace, priority: b.priority && b.priority !== 'normal' ? b.priority : undefined,
    recommended_by: b.recommended_by, notes: b.notes, added_date: b.added_date, started_date: b.started_date, finished_date: b.finished_date,
    dropped_date: b.status === 'dropped' ? b.dropped_date : undefined,
    date_estimated: b.date_estimated || undefined, times_read: b.times_read > 1 ? b.times_read : undefined,
  });
}

// ---------------------------------------------------------------- quotes

const QUOTE_MAX = 2000;
const cut = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** A quote record from books_update's `quote` (text, or { text, page, note }), or undefined. */
function quoteRecord(book, arg, day) {
  if (arg === undefined || arg === null || arg === '') return undefined;
  const q = typeof arg === 'string' ? { text: arg } : arg;
  const text = String(q.text ?? q.quote ?? '').trim();
  if (!text) throw new ToolError('quote needs its text: a string, or { text, page, note }.');
  if (text.length > QUOTE_MAX) throw new ToolError(`That quote is ${text.length} characters; save at most ${QUOTE_MAX}.`);
  return clean({ id: newId('q_'), type: 'quote', date: day, parent: book.id, text, page: checkPositive(q.page, 'quote page'), note: q.note ? String(q.note).trim() : undefined });
}

const quoteView = (q, title, max = 500) => clean({ id: q.id, book: title, page: q.page, text: cut(q.text, max), note: q.note, date: q.date });

/** Apply a status change with the dates that go with it. A dropped book keeps its page (where they stopped). */
export function withStatus(book, status, today) {
  const b = { ...book, status };
  if (status === 'reading' && !b.started_date) b.started_date = today;
  if (status === 'finished') {
    if (book.status !== 'finished') b.times_read = (book.times_read || 0) + 1;
    b.finished_date = today;
    b.page = null;
    delete b.date_estimated;
  }
  if (status === 'dropped') b.dropped_date = today;
  return b;
}

/** A book as stored: its key from the title, genres in the shared vocabulary. */
export const normalized = (b) => clean({ ...b, key: titleKey(b.title), genres: b.genres ? genreList(b.genres) : undefined });

/**
 * The links a write of some books implies, as changes for putWithPeople: each author as a
 * creator (`by`; `replaceAuthor` for an edit), and titles whose based_on names one of these books
 * (`adaptation_of`). Two queries at most (one more per 90 books).
 */
export async function linkChanges(store, books, { replaceAuthor = false } = {}) {
  return Promise.all([
    creatorChanges(store, books.filter((b) => b.author || replaceAuthor).map((b) => ({ from: [D, b.id], names: b.author, role: 'author', replace: replaceAuthor }))),
    adaptationChanges(store, books),
  ]);
}

/** `adaptation_of` links from titles whose based_on names one of these books. One query per 90 books. */
async function adaptationChanges(store, books) {
  const keys = [...new Set(books.map((b) => b.key || titleKey(b.title)))];
  const chunks = [];
  for (let i = 0; i < keys.length; i += 90) chunks.push(keys.slice(i, i + 90));
  const titles = (await Promise.all(chunks.map((c) => store.list('media', { type: 'title', where: { based_on_key: { in: c } }, fields: ['based_on', 'based_on_key'], all: true })))).flat();
  const link = [];
  for (const t of titles) {
    const { author } = splitBookRef(t.based_on);
    const book = books.find((b) => (b.key || titleKey(b.title)) === t.based_on_key && authorFits(b, author));
    if (book) link.push({ from: ['media', t.id], rel: 'adaptation_of', to: [D, book.id] });
  }
  return { link };
}

/** Changes for a book's series (`series`, `series_position` arguments), or undefined when not given. */
async function seriesArgs(store, id, args) {
  if (args.series === undefined) return undefined;
  return seriesChanges(store, D, [{ from: [D, id], name: args.series, position: args.series_position }]);
}

const BOOK_INPUT = {
  author: { type: 'string', description: 'Author. Fill in from your own knowledge if they don\'t say it.' },
  pages: { type: ['integer', 'null'], description: 'Page count (from your knowledge; helps show progress). null clears it.' },
  format: { type: 'string', enum: FORMATS },
  genres: { type: ['array', 'string'], items: { type: 'string' }, description: 'Genres, lowercase, e.g. ["literary fiction","sci-fi"]. Fill in from your own knowledge.' },
  tags: { type: ['array', 'string'], items: { type: 'string' }, description: 'e.g. "book club", "cozy", "re-read"' },
  moods: { type: ['array', 'string'], items: { type: 'string' }, description: `Its moods, from your knowledge: ${MOODS.join(', ')}. Other words become tags.` },
  pace: { type: 'string', enum: PACES, description: 'How fast it reads (from your knowledge).' },
  notes: { type: 'string' },
  recommended_by: { type: 'string', description: 'Who suggested it, e.g. "Sam" (linked to that person) or "book club".' },
  priority: { type: 'string', enum: PRIORITIES },
  series: { type: 'string', description: 'The series it belongs to, e.g. "The Expanse" (from your knowledge). Empty string takes it out of its series.' },
  series_position: { type: 'number', description: 'Its number in the series (1, 2, 2.5).' },
  isbn: { type: 'string', description: 'ISBN-10 or ISBN-13, if known: the same ISBN never makes two books.' },
};

// ---------------------------------------------------------------- books_add

const add = defineTool({
  name: 'books_add',
  description:
    'Add a book to the owner\'s library: their to-read list ("add Project Hail Mary to my reading list", "Sam recommended Piranesi"), or one they are reading or finished (pass status; with a rating for finished). ' +
    'If the book is already there (same ISBN, or same title and author) it is updated instead (genres/tags/moods merged). Always pass author, pages, genres, moods and pace from your own knowledge, and series/series_position for a book in a series. Returns { action: created|updated, book }.',
  input: {
    title: { type: 'string', description: 'Book title (or an existing book id)' },
    status: { type: 'string', enum: STATUSES, description: 'Default to_read for a new book.' },
    rating: { type: 'number', description: '0-10, for finished books (one decimal ok).' },
    ...BOOK_INPUT,
    list: listInput(),
  },
  required: ['title'],
  handler: async (args, ctx) => {
    const today = localDate(ctx);
    const rating = checkRating(args.rating);
    const pages = checkPositive(args.pages ?? undefined, 'pages');
    const isbn = args.isbn ? normIsbn(args.isbn) : undefined;
    if (args.isbn && !isbn) throw new ToolError(`"${args.isbn}" is not an ISBN (10 or 13 digits).`);
    const [books, byIsbn] = await Promise.all([loadBooks(ctx), isbn ? ctx.store.findExternal([['isbn', isbn]]) : null]);
    const isbnRef = byIsbn?.get(`isbn:${isbn}`);
    const existing = (isbnRef && books.find((b) => b.id === isbnRef[1])) || findBook(books, args.title, { author: args.author });
    const ids = (id) => ({ ids: isbn ? [{ source: 'isbn', ext_id: isbn, to: [D, id] }] : [] });
    const mood = moodList(args.moods);
    if (!existing) {
      let b = clean({
        id: newId('bk_'), type: 'book', title: args.title.trim(), author: args.author?.trim(), status: 'to_read', rating, pages,
        format: args.format, genres: genreList(args.genres), tags: union(toList(args.tags), mood.other), moods: mood.moods, pace: args.pace,
        notes: args.notes, recommended_by: args.recommended_by, priority: args.priority, added_date: today,
      });
      if (args.status && args.status !== 'to_read') b = withStatus(b, args.status, today);
      b = normalized(b);
      const [rb, links, series, lists] = await Promise.all([
        recommendedBy(ctx.store, [D, b.id], args.recommended_by),
        linkChanges(ctx.store, [b]),
        seriesArgs(ctx.store, b.id, args),
        onLists(ctx.store, [D, b.id], args.list),
      ]);
      const logged = progressRecord(undefined, b, today);
      const [saved] = await putWithPeople(ctx.store, D, logged ? [b, logged] : [b], rb, ...links, series, ids(b.id), lists);
      return clean({ action: 'created', book: bookView(saved), new_people: newPeople(rb), added_to: addedTo(lists) });
    }
    if (ctx.grant) {
      // Through a share link, an add only puts the owner's book on the list: its own fields stay theirs.
      const lists = await onLists(ctx.store, [D, existing.id], args.list);
      if (lists.link.length) await putWithPeople(ctx.store, D, [], lists);
      return clean({ action: 'unchanged', book: bookView(existing), added_to: addedTo(lists) });
    }
    let b = { ...existing };
    for (const k of ['author', 'format', 'recommended_by', 'priority']) if (args[k] && !b[k]) b[k] = args[k];
    if (pages !== undefined) b.pages = pages;
    if (args.genres !== undefined) b.genres = union(b.genres, genreList(args.genres));
    if (args.tags !== undefined || mood.other.length) b.tags = union(b.tags, [...toList(args.tags), ...mood.other]);
    if (mood.moods.length) b.moods = union(b.moods, mood.moods);
    if (args.pace) b.pace = args.pace;
    if (args.notes && !(b.notes || '').includes(args.notes)) b.notes = b.notes ? `${b.notes}\n${args.notes}` : args.notes;
    let note;
    if (args.status && args.status !== b.status) {
      if (args.status === 'to_read' && ['reading', 'finished'].includes(b.status)) note = `Already ${b.status === 'reading' ? 'being read' : 'finished'}; status kept.`;
      else b = withStatus(b, args.status, today);
    }
    if (rating !== undefined) b.rating = rating;
    const { created_at, updated_at, device, ...rest } = b;
    const rec = normalized(clean(rest));
    const logged = progressRecord(existing, rec, today);
    // A recommender is only filled in when the book has none, like the other details.
    const [rb, links, series, lists] = await Promise.all([
      recommendedBy(ctx.store, [D, b.id], existing.recommended_by ? undefined : args.recommended_by || undefined),
      linkChanges(ctx.store, [rec]),
      seriesArgs(ctx.store, b.id, args),
      onLists(ctx.store, [D, b.id], args.list),
    ]);
    const [saved] = await putWithPeople(ctx.store, D, logged ? [rec, logged] : [rec], rb, ...links, series, ids(b.id), lists);
    return clean({ action: 'updated', book: bookView(saved), new_people: newPeople(rb), added_to: addedTo(lists), note });
  },
});

// ---------------------------------------------------------------- many at once (the intake page)

export const READ_BEFORE_HUB = 'read before hub';

/**
 * Library books by title key, so many titles can be matched in one pass. `matchBook(index, title, author)`
 * finds the book with exactly that title (case, punctuation and "the" ignored) and a fitting author.
 * Unlike books_add it never matches part of a title, so "Dune" is not "Dune Messiah".
 */
export function bookIndex(books) {
  const m = new Map();
  for (const b of books) {
    const k = titleKey(b.title);
    m.set(k, [...(m.get(k) || []), b]);
  }
  return m;
}
export const matchBook = (index, title, author) => (index.get(titleKey(title)) || []).find((b) => authorFits(b, author));

/**
 * Add or update many books in one write: one load and one commit.
 * Each item: { title, author?, pages?, genres?, status?: 'finished'|'to_read', when?: 'recent'|'earlier', rating? }.
 * - finished + recent: finished today with date_estimated: true (the date is a guess).
 * - finished + earlier (or a rating alone, for a book not in the library): finished with no
 *   finished_date, so it is not counted in this year's stats, and tagged READ_BEFORE_HUB.
 * - to_read: added to the reading list; a book already in the library keeps its status.
 * - rating: saved on finished or dropped books.
 * Like books_add, an existing book is updated, never duplicated: author and pages are filled in
 * when missing and genres merged. Books with nothing to change are not written.
 * Returns { read, to_read, rated, saved }.
 */
export async function addBooks(ctx, items) {
  if (items.length > 300) throw new ToolError('Too many books at once (300 at most).');
  const today = localDate(ctx);
  const index = bookIndex(await loadBooks(ctx));
  const changed = new Map();
  const counts = { read: 0, to_read: 0, rated: 0 };
  for (const it of items) {
    const title = String(it.title ?? '').trim();
    if (!title) continue;
    const rating = checkRating(it.rating);
    const pages = checkPositive(it.pages, 'pages');
    const found = matchBook(index, title, it.author);
    const status = it.status || (rating !== undefined && !found ? 'finished' : undefined);
    if (!found && status !== 'finished' && status !== 'to_read') continue;
    let b;
    if (found) {
      const { created_at, updated_at, device, ...rest } = changed.get(found.id) || found;
      b = rest;
    } else {
      b = { id: newId('bk_'), type: 'book', title, status: 'to_read', added_date: today };
    }
    const before = JSON.stringify(b);
    let counted = false;
    if (status === 'finished' && b.status !== 'finished') {
      b = withStatus(b, 'finished', today);
      if (it.when === 'recent') b.date_estimated = true;
      else {
        delete b.finished_date;
        b.tags = union(b.tags, [READ_BEFORE_HUB]);
      }
      counts.read++;
      counted = true;
    } else if (status === 'to_read' && !found) {
      counts.to_read++;
      counted = true;
    }
    if (rating !== undefined && rating !== b.rating && ['finished', 'dropped'].includes(b.status)) {
      b.rating = rating;
      if (!counted) counts.rated++;
    }
    if (found && JSON.stringify(b) === before) continue;
    if (it.author && !b.author) b.author = String(it.author).trim();
    if (pages !== undefined && !b.pages) b.pages = pages;
    if (it.genres !== undefined) b.genres = union(b.genres, genreList(it.genres));
    b = normalized(clean(b));
    changed.set(b.id, b);
    if (!found) index.set(titleKey(title), [...(index.get(titleKey(title)) || []), b]);
  }
  const recs = [...changed.values()];
  const saved = recs.length ? await putWithPeople(ctx.store, D, recs, ...(await linkChanges(ctx.store, recs))) : [];
  return { ...counts, saved: saved.map(bookView) };
}

// ---------------------------------------------------------------- books_update

const update = defineTool({
  name: 'books_update',
  echo: ['book'],
  description:
    'Update a book: reading progress ("I\'m on page 120 of Dune", "halfway through"), start or finish it ("finished Piranesi, a 9"), drop it (did not finish: the page they stopped at is kept), rate it, or fix details. ' +
    'Setting page or percent marks it as reading, unless status says otherwise (status dropped with page = stopped there); reaching the last page does not finish it unless status is finished. ' +
    'Each page update or start/finish is kept in a dated reading log (reading days, pages per month and streaks in books_stats); date says when it happened if not today. ' +
    'quote saves a quote or highlight from the book ("save this line from page 52 of Piranesi"); books_list {quotes} finds them. Name can be partial or an id. Returns a message (progress, anything notable) and the book id, or the quote saved.',
  input: {
    book: { type: 'string', description: 'Title (partial ok) or id' },
    status: { type: 'string', enum: STATUSES },
    page: { type: 'integer', description: 'Current page (or where they stopped, with status dropped)' },
    percent: { type: 'number', description: 'Progress 0-100, when they give a percentage (needs pages to turn into a page)' },
    rating: { type: ['number', 'null'], description: '0-10 (one decimal ok), or null to clear' },
    date: { type: 'string', description: 'When they read, started, finished or dropped it: YYYY-MM-DD or "yesterday". Default today.' },
    quote: { type: ['string', 'object'], description: 'A quote or highlight to save: the text, or { text, page, note }. The quote\'s page is not their reading progress.' },
    title: { type: 'string', description: 'Rename to this' },
    ...BOOK_INPUT,
  },
  required: ['book'],
  handler: async (args, ctx) => {
    const today = dayOf(args.date, ctx);
    const found = findBook(await loadBooks(ctx), args.book);
    if (!found) throw new ToolError(`No book called "${args.book}" in the library. Add it with books_add.`);
    const quote = quoteRecord(found, args.quote, today);
    if (quote && Object.keys(args).every((k) => ['book', 'quote', 'date'].includes(k) || args[k] === undefined)) {
      // Only a quote: the book itself is not rewritten.
      const saved = await ctx.store.put(D, quote);
      return { quote: quoteView(saved, found.title, 160), book: clean({ id: found.id, title: found.title, author: found.author }) };
    }
    const isbn = args.isbn ? normIsbn(args.isbn) : undefined;
    if (args.isbn && !isbn) throw new ToolError(`"${args.isbn}" is not an ISBN (10 or 13 digits).`);
    let b = { ...found };
    if (args.title) b.title = args.title.trim();
    for (const k of ['author', 'format', 'recommended_by', 'priority', 'notes', 'pace']) if (args[k] !== undefined) b[k] = args[k];
    if (args.pages === null) delete b.pages;
    else if (args.pages !== undefined) b.pages = checkPositive(args.pages, 'pages');
    if (args.genres !== undefined) b.genres = genreList(args.genres);
    const mood = moodList(args.moods);
    if (args.moods !== undefined) b.moods = mood.moods;
    if (args.tags !== undefined || mood.other.length) b.tags = union(args.tags !== undefined ? toList(args.tags) : b.tags, mood.other);
    let page = checkPositive(args.page, 'page');
    if (page === undefined && args.percent !== undefined) {
      const p = Number(args.percent);
      if (!Number.isFinite(p) || p < 0 || p > 100) throw new ToolError('percent must be 0-100');
      page = b.pages ? Math.round((p / 100) * b.pages) : undefined;
    }
    if (page !== undefined) {
      b.page = page;
      if (!args.status && b.status !== 'reading') b = withStatus(b, 'reading', today);
    }
    if (args.status && args.status !== found.status) b = withStatus(b, args.status, today);
    if (args.status === 'reading' && found.status === 'finished') b.page = page ?? null; // a re-read starts over
    if (args.rating !== undefined) b.rating = args.rating === null ? null : checkRating(args.rating);
    const { created_at, updated_at, device, ...rest } = b;
    for (const k of Object.keys(rest)) if (rest[k] === null) delete rest[k];
    const rec = normalized(clean(rest));
    const authorChanged = args.author !== undefined && (args.author || '') !== (found.author || '');
    const [rb, links, series] = await Promise.all([
      recommendedBy(ctx.store, [D, found.id], args.recommended_by),
      authorChanged || rec.key !== found.key ? linkChanges(ctx.store, [rec], { replaceAuthor: authorChanged }) : [],
      seriesArgs(ctx.store, found.id, args),
    ]);
    const ids = isbn ? { ids: [{ source: 'isbn', ext_id: isbn, to: [D, found.id] }] } : undefined;
    const logged = progressRecord(found, rec, today);
    const [saved] = await putWithPeople(ctx.store, D, [rec, logged, quote].filter(Boolean), rb, ...links, series, ids);
    const out = clean({
      book: bookView(saved),
      pages_read: logged?.read,
      quote: quote ? quoteView(quote, rec.title, 160) : undefined,
      new_people: newPeople(rb),
      note: args.percent !== undefined && !found.pages && !args.pages ? 'No page count is known, so the percentage could not be saved as a page. Pass pages too.' : undefined,
    });
    // A yearly count only when a book is finished: one query.
    const finished = saved.status === 'finished' && found.status !== 'finished';
    const year = finished && saved.finished_date ? saved.finished_date.slice(0, 4) : undefined;
    const thisYear = year ? await ctx.store.count(D, { type: 'book', where: { status: 'finished', finished_date: { gte: `${year}-01-01`, lte: `${year}-12-31` } } }) : 0;
    out.message = bookMessage(found, out.book, out.pages_read, thisYear);
    return out;
  },
});

/** "Piranesi: page 120 of 272 (44%), 30 pages read." / "Finished Piranesi, 9/10." plus one highlight. */
function bookMessage(before, b, read, thisYear) {
  const half = (x) => x.pages && x.page !== undefined && x.page >= x.pages / 2;
  let line;
  if (b.status === 'finished' && before.status !== 'finished') line = `Finished ${b.title}${b.rating !== undefined ? `, ${b.rating}/10` : ''}.`;
  else if (b.status === 'dropped' && before.status !== 'dropped') line = `Stopped ${b.title}${b.page !== undefined ? ` at page ${b.page}` : ''}.`;
  else if (b.status === 'reading' && before.status !== 'reading') line = `Started ${b.title}${b.progress ? `: ${b.progress}` : ''}.`;
  else if (b.progress && b.page !== before.page) line = `${b.title}: ${b.progress}${read > 0 ? `, ${read} pages read` : ''}.`;
  else if (b.rating !== undefined && b.rating !== before.rating) line = `Rated ${b.title} ${b.rating}/10.`;
  else line = `Updated ${b.title}.`;
  const h = highlight(
    thisYear ? `Your ${ordinal(thisYear)} book this year` : '',
    b.status === 'reading' && half(b) && !half(before) && b.page < b.pages ? 'Halfway through' : '',
  );
  return h ? `${line} ${h}` : line;
}

// ---------------------------------------------------------------- books_list

// Each section's rows carry what that section is for (the /books page uses the same fields).
const ROWS = {
  reading: (b) => clean({ id: b.id, title: b.title, author: b.author, page: b.page, pages: b.pages, progress: progressOf(b), percent: percentOf(b), format: b.format, started_date: b.started_date }),
  to_read: (b) => clean({ id: b.id, title: b.title, author: b.author, pages: b.pages, genres: b.genres, priority: b.priority && b.priority !== 'normal' ? b.priority : undefined, recommended_by: b.recommended_by }),
  finished: (b) => clean({ id: b.id, title: b.title, author: b.author, rating: b.rating, finished_date: b.finished_date, date_estimated: b.date_estimated || undefined, pages: b.pages }),
  dropped: (b) => clean({ id: b.id, title: b.title, author: b.author, rating: b.rating, progress: progressOf(b), dropped_date: b.dropped_date }),
};

// How each section is ordered, in SQL (`order`) and in code (`cmp`, for text searches). `sort`
// replaces the section's own order.
const by = (field, desc = true) => ({ order: [{ by: field, desc }], cmp: (a, b) => cmpValues(a[field], b[field], desc) });
function cmpValues(x, y, desc) {
  if (x === y) return 0;
  if (x === undefined || x === null) return 1; // missing last, as SQL does for DESC
  if (y === undefined || y === null) return -1;
  return (x < y ? -1 : 1) * (desc ? -1 : 1);
}
const PRIO = { high: 0, low: 2 };
const SECTION_ORDER = {
  reading: by('started_date'),
  to_read: {
    order: [{ by: 'priority', rank: ['high', '*', 'low'] }, { by: 'added_date' }],
    cmp: (a, b) => (PRIO[a.priority] ?? 1) - (PRIO[b.priority] ?? 1) || cmpValues(a.added_date, b.added_date, true),
  },
  finished: by('finished_date'),
  dropped: by('dropped_date'),
};
const SORTS = {
  rating: by('rating'),
  title: { order: [{ by: 'key', desc: false }], cmp: (a, b) => titleKey(a.title).localeCompare(titleKey(b.title)) },
  added: by('added_date'),
  pages: by('pages', false),
  finished: by('finished_date'),
};

const list = defineTool({
  name: 'books_list',
  description:
    'The owner\'s books: what they are reading (with progress), their to-read list, and finished books (newest first) with ratings. ' +
    '"What am I reading?", "what\'s on my reading list?", "what did I read this year?", "fantasy I rated 8+", "what have I read by Le Guin?", "short books on my list". ' +
    'Filters (all optional, combined): query (title, author, genre, tag), author, genre ("fantasy" also matches "urban fantasy"), min_rating, since (finished on or after). ' +
    'sort: rating, title, added, pages (shortest first) or finished, instead of each section\'s own order. ' +
    'Returns { counts, this_year: { finished, pages }, goals? (reading goals and their pace), reading, to_read, finished, dropped?, more? }: counts are full section sizes for the filters, each section ' +
    'shows up to `limit` books (default 10; "more" says which sections were cut). For one section, pass status; dropped (did not finish) only when asked. ' +
    'quotes: true lists saved quotes instead (newest first; with query, those containing the words; with book, one book\'s): { quotes [{ id, book, page, text, note, date }], total }.',
  input: {
    quotes: { type: 'boolean', description: 'List saved quotes and highlights instead of books.' },
    book: { type: 'string', description: 'With quotes: only this book\'s (title or id).' },
    status: { type: 'string', enum: ['all', ...STATUSES], description: 'Default all (dropped only when asked).' },
    query: { type: 'string', description: 'Words in the title, author, genres or tags' },
    author: { type: 'string', description: 'Author, or part of the name ("Le Guin")' },
    genre: { type: 'string', description: 'e.g. "sci-fi", "fantasy", "non-fiction"' },
    min_rating: { type: 'number', description: '0-10: only books rated at least this' },
    since: { type: 'string', description: 'Finished on or after this day (YYYY-MM-DD)' },
    sort: { type: 'string', enum: Object.keys(SORTS), description: 'Order within each section. Default: reading by start, to-read by priority then newest, finished newest first.' },
    limit: { type: 'integer', description: 'Per section. Default 10, at most 100.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    if (args.quotes || args.book) return listQuotes(args, ctx);
    const limit = Math.min(100, Math.max(1, args.limit ?? 10));
    const year = localDate(ctx).slice(0, 4);
    const want = args.status && args.status !== 'all' ? [args.status] : ['reading', 'to_read', 'finished'];
    const where = {};
    if (args.genre) where.genres = { has_contains: canonGenre(args.genre) };
    if (args.min_rating !== undefined) where.rating = { gte: checkRating(args.min_rating) };
    const finishedSince = args.since ? { finished_date: { gte: args.since } } : {};
    const sectionWhere = (s) => ({ ...where, status: s, ...(s === 'finished' ? finishedSince : {}) });
    const orderOf = (s) => (args.sort ? SORTS[args.sort] : SECTION_ORDER[s]);
    // This year's count is about all books, whatever the filters.
    const thisYear = ctx.store.group(D, { type: 'book', where: { status: 'finished', finished_date: { gte: `${year}-01-01`, lt: `${Number(year) + 1}-01-01` } }, sum: ['pages'] });

    const out = { counts: {} };
    const more = [];
    const text = [args.query, args.author].filter(Boolean).join(' ').trim();
    let capped = false;
    if (text) {
      // Words prefiltered in SQL (accents ignored), then the whole phrase checked here.
      const found = await ctx.store.find(D, { type: 'book', text, where: { ...where, status: { in: want } }, limit: 200 });
      capped = found.length === 200;
      const q = args.query ? titleKey(args.query) : '';
      const a = args.author ? fold(args.author).trim() : '';
      const hits = found.filter((b) => (!q || titleKey([b.title, b.author, ...(b.genres || []), ...(b.tags || [])].join(' ')).includes(q)) && (!a || fold(b.author).includes(a)));
      for (const s of want) {
        const rows = hits.filter((b) => b.status === s && (s !== 'finished' || !args.since || (b.finished_date || '') >= args.since)).sort(orderOf(s).cmp);
        out.counts[s] = rows.length;
        out[s] = rows.slice(0, limit).map(ROWS[s]);
        if (rows.length > limit) more.push(`${s}: showing ${limit} of ${rows.length}`);
      }
    } else {
      // Counts per status and each section's first rows, all in SQL.
      const [counts, finishedCount, ...sections] = await Promise.all([
        ctx.store.group(D, { type: 'book', by: 'status', where }),
        args.since && want.includes('finished') ? ctx.store.count(D, { type: 'book', where: sectionWhere('finished') }) : null,
        ...want.map((s) => ctx.store.list(D, { type: 'book', where: sectionWhere(s), order: orderOf(s).order, limit })),
      ]);
      want.forEach((s, i) => {
        const n = s === 'finished' && finishedCount !== null ? finishedCount : counts.find((g) => g.key === s)?.count ?? 0;
        out.counts[s] = n;
        out[s] = sections[i].map(ROWS[s]);
        if (n > limit) more.push(`${s}: showing ${limit} of ${n}`);
      });
    }
    const [y] = await thisYear;
    out.this_year = { finished: y?.count ?? 0, pages: y?.sum?.pages ?? 0 };
    const goals = await goalsFor(ctx, D, timelineEntries);
    if (goals) out.goals = goals;
    if (more.length) out.more = `${more.join('; ')}. Pass status and a bigger limit for more.`;
    if (capped) out.note = 'The search matched over 200 books; counts are for the first 200. Narrow it with more words or a filter.';
    return out;
  },
});

/**
 * Saved quotes, newest first: of one book (`book`), containing words (`query`: found in SQL,
 * ranked here), or all. A page of `limit` (default 10) and the total. Two or three queries.
 */
async function listQuotes(args, ctx) {
  const limit = Math.min(50, Math.max(1, args.limit ?? 10));
  let book;
  if (args.book) {
    book = findBook(await loadLibrary(ctx, ['title', 'author']), args.book);
    if (!book) throw new ToolError(`No book called "${args.book}" in the library.`);
  }
  const q = { type: 'quote', parent: book?.id };
  let rows;
  let total;
  if (args.query) {
    const found = await ctx.store.find(D, { ...q, text: args.query, limit: 200 });
    const ranked = search(found, { query: args.query, fields: ['text', 'note'], limit: 200 });
    total = ranked.length;
    rows = ranked.slice(0, limit);
  } else {
    [rows, total] = await Promise.all([ctx.store.list(D, { ...q, limit }), ctx.store.count(D, q)]);
  }
  const titles = book ? new Map([[book.id, book.title]]) : new Map((await ctx.store.getMany(D, rows.map((r) => r.parent), { fields: ['title'] })).map((b) => [b.id, b.title]));
  return clean({
    quotes: rows.map((r) => quoteView(r, book ? undefined : titles.get(r.parent))),
    book: book ? clean({ id: book.id, title: book.title, author: book.author }) : undefined,
    total,
    more: total > rows.length ? `showing ${rows.length} of ${total}; pass limit (up to 50) or a query for more` : undefined,
    note: !total ? (args.query ? `No saved quote has "${args.query}".` : 'No quotes saved yet: books_update with quote saves one.') : undefined,
  });
}

// ---------------------------------------------------------------- books_remove

const remove = defineTool({
  name: 'books_remove',
  description:
    'Delete a book from the library (mistakes, duplicates, "take X off my list"), with its reading log and quotes; or one saved quote by quote_id. ' +
    'If they gave up on a book, prefer books_update with status dropped, so their taste history keeps it.',
  input: {
    book: { type: 'string', description: 'Title or id' },
    quote_id: { type: 'string', description: 'Id of one saved quote (from books_list quotes) to delete instead.' },
  },
  handler: async (args, ctx) => {
    if (!!args.book === !!args.quote_id) throw new ToolError('Pass exactly one of book or quote_id.');
    if (args.quote_id) {
      const q = await ctx.store.get(D, args.quote_id);
      if (!q || q.type !== 'quote') throw new ToolError(`No saved quote with id ${args.quote_id}. books_list {quotes: true} lists them.`);
      await ctx.store.remove(D, q.id);
      return { removed: 'quote', quote: quoteView(q, undefined, 160) };
    }
    const b = findBook(await loadBooks(ctx), args.book);
    if (!b) throw new ToolError(`No book called "${args.book}" in the library.`);
    // Its reading log and quotes a page at a time (a long read can have hundreds), then the book.
    const PAGE = 400;
    let removed = 0;
    for (;;) {
      const ids = (await ctx.store.children(D, b.id, { type: ['progress', 'quote'], fields: [], limit: PAGE })).map((r) => r.id);
      const last = ids.length < PAGE;
      await ctx.store.removeMany(D, last ? [...ids, b.id] : ids);
      removed += ids.length;
      if (last) break;
    }
    return clean({ removed: bookView(b), log_and_quotes_removed: removed || undefined });
  },
});

// ---------------------------------------------------------------- books_recommend

/**
 * What the owner already has, for books Claude is thinking of suggesting. Accepts "Title",
 * "Title by Author" or "Title (Author)"; a near miss is reported as `maybe`.
 */
export function checkBooks(books, names) {
  return [].concat(names).slice(0, 25).map((ref) => {
    const raw = String(ref ?? '').trim();
    const keys = new Set([titleKey(raw)]);
    const paren = raw.match(/^(.*\S)\s*\(([^)]*)\)$/);
    if (paren) keys.add(titleKey(paren[1]));
    const byAt = raw.toLowerCase().lastIndexOf(' by ');
    if (byAt > 0) keys.add(titleKey(raw.slice(0, byAt)));
    const exact = books.find((b) => keys.has(titleKey(b.title)));
    const near = exact ? undefined : books.find((b) => [...keys].some((k) => k.length >= 5 && (titleKey(b.title).includes(k) || k.includes(titleKey(b.title)))));
    const b = exact || near;
    if (!b) return { title: raw, have: false };
    const name = b.author ? `${b.title} (${b.author})` : b.title;
    return clean({ title: raw, have: exact ? true : undefined, maybe: near ? name : undefined, status: b.status, rating: b.rating, finished_date: b.finished_date });
  });
}

const ON_LIST = new Set(['watchlist', 'watching', 'paused']);

const recommend = defineTool({
  name: 'books_recommend',
  description:
    'Gather what you need to recommend what to read next ("what should I read next?", "something light for vacation", "a short sci-fi book", "should I read it before the show?"). ' +
    'Returns one taste profile shared with media_recommend (genres and creators weighted by their ratings of books AND shows/movies, loved books >= 8, loved on screen, disliked <= 4, dropped), ' +
    'the best-fitting to-read candidates with reasons, next_in_series (series they are reading), read_before_watching (books whose movie or show is on their watchlist), ' +
    'from_screen (the books behind shows/movies they loved), what they are reading now, and guidance. It does not list the whole library: to suggest something new, pass the books ' +
    'you are considering as `check` and the hub says which they already have, read, rated or dropped (`check` alone returns only that answer). You make the picks.',
  input: {
    mood: { type: 'string', description: 'e.g. "light", "dark and gripping", "something to think about" (matched to the books\' moods, tags and genres)' },
    pace: { type: 'string', enum: PACES, description: '"a page-turner" is fast' },
    genre: { type: 'string' },
    max_pages: { type: 'integer', description: '"something short" is about 300' },
    check: { type: ['array', 'string'], items: { type: 'string' }, description: 'Books you are considering suggesting, e.g. ["Piranesi by Susanna Clarke"]. The answer says for each whether they already have it, its status and rating.' },
    limit: { type: 'integer', description: 'Max to-read candidates. Default 8.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const books = await loadBooks(ctx);
    const checkList = args.check === undefined ? [] : (Array.isArray(args.check) ? args.check : String(args.check).split(/[;\n]/)).map((x) => String(x).trim()).filter(Boolean);
    const checked = checkList.length ? checkBooks(books, checkList) : undefined;
    if (checked && Object.keys(args).every((k) => k === 'check' || k === 'limit')) {
      return {
        check: checked,
        guidance: 'have: true means it is already in their library (see status and rating): do not present it as new, and skip anything dropped or rated 4 or lower. maybe: a close title, confirm it is a different book. have: false is not in the library.',
      };
    }
    const [{ titles, pairs }, members] = await Promise.all([loadShelves(ctx.store, { books }), seriesOf(ctx.store, D)]);
    const taste = tasteProfile({ books, titles });
    const byId = new Map(books.map((b) => [b.id, b]));

    // Across books and screen: what is next in a series, and books whose adaptation matters to them.
    const series = nextInSeries(members, byId, { done: (b) => b.status === 'finished', when: (b) => b.finished_date });
    const nextIds = new Map(series.filter((s) => s.next).map((s) => [s.next.id, s]));
    const beforeWatching = pairs.filter((p) => ON_LIST.has(p.title.status) && (!p.book || ['to_read', 'reading'].includes(p.book.status)));
    const behindLoved = pairs.filter((p) => p.title.rating >= 8 && (!p.book || p.book.status === 'to_read') && !beforeWatching.includes(p));
    const watchFirst = new Map(beforeWatching.filter((p) => p.book).map((p) => [p.book.id, p.title]));
    const lovedShow = new Map(behindLoved.filter((p) => p.book).map((p) => [p.book.id, p.title]));

    const g = args.genre && canonGenre(args.genre);
    const moodWords = fold(args.mood || '').split(/[^a-z]+/).filter((w) => w.length > 3);
    const moods = moodsIn(args.mood);
    const fitting = books
      .filter((b) => b.status === 'to_read')
      .filter((b) => !args.max_pages || !b.pages || b.pages <= args.max_pages)
      .filter((b) => !g || genreMatches(b.genres, g))
      .map((b) => {
        const why = [];
        let score = b.priority === 'high' ? 2 : b.priority === 'low' ? -1 : 0;
        const gs = b.genres || [];
        if (gs.length) {
          const aff = gs.map((x) => taste.affinity.get(x) ?? 0);
          score += Math.max(...aff) + aff.reduce((s, x) => s + x, 0) / aff.length;
          const liked = gs.filter((x) => (taste.affinity.get(x) ?? 0) >= 0.4);
          if (liked.length) why.push(`genres they rate highly: ${liked.join(', ')}`);
        }
        const creator = lovedCreatorOf(taste.lovedCreators, b.author);
        if (creator) {
          score += 1;
          why.push(`by ${creator.name} (${creator.of}, rated ${creator.rating})`);
        }
        const moodsHit = moods.filter((m) => b.moods?.includes(m));
        if (moodsHit.length) {
          score += 1.5;
          why.push(`mood: ${moodsHit.join(', ')}`);
        } else if (moodWords.length && [...(b.tags || []), ...gs].some((t) => moodWords.some((w) => fold(t).includes(w)))) {
          score += 1;
          why.push(`fits the mood (${args.mood})`);
        }
        if (args.pace && b.pace) {
          score += b.pace === args.pace ? 1 : -1;
          if (b.pace === args.pace) why.push(`${b.pace} pace`);
        }
        const next = nextIds.get(b.id);
        if (next) {
          score += 2;
          why.push(`next in ${next.series} after ${bookLabel(next.last, false)}${next.last.rating !== undefined ? `, rated ${next.last.rating}` : ''}`);
        }
        if (watchFirst.has(b.id)) {
          score += 1.5;
          why.push(`read it before watching ${titleLabel(watchFirst.get(b.id), false)} (on their ${watchFirst.get(b.id).status === 'watchlist' ? 'watchlist' : 'screen now'})`);
        }
        if (lovedShow.has(b.id)) {
          score += 1;
          why.push(`the book behind ${titleLabel(lovedShow.get(b.id), false)}, which they rated ${lovedShow.get(b.id).rating}`);
        }
        if (b.recommended_by) why.push(`recommended by ${b.recommended_by}`);
        return { b, score, why: why.length ? why.join('; ') : undefined };
      })
      .sort((a, b) => b.score - a.score);
    const candidates = fitting
      .slice(0, args.limit ?? 8)
      .map(({ b, why }) => clean({ id: b.id, title: b.title, author: b.author, pages: b.pages, genres: b.genres, moods: b.moods?.slice(0, 3), pace: b.pace, priority: b.priority && b.priority !== 'normal' ? b.priority : undefined, why, pages_unknown: args.max_pages && !b.pages ? true : undefined }));
    const short = (b) => clean({ title: b.title, author: b.author, rating: b.rating, genres: b.genres });
    const rated = books.filter((b) => b.rating !== undefined);
    const bookOf = (p) => (p.book ? bookLabel(p.book, false) : p.based_on);
    return clean({
      check: checked,
      taste: {
        top_genres: taste.top_genres,
        top_creators: taste.top_creators,
        loved: rated.filter((b) => b.rating >= 8).sort((a, b) => b.rating - a.rating).slice(0, 8).map(short),
        loved_on_screen: titles.filter((t) => t.rating >= 8).sort((a, b) => b.rating - a.rating).slice(0, 4).map((t) => titleLabel(t)),
        disliked: rated.filter((b) => b.rating <= 4).sort((a, b) => a.rating - b.rating).slice(0, 5).map(short),
        dropped: books.filter((b) => b.status === 'dropped').slice(0, 5).map((b) => b.title),
        rated_count: rated.length,
        library_size: books.length,
      },
      candidates,
      candidates_total: fitting.length,
      next_in_series: series.map((s) => clean({
        series: s.series,
        after: `${bookLabel(s.last)}${s.last_position ? `, #${s.last_position}` : ''}`,
        next: s.next ? `${s.next.title}${s.next_position ? `, #${s.next_position}` : ''}` : `#${s.last_position ? s.last_position + 1 : '?'} (not in their library: use your knowledge)`,
        status: s.next?.status,
      })),
      read_before_watching: beforeWatching.slice(0, 5).map((p) => clean({ book: bookOf(p), status: p.book ? p.book.status : 'not in library', watch: `${titleLabel(p.title, false)}, ${p.title.status}` })),
      from_screen: behindLoved.slice(0, 3).map((p) => clean({ book: bookOf(p), status: p.book ? p.book.status : 'not in library', because: `they rated ${titleLabel(p.title, false)} ${p.title.rating}` })),
      reading_now: books.filter((b) => b.status === 'reading').slice(0, 5).map((b) => (b.author ? `${b.title} (${b.author})` : b.title)),
      guidance: [
        'Pick at most 3, each with one line tied to their own ratings: (1) a safe bet from their to-read candidates, (2) a good fit for the mood, (3) optionally a new book from your own knowledge that fits their loved books, top genres and creators (say it is new).',
        'Continuing a series they enjoy (next_in_series) and reading a book before its adaptation on their watchlist (read_before_watching) are strong picks; say why. taste covers their shows and movies too: a creator or genre they love on screen counts.',
        checked
          ? 'check says which of your ideas they already have: never present one with have: true as new.'
          : 'Before suggesting a book from your own knowledge as new, call books_recommend with check: [those books] to make sure it is not already in their library.',
        books.length < 3 ? 'They have few books logged yet: lean on your own knowledge and ask one quick question about what they enjoy.' : '',
        'Offer to add a new pick to their reading list with books_add.',
      ].filter(Boolean).join(' '),
    });
  },
});

/** How finished books appear on the hub timeline (src/domains/hub): dated by finished_date. */
const timelineEntries = [
  {
    type: 'book',
    label: 'books finished',
    when: 'finished_date',
    measures: { pages: 'pages' }, // a reading goal in pages as well as books (src/core/goals.js)
    fields: ['title', 'author', 'rating'],
    line: (b) => `Finished reading ${b.title}${b.author ? ` by ${b.author}` : ''}${b.rating !== undefined ? `, rated ${b.rating}` : ''}`,
  },
];

// ---------------------------------------------------------------- backfills

/** Sets `key` (titleKey of the title) on books saved before it existed, 200 per step. Safe to rerun. */
export const bookKeysBackfill = {
  name: 'books-keys',
  async step({ store }, cursor) {
    const PAGE = 200;
    const recs = await store.list(D, { type: 'book', where: cursor ? { id: { gt: cursor } } : undefined, order: { by: 'id', desc: false }, limit: PAGE });
    const stale = recs.filter((b) => b.key !== titleKey(b.title)).map(({ device, created_at, updated_at, ...b }) => ({ ...b, key: titleKey(b.title) }));
    await store.putMany(D, stale);
    return recs.length < PAGE ? { done: true } : { cursor: recs.at(-1).id };
  },
};

/**
 * Links titles to the books they adapt (their based_on), for titles and books saved before the
 * links existed: 200 books per step in id order, after books-keys and media-keys. Safe to rerun.
 */
export const adaptationsBackfill = {
  name: 'books-adaptations',
  async step({ store }, cursor) {
    const PAGE = 200;
    const books = await store.list(D, { type: 'book', where: cursor ? { id: { gt: cursor } } : undefined, order: { by: 'id', desc: false }, fields: ['title', 'author', 'key'], limit: PAGE });
    await store.commit({ link: (await adaptationChanges(store, books)).link });
    return books.length < PAGE ? { done: true } : { cursor: books.at(-1).id };
  },
};

export default {
  name: 'books',
  description:
    'Books: reading list (to read), books in progress with page progress, finished books with ratings, yearly counts, and "what should I read next" recommendations (books_recommend).',
  tools: [add, update, list, remove, recommend, statsTool],
  backfills: [
    peopleBackfill('books-people', D, 'book', [{ field: 'recommended_by', rel: 'recommended_by' }]),
    bookKeysBackfill,
    genreBackfill('books-genres', D, 'book'),
    creatorsBackfill('books-creators', D, 'book', 'author', 'author'),
    adaptationsBackfill,
  ],
  timeline: timelineEntries,
  recap, // a month or year in review (recap.js)
  listable: ['book'], // what hub_lists can find by name to put on a list or a trip
};
