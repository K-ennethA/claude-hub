import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool, ToolError } from '../../core/tools.js';
import domain from './index.js';
import { normalizeName, nameScore, resolveTitle, parseDay, addDays } from './util.js';

const tool = (n) => {
  const t = domain.tools.find((x) => x.name === n);
  assert.ok(t, `tool ${n} exists`);
  return t;
};
const run = (name, args, ctx) => runTool(tool(name), args, ctx);
const rejects = (p, re) => assert.rejects(p, (e) => e instanceof ToolError && re.test(e.message));

// ---------------------------------------------------------------- module shape

test('module: name, description, tool names and annotations', () => {
  assert.equal(domain.name, 'media');
  assert.ok(domain.description.length > 20);
  for (const t of domain.tools) {
    assert.match(t.name, /^media_[a-z_]+$/);
    assert.ok(t.description.length > 80, `${t.name} has a real description`);
  }
  for (const n of ['media_search', 'media_watchlist', 'media_history', 'media_stats', 'media_recommend']) {
    assert.equal(tool(n).annotations.readOnlyHint, true, n);
  }
  assert.equal(tool('media_remove').annotations.destructiveHint, true);
  assert.equal(tool('media_log_watch').annotations.readOnlyHint, false);
});

// ---------------------------------------------------------------- name handling

test('normalizeName: case, punctuation, leading article, number words, accents', () => {
  assert.equal(normalizeName('The Bear'), 'bear');
  assert.equal(normalizeName('the bear!'), 'bear');
  assert.equal(normalizeName("Grey's Anatomy"), 'greys anatomy');
  assert.equal(normalizeName('Dune: Part Two'), 'dune part 2');
  assert.equal(normalizeName('Rocky II'), 'rocky 2');
  assert.equal(normalizeName('Shōgun'), 'shogun');
  assert.equal(normalizeName('Fast & Furious'), 'fast and furious');
  assert.equal(normalizeName('The'), 'the', 'a lone article is kept');
});

test('nameScore: typos high, sequels and more specific references low', () => {
  assert.equal(nameScore('spiderman', 'Spider-Man'), 1);
  assert.ok(nameScore('Severence', 'Severance') >= 0.88);
  assert.ok(nameScore('John Wick 4', 'John Wick') < 0.5);
  assert.ok(nameScore('John Wick 3', 'John Wick: Chapter 4') <= 0.3);
  assert.ok(nameScore('Dune Part Two', 'Dune') < 0.5);
  const abbrev = nameScore('Office', 'The Office (US)');
  assert.ok(abbrev > 0.6 && abbrev < 0.95, `abbreviation ${abbrev}`);
});

test('resolveTitle: id, exact, fuzzy, ambiguous, not found', () => {
  const titles = [
    { id: 't1', name: 'Dune', kind: 'movie', year: 1984 },
    { id: 't2', name: 'Dune', kind: 'movie', year: 2021 },
    { id: 't3', name: 'Severance', kind: 'tv', year: 2022 },
    { id: 't4', name: 'The Bear', kind: 'tv' },
    { id: 't5', name: 'Bear Grylls: Running Wild', kind: 'tv' },
  ];
  assert.equal(resolveTitle(titles, 't3').id, 't3');
  assert.equal(resolveTitle(titles, 'severence').id, 't3');
  assert.equal(resolveTitle(titles, 'the bear').id, 't4');
  assert.equal(resolveTitle(titles, 'Dune', { year: 2021 }).id, 't2');
  assert.equal(resolveTitle(titles, 'Dune (1984)').id, 't1');
  assert.throws(() => resolveTitle(titles, 'dune'), (e) => e instanceof ToolError && /t1/.test(e.message) && /t2/.test(e.message));
  assert.throws(() => resolveTitle(titles, 'Twin Peaks'), /No title matching/);
  assert.equal(resolveTitle(titles, 'Twin Peaks', { mode: 'upsert' }), null);
  assert.equal(resolveTitle(titles, 'Dune', { mode: 'upsert', year: 2000 }), null, 'a different year is a different title');
});

test('parseDay: defaults to today in the owner time zone, relative words, validation', () => {
  const ctx = testContext({ now: new Date('2026-12-02T05:00:00Z') }); // still Dec 1 in Los Angeles
  assert.equal(parseDay(undefined, ctx), '2026-12-01');
  assert.equal(parseDay('yesterday', ctx), '2026-11-30');
  assert.equal(parseDay('last night', ctx), '2026-11-30');
  assert.equal(parseDay('3 days ago', ctx), '2026-11-28');
  assert.equal(parseDay('2026-10-05', ctx), '2026-10-05');
  assert.equal(parseDay('2026-11-01T03:00:00Z', ctx), '2026-10-31');
  assert.throws(() => parseDay('next tuesday', ctx), /YYYY-MM-DD/);
});

// ---------------------------------------------------------------- media_add_title

test('add_title: creates on the watchlist, dedupes by normalized name and merges', async () => {
  const ctx = testContext();
  const a = await run('media_add_title', { title: 'The Bear', kind: 'tv', year: 2022, genres: ['Comedy', 'drama'], added_from: 'recommended by Sam' }, ctx);
  assert.equal(a.action, 'created');
  assert.equal(a.title.status, 'watchlist');
  assert.deepEqual(a.title.genres, ['comedy', 'drama']);
  assert.match(a.title.id, /^t_/);

  const b = await run('media_add_title', { title: 'the bear', genres: 'drama, food', platform: 'Hulu' }, ctx);
  assert.equal(b.action, 'updated');
  assert.equal(b.title.id, a.title.id);
  assert.deepEqual(b.title.genres, ['comedy', 'drama', 'food']);
  assert.equal(b.title.platform, 'Hulu');

  const c = await run('media_add_title', { title: 'THE BEAR.', kind: 'tv', status: 'watchlist' }, ctx);
  assert.equal(c.action, 'unchanged');
  assert.match(c.note, /Already on the watchlist/);

  assert.equal((await ctx.store.list('media', { type: 'title' })).length, 1);
});

