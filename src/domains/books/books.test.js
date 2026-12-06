import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import books, { titleKey } from './index.js';

const tools = new Map(books.tools.map((t) => [t.name, t]));
const call = (ctx, n, args = {}) => runTool(tools.get(n), args, ctx);

test('module shape', () => {
  assert.deepEqual(books.tools.map((t) => t.name), ['books_add', 'books_update', 'books_list', 'books_remove', 'books_recommend', 'books_stats']);
  assert.deepEqual(books.tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name), ['books_list', 'books_recommend', 'books_stats']);
  assert.equal(titleKey('The Left Hand of Darkness!'), 'left hand of darkness');
});

test('reading list to finished, with progress and a yearly count', async () => {
  const ctx = testContext(); // 2026-12-01
  const a = await call(ctx, 'books_add', { title: 'Piranesi', author: 'Susanna Clarke', pages: 272, genres: ['Fantasy'] });
  assert.equal(a.action, 'created');
  assert.equal(a.book.status, 'to_read');
  assert.deepEqual(a.book.genres, ['fantasy']);

  // Adding again updates instead of duplicating, and never moves it back to to_read.
  const again = await call(ctx, 'books_add', { title: 'piranesi', genres: 'literary fiction' });
  assert.equal(again.action, 'updated');
  assert.deepEqual(again.book.genres, ['fantasy', 'literary fiction']);

  const p = await call(ctx, 'books_update', { book: 'piran', page: 136 });
  assert.equal(p.book.status, 'reading');
  assert.equal(p.book.started_date, '2026-12-01');
  assert.equal(p.book.progress, 'page 136 of 272 (50%)');
  const pct = await call(ctx, 'books_update', { book: 'Piranesi', percent: 75 });
  assert.equal(pct.book.page, 204);

  const done = await call(ctx, 'books_update', { book: 'Piranesi', status: 'finished', rating: 9 });
  assert.equal(done.book.status, 'finished');
  assert.equal(done.book.finished_date, '2026-12-01');
  assert.equal(done.book.page, undefined);
  assert.equal(done.book.rating, 9);
  assert.equal((await call(ctx, 'books_add', { title: 'Piranesi', status: 'to_read' })).note, 'Already finished; status kept.');

  await call(ctx, 'books_add', { title: 'Dune', author: 'Frank Herbert', status: 'reading', pages: 688 });
  await call(ctx, 'books_add', { title: 'Project Hail Mary', priority: 'high' });
  const list = await call(ctx, 'books_list');
  assert.deepEqual(list.counts, { reading: 1, to_read: 1, finished: 1 });
  assert.deepEqual(list.this_year, { finished: 1, pages: 272 });
  assert.equal(list.to_read[0].priority, 'high');
  assert.equal((await call(ctx, 'books_list', { query: 'herbert' })).reading[0].title, 'Dune');
});

test('ambiguous and missing books explain themselves', async () => {
  const ctx = testContext();
  await call(ctx, 'books_add', { title: 'Dune' });
  await call(ctx, 'books_add', { title: 'Dune Messiah' });
  assert.equal((await call(ctx, 'books_update', { book: 'dune', rating: 8 })).book.title, 'Dune', 'an exact title wins');
  await assert.rejects(call(ctx, 'books_update', { book: 'dun', rating: 8 }), /matches 2 books/);
  await assert.rejects(call(ctx, 'books_update', { book: 'Emma', page: 3 }), /No book called/);
  await assert.rejects(call(ctx, 'books_add', { title: 'X', rating: 11 }), /0-10/);
  const r = await call(ctx, 'books_remove', { book: 'Dune Messiah' });
  assert.equal(r.removed.title, 'Dune Messiah');
});

