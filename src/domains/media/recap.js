// Shows and movies in a month or year in review (hub_timeline {recap}; contract in
// src/core/recap.js). Totals in SQL: watches per kind (episodes, distinct titles), the most
// watched titles, genres through each watch's title (counted once per title), titles finished
// and the best rated of them, rewatches. Then one getMany for the names shown.
import { num, plural, tally, listTop } from '../../core/recap.js';
import { watchingSummary } from './index.js';

const D = 'media';

/** Episodes in a group() row of watches: `episodes` where known, else 1 per watch (as media_stats counts them). */
function episodesOf(row) {
  const sum = row.sum?.episodes ?? 0;
  const known = row.avg?.episodes ? Math.round(sum / row.avg.episodes) : 0;
  return sum + (row.count - known);
}

/** "612 episodes of 20 shows and 16 movies" from rows by kind. */
function watched(rows, { titles = true } = {}) {
  const tv = rows.find((r) => r.key === 'tv');
  const movies = rows.find((r) => r.key === 'movie');
  return [
    tv && `${plural(episodesOf(tv), 'episode')}${titles ? ` of ${plural(tv.values.parent.length, 'show')}` : ''}`,
    movies && plural(movies.count, 'movie'),
  ].filter(Boolean).join(' and ');
}

export async function recap(ctx, p) {
  const s = ctx.store;
  const range = { since: p.since, until: p.until };
  const finishedIn = { finished_date: { gte: p.since, lte: p.until } };
  const [kinds, kindsBefore, top, genres, finished, best, rewatches, summary] = await Promise.all([
    s.group(D, { type: 'watch', ...range, by: 'kind', sum: ['episodes'], avg: ['episodes'], values: ['parent'] }),
    s.group(D, { type: 'watch', ...p.prev, by: 'kind', sum: ['episodes'], avg: ['episodes'] }),
    s.group(D, { type: 'watch', ...range, by: 'parent', sum: ['episodes'], avg: ['episodes'], top: 3 }),
    s.group(D, { type: 'watch', ...range, by: 'parent.genres', values: ['parent'] }),
    s.group(D, { type: 'title', where: finishedIn, by: 'kind' }),
    s.list(D, { type: 'title', where: { ...finishedIn, rating: { exists: true } }, order: { by: 'rating' }, fields: ['name', 'rating'], limit: 3 }),
    s.count(D, { type: 'watch', ...range, where: { rewatch: 1 } }),
    watchingSummary(ctx, range),
  ]);
  if (!kinds.length && !finished.length) return null;
  const titles = new Map((await s.getMany(D, top.map((g) => g.key), { fields: ['name', 'kind'] })).map((t) => [t.id, t]));
  const highlights = [];
  const done = finished.reduce((n, r) => n + r.count, 0);
  if (done) {
    const byKind = finished.map((r) => plural(r.count, r.key === 'tv' ? 'show' : r.key)).join(', ');
    highlights.push(`Finished ${plural(done, 'title')} (${byKind})${best.length ? `; best rated: ${best.map((t) => `${t.name} (${t.rating})`).join(', ')}` : ''}`);
  }
  const most = top.filter((g) => titles.has(g.key)).map((g) => ({ t: titles.get(g.key), n: titles.get(g.key).kind === 'tv' ? episodesOf(g) : g.count }))
    .sort((a, b) => b.n - a.n)
    .map(({ t, n }) => `${t.name} (${plural(n, t.kind === 'tv' ? 'episode' : 'time')})`);
  if (most.length) highlights.push(`Most watched: ${most.join(', ')}`);
  if (genres.length) highlights.push(`Genres (titles): ${listTop(tally(genres, (r) => r.values.parent.length), 4)}${rewatches ? `; ${plural(rewatches, 'rewatch', 'rewatches')}` : ''}`);
  const prev = watched(kindsBefore, { titles: false });
  return {
    headline: `${kinds.length ? watched(kinds) : 'no watches logged'}${summary.hours_estimate ? `, about ${num(summary.hours_estimate)} h` : ''}${prev ? ` (${p.prev.label}: ${prev})` : ''}`,
    highlights,
  };
}

