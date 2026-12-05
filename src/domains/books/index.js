// Books: a reading list, what's being read (with page progress), finished books with 0-10
// ratings, and a taste profile for "what should I read next".
//
// Records (domain 'books'):
//   book { title, author?, status: to_read|reading|finished|dropped, rating?, pages?, page?, format? print|ebook|audio,
//          genres[], tags[], notes?, recommended_by?, priority? high|normal|low,
//          added_date, started_date?, finished_date?, times_read? }
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { newId } from '../../core/store.js';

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

const loadBooks = (ctx) => ctx.store.list(D, { type: 'book' });

/** Find one book by id or title (partial ok). Throws with candidates when ambiguous; null when nothing is close. */
export function findBook(books, query, { author } = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new ToolError('Say which book (a title or id).');
  const byId = books.find((b) => b.id === q);
  if (byId) return byId;
  const k = titleKey(q);
  const fits = (b) => !author || !b.author || titleKey(b.author).includes(titleKey(author)) || titleKey(author).includes(titleKey(b.author));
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
    times_read: b.times_read > 1 ? b.times_read : undefined,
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
  recommended_by: { type: 'string' },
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
      return { action: 'created', book: bookView(await ctx.store.put(D, clean(b))) };
    }
    let b = { ...existing };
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
    return clean({ action: 'updated', book: bookView(await ctx.store.put(D, clean(rest))), note });
  },
});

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
    const saved = await ctx.store.put(D, clean(rest));
    return clean({ book: bookView(saved), note: args.percent !== undefined && !found.pages && !args.pages ? 'No page count is known, so the percentage could not be saved as a page. Pass pages too.' : undefined });
  },
});

// ---------------------------------------------------------------- books_list

const list = defineTool({
  name: 'books_list',
  description:
    'The owner\'s books: what they are reading (with progress), their to-read list, and finished books (newest first) with ratings. ' +
    '"What am I reading?", "what\'s on my reading list?", "what did I read this year?", "how many books this year?". Optional query filters by title, author or genre. ' +
    'Returns { reading, to_read, finished, counts, this_year: { finished, pages } }.',
  input: {
    status: { type: 'string', enum: ['all', ...STATUSES], description: 'Default all (dropped only when asked).' },
    query: { type: 'string', description: 'Title, author or genre' },
    since: { type: 'string', description: 'Finished on or after this day (YYYY-MM-DD)' },
    limit: { type: 'integer', description: 'Per section. Default 50.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    let books = await loadBooks(ctx);
    if (args.query) {
      const q = titleKey(args.query);
      books = books.filter((b) => titleKey([b.title, b.author, ...(b.genres || []), ...(b.tags || [])].join(' ')).includes(q));
    }
    const limit = args.limit ?? 50;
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
    for (const s of want) {
      out[s] = sections[s].slice(0, limit).map(bookView);
      out.counts[s] = sections[s].length;
    }
    const thisYear = books.filter((b) => b.status === 'finished' && String(b.finished_date || '').startsWith(year));
    out.this_year = { finished: thisYear.length, pages: thisYear.reduce((n, b) => n + (b.pages || 0), 0) };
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

const recommend = defineTool({
  name: 'books_recommend',
  description:
    'Gather what you need to recommend what to read next ("what should I read next?", "something light for vacation", "a short sci-fi book"). ' +
    'Returns the owner\'s taste profile (genres weighted by their ratings, loved books >= 8 with authors, disliked <= 4), to-read candidates that fit, what they are reading now, every book in their library (do not suggest those as new), and guidance. You make the picks.',
  input: {
    mood: { type: 'string', description: 'e.g. "light", "gripping", "something to think about"' },
    genre: { type: 'string' },
    max_pages: { type: 'integer', description: '"something short" is about 300' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const books = await loadBooks(ctx);
    const rated = books.filter((b) => b.rating !== undefined);
    const genreScore = new Map();
    for (const b of rated) for (const g of b.genres || []) {
      const s = genreScore.get(g) || { n: 0, sum: 0 };
      s.n++;
      s.sum += b.rating;
      genreScore.set(g, s);
    }
    const topGenres = [...genreScore.entries()]
      .map(([genre, s]) => ({ genre, books: s.n, avg_rating: Math.round((s.sum / s.n) * 10) / 10 }))
      .sort((a, b) => b.avg_rating * Math.log(1 + b.books) - a.avg_rating * Math.log(1 + a.books))
      .slice(0, 8);
    const short = (b) => clean({ title: b.title, author: b.author, rating: b.rating, genres: b.genres });
    const g = args.genre && titleKey(args.genre);
    const loved = new Set(topGenres.slice(0, 3).map((x) => x.genre));
    const candidates = books
      .filter((b) => b.status === 'to_read')
      .filter((b) => !args.max_pages || !b.pages || b.pages <= args.max_pages)
      .filter((b) => !g || (b.genres || []).some((x) => titleKey(x).includes(g)))
      .map((b) => {
        const fits = (b.genres || []).filter((x) => loved.has(x));
        return { b, score: (b.priority === 'high' ? 2 : b.priority === 'low' ? -1 : 0) + fits.length, why: fits.length ? `matches your top genres: ${fits.join(', ')}` : undefined };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map(({ b, why }) => clean({ ...bookView(b), why, pages_unknown: args.max_pages && !b.pages ? true : undefined }));
    return clean({
      taste_profile: {
        top_genres: topGenres,
        loved: rated.filter((b) => b.rating >= 8).sort((a, b) => b.rating - a.rating).slice(0, 12).map(short),
        disliked: rated.filter((b) => b.rating <= 4).slice(0, 8).map(short),
        dropped: books.filter((b) => b.status === 'dropped').slice(0, 8).map(short),
      },
      candidates,
      reading_now: books.filter((b) => b.status === 'reading').map(short),
      library: books.map((b) => (b.author ? `${b.title} (${b.author})` : b.title)),
      guidance: [
        'Pick at most 3, each with one line tied to their own ratings: (1) a safe bet from their to-read list, (2) a good fit for the mood, (3) optionally a new book from your own knowledge that fits their loved books and top genres (say it is new; never suggest something already in library).',
        books.length < 3 ? 'They have few books logged yet: lean on your own knowledge and ask one quick question about what they enjoy.' : '',
        'Offer to add a new pick to their reading list with books_add.',
      ].filter(Boolean).join(' '),
    });
  },
});

export default {
  name: 'books',
  description:
    'Books: reading list (to read), books in progress with page progress, finished books with 0-10 ratings, yearly counts, and "what should I read next" recommendations from the owner\'s taste (books_recommend).',
  tools: [add, update, list, remove, recommend],
};