test('recommend returns taste and fitting candidates, and checks ideas against the library', async () => {
  const ctx = testContext();
  await call(ctx, 'books_add', { title: 'Piranesi', status: 'finished', rating: 9, genres: ['fantasy'] });
  await call(ctx, 'books_add', { title: 'Jonathan Strange', status: 'finished', rating: 8, genres: ['fantasy', 'historical'] });
  await call(ctx, 'books_add', { title: 'Some Thriller', status: 'finished', rating: 3, genres: ['thriller'] });
  await call(ctx, 'books_add', { title: 'The Night Circus', pages: 400, genres: ['fantasy'] });
  await call(ctx, 'books_add', { title: 'Long Epic', pages: 900, genres: ['fantasy'] });
  const rec = await call(ctx, 'books_recommend', { max_pages: 500 });
  assert.equal(rec.taste.top_genres[0].genre, 'fantasy');
  assert.equal(rec.taste.loved.length, 2);
  assert.equal(rec.taste.disliked[0].title, 'Some Thriller');
  assert.deepEqual(rec.candidates.map((c) => c.title), ['The Night Circus']);
  assert.equal(rec.library, undefined, 'the library is not listed; check covers it');
  assert.equal(rec.taste.library_size, 5);
  assert.match(rec.guidance, /at most 3/);
  assert.match(rec.guidance, /check/);

  const only = await call(ctx, 'books_recommend', { check: ['Piranesi by Susanna Clarke', 'Some Thriller (Anon)', 'Jonathan Strange & Mr Norrell', 'Dune'] });
  assert.deepEqual(Object.keys(only).sort(), ['check', 'guidance']);
  assert.deepEqual(only.check[0], { title: 'Piranesi by Susanna Clarke', have: true, status: 'finished', rating: 9, finished_date: '2026-12-01' });
  assert.equal(only.check[1].rating, 3);
  assert.equal(only.check[2].maybe, 'Jonathan Strange');
  assert.deepEqual(only.check[3], { title: 'Dune', have: false });
  const both = await call(ctx, 'books_recommend', { genre: 'fantasy', check: 'Long Epic' });
  assert.equal(both.check[0].status, 'to_read');
  assert.ok(both.candidates.length);
});

test('list caps each section and says how many there are', async () => {
  const ctx = testContext();
  for (let i = 0; i < 14; i++) await call(ctx, 'books_add', { title: `Book ${i}`, author: 'A', pages: 200 });
  const l = await call(ctx, 'books_list');
  assert.equal(l.to_read.length, 10);
  assert.equal(l.counts.to_read, 14);
  assert.match(l.more, /to_read: showing 10 of 14/);
  assert.deepEqual(Object.keys(l.to_read[0]).sort(), ['author', 'id', 'pages', 'title']);
  assert.equal((await call(ctx, 'books_list', { status: 'to_read', limit: 20 })).to_read.length, 14);
});

test('addBooks: many at once in one write, deduped, with estimated or missing finish dates', async () => {
  const { addBooks, READ_BEFORE_HUB } = await import('./index.js');
  const ctx = testContext(); // 2026-12-01
  await call(ctx, 'books_add', { title: 'The Hobbit', status: 'to_read' });
  await call(ctx, 'books_add', { title: 'Hobbit Tales', status: 'to_read' });
  const q0 = ctx.queries();
  const r = await addBooks(ctx, [
    { title: 'Hobbit', author: 'J.R.R. Tolkien', pages: 310, genres: ['Fantasy'], status: 'finished', when: 'recent', rating: 9 },
    { title: '1984', author: 'George Orwell', status: 'finished', when: 'earlier' },
    { title: '1984', author: 'George Orwell', status: 'finished', when: 'earlier' }, // twice in one batch
    { title: 'Sapiens', rating: 7 },
    { title: 'Dune', status: 'to_read' },
    { title: 'Nothing picked' },
  ]);
  assert.equal(ctx.queries() - q0, 4, 'one load, two lookups (creators, adaptations), one write');
  assert.deepEqual([r.read, r.to_read, r.rated], [3, 1, 0]);
  const all = await ctx.store.list('books', { type: 'book', all: true });
  assert.equal(all.length, 2 + 3);
  const hobbit = all.find((b) => b.title === 'The Hobbit');
  assert.deepEqual([hobbit.status, hobbit.rating, hobbit.finished_date, hobbit.date_estimated, hobbit.pages], ['finished', 9, '2026-12-01', true, 310]);
  assert.deepEqual(hobbit.genres, ['fantasy']);
  assert.equal(all.find((b) => b.title === 'Hobbit Tales').status, 'to_read', 'exact titles only');
  const orwell = all.find((b) => b.title === '1984');
  assert.equal(orwell.finished_date, undefined);
  assert.deepEqual(orwell.tags, [READ_BEFORE_HUB]);
  assert.equal(all.find((b) => b.title === 'Sapiens').status, 'finished');
  assert.equal((await call(ctx, 'books_list', {})).this_year.finished, 1, 'only the dated one counts this year');
  assert.equal((await call(ctx, 'books_list', { status: 'finished' })).finished[0].date_estimated, true);

  // A real finish later clears the estimate.
  await call(ctx, 'books_update', { book: 'The Hobbit', status: 'reading' });
  const done = await call(ctx, 'books_update', { book: 'The Hobbit', status: 'finished' });
  assert.equal(done.book.date_estimated, undefined);

  // Nothing to change writes nothing.
  const q1 = ctx.queries();
  const none = await addBooks(ctx, [{ title: 'Dune', status: 'to_read' }, { title: '1984', author: 'George Orwell', status: 'finished', when: 'earlier' }]);
  assert.deepEqual([none.read, none.to_read, none.rated, none.saved.length], [0, 0, 0, 0]);
  assert.equal(ctx.queries() - q1, 1);
});