test('add_title: does not move a finished title back to the watchlist', async () => {
  const ctx = testContext();
  await run('media_log_watch', { title: 'Inception', kind: 'movie', year: 2010, rating: 9 }, ctx);
  const r = await run('media_add_title', { title: 'inception', kind: 'movie', status: 'watchlist' }, ctx);
  assert.equal(r.title.status, 'finished');
  assert.match(r.note, /Already finished, rated 9/);
});

test('add_title: kind required for a new title; remakes by year; ambiguity and new_title', async () => {
  const ctx = testContext();
  await rejects(run('media_add_title', { title: 'Shogun' }, ctx), /pass kind/);
  await run('media_add_title', { title: 'Dune', kind: 'movie', year: 1984 }, ctx);
  const d2 = await run('media_add_title', { title: 'Dune', kind: 'movie', year: 2021 }, ctx);
  assert.equal(d2.action, 'created', 'different year -> separate title');
  await rejects(run('media_add_title', { title: 'Dune', kind: 'movie' }, ctx), /more than one title.*new_title/);

  await run('media_add_title', { title: 'The Office (US)', kind: 'tv', year: 2005 }, ctx);
  await rejects(run('media_add_title', { title: 'The Office', kind: 'tv' }, ctx), /more than one title|matches/);
  const uk = await run('media_add_title', { title: 'The Office', kind: 'tv', year: 2001, new_title: true }, ctx);
  assert.equal(uk.action, 'created');
});

test('add_title: validates rating and year', async () => {
  const ctx = testContext();
  await rejects(run('media_add_title', { title: 'X', kind: 'movie', rating: 11 }, ctx), /0-10/);
  await rejects(run('media_add_title', { title: 'X', kind: 'movie', year: 25 }, ctx), /year/);
});

// ---------------------------------------------------------------- media_log_watch

test('log_watch: new movie -> finished, rating, default date in owner tz', async () => {
  const ctx = testContext({ now: new Date('2026-12-02T05:00:00Z') });
  const r = await run('media_log_watch', { title: 'Dune: Part Two', kind: 'movie', year: 2024, genres: ['sci-fi'], rating: 8.5, runtime_min: 166 }, ctx);
  assert.equal(r.created_title, true);
  assert.equal(r.logged.date, '2026-12-01');
  assert.equal(r.title.status, 'finished');
  assert.equal(r.title.rating, 8.5);
  assert.equal(r.status_change, 'new -> finished');

  const again = await run('media_log_watch', { title: 'dune part 2', date: '2026-12-05', rating: 9 }, ctx);
  assert.equal(again.title.id, r.title.id);
  assert.equal(again.logged.rewatch, true, 'finished movie -> rewatch');
  assert.equal(again.previous_rating, 8.5);
  assert.equal(again.status_change, undefined);
});

test('log_watch: movie from watchlist; partial movie stays watching', async () => {
  const ctx = testContext();
  await run('media_add_title', { title: 'Oppenheimer', kind: 'movie', year: 2023 }, ctx);
  const half = await run('media_log_watch', { title: 'oppenheimer', finished: false }, ctx);
  assert.equal(half.title.status, 'watching');
  assert.equal(half.status_change, 'watchlist -> watching');
  const done = await run('media_log_watch', { title: 'Oppenheimer' }, ctx);
  assert.equal(done.title.status, 'finished');
  assert.equal(done.logged.rewatch, undefined);
});

test('log_watch: tv progress moves forward only; finished season; whole series', async () => {
  const ctx = testContext();
  const r1 = await run('media_log_watch', { title: 'Severance', kind: 'tv', year: 2022, season: 1, episode: 3, genres: ['thriller', 'sci-fi'] }, ctx);
  assert.equal(r1.title.status, 'watching');
  assert.equal(r1.title.progress, 'S1E3');
  assert.equal(r1.title.next, 'S1E4');

  const r2 = await run('media_log_watch', { title: 'severance', season: 2, finished_season: true, rating: 9, episodes: 10 }, ctx);
  assert.equal(r2.title.progress, 'finished S2');
  assert.equal(r2.title.next, 'S3E1');
  assert.equal(r2.title.rating, 9);
  assert.equal(r2.logged.episodes, 10);

  const back = await run('media_log_watch', { title: 'Severance', season: 1, episode: 1 }, ctx);
  assert.equal(back.title.progress, 'finished S2', 'progress never moves backward');

  const ep = await run('media_log_watch', { title: 'Severance', episode: 1 }, ctx);
  assert.equal(ep.logged.season, 2, 'episode without season uses the current season');

  const fin = await run('media_log_watch', { title: 'Severance', finished: true }, ctx);
  assert.equal(fin.title.status, 'finished');
  assert.equal(fin.title.next, undefined);

  // A new season of a finished show is new content, not a rewatch.
  const s3 = await run('media_log_watch', { title: 'Severance', season: 3, episode: 1 }, ctx);
  assert.equal(s3.logged.rewatch, undefined);
  assert.equal(s3.title.status, 'watching');
  assert.equal(s3.title.progress, 'S3E1');
});

test('log_watch: infers tv from season, last-season hint, movie with season is an error', async () => {
  const ctx = testContext();
  const r = await run('media_log_watch', { title: 'Andor', season: 2, finished_season: true, seasons: 2 }, ctx);
  assert.equal(r.title.kind, 'tv');
  assert.match(r.hint, /last known season/);
  assert.equal(r.title.next, 'caught up (no newer season known)');
  await run('media_log_watch', { title: 'Heat', kind: 'movie' }, ctx);
  await rejects(run('media_log_watch', { title: 'Heat', season: 1 }, ctx), /stored as a movie/);
  await rejects(run('media_log_watch', { title: 'Brand New Thing' }, ctx), /pass kind/);
  await rejects(run('media_log_watch', { title: 'Heat', date: 'someday' }, ctx), /YYYY-MM-DD/);
});

