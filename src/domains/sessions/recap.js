// Claude Code sessions in a month or year in review (hub_timeline {recap}; contract in
// src/core/recap.js): how many, in how many projects, and the busiest three. Totals in SQL.
import { plural, listTop, before } from '../../core/recap.js';

const D = 'sessions';

export async function recap(ctx, p) {
  const s = ctx.store;
  const range = { since: p.since, until: p.until };
  const [[all], top, earlier] = await Promise.all([
    s.group(D, { type: 'session', ...range, values: ['project'] }),
    s.group(D, { type: 'session', ...range, by: 'project', top: 3 }),
    s.count(D, { type: 'session', ...p.prev }),
  ]);
  if (!all) return null;
  return {
    headline: `${plural(all.count, 'session')} in ${plural(all.values.project.length, 'project')}${before(p, earlier)}; most in ${listTop(top.map((g) => [g.key, g.count]))}`,
  };
}
