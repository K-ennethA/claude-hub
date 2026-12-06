// Eating out and cooking in a month or year in review (hub_timeline {recap}; contract in
// src/core/recap.js). Totals in SQL: visits and cooks (with their distinct places and recipes),
// the top three of each, cuisines through each visit's or cook's parent, and first visits (a
// place's first_visited, kept on the place). Then one getMany for the names shown.
import { plural, before, tally, listTop, namesById } from '../../core/recap.js';

const D = 'food';

export async function recap(ctx, p) {
  const s = ctx.store;
  const range = { since: p.since, until: p.until };
  const firstVisit = { type: 'place', where: { first_visited: { gte: p.since, lte: p.until } } };
  const [[visits], visitsBefore, topPlaces, cuisinesOut, newCount, newBest, [bestVisit], [cooks], cooksBefore, topRecipes, cuisinesIn] = await Promise.all([
    s.group(D, { type: 'visit', ...range, values: ['parent'] }),
    s.count(D, { type: 'visit', ...p.prev }),
    s.group(D, { type: 'visit', ...range, by: 'parent', top: 3 }),
    s.group(D, { type: 'visit', ...range, by: 'parent.cuisine' }),
    s.count(D, firstVisit),
    s.list(D, { ...firstVisit, order: [{ by: 'rating' }], fields: ['name', 'rating'], limit: 3 }),
    s.list(D, { type: 'visit', ...range, where: { rating: { exists: true } }, order: { by: 'rating' }, fields: ['parent', 'rating'], limit: 1 }),
    s.group(D, { type: 'cook', ...range, values: ['parent'] }),
    s.count(D, { type: 'cook', ...p.prev }),
    s.group(D, { type: 'cook', ...range, by: 'parent', top: 3 }),
    s.group(D, { type: 'cook', ...range, by: 'parent.cuisine' }),
  ]);
  if (!visits && !cooks) return null;
  const names = namesById(await s.getMany(D, [...topPlaces, ...topRecipes].map((g) => g.key).concat(bestVisit ? [bestVisit.parent] : []), { fields: ['name'] }));
  const top = (rows) => rows.filter((g) => names.has(g.key)).map((g) => [names.get(g.key), g.count]);

  const parts = [];
  const highlights = [];
  if (visits) {
    parts.push(`${plural(visits.count, 'meal')} out at ${plural(visits.values.parent.length, 'place')}${before(p, visitsBefore)}`);
    highlights.push(`Eating out most: ${listTop(top(topPlaces))}; cuisines: ${listTop(tally(cuisinesOut))}`);
    if (newCount) {
      const best = newBest.map((r) => `${r.name}${r.rating !== undefined ? ` (${r.rating})` : ''}`).join(', ');
      highlights.push(`First visits: ${plural(newCount, 'new place')}${best ? `, e.g. ${best}` : ''}`);
    }
    if (bestVisit && names.has(bestVisit.parent)) highlights.push(`Best meal out: ${names.get(bestVisit.parent)} on ${bestVisit.date.slice(0, 10)} (${bestVisit.rating})`);
  }
  if (cooks) {
    parts.push(`${plural(cooks.count, 'home-cooked meal')} from ${plural(cooks.values.parent.length, 'recipe')}${before(p, cooksBefore)}`);
    highlights.push(`Cooked most: ${listTop(top(topRecipes))}; cuisines: ${listTop(tally(cuisinesIn))}`);
  }
  return { headline: parts.join('; '), highlights };
}