test('log_watch: sequel creates a new title instead of matching the original', async () => {
  const ctx = testContext();
  await run('media_log_watch', { title: 'John Wick', kind: 'movie', year: 2014 }, ctx);
  const r = await run('media_log_watch', { title: 'John Wick: Chapter 4', kind: 'movie' }, ctx);
  assert.equal(r.created_title, true);
  assert.equal((await ctx.store.list('media', { type: 'title' })).length, 2);
});

test('log_watch: fuzzy name hits the existing title; with_whom and notes stored', async () => {
  const ctx = testContext();
  await run('media_add_title', { title: 'Succession', kind: 'tv', year: 2018 }, ctx);
  const r = await run('media_log_watch', { title: 'Succesion', season: 1, episode: 1, with_whom: 'Alex', notes: 'great pilot' }, ctx);
  assert.equal(r.created_title, undefined);
  assert.equal(r.logged.with_whom, 'Alex');
  assert.equal(r.logged.notes, 'great pilot');
  assert.equal(r.status_change, 'watchlist -> watching');
});

// ---------------------------------------------------------------- rate / update / remove

test('rate: partial name, previous rating, watchlist note, ambiguity', async () => {
  const ctx = testContext();
  await run('media_log_watch', { title: 'The Bear', kind: 'tv', season: 1, episode: 8, rating: 8 }, ctx);
  const r = await run('media_rate', { title: 'bear', rating: 9, notes: 'Season 3 was weaker' }, ctx);
  assert.equal(r.title.name, 'The Bear');
  assert.equal(r.title.rating, 9);
  assert.equal(r.previous_rating, 8);
  assert.match(r.title.notes, /weaker/);

  await run('media_add_title', { title: 'Past Lives', kind: 'movie', year: 2023 }, ctx);
  const w = await run('media_rate', { title: 'past lives', rating: 8 }, ctx);
  assert.match(w.note, /still on the watchlist/);

  await run('media_add_title', { title: 'Dune', kind: 'movie', year: 1984 }, ctx);
  await run('media_add_title', { title: 'Dune', kind: 'movie', year: 2021 }, ctx);
  await rejects(run('media_rate', { title: 'Dune', rating: 7 }, ctx), /more than one title/);
  await rejects(run('media_rate', { title: 'Zzyzx Road', rating: 7 }, ctx), /No title matching/);
});

test('update_title: status transitions, progress, clearing fields, rename', async () => {
  const ctx = testContext();
  await run('media_add_title', { title: 'Shogun', kind: 'tv', year: 2024, platform: 'Hulu', rating: 7 }, ctx);
  const p = await run('media_update_title', { title: 'shogun', season: 1, episode: 4 }, ctx);
  assert.equal(p.title.progress, 'S1E4');
  assert.equal(p.title.status, 'watching', 'setting progress on a watchlist title starts it');

  const paused = await run('media_update_title', { title: 'Shogun', status: 'paused' }, ctx);
  assert.equal(paused.title.status, 'paused');
  const cleared = await run('media_update_title', { title: 'Shogun', rating: null, platform: null, genres: ['drama', 'history'] }, ctx);
  assert.equal(cleared.title.rating, undefined);
  assert.equal(cleared.title.platform, undefined);
  assert.deepEqual(cleared.title.genres, ['drama', 'history']);

  const renamed = await run('media_update_title', { title: 'Shogun', name: 'Shōgun' }, ctx);
  assert.equal(renamed.title.name, 'Shōgun');
  const rec = await ctx.store.get('media', renamed.title.id);
  assert.equal(rec.started_date, '2026-12-01');
  await run('media_log_watch', { title: 'shogun', season: 1, episode: 5 }, ctx);
  await run('media_update_title', { title: 'shogun', name: 'Shōgun (FX)' }, ctx);
  const h = await run('media_history', {}, ctx);
  assert.equal(h.watches[0].title, 'Shōgun (FX)', 'history shows the current name');

  await rejects(run('media_update_title', { title: 'Shogun' }, ctx), /Nothing to update/);
  await run('media_add_title', { title: 'Heat', kind: 'movie' }, ctx);
  await rejects(run('media_update_title', { title: 'Heat', season: 2 }, ctx), /movie/);
  await rejects(run('media_update_title', { title: 'Heat', status: 'gone' }, ctx), /one of/);
});

test('remove: a title with its watches, or a single watch', async () => {
  const ctx = testContext();
  const a = await run('media_log_watch', { title: 'Severance', kind: 'tv', season: 1, episode: 1 }, ctx);
  await run('media_log_watch', { title: 'Severance', season: 1, episode: 2 }, ctx);
  await run('media_log_watch', { title: 'Heat', kind: 'movie' }, ctx);

  const one = await run('media_remove', { watch_id: a.logged.id }, ctx);
  assert.equal(one.removed, 'watch');
  const r = await run('media_remove', { title: 'severance' }, ctx);
  assert.equal(r.watch_logs_removed, 1);
  assert.equal((await ctx.store.list('media')).length, 2, 'Heat title + watch remain');
  await rejects(run('media_remove', {}, ctx), /exactly one/);
  await rejects(run('media_remove', { watch_id: 'nope' }, ctx), /No watch log/);
});

// ---------------------------------------------------------------- search / watchlist / history

