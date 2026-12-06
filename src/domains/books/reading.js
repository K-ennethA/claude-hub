// Reading as it happens, and the numbers about it (phase 7): moods and pace on a book, the reading
// log (a `progress` record per update), and reading stats for a year or a period.
//
//   progress { date, parent (= the book's id), title, page?, read?, status? }
//     One per update of a book through books_update / books_add: the page reached, the pages read
//     since the book's previous page (only when that is known), and the status it moved to
//     (reading, finished, dropped). A log: it grows with every update, so it is only read grouped
//     in SQL (pages read and reading days per month) and by `runs` (streaks), never loaded.
//   book.moods  StoryGraph's moods (MOODS below); book.pace  slow | medium | fast.
//
// Books finished in a period are part of the catalog (one row per book, a few dozen a year), so
// readingStats reads them in one query with only the fields it needs and counts in code; the
// reading log is grouped in SQL. Four queries for any period.
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { newId } from '../../core/store.js';
import { canonGenre } from '../../core/genres.js';

const D = 'books';

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));
const round1 = (n) => Math.round(n * 10) / 10;

// ---------------------------------------------------------------- moods and pace

/** StoryGraph's moods: one vocabulary, so stats and recommendations count the same words. */
export const MOODS = ['adventurous', 'challenging', 'dark', 'emotional', 'funny', 'hopeful', 'informative', 'inspiring', 'lighthearted', 'mysterious', 'reflective', 'relaxing', 'sad', 'tense'];
export const PACES = ['slow', 'medium', 'fast'];
const MOOD_WORDS = {
  adventure: 'adventurous', challenge: 'challenging', difficult: 'challenging', dense: 'challenging', bleak: 'dark', grim: 'dark',
  moving: 'emotional', 'tear jerker': 'emotional', humorous: 'funny', hilarious: 'funny', witty: 'funny', comic: 'funny',
  uplifting: 'hopeful', optimistic: 'hopeful', educational: 'informative', informational: 'informative', inspirational: 'inspiring',
  light: 'lighthearted', 'light hearted': 'lighthearted', 'feel good': 'lighthearted', mystery: 'mysterious', thoughtful: 'reflective',
  'thought provoking': 'reflective', contemplative: 'reflective', relaxed: 'relaxing', calm: 'relaxing', sombre: 'sad', somber: 'sad',
  melancholy: 'sad', suspenseful: 'tense', gripping: 'tense', thrilling: 'tense', 'page turner': 'tense',
};

/** The mood a word names ("uplifting" -> hopeful), or undefined. */
export function asMood(word) {
  const w = String(word ?? '').toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return MOODS.includes(w) ? w : MOOD_WORDS[w];
}

/** Moods from a list or a comma separated string: { moods, other } (other words are kept as tags by the caller). */
export function moodList(v) {
  const moods = [];
  const other = [];
  if (v === undefined || v === null) return { moods, other };
  for (const x of (Array.isArray(v) ? v : String(v).split(/[,;/\n]/)).map((s) => String(s).trim().toLowerCase()).filter(Boolean)) {
    const m = asMood(x);
    if (m) { if (!moods.includes(m)) moods.push(m); } else if (!other.includes(x)) other.push(x);
  }
  return { moods, other };
}

/** The moods a free-text request names ("something dark and gripping" -> dark, tense). */
export const moodsIn = (text) => [...new Set(String(text ?? '').toLowerCase().split(/[^a-z]+/).map(asMood).filter(Boolean))];

// ---------------------------------------------------------------- days

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A day from what the owner said: YYYY-MM-DD, "today", "yesterday", "N days ago"; not in the future. */
export function dayOf(input, ctx, field = 'date') {
  const today = localDate(ctx);
  if (input === undefined || input === null || input === '') return today;
  const s = String(input).trim().toLowerCase();
  let day;
  if (s === 'today' || s === 'tonight') day = today;
  else if (s === 'yesterday' || s === 'last night') day = localDate(ctx, -1);
  else if (/^\d+\s*days?\s*ago$/.test(s)) day = localDate(ctx, -parseInt(s, 10));
  else if (DAY_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))) day = s;
  else throw new ToolError(`${field} must be YYYY-MM-DD (or "today", "yesterday", "N days ago"); got "${input}"`);
  if (day > today) throw new ToolError(`${field} ${day} is in the future.`);
  return day;
}

const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

// ---------------------------------------------------------------- the reading log

/**
 * The reading-log record for an update of a book (`before` -> `after`), or undefined when the
 * update is not reading: a page reached, or a start, finish or drop. `read` is the pages read
 * since the book's previous page, only where that is known: a finish counts the pages left after
 * the last page update, and a book finished without page updates adds no pages to any day.
 */
