// hub_goals: goals for anything on the timeline (src/core/goals.js), with progress and pace.
//
// One tool for every domain's goals, so a weekly review gets them all in one call. Reads: the
// goals catalog and the settings that hold targets (fitness: workouts_per_week, target_weight),
// then one group() per goal over its current period and a few before it.
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { PERIODS, metricName, findMetric, setGoal, progressAll, goalProgress, goalLabel } from '../../core/goals.js';
import { timelineEntries } from './lines.js';

/** Entries that can have a goal: every timeline kind. */
const goalEntries = async () => timelineEntries();

export const goals = defineTool({
  name: 'hub_goals',
  description:
    'The owner\'s goals and how they are going: "read 24 books this year", "8,000 pages this year" (measure pages), "cook 3 times a week", ' +
    '"4 workouts a week", "150 workout minutes a week" (measure minutes), "run twice a week" (kind run), "get to 175 lb" (metric weight, with milestones). ' +
    'Without metric: every goal with progress this period: done vs expected_by_today, pace (ahead by N, behind by N, on pace, met), what is left, and how ' +
    'recent periods went (use in weekly reviews). With metric and target: sets or changes that goal; remove: true deletes it. ' +
    'Metrics: books_finished, meals_cooked, meals_out, workouts, watches, meals_logged, weight (anything on hub_timeline).',
  input: {
    metric: { type: 'string', description: 'What to count, e.g. books_finished, meals_cooked, workouts, weight. Omit to see every goal.' },
    target: { type: ['number', 'string'], description: 'How many per period (24), or for weight the goal weight (175 or "80 kg").' },
    period: { type: 'string', enum: PERIODS, description: 'Per week (default), month or year.' },
    measure: { type: 'string', description: 'Sum instead of count: pages (books_finished), minutes (workouts).' },
    kind: { type: 'string', description: 'Only count this kind: "run" workouts, "movie" or "tv" watches.' },
    milestones: { type: ['array', 'string'], items: { type: ['number', 'string'] }, description: 'Weight: steps on the way, e.g. [185, 180].' },
    unit: { type: 'string', description: 'Weight: lb or kg (default the owner\'s unit).' },
    remove: { type: 'boolean', description: 'Delete the goal for this metric (and period, kind, measure).' },
  },
  handler: async (args, ctx) => {
    const entries = await goalEntries();
    const today = localDate(ctx);
    if (!args.metric) {
      if (args.target !== undefined || args.remove) throw new ToolError('Pass metric: what the goal counts, e.g. books_finished.');
      const rows = await progressAll(ctx.store, entries, today);
      return rows.length
        ? { today, goals: rows }
        : { goals: [], note: 'No goals yet. Set one with metric, target and period, e.g. {metric: "books_finished", target: 24, period: "year"}.' };
    }
    const e = findMetric(entries, args.metric);
    if (args.target === undefined && !args.remove && !(e.level && args.milestones !== undefined)) {
      throw new ToolError(`Pass target to set a ${metricName(e)} goal, or remove: true to delete it. Without metric, every goal is listed.`);
    }
    const res = await setGoal(ctx.store, entries, args, today);
    if (args.remove) return { removed: res.removed ? `${metricName(e)} goal` : undefined, note: res.removed ? undefined : 'There was no such goal.' };
    const progress = await goalProgress(ctx.store, res.goal, e, today);
    return { set: goalLabel(res.goal), previous_target: res.previous, progress };
  },
});