async function seed(ctx) {
  const L = (args) => run('media_log_watch', args, ctx);
  const A = (args) => run('media_add_title', args, ctx);
  await L({ title: 'Severance', kind: 'tv', year: 2022, genres: ['thriller', 'sci-fi'], platform: 'Apple TV+', runtime_min: 50, season: 2, finished_season: true, episodes: 10, rating: 9, date: '2026-11-20' });
  await L({ title: 'Arrival', kind: 'movie', year: 2016, genres: ['sci-fi', 'drama'], runtime_min: 116, rating: 9, date: '2026-06-01' });
  await L({ title: 'The Bear', kind: 'tv', year: 2022, genres: ['comedy', 'drama'], platform: 'Hulu', runtime_min: 30, season: 1, episode: 5, date: '2026-11-29', with_whom: 'Alex' });
  await L({ title: 'Paddington 2', kind: 'movie', year: 2017, genres: ['comedy', 'family'], runtime_min: 103, rating: 8, date: '2026-11-30' });
  await L({ title: 'Saw X', kind: 'movie', year: 2023, genres: ['horror'], runtime_min: 118, rating: 3, date: '2026-10-31' });
  await L({ title: 'Emily in Paris', kind: 'tv', year: 2020, genres: ['romantic comedy'], season: 1, episode: 2, date: '2026-09-01' });
  await run('media_update_title', { title: 'Emily in Paris', status: 'dropped' }, ctx);
  await A({ title: 'Dark', kind: 'tv', year: 2017, genres: ['sci-fi', 'thriller', 'mystery'], platform: 'Netflix', runtime_min: 55, priority: 'high' });
  await A({ title: 'Palm Springs', kind: 'movie', year: 2020, genres: ['comedy', 'romance'], platform: 'Hulu', runtime_min: 90, added_from: 'recommended by Alex' });
  await A({ title: 'The Northman', kind: 'movie', year: 2022, genres: ['action', 'drama'], runtime_min: 137, priority: 'low' });
  await A({ title: 'Hereditary', kind: 'movie', year: 2018, genres: ['horror'], platform: 'Max', runtime_min: 127 });
  await A({ title: 'Mystery Movie', kind: 'movie', genres: ['comedy'] });
}

test('search: text (fuzzy), filters, watched date range, sort', async () => {
  const ctx = testContext();
  await seed(ctx);
  const s = await run('media_search', { query: 'severence' }, ctx);
  assert.equal(s.results[0].name, 'Severance');
  assert.equal(s.results[0].last_watched, '2026-11-20');

  const scifi = await run('media_search', { genre: 'scifi', min_rating: 8, sort: 'rating' }, ctx);
  assert.deepEqual(scifi.results.map((r) => r.name).sort(), ['Arrival', 'Severance']);

  const comedy = await run('media_search', { genre: 'comedy' }, ctx);
  assert.ok(comedy.results.some((r) => r.name === 'Emily in Paris'), 'genre matches "romantic comedy"');

  const nov = await run('media_search', { watched_since: '2026-11-01', watched_until: '2026-11-30' }, ctx);
  assert.deepEqual(nov.results.map((r) => r.name), ['Paddington 2', 'The Bear', 'Severance']);

  const hulu = await run('media_search', { platform: 'hulu', status: 'watchlist' }, ctx);
  assert.deepEqual(hulu.results.map((r) => r.name), ['Palm Springs']);

  const alex = await run('media_search', { query: 'Alex' }, ctx);
  assert.deepEqual(alex.results.map((r) => r.name), ['Palm Springs']);

  assert.equal((await run('media_search', { limit: 2 }, ctx)).results.length, 2);
  assert.equal((await run('media_search', { query: 'qwertyuiop' }, ctx)).total, 0);
});

test('watchlist: watching with where they left off, watchlist sorted by priority', async () => {
  const ctx = testContext();
  await seed(ctx);
  const w = await run('media_watchlist', {}, ctx);
  assert.deepEqual(w.watching.map((t) => t.name), ['The Bear', 'Severance']);
  assert.equal(w.watching[0].progress, 'S1E5');
  assert.equal(w.watching[0].next, 'S1E6');
  assert.equal(w.watching[0].days_since_watched, 2);
  assert.equal(w.watchlist[0].name, 'Dark', 'high priority first');
  assert.equal(w.watchlist.at(-1).name, 'The Northman', 'low priority last');
  assert.deepEqual(w.counts, { watching: 2, paused: 0, watchlist: 5 });

  const movies = await run('media_watchlist', { status: 'watchlist', kind: 'movie', sort: 'runtime' }, ctx);
  assert.equal(movies.watching, undefined);
  assert.deepEqual(movies.watchlist.map((t) => t.name), ['Palm Springs', 'Hereditary', 'The Northman', 'Mystery Movie']);
});

test('history: default last 30 days, title filter (all time), with_whom', async () => {
  const ctx = testContext();
  await seed(ctx);
  const h = await run('media_history', {}, ctx);
  assert.equal(h.since, '2026-11-02');
  assert.equal(h.until, '2026-12-01');
  assert.deepEqual(h.watches.map((w) => w.title), ['Paddington 2', 'The Bear', 'Severance']);
  assert.deepEqual(h.summary, { watches: 3, movies: 1, episodes: 11, titles: 3 });

  const one = await run('media_history', { title: 'arrival' }, ctx);
  assert.equal(one.since, undefined);
  assert.equal(one.watches.length, 1);
  assert.equal(one.watches[0].date, '2026-06-01');

  const withAlex = await run('media_history', { with_whom: 'alex', since: '2026-01-01' }, ctx);
  assert.deepEqual(withAlex.watches.map((w) => w.title), ['The Bear']);
  // Names and titles match without their accents, and with accents they don't have.
  await run('media_log_watch', { title: 'Amélie', kind: 'movie', date: '2026-11-20', with_whom: 'José' }, ctx);
  const withJose = await run('media_history', { with_whom: 'jose' }, ctx);
  assert.deepEqual(withJose.watches.map((w) => w.title), ['Amélie']);
  assert.deepEqual((await run('media_history', { with_whom: 'ALÉX', since: '2026-01-01' }, ctx)).watches.map((w) => w.title), ['The Bear']);
  assert.equal((await run('media_search', { query: 'amelie' }, ctx)).results[0].name, 'Amélie');
  await rejects(run('media_history', { since: '2026-12-10', until: '2026-12-01' }, ctx), /after/);
});

