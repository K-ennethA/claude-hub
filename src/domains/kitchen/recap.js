// The meal plan in a month or year in review (hub_timeline {recap}; contract in
// src/core/recap.js). What was cooked is food's; this is what was planned, and what the people
// the plan is shared with asked for. Three totals in SQL.
import { plural, listTop, before } from '../../core/recap.js';

const D = 'kitchen';

export async function recap(ctx, p) {
  const s = ctx.store;
  const range = { since: p.since, until: p.until };
  const [planned, fromRecipes, requests, plannedBefore] = await Promise.all([
    s.count(D, { type: 'plan', ...range }),
    s.count(D, { type: 'plan', ...range, where: { recipe_id: { exists: true } } }),
    s.group(D, { type: 'request', ...range, by: 'from' }),
    s.count(D, { type: 'plan', ...p.prev }),
  ]);
  if (!planned && !requests.length) return null;
  const asked = requests.reduce((n, r) => n + r.count, 0);
  const parts = [planned && `${plural(planned, 'meal')} planned, ${fromRecipes} from recipes${before(p, plannedBefore)}`, asked && `${plural(asked, 'request')} (${listTop(requests.sort((a, b) => b.count - a.count).map((r) => [r.key, r.count]), 3)})`];
  return { headline: parts.filter(Boolean).join('; ') };
}
