// Logging answers for Claude: the message says what was saved, echoed records stay on the server
// (answerFor), and the message carries at most one thing the hub noticed (highlight.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../testing/sqlite-d1.js';
import { runTool } from './tools.js';
import { TOOLS } from '../registry.js';
import { answerFor, handleMessage } from '../mcp.js';
import { ordinal, isMilestone, highlight } from './highlight.js';

const call = (ctx, name, args = {}) => runTool(TOOLS.get(name), args, ctx);
// What Claude reads: the answer MCP sends.
async function mcp(ctx, name, args = {}) {
  const res = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { tools: TOOLS, ctx, instructions: '' });
  assert.ok(!res.result.isError, res.result.content[0].text);
  return JSON.parse(res.result.content[0].text);
}
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

test('ordinal, milestones and picking one highlight', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 101, 111, 112].map(ordinal), ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '101st', '111th', '112th']);
  assert.deepEqual([4, 5, 10, 11, 100, 365, 400, 450].map((n) => isMilestone(n)), [false, true, true, false, true, true, true, false]);
  assert.equal(highlight('', false, undefined, 'Your 10th visit', 'Other'), 'Your 10th visit.');
  assert.equal(highlight('', null), '');
});

test('answerFor: echoed records out, the id first, flags kept, empty lists dropped; other answers untouched', () => {
  const tool = { echo: ['entry', 'day'] };
  const full = { entry: { id: 'm1', items: [] }, day: { totals: {} }, new_prs: [], added_to: ['Tokyo trip'], message: 'Logged lunch.' };
  assert.deepEqual(answerFor(tool, full), { id: 'm1', added_to: ['Tokyo trip'], message: 'Logged lunch.' });
  assert.equal(Object.keys(answerFor(tool, full))[0], 'id');
  // Without a message there is nothing to say what was saved, so the answer stays whole.
  const quote = { quote: { id: 'q1' }, book: { id: 'b1' } };
  assert.equal(answerFor({ echo: ['book'] }, quote), quote);
  assert.equal(answerFor({}, full), full);
});

test('over MCP a meal answers with its id and message; the tool itself still returns everything', async () => {
  const ctx = testContext();
  await call(ctx, 'fitness_set_goals', { calories: 2000, protein_g: 100 });
  const meal = { meal: 'lunch', items: [{ name: 'chicken bowl', calories: 700, protein_g: 60, estimated: true }] };
  const answer = await mcp(ctx, 'fitness_log_meal', meal);
  assert.deepEqual(Object.keys(answer), ['id', 'message']);
  assert.match(answer.message, /Today: 700 kcal of 2000 \(1300 left\), 60 g protein of 100\./);
  const full = await call(ctx, 'fitness_log_meal', meal);
  assert.ok(full.entry && full.day, 'pages and /api/tools get the entry and the day');
  // The second bowl takes protein past the goal.
  assert.match(full.message, /That reaches your 100 g protein goal for the day\.$/);
  // Fixes still work from the id Claude was given.
  const fixed = await call(ctx, 'fitness_update_entry', { id: answer.id, notes: 'at the office' });
  assert.equal(fixed.entry.id, answer.id);
});