// ---------------------------------------------------------------- stats

test('stats: counts, ratings, genres, hours, streaks', async () => {
  const ctx = testContext();
  await seed(ctx);
  await run('media_log_watch', { title: 'The Bear', season: 1, episode: 6, date: '2026-12-01' }, ctx);
  const s = await run('media_stats', {}, ctx);
  assert.equal(s.library.titles, 11);
  assert.equal(s.library.by_kind.movie, 7);
  assert.equal(s.library.by_status.watchlist, 5);
  assert.equal(s.ratings.rated, 4);
  assert.equal(s.ratings.average, 7.3);
  assert.equal(s.ratings.top_rated[0].rating, 9);
  assert.ok(s.genres.find((g) => g.genre === 'sci-fi').titles >= 3);
  // hours: Severance 10x50 + Arrival 116 + Bear 30 + 30 + Paddington 103 + Saw 118 = 897 min; Emily has no runtime
  assert.equal(s.watching.hours_estimate, 15);
  assert.equal(s.watching.watches_without_runtime, 1);
  assert.deepEqual(s.watching.streaks, { current_days: 3, longest_days: 3, longest_ended: '2026-12-01' });
  assert.deepEqual(s.watching.by_month, { '2026-06': 1, '2026-09': 1, '2026-10': 1, '2026-11': 3, '2026-12': 1 });
  assert.equal(s.watching.episodes, 13);
  assert.equal(s.watching.titles, 6);

  const nov = await run('media_stats', { since: '2026-11-01', until: '2026-11-30', kind: 'movie' }, ctx);
  assert.equal(nov.watching.watches, 1);
  assert.deepEqual(nov.watching.by_month, { '2026-11': 1 });
});

test('stats: hours by month, ratings spread, genres watched and rewatches for a year or period', async () => {
  const { watchingSummary } = await import('./index.js');
  const ctx = testContext();
  await seed(ctx);
  await run('media_log_watch', { title: 'The Bear', season: 1, episode: 6, date: '2026-12-01' }, ctx);

  const q0 = ctx.queries();
  const sum = await watchingSummary(ctx, { since: '2026-11-01', until: '2026-11-30' });
  assert.equal(ctx.queries() - q0, 2);
  assert.deepEqual(sum, { watches: 3, movies: 1, episodes: 11, titles: 3, hours_estimate: 10.6, best: ['Severance (2022): 9', 'Paddington 2 (2017): 8'], most_watched: 'Severance (2022): 10 episodes' });

  await run('media_log_watch', { title: 'Arrival', date: '2026-11-15' }, ctx); // a rewatch
  const s = await run('media_stats', { year: 2026 }, ctx);
  assert.deepEqual(s.period, { since: '2026-01-01', until: '2026-12-31' });
  const w = s.watching;
  // Severance 10 x 50 + The Bear 30 + Paddington 103 + Arrival again 116 in November; Emily has no runtime.
  assert.deepEqual(w.hours_by_month, { '2026-06': 1.9, '2026-10': 2, '2026-11': 12.5, '2026-12': 0.5 });
  assert.deepEqual(w.by_month, { '2026-06': 1, '2026-09': 1, '2026-10': 1, '2026-11': 4, '2026-12': 1 });
  assert.equal(w.rewatches, 1);
  assert.deepEqual(w.most_rewatched, [{ title: 'Arrival (2016)', rewatches: 1 }]);
  assert.deepEqual(w.ratings, { rated: 4, average: 7.3, spread: 2.5, histogram: [0, 0, 0, 1, 0, 0, 0, 0, 1, 2, 0] }, 'ratings given on watches in the period');
  assert.deepEqual(w.genres.slice(0, 2), [{ genre: 'sci-fi', titles: 2, watched: 12, avg_rating: 9 }, { genre: 'thriller', titles: 1, watched: 10, avg_rating: 9 }]);
  assert.deepEqual(s.ratings.histogram, [0, 0, 0, 1, 0, 0, 0, 0, 1, 2, 0], 'the library\'s ratings');
  assert.equal(s.genres_by_rating, undefined, 'no genre has 3 rated titles yet');

  // A short period reads month by title only, and gets the same hours.
  const nov = await run('media_stats', { since: '2026-11-01', until: '2026-11-30' }, ctx);
  assert.equal(nov.watching.hours_estimate, 12.5);
  assert.equal(nov.watching.titles, 4);
  await rejects(run('media_stats', { year: 2026, since: '2026-01-01' }, ctx), /not both/);
});

test('stats: streaks cover all of history, in a bounded number of rows, and follow deletes', async () => {
  const ctx = testContext();
  // A 400-day streak two years ago, a 3-day one ending yesterday (2026-11-30), 2 watches a day at times.
  const days = (from, n) => Array.from({ length: n }, (_, i) => addDays(from, i));
  const recs = [{ id: 't1', type: 'title', name: 'Long Show', kind: 'tv', status: 'watching', genres: [] }];
  for (const d of [...days('2023-06-01', 400), ...days('2026-11-28', 3), '2024-01-01', '2026-11-29']) {
    recs.push({ type: 'watch', date: d, parent: 't1', title_id: 't1', title_name: 'Long Show', kind: 'tv' });
  }
  await ctx.store.putMany('media', recs);
  const r0 = ctx.rows();
  const s = await run('media_stats', {}, ctx);
  assert.deepEqual(s.watching.streaks, { current_days: 3, longest_days: 400, longest_ended: '2024-07-04' });
  assert.ok(ctx.rows() - r0 < 30, `stats read ${ctx.rows() - r0} rows`);

  // A period: only its days count, and a streak ending before the period's last day is not current.
  const p = await run('media_stats', { since: '2024-01-01', until: '2024-12-31' }, ctx);
  assert.deepEqual(p.watching.streaks, { current_days: 0, longest_days: 186, longest_ended: '2024-07-04' });

  // Deleting a watch in the middle splits the streak; the only watch of a day is gone.
  const [mid] = await ctx.store.list('media', { type: 'watch', where: { date: '2024-01-02' }, limit: 1 });
  await run('media_remove', { watch_id: mid.id }, ctx);
  const after = await run('media_stats', {}, ctx);
  assert.deepEqual(after.watching.streaks, { current_days: 3, longest_days: 215, longest_ended: '2024-01-01' });
  // Deleting one of two watches on a day keeps it.
  const [dup] = await ctx.store.list('media', { type: 'watch', where: { date: '2026-11-29' }, limit: 1 });
  await run('media_remove', { watch_id: dup.id }, ctx);
  assert.equal((await run('media_stats', {}, ctx)).watching.streaks.current_days, 3);
});

