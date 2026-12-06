import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import { readCsv } from '../../core/csv.js';
import media from './index.js';
import { importTitles, mediaSource } from './import.js';

const tools = new Map(media.tools.map((t) => [t.name, t]));
const call = (ctx, n, args = {}) => runTool(tools.get(n), args, ctx);

// Small synthetic Letterboxd exports.
const WATCHED = `Date,Name,Year,Letterboxd URI
2021-03-04,The Paper Kite,2014,https://boxd.it/aa01
2021-03-05,Night Ferry,2019,https://boxd.it/aa02
`;
const RATINGS = `Date,Name,Year,Letterboxd URI,Rating
2021-03-04,The Paper Kite,2014,https://boxd.it/aa01,4.5
2022-07-01,Harbor Lights,2008,https://boxd.it/aa03,2
`;
const DIARY = `Date,Name,Year,Letterboxd URI,Rating,Rewatch,Tags,Watched Date
2023-01-02,Night Ferry,2019,https://boxd.it/d001,3.5,,"cinema, sci-fi",2023-01-01
2024-02-10,Night Ferry,2019,https://boxd.it/d002,4,Yes,,2024-02-09
2024-05-05,Quiet Field,2021,https://boxd.it/d003,,,,2024-05-04
`;
const WATCHLIST = `Date,Name,Year,Letterboxd URI
2024-08-08,Distant Shore,2022,https://boxd.it/aa09
2024-08-08,Quiet Field,2021,https://boxd.it/aa10
`;
const IMPORT_FORMAT = `Title,Year,tmdbID,imdbID,Directors,Rating10,WatchedDate,Rewatch,Tags
Hollow Signal,2018,551001,tt0000001,"Ida Director",7,2022-10-31,false,horror
Hollow Signal,2018,551001,tt0000001,"Ida Director",8,2023-10-31,true,
`;

const piece = (text) => readCsv(text, { maxRows: 100 });

test('which Letterboxd file it is', () => {
  assert.deepEqual(mediaSource(piece(DIARY).columns), { source: 'letterboxd', file: 'diary' });
  assert.deepEqual(mediaSource(piece(RATINGS).columns), { source: 'letterboxd', file: 'ratings' });
  assert.deepEqual(mediaSource(piece(WATCHED).columns, { filename: 'watched.csv' }), { source: 'letterboxd', file: 'watched' });
  assert.deepEqual(mediaSource(piece(WATCHLIST).columns, { filename: 'watchlist.csv' }), { source: 'letterboxd', file: 'watchlist' });
  assert.deepEqual(mediaSource(piece(WATCHLIST).columns, { as: 'watchlist' }), { source: 'letterboxd', file: 'watchlist' });
  assert.deepEqual(mediaSource(piece(IMPORT_FORMAT).columns), { source: 'letterboxd', file: 'list' });
  assert.equal(mediaSource(['Title', 'Author']), null);
});

test('Letterboxd: watched, ratings, diary and watchlist, merged without duplicates', async () => {
  const ctx = testContext();
  // Already in the hub, on the watchlist.
  await call(ctx, 'media_add_title', { title: 'Night Ferry', kind: 'movie', year: 2019, genres: ['thriller'] });

  assert.deepEqual(await importTitles(ctx, piece(WATCHED).rows, 'watched'), { rows: 2, added: 1, updated: 1, unchanged: 0, watches: 0, skipped: 0 });
  assert.deepEqual(await importTitles(ctx, piece(RATINGS).rows, 'ratings'), { rows: 2, added: 1, updated: 1, unchanged: 0, watches: 0, skipped: 0 });
  const q0 = ctx.queries();
  assert.deepEqual(await importTitles(ctx, piece(DIARY).rows, 'diary'), { rows: 3, added: 1, updated: 1, unchanged: 0, watches: 3, skipped: 0 });
  assert.ok(ctx.queries() - q0 <= 8, `${ctx.queries() - q0} queries`);
  assert.deepEqual(await importTitles(ctx, piece(WATCHLIST).rows, 'watchlist'), { rows: 2, added: 1, updated: 0, unchanged: 1, watches: 0, skipped: 0 });

  const titles = await ctx.store.list('media', { type: 'title', all: true });
  const named = (n) => titles.find((t) => t.name === n);
  assert.equal(titles.length, 5);

  const kite = named('The Paper Kite');
  assert.equal(kite.status, 'finished');
  assert.equal(kite.rating, 9, '4.5 stars');
  assert.equal(kite.finished_date, undefined, 'watched.csv has no watch date');

  const ferry = named('Night Ferry');
  assert.equal(ferry.status, 'finished');
  assert.equal(ferry.rating, 7, 'the first diary rating fills the gap');
  assert.equal(ferry.finished_date, '2023-01-01');
  assert.equal(ferry.watch_count, 2);
  assert.equal(ferry.last_watched, '2024-02-09');
  assert.deepEqual(ferry.genres, ['thriller', 'sci-fi']);
  assert.deepEqual(ferry.tags, ['cinema']);
  const watches = await ctx.store.list('media', { type: 'watch', parent: ferry.id, all: true });
  const rewatch = watches.find((w) => w.date === '2024-02-09');
  assert.equal(rewatch.rewatch, true);
  assert.equal(rewatch.rating, 8);

  // On the watchlist and in the diary: the diary wins, whatever the order.
  const field = named('Quiet Field');
  assert.equal(field.status, 'finished');
  assert.equal(named('Distant Shore').status, 'watchlist');
  assert.equal(named('Harbor Lights').rating, 4);

  // History sees the imported watches.
  const h = await call(ctx, 'media_history', { since: '2023-01-01', until: '2024-12-31' });
  assert.equal(h.summary.watches, 3);

  // Importing the diary again logs nothing new.
  assert.deepEqual(await importTitles(ctx, piece(DIARY).rows, 'diary'), { rows: 3, added: 0, updated: 0, unchanged: 2, watches: 0, skipped: 0 });
  assert.equal((await ctx.store.list('media', { type: 'watch', all: true })).length, 3);
});

test('Letterboxd import format: TMDB and IMDb ids, directors, 1-10 ratings', async () => {
  const ctx = testContext();
  const counts = await importTitles(ctx, piece(IMPORT_FORMAT).rows, 'list');
  assert.deepEqual(counts, { rows: 2, added: 1, updated: 0, unchanged: 0, watches: 2, skipped: 0 });
  const [t] = await ctx.store.list('media', { type: 'title', all: true });
  assert.equal(t.rating, 7);
  assert.deepEqual(t.creators, ['Ida Director']);
  assert.deepEqual(t.genres, ['horror']);
  assert.equal(t.watch_count, 2);
  assert.equal(t.finished_date, '2022-10-31');
  const ext = await ctx.store.findExternal([['tmdb', 'movie/551001'], ['imdb', 'tt0000001']]);
  assert.deepEqual(ext.get('tmdb:movie/551001'), ['media', t.id]);
  assert.deepEqual(ext.get('imdb:tt0000001'), ['media', t.id]);
  const by = await ctx.store.linksOf({ rel: 'by', from: 'media', fields: ['name'] });
  assert.deepEqual(by.map((l) => [l.record.name, l.data?.role]), [['Ida Director', 'director']]);

  // media_add_title with the same TMDB id finds it, whatever the name.
  const again = await call(ctx, 'media_add_title', { title: 'Hollow Signal (Director\'s Cut)', kind: 'movie', tmdb_id: 551001 });
  assert.notEqual(again.action, 'created');
  assert.equal((await ctx.store.list('media', { type: 'title', all: true })).length, 1);
});
