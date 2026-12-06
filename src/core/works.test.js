// Phase 4 (docs/DATA-MODEL.md section 6): what books, shows and movies share. The helpers in
// works.js, genres.js and taste.js, the store reads they use, and the two recommenders across
// both catalogs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../testing/sqlite-d1.js';
import { runTool } from './tools.js';
import { TOOLS } from '../registry.js';
import { runBackfills } from './backfill.js';
import { titleKey, splitBookRef, creatorKey, creatorId, creatorNames, splitSeriesTitle, seriesId, seriesPosition, nextInSeries } from './works.js';
import { canonGenre, genreList, genreMatches, asGenre } from './genres.js';
import { tasteProfile, adaptationPairs } from './taste.js';

const call = (ctx, name, args = {}) => runTool(TOOLS.get(name), args, ctx);

test('keys and names', () => {
  assert.equal(titleKey('The Left Hand of Darkness!'), 'left hand of darkness');
  assert.equal(titleKey('Café & Crêpes'), 'cafe and crepes');
  assert.deepEqual(splitBookRef('Dune by Frank Herbert'), { title: 'Dune', author: 'Frank Herbert' });
  assert.deepEqual(splitBookRef('Dune (Frank Herbert)'), { title: 'Dune', author: 'Frank Herbert' });
  assert.deepEqual(splitBookRef('Blade Runner (1982)'), { title: 'Blade Runner (1982)' });
  assert.equal(creatorKey('J.R.R. Tolkien'), 'tolkien');
  assert.equal(creatorId('Ursula K. Le Guin'), creatorId('Ursula Le Guin'));
  assert.deepEqual(creatorNames('Ada Example and Ben Sample, ada example'), ['Ada Example', 'Ben Sample']);
  assert.deepEqual(splitSeriesTitle('The Glass Orchard (Orchard Cycle, #2)'), { title: 'The Glass Orchard', series: 'Orchard Cycle', position: 2 });
  assert.deepEqual(splitSeriesTitle('Omnibus (Orchard Cycle, #1-3)'), { title: 'Omnibus (Orchard Cycle, #1-3)' });
  assert.equal(seriesId('The Orchard Cycle'), seriesId('orchard cycle'));
  assert.equal(seriesPosition('#2.5'), 2.5);
  assert.equal(seriesPosition('0'), undefined);
});

test('one genre vocabulary for books and screen', () => {
  assert.equal(canonGenre('Science Fiction'), 'sci-fi');
  assert.equal(canonGenre('sci fi'), 'sci-fi');
  assert.deepEqual(genreList('Sci-Fi, science fiction / Fantasy'), ['sci-fi', 'fantasy']);
  assert.ok(genreMatches(['dark comedy'], 'comedy'));
  assert.ok(!genreMatches(['drama'], 'comedy'));
  assert.equal(asGenre('historical-fiction'), 'historical fiction');
  assert.equal(asGenre('owned'), undefined);
});

test('next in series skips series that went badly', () => {
  const recs = [
    { id: 'a1', status: 'finished', rating: 9, finished_date: '2026-01-01' },
    { id: 'a2', status: 'to_read' },
    { id: 'b1', status: 'finished', rating: 3, finished_date: '2026-02-01' },
    { id: 'b2', status: 'to_read' },
    { id: 'c1', status: 'finished', rating: 8, finished_date: '2026-03-01' },
    { id: 'c2', status: 'dropped' },
    { id: 'd1', status: 'finished', rating: 8, finished_date: '2026-04-01' },
  ];
  const members = new Map([
    ['a1', { series: 'se_a', name: 'A', position: 1 }], ['a2', { series: 'se_a', name: 'A', position: 2 }],
    ['b1', { series: 'se_b', name: 'B', position: 1 }], ['b2', { series: 'se_b', name: 'B', position: 2 }],
    ['c1', { series: 'se_c', name: 'C', position: 1 }], ['c2', { series: 'se_c', name: 'C', position: 2 }],
    ['d1', { series: 'se_d', name: 'D', position: 1 }],
  ]);
  const out = nextInSeries(members, new Map(recs.map((r) => [r.id, r])), { done: (r) => r.status === 'finished', when: (r) => r.finished_date });
  assert.deepEqual(out.map((x) => [x.series, x.next?.id]), [['D', undefined], ['A', 'a2']], 'B was rated 3, C was dropped; D has no next one in the library');
});