// ---------------------------------------------------------------- recommend

test('recommend: output shape and taste profile', async () => {
  const ctx = testContext();
  await seed(ctx);
  const r = await run('media_recommend', {}, ctx);
  for (const k of ['taste', 'watchlist_candidates', 'continue_watching', 'recently_watched', 'guidance']) assert.ok(k in r, k);
  assert.equal(r.already_in_library, undefined, 'the library is not listed; check covers it');
  assert.equal(r.taste.library_size, 11);
  assert.equal(r.taste.top_genres[0].genre, 'sci-fi');
  assert.deepEqual(r.taste.loved.map((t) => t.name).sort(), ['Arrival', 'Paddington 2', 'Severance']);
  assert.deepEqual(r.taste.disliked.map((t) => t.name), ['Saw X']);
  assert.deepEqual(r.taste.dropped, ['Emily in Paris']);
  assert.equal(r.watchlist_candidates[0].name, 'Dark', 'loved genres + high priority rank first');
  assert.ok(r.watchlist_candidates[0].reasons.some((x) => /sci-fi/.test(x)));
  const hereditary = r.watchlist_candidates.find((c) => c.name === 'Hereditary');
  assert.ok(hereditary.score < 0, 'disliked genre scores below zero');
  assert.deepEqual(r.continue_watching.map((t) => t.name), ['The Bear', 'Severance']);
  assert.deepEqual(r.recently_watched.map((t) => t.name), ['Paddington 2', 'The Bear', 'Severance']);
  assert.match(r.guidance, /3-5/);
  assert.match(r.guidance, /check/);
  assert.equal(r.rewatch_candidates, undefined);
});

test('recommend: filters (kind, runtime, platform, genre), mood, with_whom, rewatch', async () => {
  const ctx = testContext();
  await seed(ctx);
  const short = await run('media_recommend', { kind: 'movie', max_runtime_min: 120 }, ctx);
  const names = short.watchlist_candidates.map((c) => c.name);
  assert.ok(names.includes('Palm Springs'));
  assert.ok(!names.includes('The Northman') && !names.includes('Hereditary') && !names.includes('Dark'));
  const unknown = short.watchlist_candidates.find((c) => c.name === 'Mystery Movie');
  assert.equal(unknown.runtime_unknown, true, 'unknown runtime kept and flagged');

  const netflix = await run('media_recommend', { platform: 'Netflix' }, ctx);
  assert.ok(!netflix.watchlist_candidates.some((c) => c.name === 'Palm Springs'), 'known other platform excluded');
  assert.ok(netflix.watchlist_candidates.some((c) => c.name === 'Dark'));

  const horror = await run('media_recommend', { genre: 'horror' }, ctx);
  assert.deepEqual(horror.watchlist_candidates.map((c) => c.name), ['Hereditary']);

  const light = await run('media_recommend', { mood: 'something light and funny', with_whom: 'Alex' }, ctx);
  assert.equal(light.watchlist_candidates[0].name, 'Palm Springs');
  assert.ok(light.watchlist_candidates[0].reasons.some((x) => /mood/.test(x)));
  assert.ok(light.watchlist_candidates[0].reasons.some((x) => /Alex/.test(x)));
  assert.deepEqual(light.with_whom_history.map((w) => w.name), ['The Bear']);
  assert.match(light.guidance, /Alex/);

  const re = await run('media_recommend', { include_rewatch: true, kind: 'movie' }, ctx);
  assert.deepEqual(re.rewatch_candidates.map((t) => t.name), ['Arrival'], 'Paddington watched too recently');
});

test('recommend: empty library still returns a usable shape', async () => {
  const ctx = testContext();
  const r = await run('media_recommend', { mood: 'cozy' }, ctx);
  assert.deepEqual(r.taste.top_genres, []);
  assert.equal(r.watchlist_total_matching, 0);
  assert.match(r.guidance, /thin/);
});

test('recommend: check says which ideas they already have; check alone answers only that', async () => {
  const ctx = testContext();
  await seed(ctx);
  const only = await run('media_recommend', { check: ['Arrival (2016)', 'severence', 'Emily in Paris', 'Andor'] }, ctx);
  assert.deepEqual(Object.keys(only).sort(), ['check', 'guidance']);
  const [arrival, sev, emily, andor] = only.check;
  assert.equal(arrival.have, true);
  assert.equal(arrival.rating, 9);
  assert.equal(arrival.status, 'finished');
  assert.equal(sev.have, true);
  assert.equal(sev.name, 'Severance (2022)', 'a fuzzy match names the stored title');
  assert.equal(emily.status, 'dropped');
  assert.deepEqual(andor, { title: 'Andor', have: false });

  const full = await run('media_recommend', { mood: 'funny', check: 'Paddington 2, Andor' }, ctx);
  assert.equal(full.check[0].have, true);
  assert.ok(full.watchlist_candidates.length);
});