test('books_list filters and sorts in SQL: genre, author, min_rating, text, sort', async () => {
  const ctx = testContext();
  const add = (title, author, genres, extra = {}) => call(ctx, 'books_add', { title, author, genres, ...extra });
  await add('Glass Orchard', 'Ada Example', ['fantasy'], { status: 'finished', rating: 9, pages: 400 });
  await add('Salt Gate', 'Ada Example', ['urban fantasy'], { status: 'finished', rating: 6.5, pages: 250 });
  await add('Iron Tide', 'Ben Sample', ['Science Fiction'], { status: 'finished', rating: 8, pages: 600 });
  await add('Quiet Harbor', 'Cara Placeholder', ['mystery'], { priority: 'low' });
  await add('Ember Sea', 'Ben Sample', ['sci-fi'], { priority: 'high' });
  await add('Paper House', 'Cara Placeholder', ['mystery']);

  const fantasy = await call(ctx, 'books_list', { genre: 'fantasy' });
  assert.deepEqual(fantasy.finished.map((b) => b.title).sort(), ['Glass Orchard', 'Salt Gate'], '"fantasy" also matches "urban fantasy"');
  assert.deepEqual(fantasy.counts, { reading: 0, to_read: 0, finished: 2 });

  const scifi = await call(ctx, 'books_list', { genre: 'sci fi', status: 'all' });
  assert.deepEqual([...(scifi.finished || []), ...(scifi.to_read || [])].map((b) => b.title).sort(), ['Ember Sea', 'Iron Tide']);

  const byAda = await call(ctx, 'books_list', { author: 'example' });
  assert.equal(byAda.finished.length, 2);

  const best = await call(ctx, 'books_list', { status: 'finished', min_rating: 7, sort: 'rating' });
  assert.deepEqual(best.finished.map((b) => [b.title, b.rating]), [['Glass Orchard', 9], ['Iron Tide', 8]]);
  const short = await call(ctx, 'books_list', { status: 'finished', sort: 'pages' });
  assert.deepEqual(short.finished.map((b) => b.title), ['Salt Gate', 'Glass Orchard', 'Iron Tide'], 'shortest first');

  // The reading list: high priority first, low last.
  const toRead = await call(ctx, 'books_list', { status: 'to_read' });
  assert.equal(toRead.to_read[0].title, 'Ember Sea');
  assert.equal(toRead.to_read.at(-1).title, 'Quiet Harbor');

  const q = await call(ctx, 'books_list', { query: 'harbor' });
  assert.deepEqual(q.to_read.map((b) => b.title), ['Quiet Harbor']);
  const none = await call(ctx, 'books_list', { genre: 'poetry' });
  assert.ok(Object.values(none.counts).every((n) => n === 0));
});

// ---------------------------------------------------------------- phase 7: reading log, stats, quotes, moods