export function progressRecord(before, after, day) {
  const statusChanged = after.status !== before?.status && after.status !== 'to_read';
  const pageChanged = after.page !== undefined && after.page !== null && after.page !== before?.page;
  if (!statusChanged && !pageChanged) return undefined;
  const wasAt = before && (before.status === 'reading' || before.status === 'dropped') && before.page ? before.page : undefined;
  let page;
  let read;
  if (after.status === 'finished') {
    page = after.pages;
    if (wasAt !== undefined && after.pages) read = after.pages - wasAt;
  } else if (pageChanged) {
    page = after.page;
    read = page - (before?.status === 'finished' ? 0 : wasAt ?? 0); // a re-read starts over
  }
  return clean({
    id: newId('pg_'), type: 'progress', date: day, parent: after.id, title: after.title,
    page, read: read > 0 ? read : undefined, status: statusChanged ? after.status : undefined,
  });
}

// ---------------------------------------------------------------- stats

const NON_FICTION = new Set(['non-fiction', 'memoir', 'biography', 'history', 'science', 'self-help', 'essays', 'travel', 'cookbook', 'philosophy', 'psychology', 'business', 'true crime', 'journalism', 'politics']);
const LENGTHS = [['under 200', 200], ['200-299', 300], ['300-399', 400], ['400-499', 500], ['500+', Infinity]];
const STAT_FIELDS = ['title', 'author', 'pages', 'rating', 'genres', 'moods', 'pace', 'started_date', 'finished_date'];

/** Finished (or dropped) on a day in the period; books with no date (read before the hub) are left out. */
const inPeriod = (since, until) => ({ gte: since || '0', lte: until || '9' });

const countBy = (items, keyOf) => {
  const m = new Map();
  for (const x of items) for (const k of [].concat(keyOf(x) ?? [])) m.set(k, (m.get(k) || 0) + 1);
  return m;
};
const top = (m, n, name) => [...m].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, n).map(([k, v]) => ({ [name]: k, books: v }));

/** The current and longest streak from store.runs(): current if the latest run reaches `end` or the day before. */
function streaks(runs, end) {
  if (!runs) return {};
  return clean({ current_streak: runs.last.last >= addDays(end, -1) ? runs.last.days : 0, longest_streak: runs.longest.days, longest_streak_ended: runs.longest.last });
}

/**
 * Reading stats for a period (days YYYY-MM-DD, both optional; inclusive): what books_stats
 * answers, and what a year or month recap can reuse. Four queries: the books finished in the
 * period (catalog rows, fields only), the books dropped (a count), the reading log per month
 * (SQL) and its streaks (store.runs).
 */
export async function readingStats(ctx, { since, until } = {}) {
  const today = localDate(ctx);
  const end = until && until < today ? until : today;
  const [books, dropped, log, runs] = await Promise.all([
    ctx.store.list(D, { type: 'book', where: { status: 'finished', finished_date: inPeriod(since, until) }, fields: STAT_FIELDS, order: { by: 'finished_date', desc: false }, all: true }),
    ctx.store.count(D, { type: 'book', where: { status: 'dropped', dropped_date: inPeriod(since, until) } }),
    ctx.store.group(D, { type: 'progress', since, until, by: 'month', sum: ['read'], days: true }),
    ctx.store.runs(D, { type: 'progress', since, until: end }),
  ]);

  const months = new Map();
  const month = (m) => months.get(m) || months.set(m, { month: m, books: 0, pages: 0 }).get(m);
  for (const b of books) {
    const r = month(b.finished_date.slice(0, 7));
    r.books++;
    r.pages += b.pages || 0;
  }
  for (const g of log) Object.assign(month(g.key), clean({ pages_read: g.sum.read, reading_days: g.days }));

  const rated = books.filter((b) => typeof b.rating === 'number');
  const avg = (xs) => (xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : undefined);
  const mean = avg(rated.map((b) => b.rating));
  const histogram = Array(11).fill(0);
  for (const b of rated) histogram[Math.min(10, Math.floor(b.rating))]++;

  const sized = books.filter((b) => b.pages > 0).sort((a, b) => a.pages - b.pages);
  const lengths = countBy(sized, (b) => LENGTHS.find(([, below]) => b.pages < below)[0]);
  const genred = books.filter((b) => b.genres?.length);
  const nonFiction = genred.filter((b) => b.genres.some((g) => NON_FICTION.has(canonGenre(g)))).length;
  const authors = [...countBy(books, (b) => b.author || undefined)]
    .filter(([, n]) => n > 1)
    .map(([author, n]) => clean({ author, books: n, avg_rating: avg(rated.filter((b) => b.author === author).map((b) => b.rating)) }))
    .sort((a, b) => b.books - a.books || (b.avg_rating ?? 0) - (a.avg_rating ?? 0))
    .slice(0, 5);
  const timed = books.filter((b) => b.started_date && b.started_date <= b.finished_date).map((b) => daysBetween(b.started_date, b.finished_date) + 1);
  const pace = countBy(books, (b) => b.pace);
  const short = (b) => clean({ title: b.title, author: b.author, rating: b.rating, pages: b.pages });

  return clean({
    period: clean({ since, until }),
    finished: books.length,
    pages: books.reduce((n, b) => n + (b.pages || 0), 0),
    dropped: dropped || undefined,
    by_month: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)),
    ratings: rated.length ? clean({ rated: rated.length, average: mean, spread: round1(Math.sqrt(rated.reduce((s, b) => s + (b.rating - mean) ** 2, 0) / rated.length)), histogram }) : undefined,
    length: sized.length ? clean({ average: Math.round(sized.reduce((n, b) => n + b.pages, 0) / sized.length), buckets: Object.fromEntries(LENGTHS.map(([k]) => [k, lengths.get(k) || 0])), unknown: books.length - sized.length || undefined }) : undefined,
    genres: top(countBy(genred, (b) => b.genres.map(canonGenre)), 8, 'genre'),
    fiction: genred.length ? { fiction: genred.length - nonFiction, non_fiction: nonFiction } : undefined,
    moods: top(countBy(books, (b) => b.moods), 6, 'mood'),
    pace: pace.size ? Object.fromEntries(PACES.filter((p) => pace.has(p)).map((p) => [p, pace.get(p)])) : undefined,
    top_authors: authors,
    days_per_book: avg(timed),
    highest_rated: [...rated].sort((a, b) => b.rating - a.rating || b.finished_date.localeCompare(a.finished_date)).slice(0, 3).map(short),
    longest: sized.length ? short(sized.at(-1)) : undefined,
    shortest: sized.length > 1 ? short(sized[0]) : undefined,
    reading: log.length || runs
      ? clean({ days: log.reduce((n, g) => n + g.days, 0), pages_read: log.reduce((n, g) => n + (g.sum.read || 0), 0) || undefined, updates: log.reduce((n, g) => n + g.count, 0), ...streaks(runs, end) })
      : undefined,
  });
}