test('one taste profile from books and screen', () => {
  const books = [
    { id: 'b1', title: 'Glass Orchard', author: 'Ada Example', status: 'finished', rating: 9, genres: ['fantasy'] },
    { id: 'b2', title: 'Salt Gate', author: 'Ada Example', status: 'finished', rating: 8, genres: ['fantasy'] },
    { id: 'b3', title: 'Iron Tide', author: 'Ben Sample', status: 'dropped', genres: ['horror'] },
  ];
  const titles = [
    { id: 't1', name: 'Quiet Harbor', kind: 'movie', status: 'finished', rating: 9, genres: ['fantasy'], creators: ['Cara Placeholder'] },
    { id: 't2', name: 'Night Ferry', kind: 'movie', status: 'finished', rating: 2, genres: ['horror'] },
  ];
  const p = tasteProfile({ books, titles });
  assert.equal(p.top_genres[0].genre, 'fantasy');
  assert.equal(p.top_genres[0].books, 2);
  assert.equal(p.top_genres[0].screen, 1);
  assert.ok(p.affinity.get('horror') < 0);
  assert.equal(p.top_creators[0].name, 'Ada Example');
  assert.ok(p.lovedCreators.has(creatorKey('Cara Placeholder')));

  // Adaptations: by link, or by the book key in based_on.
  const pairs = adaptationPairs(books, [
    { id: 't3', name: 'Glass Orchard', kind: 'movie', status: 'watchlist', based_on: 'Glass Orchard by Ada Example', based_on_key: 'glass orchard' },
    { id: 't4', name: 'Unread Story', kind: 'tv', status: 'watchlist', based_on: 'Some Novel by Someone', based_on_key: 'some novel' },
  ], []);
  assert.deepEqual(pairs.map((p) => [p.title.id, p.book?.id]), [['t3', 'b1'], ['t4', undefined]]);
});

test('adaptations link both ways, and the recommenders read across books and screen', async () => {
  const ctx = testContext();
  // A book first, then its movie: linked when the movie is added.
  await call(ctx, 'books_add', { title: 'The Glass Orchard', author: 'Ada Example', status: 'finished', rating: 9, genres: ['fantasy'], series: 'Orchard Cycle', series_position: 1 });
  await call(ctx, 'books_add', { title: 'The Copper Orchard', author: 'Ada Example', genres: ['fantasy'], series: 'Orchard Cycle', series_position: 2 });
  await call(ctx, 'media_add_title', { title: 'Glass Orchard', kind: 'movie', year: 2024, genres: ['fantasy'], based_on: 'The Glass Orchard by Ada Example' });
  // A show first, then its book: linked when the book is added.
  await call(ctx, 'media_add_title', { title: 'Salt Harbor', kind: 'tv', year: 2025, genres: ['mystery'], based_on: 'Salt Harbor by Ben Sample' });
  await call(ctx, 'books_add', { title: 'Salt Harbor', author: 'Ben Sample', genres: ['mystery'] });

  const links = await ctx.store.linksOf({ rel: 'adaptation_of', from: 'media', fields: ['title'] });
  assert.deepEqual(links.map((l) => l.record.title).sort(), ['Salt Harbor', 'The Glass Orchard']);

  const books = await call(ctx, 'books_recommend', {});
  assert.equal(books.next_in_series[0].series, 'Orchard Cycle');
  assert.match(books.next_in_series[0].next, /Copper Orchard/);
  assert.match(books.read_before_watching[0].book, /Salt Harbor/);
  const copper = books.candidates.find((c) => /Copper/.test(c.title));
  assert.match(copper.why, /next in Orchard Cycle/);
  assert.match(books.candidates.find((c) => c.title === 'Salt Harbor').why, /read it before watching Salt Harbor/);
  assert.ok(books.taste.top_creators.some((c) => c.name === 'Ada Example'));

  const screen = await call(ctx, 'media_recommend', {});
  assert.match(screen.from_books[0].book, /Glass Orchard/);
  const glass = screen.watchlist_candidates.find((c) => c.name === 'Glass Orchard');
  assert.ok(glass.reasons.some((r) => /adapts The Glass Orchard/.test(r)), JSON.stringify(glass.reasons));
  const salt = screen.watchlist_candidates.find((c) => c.name === 'Salt Harbor');
  assert.match(salt.read_first, /Salt Harbor by Ben Sample \(on their reading list\)/);

  // Renaming the book's author moves its creator link.
  await call(ctx, 'books_update', { book: 'Salt Harbor', author: 'Bea Sample' });
  const by = await ctx.store.linksOf({ rel: 'by', from: 'books', fields: ['name'] });
  assert.deepEqual(by.filter((l) => l.record.name.endsWith('Sample')).map((l) => l.record.name), ['Bea Sample']);
});

