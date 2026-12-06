// Places in a month or year in review (hub_timeline {recap}; contract in src/core/recap.js).
// Totals in SQL: visits with their distinct places, the top three, visits by the place's
// category, and first visits (first_visited, kept on the place). Then one getMany for names.
import { plural, before, tally, listTop, namesById } from '../../core/recap.js';

const D = 'places';

export async function recap(ctx, p) {
  const s = ctx.store;
  const range = { since: p.since, until: p.until };
  const firstVisit = { type: 'place', where: { first_visited: { gte: p.since, lte: p.until } } };
  const [[visits], visitsBefore, top, categories, newCount, newBest] = await Promise.all([
    s.group(D, { type: 'visit', ...range, values: ['parent'] }),
    s.count(D, { type: 'visit', ...p.prev }),
    s.group(D, { type: 'visit', ...range, by: 'parent', top: 3 }),
    s.group(D, { type: 'visit', ...range, by: 'parent.category' }),
    s.count(D, firstVisit),
    s.list(D, { ...firstVisit, order: { by: 'rating' }, fields: ['name', 'category', 'city', 'rating'], limit: 3 }),
  ]);
  if (!visits) return null;
  const names = namesById(await s.getMany(D, top.map((g) => g.key), { fields: ['name'] }));
  const highlights = [`Most visited: ${listTop(top.filter((g) => names.has(g.key)).map((g) => [names.get(g.key), g.count]))}; by kind: ${listTop(tally(categories), 4)}`];
  if (newCount) {
    const best = newBest.map((r) => `${r.name} (${[r.category, r.city, r.rating].filter((x) => x !== undefined).join(', ')})`).join(', ');
    highlights.push(`First visits: ${plural(newCount, 'new place')}, e.g. ${best}`);
  }
  return {
    headline: `${plural(visits.count, 'outing')} to ${plural(visits.values.parent.length, 'place')}${newCount ? `, ${newCount} new` : ''}${before(p, visitsBefore)}`,
    highlights,
  };
}
