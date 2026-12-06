import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import books, { titleKey } from './index.js';

const tools = new Map(books.tools.map((t) => [t.name, t]));
const call = (ctx, n, args = {}) => runTool(tools.get(n), args, ctx);

test('module shape', () => {
  assert.deepEqual(books.tools.map((t) => t.name), ['books_add', 'books_update', 'books_list', 'books_remove', 'books_recommend']);
  assert.deepEqual(books.tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name), ['books_list', 'books_recommend']);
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