test('the reading log: each page update, start and finish is a dated record; stats count reading days, pages read and streaks', async () => {
  const ctx = testContext(); // 2026-12-01
  const added = await call(ctx, 'books_add', { title: 'Dune', author: 'Frank Herbert', pages: 600, genres: ['sci-fi'], moods: ['adventurous', 'Dark', 'cozy'], pace: 'medium' });
  assert.deepEqual(added.book.moods, ['adventurous', 'dark']);
  assert.deepEqual(added.book.tags, ['cozy'], 'a word that is not a mood is kept as a tag');
  const id = added.book.id;
  const first = await call(ctx, 'books_update', { book: 'Dune', page: 50, date: '2026-11-28' });
  assert.equal(first.pages_read, 50);
  assert.equal(first.book.started_date, '2026-11-28', 'the day given, not today');
  assert.equal((await call(ctx, 'books_update', { book: 'Dune', page: 120, date: '2026-11-29' })).pages_read, 70);
  assert.equal((await call(ctx, 'books_update', { book: 'Dune', page: 200, date: 'yesterday' })).pages_read, 80);
  const same = await call(ctx, 'books_update', { book: 'Dune', page: 200, date: 'yesterday' });
  assert.equal(same.pages_read, undefined, 'the same page again is not reading');
  const done = await call(ctx, 'books_update', { book: 'Dune', status: 'finished', rating: 9 });
  assert.equal(done.pages_read, 400, 'a finish counts the pages left');
  await assert.rejects(call(ctx, 'books_update', { book: 'Dune', page: 3, date: '2026-12-05' }), /future/);

  const log = await ctx.store.children('books', id, { type: 'progress', order: { by: 'when', desc: false }, limit: 10 });
  assert.deepEqual(log.map((p) => [p.date, p.page, p.read, p.status]), [
    ['2026-11-28', 50, 50, 'reading'],
    ['2026-11-29', 120, 70, undefined],
    ['2026-11-30', 200, 80, undefined],
    ['2026-12-01', 600, 400, 'finished'],
  ]);

  const q0 = ctx.queries();
  const s = await call(ctx, 'books_stats');
  assert.equal(ctx.queries() - q0, 4);
  assert.equal(s.finished, 1);
  assert.equal(s.pages, 600);
  assert.deepEqual(s.by_month, [
    { month: '2026-11', books: 0, pages: 0, pages_read: 200, reading_days: 3 },
    { month: '2026-12', books: 1, pages: 600, pages_read: 400, reading_days: 1 },
  ]);
  assert.deepEqual(s.reading, { days: 4, pages_read: 600, updates: 4, current_streak: 4, longest_streak: 4, longest_streak_ended: '2026-12-01' });
  assert.equal(s.days_per_book, 4);
  assert.deepEqual(s.moods, [{ mood: 'adventurous', books: 1 }, { mood: 'dark', books: 1 }]);
  assert.deepEqual(s.pace, { medium: 1 });

  // A book finished with no page updates adds no pages to any day; a finished book read again starts over.
  await call(ctx, 'books_add', { title: 'Piranesi', pages: 272, status: 'finished' });
  const again = await call(ctx, 'books_update', { book: 'Dune', status: 'reading', page: 30 });
  assert.equal(again.pages_read, 30);
  assert.equal((await call(ctx, 'books_stats')).reading.pages_read, 630);
});

