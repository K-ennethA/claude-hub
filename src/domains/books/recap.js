// Reading in a month or year in review (hub_timeline {recap}; contract in src/core/recap.js).
// Books are a catalog dated by finished_date, so every number is a group() or a short list
// over the books finished in the period: count and pages, genres, the most read author, the
// best rated and the longest.
import { num, plural, before, tally, listTop } from '../../core/recap.js';

const D = 'books';

export async function recap(ctx, p) {
  const s = ctx.store;
  const finished = (since, until) => ({ type: 'book', where: { finished_date: { gte: since, lte: until } } });
  const inPeriod = finished(p.since, p.until);
  const [[read], [readBefore], genres, authors, best, [longest], [log]] = await Promise.all([
    s.group(D, { ...inPeriod, sum: ['pages'] }),
    s.group(D, { ...finished(p.prev.since, p.prev.until), sum: ['pages'] }),
    s.group(D, { ...inPeriod, by: 'genres' }),
    s.group(D, { ...inPeriod, by: 'author', top: 1 }),
    s.list(D, { ...inPeriod, where: { ...inPeriod.where, rating: { exists: true } }, order: { by: 'rating' }, fields: ['title', 'author', 'rating'], limit: 3 }),
    s.list(D, { ...inPeriod, where: { ...inPeriod.where, pages: { exists: true } }, order: { by: 'pages' }, fields: ['title', 'pages'], limit: 1 }),
    s.group(D, { type: 'progress', since: p.since, until: p.until, sum: ['read'], days: true }),
  ]);
  if (!read && !log?.count) return null;
  const highlights = [];
  if (best.length) highlights.push(`Best rated: ${best.map((b) => `${b.title}${b.author ? ` by ${b.author}` : ''} (${b.rating})`).join(', ')}`);
  const bits = [genres.length && `genres: ${listTop(tally(genres))}`, authors[0]?.count > 1 && authors[0].key && `most read: ${authors[0].key} (${authors[0].count})`, longest && read?.count > 1 && `longest: ${longest.title} (${num(longest.pages)} pages)`].filter(Boolean);
  if (log?.count) highlights.push(`Reading: ${plural(log.days, 'day')} with pages logged${log.sum?.read ? `, ${num(log.sum.read)} pages read` : ''}`);
  if (bits.length) highlights.push(bits.join('; ').replace(/^./, (c) => c.toUpperCase()));
  return {
    headline: `${plural(read?.count ?? 0, 'book')} finished${read?.sum.pages ? `, ${num(read.sum.pages)} pages` : ''}${before(p, readBefore?.count)}`,
    highlights,
  };
}
