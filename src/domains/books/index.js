// Books: a reading list, what's being read (with page progress), finished books with 0-10
// ratings, and a taste profile for "what should I read next".
//
// Records (domain 'books'):
//   book { title, author?, status: to_read|reading|finished|dropped, rating?, pages?, page?, format? print|ebook|audio,
//          genres[], tags[], notes?, recommended_by?, priority? high|normal|low,
//          added_date, started_date?, finished_date?, date_estimated?, times_read? }
// date_estimated: true when finished_date is a guess (the intake page's "read it recently").
// A book read before the owner used the hub has no finished_date and the tag READ_BEFORE_HUB.
// recommended_by is also a link to that person when it names one (src/core/people.js).
// Books are a catalog, so tools load them whole. Answers stay small however big it gets: lists
// are capped per section with counts, and books_recommend checks ideas (`check`) instead of
// sending the library.
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { newId } from '../../core/store.js';
import { recommendedBy, putWithPeople, newPeople, peopleBackfill } from '../../core/people.js';
import { listInput, onLists, addedTo } from '../../core/lists.js';
import { goalsFor } from '../../core/goals.js';

const D = 'books';
const STATUSES = ['to_read', 'reading', 'finished', 'dropped'];
const FORMATS = ['print', 'ebook', 'audio'];
const PRIORITIES = ['high', 'normal', 'low'];

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));
const toList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : String(v).split(/[,;\n]/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
const union = (a = [], b = []) => [...new Set([...a, ...b])];

/** Comparable form of a title: case, punctuation and a leading "the/a/an" ignored. */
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

function checkRating(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 10) throw new ToolError(`rating must be 0-10 (convert other scales: 4/5 stars = 8), got "${v}"`);
  return Math.round(n * 10) / 10;
}

function checkPositive(v, field) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new ToolError(`${field} must be a whole number, got "${v}"`);
  return n;
}

const loadBooks = (ctx) => ctx.store.list(D, { type: 'book', all: true });

/** The library, for pages that show it next to other books. `fields` keeps the rows small. */
export const loadLibrary = (ctx, fields) => ctx.store.list(D, { type: 'book', all: true, fields });

/** Whether a book's author fits the one asked for (either missing fits; partial names fit). */
const authorFits = (b, author) => !author || !b.author || titleKey(b.author).includes(titleKey(author)) || titleKey(author).includes(titleKey(b.author));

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

function progressOf(b) {
  if (b.status !== 'reading' || !b.page) return undefined;
  return b.pages ? `page ${b.page} of ${b.pages} (${Math.min(100, Math.round((100 * b.page) / b.pages))}%)` : `page ${b.page}`;
}

export function bookView(b) {
  return clean({
    id: b.id, title: b.title, author: b.author, status: b.status, rating: b.rating, pages: b.pages, page: b.status === 'reading' ? b.page : undefined,
    progress: progressOf(b), percent: b.status === 'reading' && b.page && b.pages ? Math.min(100, Math.round((100 * b.page) / b.pages)) : undefined,
    format: b.format, genres: b.genres, tags: b.tags, priority: b.priority && b.priority !== 'normal' ? b.priority : undefined,
    recommended_by: b.recommended_by, notes: b.notes, added_date: b.added_date, started_date: b.started_date, finished_date: b.finished_date,
    date_estimated: b.date_estimated || undefined, times_read: b.times_read > 1 ? b.times_read : undefined,
  });
}

/** Apply a status change with the dates that go with it. */
function withStatus(book, status, today) {
  const b = { ...book, status };
  if (status === 'reading' && !b.started_date) b.started_date = today;
  if (status === 'finished') {
    if (book.status !== 'finished') b.times_read = (book.times_read || 0) + 1;
    b.finished_date = today;
    b.page = null;
    delete b.date_estimated;
  }
  return b;
}