test('books_stats: a year of finished books by month, ratings spread, lengths, genres, fiction, authors and highlights', async () => {
  const ctx = testContext();
  const put = (title, author, finished_date, extra) => ({ id: `bk_${title.replace(/\W/g, '')}`, type: 'book', title, author, status: 'finished', started_date: finished_date.slice(0, 8) + '01', finished_date, ...extra });
  await ctx.store.putMany('books', [
    put('Alpha', 'Ann', '2025-01-10', { pages: 150, rating: 9, genres: ['sci-fi'], moods: ['tense'], pace: 'fast' }),
    put('Beta', 'Ann', '2025-01-20', { pages: 320, rating: 7.5, genres: ['memoir'], moods: ['reflective', 'tense'] }),
    put('Gamma', 'Ann', '2025-03-05', { pages: 510, rating: 4, genres: ['fantasy'] }),
    put('Delta', 'Bo', '2025-03-30', { rating: 10, genres: ['non-fiction', 'history'] }),
    put('Epsilon', 'Bo', '2025-07-01', { pages: 250 }),
    put('Other year', 'Ann', '2024-12-31', { pages: 999, rating: 1 }),
    { id: 'bk_dnf', type: 'book', title: 'Gave Up', status: 'dropped', dropped_date: '2025-05-05' },
  ]);
  const s = await call(ctx, 'books_stats', { year: 2025 });
  assert.deepEqual(s.period, { since: '2025-01-01', until: '2025-12-31' });
  assert.equal(s.finished, 5);
  assert.equal(s.pages, 1230);
  assert.equal(s.dropped, 1);
  assert.deepEqual(s.by_month.map((m) => [m.month, m.books, m.pages]), [['2025-01', 2, 470], ['2025-03', 2, 510], ['2025-07', 1, 250]]);
  assert.equal(s.ratings.rated, 4);
  assert.equal(s.ratings.average, 7.6);
  assert.equal(s.ratings.spread, 2.3);
  assert.deepEqual(s.ratings.histogram, [0, 0, 0, 0, 1, 0, 0, 1, 0, 1, 1], '7.5 counts as 7');
  assert.deepEqual(s.length, { average: 308, buckets: { 'under 200': 1, '200-299': 1, '300-399': 1, '400-499': 0, '500+': 1 }, unknown: 1 });
  assert.deepEqual(s.fiction, { fiction: 2, non_fiction: 2 }, 'memoir and history are non-fiction; a book with no genres is neither');
  assert.equal(s.genres.length, 5);
  assert.deepEqual(s.top_authors, [{ author: 'Ann', books: 3, avg_rating: 6.8 }, { author: 'Bo', books: 2, avg_rating: 10 }]);
  assert.deepEqual(s.moods, [{ mood: 'tense', books: 2 }, { mood: 'reflective', books: 1 }]);
  assert.deepEqual(s.pace, { fast: 1 });
  assert.deepEqual(s.highest_rated.map((b) => b.title), ['Delta', 'Alpha', 'Beta']);
  assert.equal(s.longest.title, 'Gamma');
  assert.equal(s.shortest.title, 'Alpha');
  assert.equal(s.reading, undefined, 'no reading log in that year');

  await assert.rejects(call(ctx, 'books_stats', { year: 2025, since: '2025-01-01' }), /not both/);
  const empty = await call(ctx, 'books_stats', { since: '2026-01-01' });
  assert.equal(empty.finished, 0);
  assert.match(empty.note, /Nothing finished/);
});

