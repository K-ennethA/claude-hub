// Fitness in a month or year in review (hub_timeline {recap}; contract in src/core/recap.js).
// One wave of reads, all totals in SQL: meals (sum and days logged), workouts per kind, the
// first and last weigh-ins, the trend weight at the end (the 9 weeks before it: the EMA needs about
// 5 to settle, then 4 for the rate), PRs set (e1RM records count with their lift, not again),
// the best estimated 1RMs, and the goals record. About 60 rows for a year.
import { convertWeight, convertDistance, round, addDays } from './lib.js';
import { dailyTrend, trendSummary } from './index.js';
import { num, plural, before } from '../../core/recap.js';

const D = 'fitness';

export async function recap(ctx, p) {
  const s = ctx.store;
  const range = { since: p.since, until: p.until };
  const prs = { type: 'pr', ...range, where: { previous: { exists: true }, metric: { ne: 'e1rm' } } };
  const e1rm = { type: 'pr', ...range, where: { metric: 'e1rm' } };
  const weighIn = { type: 'weight', ...range, fields: ['weight', 'unit'], limit: 1 };
  const [[meals], [mealsBefore], kinds, [trained], [trainedBefore], [first], [last], lows, prCount, lifts, oneRm, recent, goals] = await Promise.all([
    s.group(D, { type: 'meal', ...range, sum: ['totals.calories', 'totals.protein_g'], days: true }),
    s.group(D, { type: 'meal', ...p.prev, sum: ['totals.calories'], days: true }),
    s.group(D, { type: 'workout', ...range, by: 'kind', sum: ['duration_min', 'distance_km'], max: ['distance_km'] }),
    s.group(D, { type: 'workout', ...range, days: true }),
    s.group(D, { type: 'workout', ...p.prev }),
    s.list(D, { ...weighIn, order: { by: 'when', desc: false } }),
    s.list(D, weighIn),
    s.group(D, { type: 'weight', ...range, by: 'unit', min: ['weight'] }),
    s.count(D, prs),
    s.list(D, { ...prs, where: { ...prs.where, metric: 'weight' }, order: { by: 'cmp' }, fields: ['exercise', 'value', 'unit', 'previous'], limit: 3 }),
    s.list(D, { ...e1rm, order: { by: 'cmp' }, fields: ['exercise', 'value', 'unit'], limit: 3 }),
    s.list(D, { type: 'weight', since: addDays(p.until, -62), until: p.until, fields: ['weight', 'unit', 'date', 'when'], order: { by: 'when', desc: false }, limit: 200 }),
    s.get(D, 'goals'),
  ]);
  if (!meals && !trained && !first) return null;
  const g = goals || {};
  const wUnit = g.weight_unit || last?.unit || 'lb'; // the owner's unit, else the one they weigh in with
  const dUnit = wUnit === 'kg' ? 'km' : 'mi';
  const parts = [];
  const highlights = [];
  let distance;

  if (meals) {
    const per = (f) => (meals.sum[f] || 0) / meals.days;
    const prevKcal = mealsBefore?.days ? mealsBefore.sum['totals.calories'] / mealsBefore.days : undefined;
    parts.push(`food logged on ${meals.days} of ${p.days} days`);
    const goal = [g.calories && `${num(g.calories)} kcal`, g.protein_g && `${num(g.protein_g)} g`].filter(Boolean).join(' and ');
    highlights.push(`Eating: ${num(per('totals.calories'))} kcal${before(p, prevKcal)} and ${num(per('totals.protein_g'))} g protein a logged day${goal ? `; goal ${goal}` : ''}`);
  }
  if (trained) {
    const minutes = kinds.reduce((n, k) => n + (k.sum.duration_min || 0), 0);
    const perWeek = round((trained.count / p.days) * 7, 1);
    parts.push(`${plural(trained.count, 'workout')}${before(p, trainedBefore?.count)}`);
    const byKind = [...kinds].sort((a, b) => b.count - a.count).map((k) => `${k.key} ${k.count}`).join(', ');
    const onDays = trained.days < trained.count ? ` on ${trained.days} days` : '';
    highlights.push(`Training: ${plural(trained.count, 'workout')}${onDays}, ${num(minutes / 60)} h (${byKind}); ${perWeek} a week${g.workouts_per_week ? `, goal ${g.workouts_per_week}` : ''}`);
    const far = kinds.filter((k) => k.sum.distance_km > 0).sort((a, b) => b.sum.distance_km - a.sum.distance_km);
    const dist = (km) => num(convertDistance(km, 'km', dUnit), 1);
    if (far.length) distance = (`Distance: ${far.slice(0, 3).map((k) => `${k.key} ${dist(k.sum.distance_km)} ${dUnit} (longest ${dist(k.max.distance_km)})`).join(', ')}`);
  }
  const t = recent.length >= 4 ? trendSummary(dailyTrend(recent, wUnit), g, wUnit) : null;
  const trend = t ? `; trend ${t.weight}${t.per_week !== undefined ? ` (${t.per_week > 0 ? '+' : ''}${t.per_week} a week)` : ''}${t.eta ? `, target around ${t.eta}` : ''}` : '';
  if (first) {
    const w = (r) => round(convertWeight(r.weight, r.unit || wUnit, wUnit), 1);
    const low = Math.min(...lows.map((r) => convertWeight(r.min.weight, r.key || wUnit, wUnit)));
    const change = round(w(last) - w(first), 1);
    let target = '';
    if (g.target_weight !== undefined) {
      const losing = w(first) > g.target_weight;
      const reached = losing ? w(last) <= g.target_weight : w(last) >= g.target_weight;
      target = reached ? `; target ${g.target_weight} reached` : `; ${round(Math.abs(w(last) - g.target_weight), 1)} to go to ${g.target_weight}`;
    }
    if (last.id === first.id) {
      parts.push(`weighed in at ${w(last)} ${wUnit}`);
      if (target || trend) highlights.push(`Weight: ${w(last)} ${wUnit} on ${last.date.slice(0, 10)}${target}${trend}`);
    } else {
      parts.push(`weight ${w(first)} → ${w(last)} ${wUnit}`);
      highlights.push(`Weight: ${w(first)} on ${first.date.slice(0, 10)} → ${w(last)} ${wUnit} on ${last.date.slice(0, 10)} (${change > 0 ? '+' : ''}${change}), lowest ${round(low, 1)}${target}${trend}`);
    }
  }
  const oneRmText = oneRm.length ? `best est. 1RM: ${oneRm.map((r) => `${r.exercise} ${num(r.value)} ${r.unit}`).join(', ')}` : '';
  if (prCount) {
    const best = lifts.map((r) => `${r.exercise} ${num(r.value, 1)} ${r.unit}${r.previous !== undefined ? ` (was ${num(r.previous, 1)})` : ''}`).join(', ');
    highlights.push(`PRs: ${prCount} set${best ? `; heaviest: ${best}` : ''}${oneRmText ? `; ${oneRmText}` : ''}`);
  } else if (oneRmText) highlights.push(oneRmText.replace(/^b/, 'B'));
  if (distance) highlights.push(distance);
  return { headline: parts.join('; '), highlights };
}