test('store: substring and list filters, ranked order, filters on the parent, outside ids', async () => {
  const { store } = testContext();
  await store.putMany('media', [
    { id: 't1', type: 'title', name: 'Alpha', genres: ['dark comedy'], rating: 9, priority: 'low' },
    { id: 't2', type: 'title', name: 'Beta', genres: ['drama'], rating: 6, priority: 'high' },
    { id: 't3', type: 'title', name: 'Gamma', genres: ['Comedy'], priority: 'normal' },
    { id: 'w1', type: 'watch', date: '2026-01-01', parent: 't1' },
    { id: 'w2', type: 'watch', date: '2026-01-02', parent: 't2' },
    { id: 'w3', type: 'watch', date: '2026-01-03', parent: 't3' },
  ]);
  const names = (rows) => rows.map((r) => r.name || r.id);
  assert.deepEqual(names(await store.list('media', { type: 'title', where: { name: { contains: 'ET' } } })), ['Beta']);
  assert.deepEqual(names(await store.list('media', { type: 'title', where: { genres: { has_contains: 'comedy' } }, order: { by: 'id', desc: false } })), ['Alpha', 'Gamma']);
  assert.deepEqual(names(await store.list('media', { type: 'title', order: [{ by: 'priority', rank: ['high', '*', 'low'] }, { by: 'id', desc: false }] })), ['Beta', 'Gamma', 'Alpha']);
  assert.deepEqual(names(await store.list('media', { type: 'watch', parentWhere: { rating: { gte: 7 } } })), ['w1']);
  assert.deepEqual(names(await store.list('media', { type: 'watch', parentWhere: { genres: { has_contains: 'comedy' } }, order: { by: 'id', desc: false } })), ['w1', 'w3']);

  await store.commit({ ids: [{ source: 'tmdb', ext_id: 'movie/1', to: ['media', 't1'] }, { source: 'imdb', ext_id: 'tt1', to: ['media', 't1'] }] });
  await store.commit({ ids: [{ source: 'tmdb', ext_id: 'movie/1', to: ['media', 't2'] }] }); // first wins
  const found = await store.findExternal([['tmdb', 'movie/1'], ['imdb', 'tt1'], ['tmdb', 'movie/404']]);
  assert.deepEqual(Object.fromEntries(found), { 'tmdb:movie/1': ['media', 't1'], 'imdb:tt1': ['media', 't1'] });
  assert.deepEqual(await store.externalIdsOf('media', 't1'), { tmdb: 'movie/1', imdb: 'tt1' });
  await store.remove('media', 't1');
  assert.equal((await store.findExternal([['tmdb', 'movie/1']])).size, 0, 'ids go with their record');
});

test('phase 4 backfills are safe to run twice', async () => {
  const ctx = testContext();
  // Old-shaped records: no keys, genres as written, no creator or adaptation links.
  await ctx.store.putMany('books', [
    { id: 'bk_1', type: 'book', title: 'The Glass Orchard', author: 'Ada Example', status: 'finished', rating: 9, genres: ['Science Fiction'] },
  ]);
  await ctx.store.putMany('media', [
    { id: 't_1', type: 'title', name: 'Glass Orchard', kind: 'movie', status: 'watchlist', genres: ['Sci Fi'], creators: ['Cara Placeholder'], based_on: 'The Glass Orchard by Ada Example' },
  ]);
  const runAll = async () => {
    for (let r = await runBackfills(ctx.store.db, { maxSteps: 50 }); r.pending || r.errors.length; r = await runBackfills(ctx.store.db, { maxSteps: 50 })) {
      if (r.errors.length) throw new Error(JSON.stringify(r.errors));
    }
  };
  await runAll();
  const snapshot = async () => JSON.stringify([
    await ctx.store.list('books', { type: 'book', all: true }),
    await ctx.store.list('media', { type: 'title', all: true }),
    await ctx.store.list('creators', { all: true }),
    (await ctx.store.linksOf({ rel: 'by' })).length,
    (await ctx.store.linksOf({ rel: 'adaptation_of' })).length,
  ].map((x) => (Array.isArray(x) ? x.map(({ updated_at, created_at, ...r }) => r) : x)));
  const first = await snapshot();
  const [book] = await ctx.store.list('books', { type: 'book', all: true });
  const [title] = await ctx.store.list('media', { type: 'title', all: true });
  assert.equal(book.key, 'glass orchard');
  assert.deepEqual(book.genres, ['sci-fi']);
  assert.deepEqual(title.genres, ['sci-fi']);
  assert.equal(title.based_on_key, 'glass orchard');
  assert.equal((await ctx.store.linksOf({ rel: 'adaptation_of' })).length, 1);
  assert.equal((await ctx.store.linksOf({ rel: 'by' })).length, 2);

  // Forget they ran, and run them again: nothing changes.
  ctx.store.db.db.exec("DELETE FROM hub_settings WHERE key IN ('backfill:books-keys', 'backfill:books-genres', 'backfill:books-creators', 'backfill:books-adaptations', 'backfill:media-keys', 'backfill:media-genres', 'backfill:media-creators')");
  await runAll();
  assert.equal(await snapshot(), first);
});