test('quotes: saved with books_update, listed newest first, searched, per book, removed, and deleted with the book', async () => {
  const ctx = testContext();
  await call(ctx, 'books_add', { title: 'Piranesi', author: 'Susanna Clarke', pages: 272, status: 'reading' });
  await call(ctx, 'books_add', { title: 'Gilead', author: 'Marilynne Robinson' });
  const q0 = ctx.queries();
  const a = await call(ctx, 'books_update', { book: 'piranesi', quote: 'The Beauty of the House is immeasurable; its Kindness infinite.' });
  assert.equal(ctx.queries() - q0, 2, 'only a quote: the book is not rewritten');
  assert.equal(a.quote.book, 'Piranesi');
  assert.equal(a.book.title, 'Piranesi');
  ctx.setNow('2026-12-02T18:00:00Z');
  const b = await call(ctx, 'books_update', { book: 'Piranesi', page: 120, quote: { text: 'I am the Beloved Child of the House.', page: 118, note: 'chapter two' } });
  assert.equal(b.book.page, 120, 'the quote\'s page is not progress');
  assert.equal(b.quote.page, 118);
  await call(ctx, 'books_update', { book: 'Gilead', quote: { text: 'There are a thousand thousand reasons to live this life.' } });
  await assert.rejects(call(ctx, 'books_update', { book: 'Gilead', quote: { page: 3 } }), /text/);

  const all = await call(ctx, 'books_list', { quotes: true });
  assert.equal(all.total, 3);
  assert.deepEqual(all.quotes.map((q) => q.book), ['Gilead', 'Piranesi', 'Piranesi']);
  const one = await call(ctx, 'books_list', { book: 'Piranesi' });
  assert.equal(one.book.title, 'Piranesi');
  assert.deepEqual(one.quotes.map((q) => q.page), [118, undefined]);
  assert.equal(one.quotes[0].book, undefined, 'one book: its title is said once');
  const found = await call(ctx, 'books_list', { quotes: true, query: 'house kindness' });
  assert.equal(found.quotes[0].text, 'The Beauty of the House is immeasurable; its Kindness infinite.');
  assert.equal(found.total, 2);
  assert.match((await call(ctx, 'books_list', { quotes: true, query: 'lighthouse' })).note, /No saved quote/);

  const r = await call(ctx, 'books_remove', { quote_id: a.quote.id });
  assert.equal(r.removed, 'quote');
  await assert.rejects(call(ctx, 'books_remove', { quote_id: a.quote.id }), /No saved quote/);
  await assert.rejects(call(ctx, 'books_remove', {}), /exactly one/);
  const gone = await call(ctx, 'books_remove', { book: 'Piranesi' });
  assert.equal(gone.log_and_quotes_removed, 3, 'its quote, its start and its page update');
  assert.equal((await call(ctx, 'books_list', { quotes: true })).total, 1);
  assert.equal(await ctx.store.count('books', { type: 'progress' }), 0);
});

test('recommend: moods and pace of to-read books fit the request', async () => {
  const ctx = testContext();
  await call(ctx, 'books_add', { title: 'Cozy One', genres: ['fantasy'], moods: ['lighthearted', 'relaxing'], pace: 'slow' });
  await call(ctx, 'books_add', { title: 'Dark One', genres: ['fantasy'], moods: ['dark', 'tense'], pace: 'fast' });
  await call(ctx, 'books_add', { title: 'Plain One', genres: ['fantasy'] });
  const dark = await call(ctx, 'books_recommend', { mood: 'something dark and gripping', pace: 'fast' });
  assert.equal(dark.candidates[0].title, 'Dark One');
  assert.match(dark.candidates[0].why, /mood: dark, tense/);
  assert.match(dark.candidates[0].why, /fast pace/);
  assert.deepEqual(dark.candidates[0].moods, ['dark', 'tense']);
  assert.equal(dark.candidates.at(-1).title, 'Cozy One', 'a different pace sorts last');
  assert.equal((await call(ctx, 'books_recommend', { mood: 'light' })).candidates[0].title, 'Cozy One');
});

test('readingSummary: a recap of a period in two queries', async () => {
  const { readingSummary } = await import('./index.js');
  const ctx = testContext();
  await call(ctx, 'books_add', { title: 'Alpha', pages: 300, status: 'reading' });
  await call(ctx, 'books_update', { book: 'Alpha', page: 100 });
  await call(ctx, 'books_update', { book: 'Alpha', status: 'finished', rating: 8 });
  await call(ctx, 'books_add', { title: 'Beta', author: 'Bo', pages: 200, status: 'finished', rating: 9.5 });
  const q0 = ctx.queries();
  const r = await readingSummary(ctx, { since: '2026-12-01', until: '2026-12-31' });
  assert.equal(ctx.queries() - q0, 2);
  assert.deepEqual(r, { finished: 2, pages: 500, average_rating: 8.8, best: ['Beta by Bo (9.5)', 'Alpha (8)'], reading_days: 1, pages_read: 300 });
  assert.deepEqual(await readingSummary(ctx, { since: '2025-01-01', until: '2025-12-31' }), { finished: 0 });
});

test('a page count can be cleared', async () => {
  const ctx = testContext();
  await call(ctx, 'books_add', { title: 'Piranesi', author: 'Susanna Clarke', pages: 999 });
  const r = await call(ctx, 'books_update', { book: 'Piranesi', pages: null });
  const [b] = await ctx.store.list('books', { type: 'book' });
  assert.equal(b.pages, undefined, JSON.stringify(r));
});
