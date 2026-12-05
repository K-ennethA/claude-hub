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

test('recommend returns taste, fitting candidates and the library', async () => {
  const ctx = testContext();
  await call(ctx, 'books_add', { title: 'Piranesi', status: 'finished', rating: 9, genres: ['fantasy'] });
  await call(ctx, 'books_add', { title: 'Jonathan Strange', status: 'finished', rating: 8, genres: ['fantasy', 'historical'] });
  await call(ctx, 'books_add', { title: 'Some Thriller', status: 'finished', rating: 3, genres: ['thriller'] });
  await call(ctx, 'books_add', { title: 'The Night Circus', pages: 400, genres: ['fantasy'] });
  await call(ctx, 'books_add', { title: 'Long Epic', pages: 900, genres: ['fantasy'] });
  const rec = await call(ctx, 'books_recommend', { max_pages: 500 });
  assert.equal(rec.taste_profile.top_genres[0].genre, 'fantasy');
  assert.equal(rec.taste_profile.loved.length, 2);
  assert.equal(rec.taste_profile.disliked[0].title, 'Some Thriller');
  assert.deepEqual(rec.candidates.map((c) => c.title), ['The Night Circus']);
  assert.ok(rec.library.includes('Long Epic'));
  assert.match(rec.guidance, /at most 3/);
});