/**
 * A few numbers for a recap of a period: books finished and their pages, average rating, the best
 * three, and reading days and pages read from the log. Two queries.
 */
export async function readingSummary(ctx, { since, until } = {}) {
  const [books, [log]] = await Promise.all([
    ctx.store.list(D, { type: 'book', where: { status: 'finished', finished_date: inPeriod(since, until) }, fields: ['title', 'author', 'rating', 'pages'], all: true }),
    ctx.store.group(D, { type: 'progress', since, until, sum: ['read'], days: true }),
  ]);
  const rated = books.filter((b) => typeof b.rating === 'number').sort((a, b) => b.rating - a.rating);
  return clean({
    finished: books.length,
    pages: books.reduce((n, b) => n + (b.pages || 0), 0) || undefined,
    average_rating: rated.length ? round1(rated.reduce((n, b) => n + b.rating, 0) / rated.length) : undefined,
    best: rated.slice(0, 3).map((b) => `${b.title}${b.author ? ` by ${b.author}` : ''} (${b.rating})`),
    reading_days: log?.count ? log.days : undefined,
    pages_read: log?.sum?.read || undefined,
  });
}

/** The period asked for: a year, since/until, or this year so far. */
export function periodOf(args, ctx) {
  if (args.year !== undefined) {
    if (!Number.isInteger(args.year) || args.year < 1900 || args.year > 2100) throw new ToolError(`year must be a 4-digit year, got "${args.year}"`);
    if (args.since || args.until) throw new ToolError('Pass year, or since/until, not both.');
    return { since: `${args.year}-01-01`, until: `${args.year}-12-31` };
  }
  const since = args.since ? dayOf(args.since, ctx, 'since') : args.until ? undefined : `${localDate(ctx).slice(0, 4)}-01-01`;
  const until = args.until ? dayOf(args.until, ctx, 'until') : undefined;
  if (since && until && since > until) throw new ToolError(`since (${since}) is after until (${until}).`);
  return { since, until };
}

export const statsTool = defineTool({
  name: 'books_stats',
  description:
    'Reading stats, like StoryGraph or a Goodreads year in books ("how much did I read this year?", "my reading in 2025", "chart my pages per month"). ' +
    'For a year (default this year) or since/until (all time: since "2000-01-01"). Returns { finished, pages, dropped, by_month [{ month, books, pages (of books finished), ' +
    'pages_read, reading_days (from page updates) }], ratings { average, spread (standard deviation), histogram (counts for 0..10, 8.5 counts as 8) }, ' +
    'length { average, buckets }, genres, fiction { fiction, non_fiction }, moods, pace, top_authors (2+ books), days_per_book (start to finish), ' +
    'highest_rated, longest, shortest, reading { days, pages_read, current_streak, longest_streak } } (streaks: consecutive days with a page update).',
  input: {
    year: { type: 'integer', description: 'A calendar year, e.g. 2025.' },
    since: { type: 'string', description: 'First day (YYYY-MM-DD), instead of year.' },
    until: { type: 'string', description: 'Last day (YYYY-MM-DD). Default today.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const stats = await readingStats(ctx, periodOf(args, ctx));
    if (!stats.finished && !stats.reading) stats.note = 'Nothing finished or logged in this period. Finished books count from their finished date; reading days and streaks from page updates (books_update page).';
    return stats;
  },
});