test('history: rows are short and the summary covers the whole period', async () => {
  const ctx = testContext();
  await seed(ctx);
  const h = await run('media_history', { limit: 1 }, ctx);
  assert.deepEqual(h.summary, { watches: 3, movies: 1, episodes: 11, titles: 3 });
  assert.equal(h.watches.length, 1);
  assert.match(h.showing, /1 of 3/);
  const sev = await run('media_history', { title: 'Severance' }, ctx);
  assert.equal(sev.watches[0].ep, 'S2 done');
  const bear = await run('media_history', { title: 'The Bear' }, ctx);
  assert.equal(bear.watches[0].ep, 'S1E5');
  assert.deepEqual(bear.summary, { watches: 1, movies: 0, episodes: 1, titles: 1 });
});

// ---------------------------------------------------------------- running totals

const totals = async (ctx) =>
  Object.fromEntries((await ctx.store.list('media', { type: 'title', all: true })).map((t) => [t.name, [t.watch_count, t.last_watched]]));

test('running totals: logging and removing keep watch_count and last_watched; the backfill rebuilds the same values', async () => {
  const ctx = testContext();
  await seed(ctx);
  await run('media_log_watch', { title: 'The Bear', season: 1, episode: 6, date: '2026-12-01' }, ctx);
  const older = await run('media_log_watch', { title: 'The Bear', season: 1, episode: 1, date: '2026-10-01' }, ctx);
  await run('media_log_watch', { title: 'Arrival', date: '2026-11-15' }, ctx);
  const latest = await run('media_log_watch', { title: 'Saw X', date: '2026-11-25' }, ctx);
  await run('media_remove', { watch_id: latest.logged.id }, ctx);
  await run('media_remove', { watch_id: older.logged.id }, ctx);

  const logged = await totals(ctx);
  assert.deepEqual(logged['The Bear'], [2, '2026-12-01']);
  assert.deepEqual(logged['Saw X'], [1, '2026-10-31'], 'removing the latest watch moves last_watched back');
  assert.deepEqual(logged['Arrival'], [2, '2026-11-15']);
  assert.deepEqual(logged['Dark'], [undefined, undefined]);
  const watches = await ctx.store.list('media', { type: 'watch', limit: 500 });
  assert.ok(watches.every((w) => w.parent === w.title_id), 'every new watch has its title as parent');

  // An existing hub: watches without parent, titles without totals. The backfills rebuild them.
  const { watchParentBackfill, titleTotalsBackfill } = await import('./index.js');
  const titles = await ctx.store.list('media', { type: 'title', all: true });
  const strip = ({ device, created_at, updated_at, watch_count, last_watched, parent, ...r }) => r;
  await ctx.store.putMany('media', [...titles, ...watches].map(strip));
  assert.deepEqual(Object.values(await totals(ctx)).flat().filter(Boolean), []);
  for (const b of [watchParentBackfill, titleTotalsBackfill]) {
    let out = {};
    for (let i = 0; i < 10 && !out.done; i++) out = await b.step({ store: ctx.store }, out.cursor);
    assert.equal(out.done, true, b.name);
  }
  assert.deepEqual(await totals(ctx), logged);
  const rebuilt = await ctx.store.list('media', { type: 'watch', limit: 500 });
  assert.ok(rebuilt.every((w) => w.parent === w.title_id));

  // Running it again changes nothing.
  const before = await ctx.store.list('media', { type: 'title', all: true });
  assert.deepEqual(await titleTotalsBackfill.step({ store: ctx.store }), { done: true });
  assert.deepEqual(await ctx.store.list('media', { type: 'title', all: true }), before);
});

test('running totals: the backfill pages through titles with a cursor', async () => {
  const ctx = testContext();
  const many = Array.from({ length: 130 }, (_, i) => ({ id: `t_${String(i).padStart(3, '0')}`, type: 'title', name: `Show ${i}`, kind: 'tv', status: 'watching' }));
  const ws = many.map((t, i) => ({ id: `w_${i}`, type: 'watch', date: '2026-11-01', title_id: t.id, kind: 'tv' }));
  await ctx.store.putMany('media', [...many, ...ws]);
  const { titleTotalsBackfill } = await import('./index.js');
  const first = await titleTotalsBackfill.step({ store: ctx.store });
  assert.equal(first.cursor, 't_099');
  assert.deepEqual(await titleTotalsBackfill.step({ store: ctx.store }, first.cursor), { done: true });
  const all = await ctx.store.list('media', { type: 'title', all: true });
  assert.ok(all.every((t) => t.watch_count === 1 && t.last_watched === '2026-11-01'));
});