test('meals: a logging streak is mentioned on the day\'s first meal at a milestone, once', async () => {
  const ctx = testContext({ now: new Date('2026-12-01T18:00:00Z') });
  for (let i = 6; i >= 1; i--) await call(ctx, 'fitness_log_meal', { date: addDays('2026-12-01', -i), meal: 'lunch', items: [{ name: 'soup', calories: 300, estimated: true }] });
  const first = await call(ctx, 'fitness_log_meal', { meal: 'breakfast', items: [{ name: 'toast', calories: 200, estimated: true }] });
  assert.match(first.message, /That's 7 days in a row of logging meals\./);
  const second = await call(ctx, 'fitness_log_meal', { meal: 'lunch', items: [{ name: 'soup', calories: 300, estimated: true }] });
  assert.doesNotMatch(second.message, /in a row/);
});

test('workouts: plain progress toward the weekly goal, and reaching it', async () => {
  const ctx = testContext();
  await call(ctx, 'fitness_set_goals', { workouts_per_week: 2 });
  const one = await mcp(ctx, 'fitness_log_workout', { kind: 'run', duration_min: 30 });
  assert.match(one.message, /1 workout in the last 7 days \(goal 2\)\.$/);
  assert.equal(one.new_prs, undefined, 'no empty list');
  const two = await mcp(ctx, 'fitness_log_workout', { kind: 'run', duration_min: 30 });
  assert.match(two.message, /2 workouts in the last 7 days\. That meets your goal of 2 a week\.$/);
});

test('weight: reaching the target is the highlight', async () => {
  const ctx = testContext();
  await call(ctx, 'fitness_set_goals', { target_weight: 180 });
  await call(ctx, 'fitness_log_weight', { weight: 181, date: 'yesterday' });
  const w = await mcp(ctx, 'fitness_log_weight', { weight: 179.8 });
  assert.match(w.message, /That reaches your target of 180 lb\.$/);
  assert.equal(w.trend, undefined, 'the trend is in the message');
});

test('watching: a message with the next episode; off the watchlist; a movie seen again', async () => {
  const ctx = testContext();
  await call(ctx, 'media_add_title', { title: 'Severance', kind: 'tv', status: 'watchlist' });
  const ep = await mcp(ctx, 'media_log_watch', { title: 'Severance', season: 1, episode: 1, with: 'Sam' });
  assert.equal(ep.message, 'Logged Severance S1E1 with Sam. Next: S1E2. Off your watchlist.');
  assert.match(ep.id, /^w_/);
  await call(ctx, 'media_log_watch', { title: 'Arrival', kind: 'movie' });
  const again = await mcp(ctx, 'media_log_watch', { title: 'Arrival', rating: 9 });
  assert.equal(again.message, "Watched Arrival again. Rated 9/10. The 2nd time you've watched it.");
});

test('reading: progress, halfway, and the count of books this year on finishing', async () => {
  const ctx = testContext();
  await call(ctx, 'books_add', { title: 'Piranesi', pages: 272, status: 'reading' });
  assert.equal((await mcp(ctx, 'books_update', { book: 'Piranesi', page: 100 })).message, 'Piranesi: page 100 of 272 (37%), 100 pages read.');
  assert.equal((await mcp(ctx, 'books_update', { book: 'Piranesi', page: 140 })).message, 'Piranesi: page 140 of 272 (51%), 40 pages read. Halfway through.');
  const done = await mcp(ctx, 'books_update', { book: 'Piranesi', status: 'finished', rating: 9 });
  assert.match(done.message, /^Finished Piranesi, 9\/10\. Your 1st book this year\.$/);
  const quote = await mcp(ctx, 'books_update', { book: 'Piranesi', quote: 'The Beauty of the House is immeasurable.' });
  assert.ok(quote.quote && quote.book, 'a saved quote is answered whole');
});

test('restaurants: off the want-to-try list, a round number of visits, back after months', async () => {
  const ctx = testContext({ now: new Date('2026-12-01T18:00:00Z') });
  await call(ctx, 'food_add_place', { name: 'Pho Hoa' });
  const first = await mcp(ctx, 'food_log_visit', { place: 'Pho Hoa', dishes: [{ name: 'pho tai', rating: 8 }], rating: 8 });
  assert.equal(first.message, 'Logged a visit to Pho Hoa: pho tai 8/10. Rated 8/10. First visit, off your want-to-try list.');
  assert.deepEqual(Object.keys(first), ['id', 'status_change', 'message']);
  for (const d of ['2026-02-01', '2026-02-08', '2026-02-15']) await call(ctx, 'food_log_visit', { place: 'Pho Hoa', date: d });
  const fifth = await mcp(ctx, 'food_log_visit', { place: 'Pho Hoa', date: '2026-02-22' });
  assert.match(fifth.message, /Your 5th visit\.$/);
  const back = await call(ctx, 'food_log_visit', { place: 'Tacos El Gordo', date: '2025-01-10' });
  assert.match(back.message, /New place added\.$/);
  const later = await mcp(ctx, 'food_log_visit', { place: 'Tacos El Gordo' });
  assert.match(later.message, /First visit in over a year\.$/);
  assert.equal(later.back_after_days, 690);
  // A meal logged at a place says the visit's highlight too.
  const meal = await call(ctx, 'fitness_log_meal', { place: 'Tacos El Gordo', meal: 'dinner', items: [{ name: 'al pastor', calories: 500, estimated: true }] });
  assert.doesNotMatch(meal.message, /First visit in/, 'the second visit in a day is not a return');
});