const BOOK_INPUT = {
  author: { type: 'string', description: 'Author. Fill in from your own knowledge if they don\'t say it.' },
  pages: { type: 'integer', description: 'Page count (from your knowledge; helps show progress).' },
  format: { type: 'string', enum: FORMATS },
  genres: { type: ['array', 'string'], items: { type: 'string' }, description: 'Genres, lowercase, e.g. ["literary fiction","sci-fi"]. Fill in from your own knowledge.' },
  tags: { type: ['array', 'string'], items: { type: 'string' }, description: 'e.g. "book club", "cozy", "re-read"' },
  notes: { type: 'string' },
  recommended_by: { type: 'string', description: 'Who suggested it, e.g. "Sam" (linked to that person) or "book club".' },
  priority: { type: 'string', enum: PRIORITIES },
};

// ---------------------------------------------------------------- books_add

const add = defineTool({
  name: 'books_add',
  description:
    'Add a book to the owner\'s library: their to-read list ("add Project Hail Mary to my reading list", "Sam recommended Piranesi"), or one they are reading or finished (pass status; with a rating for finished). ' +
    'If the book is already there it is updated instead (genres/tags merged). Always pass author, pages and genres from your own knowledge. Returns { action: created|updated, book }.',
  input: {
    title: { type: 'string', description: 'Book title (or an existing book id)' },
    status: { type: 'string', enum: STATUSES, description: 'Default to_read for a new book.' },
    rating: { type: 'number', description: '0-10, for finished books.' },
    ...BOOK_INPUT,
    list: listInput(),
  },
  required: ['title'],
  handler: async (args, ctx) => {
    const today = localDate(ctx);
    const rating = checkRating(args.rating);
    const pages = checkPositive(args.pages, 'pages');
    const existing = findBook(await loadBooks(ctx), args.title, { author: args.author });
    if (!existing) {
      let b = clean({
        id: newId('bk_'), type: 'book', title: args.title.trim(), author: args.author?.trim(), status: 'to_read', rating, pages,
        format: args.format, genres: toList(args.genres), tags: toList(args.tags), notes: args.notes, recommended_by: args.recommended_by,
        priority: args.priority, added_date: today,
      });
      if (args.status && args.status !== 'to_read') b = withStatus(b, args.status, today);
      const rb = await recommendedBy(ctx.store, [D, b.id], args.recommended_by);
      const lists = await onLists(ctx.store, [D, b.id], args.list);
      const [saved] = await putWithPeople(ctx.store, D, [clean(b)], rb, lists);
      return clean({ action: 'created', book: bookView(saved), new_people: newPeople(rb), added_to: addedTo(lists) });
    }
    let b = { ...existing };
    // A recommender is only filled in when the book has none, like the other details.
    const rb = await recommendedBy(ctx.store, [D, b.id], b.recommended_by ? undefined : args.recommended_by || undefined);
    for (const k of ['author', 'format', 'recommended_by', 'priority']) if (args[k] && !b[k]) b[k] = args[k];
    if (pages !== undefined) b.pages = pages;
    if (args.genres !== undefined) b.genres = union(b.genres, toList(args.genres));
    if (args.tags !== undefined) b.tags = union(b.tags, toList(args.tags));
    if (args.notes && !(b.notes || '').includes(args.notes)) b.notes = b.notes ? `${b.notes}\n${args.notes}` : args.notes;
    let note;
    if (args.status && args.status !== b.status) {
      if (args.status === 'to_read' && ['reading', 'finished'].includes(b.status)) note = `Already ${b.status === 'reading' ? 'being read' : 'finished'}; status kept.`;
      else b = withStatus(b, args.status, today);
    }
    if (rating !== undefined) b.rating = rating;
    const { created_at, updated_at, device, ...rest } = b;
    const lists = await onLists(ctx.store, [D, b.id], args.list);
    const [saved] = await putWithPeople(ctx.store, D, [clean(rest)], rb, lists);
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
 * Add or update many books in one write: one load and one putMany.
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
    if (it.genres !== undefined) b.genres = union(b.genres, toList(it.genres));
    b = clean(b);
    changed.set(b.id, b);
    if (!found) index.set(titleKey(title), [...(index.get(titleKey(title)) || []), b]);
  }
  const saved = await ctx.store.putMany(D, [...changed.values()]);
  return { ...counts, saved: saved.map(bookView) };
}

// ---------------------------------------------------------------- books_update

const update = defineTool({
  name: 'books_update',
  description:
    'Update a book: reading progress ("I\'m on page 120 of Dune", "halfway through"), start or finish it ("finished Piranesi, a 9"), drop it, rate it, or fix details. ' +
    'Setting page or percent marks it as reading; reaching the last page does not finish it unless status is finished. Name can be partial or an id. Returns the book.',
  input: {
    book: { type: 'string', description: 'Title (partial ok) or id' },
    status: { type: 'string', enum: STATUSES },
    page: { type: 'integer', description: 'Current page' },
    percent: { type: 'number', description: 'Progress 0-100, when they give a percentage (needs pages to turn into a page)' },
    rating: { type: ['number', 'null'], description: '0-10, or null to clear' },
    title: { type: 'string', description: 'Rename to this' },
    ...BOOK_INPUT,
  },
  required: ['book'],
  handler: async (args, ctx) => {
    const today = localDate(ctx);
    const found = findBook(await loadBooks(ctx), args.book);
    if (!found) throw new ToolError(`No book called "${args.book}" in the library. Add it with books_add.`);
    let b = { ...found };
    if (args.title) b.title = args.title.trim();
    for (const k of ['author', 'format', 'recommended_by', 'priority', 'notes']) if (args[k] !== undefined) b[k] = args[k];
    if (args.pages !== undefined) b.pages = checkPositive(args.pages, 'pages');
    if (args.genres !== undefined) b.genres = toList(args.genres);
    if (args.tags !== undefined) b.tags = toList(args.tags);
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
    const rb = await recommendedBy(ctx.store, [D, found.id], args.recommended_by);
    const [saved] = await putWithPeople(ctx.store, D, [clean(rest)], rb);
    return clean({ book: bookView(saved), new_people: newPeople(rb), note: args.percent !== undefined && !found.pages && !args.pages ? 'No page count is known, so the percentage could not be saved as a page. Pass pages too.' : undefined });
  },
});

// ---------------------------------------------------------------- books_list

// Each section's rows carry what that section is for (the /books page uses the same fields).
const ROWS = {
  reading: (b) => clean({ id: b.id, title: b.title, author: b.author, page: b.page, pages: b.pages, progress: progressOf(b), percent: bookView(b).percent, format: b.format, started_date: b.started_date }),
  to_read: (b) => clean({ id: b.id, title: b.title, author: b.author, pages: b.pages, genres: b.genres, priority: b.priority && b.priority !== 'normal' ? b.priority : undefined, recommended_by: b.recommended_by }),
  finished: (b) => clean({ id: b.id, title: b.title, author: b.author, rating: b.rating, finished_date: b.finished_date, date_estimated: b.date_estimated || undefined, pages: b.pages }),
  dropped: (b) => clean({ id: b.id, title: b.title, author: b.author, rating: b.rating }),
};

const list = defineTool({
  name: 'books_list',
  description:
    'The owner\'s books: what they are reading (with progress), their to-read list, and finished books (newest first) with ratings. ' +
    '"What am I reading?", "what\'s on my reading list?", "what did I read this year?", "how many books this year?". Optional query filters by title, author or genre. ' +
    'Returns { counts, this_year: { finished, pages }, goals? (reading goals and their pace), reading, to_read, finished, more? }: counts are full section sizes, each section ' +
    'shows up to `limit` books (default 10; "more" says which sections were cut). For one section, pass status.',
  input: {
    status: { type: 'string', enum: ['all', ...STATUSES], description: 'Default all (dropped only when asked).' },
    query: { type: 'string', description: 'Title, author or genre' },
    since: { type: 'string', description: 'Finished on or after this day (YYYY-MM-DD)' },
    limit: { type: 'integer', description: 'Per section. Default 10.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    let books = await loadBooks(ctx);
    if (args.query) {
      const q = titleKey(args.query);
      books = books.filter((b) => titleKey([b.title, b.author, ...(b.genres || []), ...(b.tags || [])].join(' ')).includes(q));
    }
    const limit = Math.max(1, args.limit ?? 10);
    const year = localDate(ctx).slice(0, 4);
    const prio = (b) => ({ high: 0, normal: 1, low: 2 })[b.priority || 'normal'];
    const sections = {
      reading: books.filter((b) => b.status === 'reading').sort((a, b) => String(b.started_date || '').localeCompare(String(a.started_date || ''))),
      to_read: books.filter((b) => b.status === 'to_read').sort((a, b) => prio(a) - prio(b) || String(b.added_date || '').localeCompare(String(a.added_date || ''))),
      finished: books
        .filter((b) => b.status === 'finished' && (!args.since || (b.finished_date || '') >= args.since))
        .sort((a, b) => String(b.finished_date || '').localeCompare(String(a.finished_date || ''))),
      dropped: books.filter((b) => b.status === 'dropped'),
    };
    const want = args.status && args.status !== 'all' ? [args.status] : ['reading', 'to_read', 'finished'];
    const out = { counts: {} };
    const thisYear = books.filter((b) => b.status === 'finished' && String(b.finished_date || '').startsWith(year));
    out.this_year = { finished: thisYear.length, pages: thisYear.reduce((n, b) => n + (b.pages || 0), 0) };
    const goals = await goalsFor(ctx, D, timelineEntries);
    if (goals) out.goals = goals;
    const more = [];
    for (const s of want) {
      out.counts[s] = sections[s].length;
      out[s] = sections[s].slice(0, limit).map(ROWS[s]);
      if (sections[s].length > limit) more.push(`${s}: showing ${limit} of ${sections[s].length}`);
    }
    if (more.length) out.more = `${more.join('; ')}. Pass status and a bigger limit for more.`;
    return out;
  },
});

// ---------------------------------------------------------------- books_remove

const remove = defineTool({
  name: 'books_remove',
  description: 'Delete a book from the library (mistakes, duplicates, "take X off my list"). If they gave up on it, prefer books_update with status dropped, so their taste history keeps it.',
  input: { book: { type: 'string', description: 'Title or id' } },
  required: ['book'],
  handler: async (args, ctx) => {
    const b = findBook(await loadBooks(ctx), args.book);
    if (!b) throw new ToolError(`No book called "${args.book}" in the library.`);
    await ctx.store.remove(D, b.id);
    return { removed: bookView(b) };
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
    const by = raw.toLowerCase().lastIndexOf(' by ');
    if (by > 0) keys.add(titleKey(raw.slice(0, by)));
    const exact = books.find((b) => keys.has(titleKey(b.title)));
    const near = exact ? undefined : books.find((b) => [...keys].some((k) => k.length >= 5 && (titleKey(b.title).includes(k) || k.includes(titleKey(b.title)))));
    const b = exact || near;
    if (!b) return { title: raw, have: false };
    const name = b.author ? `${b.title} (${b.author})` : b.title;
    return clean({ title: raw, have: exact ? true : undefined, maybe: near ? name : undefined, status: b.status, rating: b.rating, finished_date: b.finished_date });
  });
}

const recommend = defineTool({
  name: 'books_recommend',
  description:
    'Gather what you need to recommend what to read next ("what should I read next?", "something light for vacation", "a short sci-fi book"). ' +
    'Returns the owner\'s taste profile (genres and authors weighted by their ratings, loved books >= 8, disliked <= 4, dropped), the best-fitting ' +
    'to-read candidates, what they are reading now, and guidance. It does not list the whole library: to suggest something new, pass the books ' +
    'you are considering as `check` and the hub says which they already have, read, rated or dropped (`check` alone returns only that answer). You make the picks.',
  input: {
    mood: { type: 'string', description: 'e.g. "light", "gripping", "something to think about"' },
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
    const rated = books.filter((b) => b.rating !== undefined);
    const tally = (key) => {
      const m = new Map();
      for (const b of rated) for (const k of key(b)) {
        const s = m.get(k) || { n: 0, sum: 0 };
        s.n++;
        s.sum += b.rating;
        m.set(k, s);
      }
      return [...m.entries()].map(([k, s]) => ({ k, n: s.n, avg: Math.round((s.sum / s.n) * 10) / 10 }))
        .sort((a, b) => b.avg * Math.log(1 + b.n) - a.avg * Math.log(1 + a.n));
    };
    const topGenres = tally((b) => b.genres || []).slice(0, 6).map((x) => ({ genre: x.k, books: x.n, avg_rating: x.avg }));
    const topAuthors = tally((b) => (b.author ? [b.author] : [])).filter((x) => x.avg >= 7).slice(0, 5).map((x) => ({ author: x.k, books: x.n, avg_rating: x.avg }));
    const short = (b) => clean({ title: b.title, author: b.author, rating: b.rating, genres: b.genres });
    const g = args.genre && titleKey(args.genre);
    const loved = new Set(topGenres.slice(0, 3).map((x) => x.genre));
    const lovedAuthors = new Set(topAuthors.map((x) => x.author));
    const fitting = books
      .filter((b) => b.status === 'to_read')
      .filter((b) => !args.max_pages || !b.pages || b.pages <= args.max_pages)
      .filter((b) => !g || (b.genres || []).some((x) => titleKey(x).includes(g)))
      .map((b) => {
        const fits = (b.genres || []).filter((x) => loved.has(x));
        const why = [fits.length ? `matches your top genres: ${fits.join(', ')}` : '', lovedAuthors.has(b.author) ? `by ${b.author}, an author they rate highly` : '', b.recommended_by ? `recommended by ${b.recommended_by}` : ''].filter(Boolean);
        const score = (b.priority === 'high' ? 2 : b.priority === 'low' ? -1 : 0) + fits.length + (lovedAuthors.has(b.author) ? 1 : 0);
        return { b, score, why: why.length ? why.join('; ') : undefined };
      })
      .sort((a, b) => b.score - a.score);
    const candidates = fitting
      .slice(0, args.limit ?? 8)
      .map(({ b, why }) => clean({ id: b.id, title: b.title, author: b.author, pages: b.pages, genres: b.genres, priority: b.priority && b.priority !== 'normal' ? b.priority : undefined, why, pages_unknown: args.max_pages && !b.pages ? true : undefined }));
    return clean({
      check: checked,
      taste_profile: {
        top_genres: topGenres,
        top_authors: topAuthors,
        loved: rated.filter((b) => b.rating >= 8).sort((a, b) => b.rating - a.rating).slice(0, 8).map(short),
        disliked: rated.filter((b) => b.rating <= 4).sort((a, b) => a.rating - b.rating).slice(0, 5).map(short),
        dropped: books.filter((b) => b.status === 'dropped').slice(0, 5).map((b) => b.title),
        rated_count: rated.length,
        library_size: books.length,
      },
      candidates,
      candidates_total: fitting.length,
      reading_now: books.filter((b) => b.status === 'reading').slice(0, 5).map((b) => (b.author ? `${b.title} (${b.author})` : b.title)),
      guidance: [
        'Pick at most 3, each with one line tied to their own ratings: (1) a safe bet from their to-read candidates, (2) a good fit for the mood, (3) optionally a new book from your own knowledge that fits their loved books, top genres and authors (say it is new).',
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

export default {
  name: 'books',
  description:
    'Books: reading list (to read), books in progress with page progress, finished books with 0-10 ratings, yearly counts, and "what should I read next" recommendations from the owner\'s taste (books_recommend).',
  tools: [add, update, list, remove, recommend],
  backfills: [peopleBackfill('books-people', D, 'book', [{ field: 'recommended_by', rel: 'recommended_by' }])],
  timeline: timelineEntries,
  listable: ['book'], // what hub_lists can find by name to put on a list or a trip
};