test('addTitles: many at once in one write, deduped, no watches invented', async () => {
  const { addTitles, SEEN_BEFORE_HUB } = await import('./index.js');
  const ctx = testContext();
  await run('media_add_title', { title: 'Severance', kind: 'tv', year: 2022 }, ctx);
  await run('media_add_title', { title: 'Dune: Part Two', kind: 'movie', year: 2024 }, ctx);
  const q0 = ctx.queries();
  const r = await addTitles(ctx, [
    { name: 'severance', kind: 'tv', year: 2022, seasons: 2, runtime_min: 50, genres: ['Sci Fi'], status: 'finished', when: 'recent', rating: 9 },
    { name: 'Dune', kind: 'movie', year: 2021, runtime_min: 155, status: 'finished', when: 'earlier', rating: 8 },
    { name: 'Breaking Bad', kind: 'tv', year: 2008, seasons: 5, status: 'watching' },
    { name: 'Up', kind: 'movie', year: 2009, status: 'watchlist', rating: 4 },
    { name: 'Halloween', kind: 'movie', year: 1978 },
  ]);
  assert.equal(ctx.queries() - q0, 2, 'one load, one putMany');
  assert.deepEqual([r.seen, r.watching, r.watchlist, r.rated], [2, 1, 1, 0]);
  const titles = await ctx.store.list('media', { type: 'title', all: true });
  assert.equal(titles.length, 2 + 3);
  const sev = titles.find((t) => t.name === 'Severance');
  assert.deepEqual([sev.status, sev.rating, sev.date_estimated, sev.seasons, sev.runtime_min], ['finished', 9, true, 2, 50]);
  assert.ok(sev.finished_date);
  assert.deepEqual(sev.genres, ['sci-fi']);
  const dune = titles.find((t) => t.name === 'Dune');
  assert.deepEqual([dune.status, dune.finished_date, dune.tags], ['finished', undefined, [SEEN_BEFORE_HUB]]);
  assert.equal(titles.find((t) => t.name === 'Dune: Part Two').status, 'watchlist', 'no fuzzy matches');
  assert.equal(titles.find((t) => t.name === 'Up').rating, undefined, 'no rating on the watchlist');
  assert.ok(titles.find((t) => t.name === 'Breaking Bad').started_date);
  assert.equal((await ctx.store.list('media', { type: 'watch' })).length, 0);

  // Already there and nothing new: no write. Known seasons are not overwritten by the list.
  const q1 = ctx.queries();
  const none = await addTitles(ctx, [{ name: 'Up', kind: 'movie', year: 2009, status: 'watchlist' }, { name: 'Severance', kind: 'tv', seasons: 3, status: 'finished', when: 'recent' }]);
  assert.equal(none.saved.length, 0);
  assert.equal(ctx.queries() - q1, 1);

  // Logging a real finish clears the estimate.
  await run('media_update_title', { title: 'Severance', status: 'watching' }, ctx);
  await run('media_log_watch', { title: 'Severance', season: 2, finished_season: true, finished: true }, ctx);
  const after = (await ctx.store.list('media', { type: 'title', all: true })).find((t) => t.name === 'Severance');
  assert.equal(after.date_estimated, undefined);
  assert.equal(after.watch_count, 1);
});

test('history filters by the title: genre ("comedy" matches "dark comedy") and min_rating, also with people', async () => {
  const ctx = testContext();
  await run('media_log_watch', { title: 'Tidewater', kind: 'movie', genres: ['dark comedy'], rating: 8.5, date: '2026-11-10', with: 'Sam' }, ctx);
  await run('media_log_watch', { title: 'Salt Gate', kind: 'movie', genres: ['drama'], rating: 9, date: '2026-11-11', with: 'Sam' }, ctx);
  await run('media_log_watch', { title: 'Paper Kite', kind: 'movie', genres: ['Comedy'], rating: 5, date: '2026-11-12' }, ctx);
  const titles = (h) => h.watches.map((w) => w.title).sort();
  assert.deepEqual(titles(await run('media_history', { genre: 'comedy' }, ctx)), ['Paper Kite', 'Tidewater']);
  assert.deepEqual(titles(await run('media_history', { min_rating: 8 }, ctx)), ['Salt Gate', 'Tidewater']);
  assert.deepEqual(titles(await run('media_history', { genre: 'comedy', min_rating: 8 }, ctx)), ['Tidewater']);
  assert.deepEqual(titles(await run('media_history', { with_whom: 'Sam', genre: 'comedy' }, ctx)), ['Tidewater']);
  assert.equal((await run('media_history', { genre: 'comedy' }, ctx)).summary.watches, 2);
  // A rating keeps one decimal.
  assert.equal((await run('media_rate', { title: 'Paper Kite', rating: 7.25 }, ctx)).title.rating, 7.3);
});

test('a release year can be cleared', async () => {
  const ctx = testContext();
  await run('media_add_title', { title: 'Severance', kind: 'tv', year: 1999 }, ctx);
  await run('media_update_title', { title: 'Severance', year: null }, ctx);
  const [t] = await ctx.store.list('media', { type: 'title' });
  assert.equal(t.year, undefined);
});

test('owned media: formats on a title, searchable and filterable, counted in stats', async () => {
  const ctx = testContext();
  const add = await run('media_add_title', { title: 'Heat', kind: 'movie', year: 1995, status: 'finished', owned: 'Blu ray and digital' }, ctx);
  assert.deepEqual(add.title.owned, ['blu-ray', 'digital']);
  await run('media_add_title', { title: 'Alien', kind: 'movie', year: 1979, status: 'finished', owned: ['4K UHD', 'Movies Anywhere'] }, ctx);
  await run('media_add_title', { title: 'Fargo', kind: 'tv', year: 2014, status: 'finished', owned: true }, ctx);
  await run('media_add_title', { title: 'Dune', kind: 'movie', year: 2021 }, ctx);
  // Adding again merges formats; updating replaces them; null clears.
  assert.deepEqual((await run('media_add_title', { title: 'Heat', owned: 'DVD' }, ctx)).title.owned, ['blu-ray', 'digital', 'dvd']);
  assert.deepEqual((await run('media_update_title', { title: 'Heat', owned: ['bluray'] }, ctx)).title.owned, ['blu-ray']);
  const names = async (args) => (await run('media_search', { ...args, sort: 'name' }, ctx)).results.map((t) => t.name);
  assert.deepEqual(await names({ owned: 'Blu-Ray' }), ['Heat']);
  assert.deepEqual(await names({ owned: '4k' }), ['Alien']);
  assert.deepEqual(await names({ owned: true }), ['Alien', 'Fargo', 'Heat']);
  assert.deepEqual(await names({ owned: false }), ['Dune']);
  assert.deepEqual(await names({ owned: 'digital', kind: 'movie' }), ['Alien']);
  assert.deepEqual(await names({ query: 'blu-ray' }), ['Heat'], 'formats are searchable text');
  assert.deepEqual((await run('media_stats', {}, ctx)).owned, { 'blu-ray': 1, '4k': 1, digital: 1, owned: 1 });
  assert.equal((await run('media_update_title', { title: 'Fargo', owned: null }, ctx)).title.owned, undefined);
  assert.deepEqual(await names({ owned: 'any' }), ['Alien', 'Heat']);
});
