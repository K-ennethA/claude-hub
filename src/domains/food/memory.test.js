import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import { runBackfills } from '../../core/backfill.js';
import fitness from '../fitness/index.js';
import food from './index.js';
import {
  foodKey, headWord, parseQuantity, amountIn, baseUnitFor, fmtAmount, scale, applyPortion, removePortion, unusual, usdaFor, foodMemoryBackfill,
} from './memory.js';
import { USDA_FOODS } from './nutrition.js';

const tools = [...fitness.tools, ...food.tools];
const run = (n, args, ctx) => runTool(tools.find((t) => t.name === n), args, ctx);
const memoryOf = async (ctx, name) => {
  const id = `fd_${foodKey(name)}`;
  return { food: await ctx.store.get('food', id), stats: (await ctx.store.foodStats([id])).get(id) };
};

const saved_ = (ctx, r) => ctx.store.get('fitness', r.entry.id);

// testContext clock: 2026-12-01T18:00Z = 10:00 on Dec 1 in Los Angeles.

test('food keys: word order, plurals, filler and sizes do not change the food', () => {
  assert.equal(foodKey('Grilled Chicken Breasts'), foodKey('chicken breast, grilled'));
  assert.equal(foodKey('the large scrambled eggs'), foodKey('Scrambled egg'));
  assert.equal(foodKey('leftover chili'), 'chili');
  assert.equal(foodKey('Phở'), 'pho');
  assert.equal(foodKey('berries'), foodKey('berry'));
  assert.notEqual(foodKey('chicken burrito'), foodKey('chicken'));
});

test('quantities: numbers, fractions, words, units, multiples of the usual', () => {
  const q = (s) => parseQuantity(s);
  assert.deepEqual(q('1.5 cups'), { amount: 1.5, unit: 'cup' });
  assert.deepEqual(q('1 ½ cups'), { amount: 1.5, unit: 'cup' });
  assert.deepEqual(q('one and a half cups'), { amount: 1.5, unit: 'cup' });
  assert.deepEqual(q('half a cup'), { amount: 0.5, unit: 'cup' });
  assert.deepEqual(q('200g'), { amount: 200, unit: 'g' });
  assert.deepEqual(q('about 6 oz'), { amount: 6, unit: 'oz' });
  assert.deepEqual(q('8 fl oz'), { amount: 8, unit: 'fl oz' });
  assert.deepEqual(q('2 large eggs'), { amount: 2, unit: 'egg' });
  assert.deepEqual(q('3'), { amount: 3, unit: null });
  assert.deepEqual(q('a double'), { amount: 2, rel: true });
  assert.equal(q('some'), null);
  assert.equal(q(''), null);

  // Into a food's unit: same unit, same dimension, by weight, the food's own noun, the usual.
  assert.equal(amountIn(q('2 eggs'), { unit: 'piece', name: 'scrambled eggs' }), 2);
  assert.equal(amountIn(q('3'), { unit: 'piece' }), 3);
  assert.equal(amountIn(q('3'), { unit: 'cup' }), null);
  assert.equal(amountIn(q('3'), { unit: 'g', typical: 100 }), 300);
  assert.equal(amountIn(q('8 oz'), { unit: 'g' }), 226.8);
  assert.equal(amountIn(q('120 ml'), { unit: 'cup' }), 0.5);
  assert.equal(amountIn(q('300 g'), { unit: 'cup', perUnit: 150 }), 2);
  assert.equal(amountIn(q('2 slices'), { unit: 'piece' }), null);
  assert.equal(amountIn(q('2 slices'), { unit: 'piece', perUnit: 30, grams: 90 }), 3);
  assert.equal(amountIn(q('a double'), { unit: 'cup', typical: 1.5 }), 3);
  assert.equal(baseUnitFor(q('2 eggs'), 'scrambled eggs'), 'piece');
  assert.equal(baseUnitFor(q('8 oz'), 'steak'), 'g');
  assert.equal(baseUnitFor(q('2 slices'), 'toast'), 'slice');
  assert.equal(fmtAmount(1.5, 'cup'), '1.5 cups');
  assert.equal(fmtAmount(2, 'piece'), '2');
  assert.deepEqual(scale({ calories: 100.4, protein_g: 3.333, sodium_mg: 10.6 }, 2), { calories: 201, protein_g: 6.7, sodium_mg: 21 });
});

test('stats: the usual portion, range, newest nutrition, a meal counted once', () => {
  let s = null;
  for (const [i, amount] of [1, 1.5, 1, 1.25].entries()) s = applyPortion(s, 'fd_rice', 'cup', { amount, per_unit: { calories: 200 + i }, date: `2026-11-0${i + 1}`, meal_id: `m${i}` });
  assert.deepEqual([s.times, s.typical, s.min, s.max, s.last_eaten, s.per_unit.calories], [4, 1.125, 1, 1.5, '2026-11-04', 203]);
  // An older meal replayed later does not take over the per-unit values; the same meal again is not counted twice.
  s = applyPortion(s, 'fd_rice', 'cup', { amount: 1, per_unit: { calories: 999 }, date: '2026-10-01', meal_id: 'old' });
  s = applyPortion(s, 'fd_rice', 'cup', { amount: 2, per_unit: { calories: 203 }, date: '2026-11-04', meal_id: 'm3' });
  assert.deepEqual([s.times, s.per_unit.calories, s.max], [5, 203, 2]);
  assert.equal(unusual(s, 4), 'more');
  assert.equal(unusual(s, 0.5), 'less');
  assert.equal(unusual(s, 1.5), null);
  s = removePortion(s, 'fd_rice', 'm3');
  assert.deepEqual([s.times, s.max], [4, 1.5]);
  assert.equal(removePortion(null, 'fd_x', 'm').times, 0);
});

test('USDA table: about 400 common foods, exact names only, values per portion', () => {
  assert.ok(USDA_FOODS >= 300, `${USDA_FOODS} foods`);
  const banana = usdaFor('bananas');
  assert.equal(banana.unit, 'piece');
  assert.ok(banana.per_unit.calories > 95 && banana.per_unit.calories < 115);
  assert.ok(banana.per_unit.sugar_g > 0);
  assert.equal(usdaFor('Grilled chicken breast').name, 'chicken breast');
  assert.equal(usdaFor('chicken burrito'), null);
});

test('log meal: memory fills nutrition scaled to the portion, and the usual portion when none is said', async () => {
  const ctx = testContext();
  const first = await run('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'overnight oats', quantity: '1 cup', calories: 320, protein_g: 12, carbs_g: 50, fat_g: 8, estimated: true }] }, ctx);
  assert.equal(first.entry.totals.calories, 320);
  let m = await memoryOf(ctx, 'overnight oats');
  assert.deepEqual([m.food.unit, m.food.kind, m.stats.times, m.stats.typical, m.stats.per_unit.calories], ['cup', 'generic', 1, 1, 320]);

  // Same food, no numbers: from memory, scaled.
  const second = await run('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'Overnight Oats', quantity: '1.5 cups' }] }, ctx);
  assert.equal(second.entry.items[0].calories, 480);
  assert.equal(second.entry.items[0].protein_g, 18);
  assert.equal(second.entry.items[0].estimated, true);
  assert.match(second.message, /From your history: Overnight Oats/);
  // No amount: the usual portion is assumed and said.
  const third = await run('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'overnight oats' }] }, ctx);
  assert.equal(third.entry.items[0].quantity, '1.25 cups');
  assert.equal(third.entry.items[0].calories, 400);
  assert.match(third.message, /overnight oats \(1\.25 cups, usual\)/);
  m = await memoryOf(ctx, 'overnight oats');
  assert.deepEqual([m.stats.times, m.stats.min, m.stats.max], [3, 1, 1.5]);

  // Way more than usual is flagged.
  const big = await run('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'overnight oats', quantity: '4 cups' }] }, ctx);
  assert.match(big.message, /overnight oats, more than your usual/);
  // An amount memory can't convert asks for numbers instead of guessing.
  await assert.rejects(run('fitness_log_meal', { items: [{ name: 'overnight oats', quantity: '1 jar' }] }, ctx), /can't tell how much "1 jar"/);
});

test('log meal: USDA table for common foods, the owner\'s numbers beat everything and are remembered', async () => {
  const ctx = testContext();
  const r = await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'banana' }, { name: 'almonds', quantity: '1 oz' }] }, ctx);
  assert.ok(r.entry.items[0].calories > 95 && r.entry.items[0].calories < 115);
  assert.equal(r.entry.items[0].quantity, '1');
  assert.match(r.message, /USDA values: banana \(1\), almonds/);
  // Claude's estimate is kept over the generic table.
  const est = await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'apple', calories: 80, estimated: true }] }, ctx);
  assert.equal(est.entry.items[0].calories, 80);

  // Numbers from the owner (a label): saved on the food as facts and used next time.
  await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'protein bar', quantity: '1', calories: 210, protein_g: 20, carbs_g: 22, fat_g: 7 }] }, ctx);
  const m = await memoryOf(ctx, 'protein bar');
  assert.deepEqual([m.food.nutrition_source, m.food.per_unit.calories], ['owner', 210]);
  const again = await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'protein bars', quantity: '2' }] }, ctx);
  assert.equal(again.entry.items[0].calories, 420);
  assert.equal(again.entry.items[0].estimated, undefined);
  // Numbers given still win, estimated or not; the answer says what memory had.
  const given = await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'protein bars', quantity: '2', calories: 500, estimated: true }] }, ctx);
  assert.equal(given.entry.items[0].calories, 500);
  assert.match(given.message, /Kept the numbers given: protein bars 500 kcal \(your saved numbers had 420/);
});

test('log meal: a shorter name finds the owner\'s own food ("bagel" is their Sara Lee bagel), never a guess between two', async () => {
  const ctx = testContext();
  await run('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'Sara Lee toaster-size bagel', quantity: '1/2 bagel', calories: 85, protein_g: 3, carbs_g: 17, fat_g: 0.3 }] }, ctx);
  // Next day, said shorter: the owner's numbers, not USDA's bagel.
  for (const name of ['bagel', 'toasted bagel', 'Sara Lee bagel']) {
    const r = await run('fitness_log_meal', { meal: 'breakfast', items: [{ name, quantity: '1' }] }, ctx);
    assert.deepEqual([r.entry.items[0].calories, r.entry.items[0].estimated], [170, undefined], name);
    assert.match(r.message, new RegExp(`From your history: ${name} as your Sara Lee toaster-size bagel`));
    const [saved] = (await saved_(ctx, r)).items;
    assert.deepEqual([saved.food, saved.matched], ['fd_bagel-lee-sara-size-toaster', 'Sara Lee toaster-size bagel']);
  }
  assert.equal((await memoryOf(ctx, 'Sara Lee toaster-size bagel')).stats.times, 4);
  // More words than the food has: a different food.
  const other = await run('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'everything bagel', calories: 290, estimated: true }] }, ctx);
  assert.equal(other.entry.items[0].calories, 290);

  // Two of the owner's bagels with different numbers: no guess, the answer asks which.
  await run('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'Costco plain bagel', quantity: '1', calories: 300 }] }, ctx);
  const unsure = await run('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'bagel', calories: 260, estimated: true }] }, ctx);
  assert.equal(unsure.entry.items[0].calories, 260);
  assert.match(unsure.message, /Which one\? bagel: your .*Sara Lee toaster-size bagel \(170 kcal per piece\)/);
  // That log is now "bagel"'s own history: used, but only a guess, so it keeps asking which bagel.
  const own = await run('fitness_log_meal', { items: [{ name: 'bagel', quantity: '1' }] }, ctx);
  assert.equal(own.entry.items[0].calories, 260);
  assert.match(own.message, /From your history: bagel\. Which one\? bagel: your /);
  // A name the owner gave numbers for never asks.
  const sure = await run('fitness_log_meal', { items: [{ name: 'Costco plain bagel', quantity: '1' }] }, ctx);
  assert.doesNotMatch(sure.message, /Which one/);
  await run('fitness_log_meal', { items: [{ name: 'Fairlife protein drink', quantity: '1', calories: 150 }, { name: 'Premier protein drink', quantity: '1', calories: 160 }] }, ctx);
  await assert.rejects(run('fitness_log_meal', { items: [{ name: 'protein drink' }] }, ctx), /calories missing for "protein drink", which could be your (Fairlife|Premier) protein drink \(1[56]0 kcal per piece\) or/);

  // Only foods that are the same thing: "milk" is the 2% milk, not the smoothie with milk.
  assert.deepEqual(['Sara Lee toaster-size bagel', 'protein smoothie with milk', 'Chicken katsu (breaded cutlet)'].map(headWord), ['bagel', 'smoothy', 'katsu']);
  await run('fitness_log_meal', { items: [{ name: 'protein smoothie with milk', quantity: '1', calories: 450 }, { name: '2% milk', quantity: '1 cup', calories: 120 }] }, ctx);
  const milk = await run('fitness_log_meal', { items: [{ name: 'milk', quantity: '1/2 cup' }] }, ctx);
  assert.equal(milk.entry.items[0].calories, 60);
  assert.doesNotMatch(milk.message, /Which one/);

  // A wrong match corrected with the owner's numbers: those go to a food of its own, not the Sara Lee bagel.
  const rice = await run('fitness_log_meal', { meal: 'lunch', items: [{ name: 'chicken fried rice', quantity: '1 cup', calories: 340 }] }, ctx);
  assert.ok(rice.entry.id);
  const plain = await run('fitness_log_meal', { meal: 'lunch', items: [{ name: 'rice', quantity: '1 cup' }] }, ctx);
  assert.equal((await saved_(ctx, plain)).items[0].matched, 'chicken fried rice');
  const fixed = await run('fitness_update_entry', { id: plain.entry.id, item: { name: 'rice', calories: 205 } }, ctx);
  const [f] = (await saved_(ctx, fixed)).items;
  assert.deepEqual([f.calories, f.matched, f.food], [205, undefined, 'fd_rice']);
  assert.equal((await memoryOf(ctx, 'chicken fried rice')).food.per_unit.calories, 340);
  // From then on "rice" is the owner's rice.
  const later = await run('fitness_log_meal', { meal: 'lunch', items: [{ name: 'rice', quantity: '2 cups' }] }, ctx);
  assert.deepEqual([later.entry.items[0].calories, (await saved_(ctx, later)).items[0].matched], [410, undefined]);
});

test('log meal at a place: the visit is logged in the same call, dishes keep their own memory', async () => {
  const ctx = testContext();
  const r = await run('fitness_log_meal', {
    meal: 'dinner', place: 'Tacos El Gordo', with: 'Sam', rating: 9,
    items: [{ name: 'birria tacos', quantity: '3', calories: 720, protein_g: 40, carbs_g: 50, fat_g: 38, estimated: true, rating: 9 }],
  }, ctx);
  assert.ok(r.visit.id && r.visit.place_id);
  assert.deepEqual(r.new_people, ['Sam']);
  assert.match(r.message, /at Tacos El Gordo/);
  const visit = await ctx.store.get('food', r.visit.id);
  assert.equal(visit.dishes[0].rating, 9);
  const linked = await ctx.store.related('fitness', r.entry.id, { rel: 'same_event' });
  assert.deepEqual(linked.map((x) => x.id), [r.visit.id]);
  const dishFood = await ctx.store.get('food', `fd_${visit.dishes[0].dish_id}`);
  assert.deepEqual([dishFood.kind, dishFood.place_id], ['restaurant', r.visit.place_id]);

  // Next time there: no numbers needed, the dish's own memory is used.
  const again = await run('fitness_log_meal', { meal: 'dinner', place: 'El Gordo', items: [{ name: 'birria tacos', quantity: '4' }] }, ctx);
  assert.equal(again.entry.items[0].calories, 960);
  // At home the same name is a different food: the restaurant's numbers are not used.
  await assert.rejects(run('fitness_log_meal', { items: [{ name: 'birria tacos', quantity: '3' }] }, ctx), /calories missing/);
  // Deleting the meal leaves the visit; the dish's stats lose the meal.
  await run('fitness_delete_entry', { id: again.entry.id }, ctx);
  assert.equal((await ctx.store.foodStats([dishFood.id])).get(dishFood.id).times, 1);
  assert.ok(await ctx.store.get('food', again.visit.id));
});

test('log meal from a recipe: the cook is logged and the food is the recipe\'s', async () => {
  const ctx = testContext();
  const r = await run('fitness_log_meal', { meal: 'dinner', recipe: 'chicken tikka masala', new_recipe: true, rating: 8, items: [{ name: 'chicken tikka masala', quantity: '1.5 cups', calories: 600, estimated: true }, { name: 'naan', quantity: '1', calories: 260, estimated: true }] }, ctx);
  assert.ok(r.cooked.id && r.cooked.recipe_id);
  const m = await memoryOf(ctx, 'chicken tikka masala');
  assert.deepEqual([m.food.kind, m.food.recipe_id], ['home', r.cooked.recipe_id]);
  assert.equal((await memoryOf(ctx, 'naan')).food.recipe_id, undefined);
  // Recipe alone: one serving of it, from memory.
  const again = await run('fitness_log_meal', { meal: 'dinner', recipe: 'chicken tikka masala' }, ctx);
  assert.equal(again.entry.items[0].calories, 600);
  assert.equal((await ctx.store.get('food', again.cooked.recipe_id)).times_cooked, 2);
  await assert.rejects(run('fitness_log_meal', { place: 'x', recipe: 'y', items: [{ name: 'z', calories: 1 }] }, ctx), /not both/);
  await assert.rejects(run('fitness_log_meal', { rating: 8, items: [{ name: 'z', calories: 1 }] }, ctx), /go with place or recipe/);
});

test('repeat: same meal as yesterday, the usual, and a meal id', async () => {
  const ctx = testContext();
  const items = [{ name: 'greek yogurt', quantity: '1 cup', calories: 150, protein_g: 20, estimated: true }, { name: 'granola', quantity: '1/2 cup', calories: 220, estimated: true }];
  await run('fitness_log_meal', { meal: 'breakfast', date: '2026-11-29', items }, ctx);
  await run('fitness_log_meal', { meal: 'breakfast', date: '2026-11-30', items }, ctx);
  await run('fitness_log_meal', { meal: 'lunch', date: '2026-11-30', items: [{ name: 'turkey sandwich', calories: 450, estimated: true }] }, ctx);
  const y = await run('fitness_log_meal', { repeat: 'yesterday', meal: 'breakfast' }, ctx);
  assert.equal(y.entry.meal, 'breakfast');
  assert.equal(y.entry.totals.calories, 370);
  assert.match(y.message, /as breakfast of 2026-11-30/);
  await assert.rejects(run('fitness_log_meal', { repeat: 'yesterday' }, ctx), /pass meal/);
  const usual = await run('fitness_log_meal', { repeat: 'usual', meal: 'breakfast', items: [{ name: 'banana' }] }, ctx);
  assert.deepEqual(usual.entry.items.map((i) => i.name), ['greek yogurt', 'granola', 'banana']);
  await assert.rejects(run('fitness_log_meal', { repeat: 'usual', meal: 'dinner' }, ctx), /no usual dinner/);
  const byId = await run('fitness_log_meal', { repeat: y.entry.id, meal: 'snack' }, ctx);
  assert.equal(byId.entry.totals.calories, 370);
  assert.equal((await memoryOf(ctx, 'granola')).stats.times, 5);
});

test('update: fixing one item\'s calories is remembered; a new quantity rescales; stats follow edits', async () => {
  const ctx = testContext();
  const r = await run('fitness_log_meal', { meal: 'lunch', items: [{ name: 'burrito bowl', quantity: '1 bowl', calories: 650, estimated: true }, { name: 'chips', calories: 160, estimated: true }] }, ctx);
  const u = await run('fitness_update_entry', { id: r.entry.id, item: { name: 'burrito bowls', calories: 820, protein_g: 45 } }, ctx);
  assert.deepEqual(u.entry.items.map((i) => i.calories), [820, 160]);
  let m = await memoryOf(ctx, 'burrito bowl');
  assert.deepEqual([m.food.per_unit.calories, m.food.nutrition_source, m.stats.times], [820, 'owner', 1]);
  // Future logs use the corrected numbers.
  const next = await run('fitness_log_meal', { meal: 'lunch', items: [{ name: 'burrito bowl' }] }, ctx);
  assert.equal(next.entry.items[0].calories, 820);
  // Quantity alone: rescaled from memory.
  const half = await run('fitness_update_entry', { id: next.entry.id, item: { index: 1, quantity: '0.5 bowl' } }, ctx);
  assert.equal(half.entry.items[0].calories, 410);
  m = await memoryOf(ctx, 'burrito bowl');
  assert.deepEqual([m.stats.times, m.stats.min, m.stats.max], [2, 0.5, 1]);
  // Replacing the items drops the meal from foods it no longer has.
  await run('fitness_update_entry', { id: r.entry.id, items: [{ name: 'chips', calories: 160, estimated: true }] }, ctx);
  assert.equal((await memoryOf(ctx, 'burrito bowl')).stats.times, 1);
  await assert.rejects(run('fitness_update_entry', { id: r.entry.id, item: { name: 'pizza', calories: 1 } }, ctx), /which item\? this meal has: 1\. chips/);
});

test('micronutrients: stored when known, shown only with a goal or when asked; top foods', async () => {
  const ctx = testContext();
  await run('fitness_log_meal', { meal: 'lunch', items: [{ name: 'ramen', calories: 650, protein_g: 28, sodium_mg: 1800, estimated: true }] }, ctx);
  const r = await run('fitness_log_meal', { meal: 'snack', items: [{ name: 'banana' }] }, ctx);
  assert.equal(r.day.totals.sodium_mg, undefined);
  let day = await run('fitness_day_summary', {}, ctx);
  assert.equal(day.totals.sodium_mg, undefined);
  day = await run('fitness_day_summary', { micros: true }, ctx);
  assert.ok(day.totals.sodium_mg >= 1800 && day.totals.sugar_g > 0);
  await run('fitness_set_goals', { sodium_mg: 2300 }, ctx);
  day = await run('fitness_day_summary', {}, ctx);
  assert.equal(day.remaining.sodium_mg, 2300 - day.totals.sodium_mg);
  assert.equal(day.totals.sugar_g, undefined);

  const s = await run('fitness_stats', { period: 'week', top_foods: true }, ctx);
  assert.equal(s.nutrition.top_foods.by_calories[0].food, 'ramen');
  assert.equal(s.nutrition.top_foods.by_calories[0].times, 1);
  assert.ok(s.nutrition.top_foods.by_calories[0].pct > 80);
  assert.equal(s.nutrition.top_foods.by_protein[0].food, 'ramen');
  assert.ok(s.nutrition.avg_per_logged_day.sodium_mg > 0);
});

test('food_recommend: dishes eaten often at home with no recipe become suggestions', async () => {
  const ctx = testContext();
  for (const d of ['2026-11-20', '2026-11-24', '2026-11-28']) await run('fitness_log_meal', { meal: 'dinner', date: d, items: [{ name: 'beef stir fry', calories: 520, estimated: true }, { name: 'white rice', quantity: '1 cup' }] }, ctx);
  await run('food_save_recipe', { name: 'tofu curry' }, ctx);
  const r = await run('food_recommend', { mode: 'cook' }, ctx);
  assert.deepEqual(r.recipes.from_meals.map((x) => [x.name, x.times]), [['beef stir fry', 3]]);
  assert.match(r.guidance, /food_save_recipe/);
});

test('backfill: old meals get their foods and stats without changing their numbers; safe to run twice', async () => {
  const ctx = testContext();
  const old = [
    { date: '2026-11-01', meal: 'breakfast', items: [{ name: 'oatmeal', quantity: '1 cup', calories: 300, estimated: true }] },
    { date: '2026-11-02', meal: 'breakfast', items: [{ name: 'Oatmeal', quantity: '1.5 cups', calories: 450, estimated: true }, { name: 'banana', quantity: '1', calories: 105 }] },
  ];
  for (const m of old) await ctx.store.put('fitness', { type: 'meal', ...m, totals: { calories: m.items.reduce((s, i) => s + i.calories, 0) } });
  await runBackfills(ctx.store.db, { backfills: [foodMemoryBackfill('fitness')] });
  await runBackfills(ctx.store.db, { backfills: [foodMemoryBackfill('fitness')] });
  const meals = await ctx.store.list('fitness', { type: 'meal', limit: 10 });
  assert.deepEqual(meals.map((m) => m.items.map((i) => i.calories)).sort(), [[300], [450, 105]].sort());
  assert.ok(meals.every((m) => m.foods.length));
  const m = await memoryOf(ctx, 'oatmeal');
  assert.deepEqual([m.food.kind, m.food.unit, m.stats.times, m.stats.typical, m.stats.per_unit.calories], ['generic', 'cup', 2, 1.25, 300]);
  const banana = await memoryOf(ctx, 'banana');
  assert.deepEqual([banana.food.unit, banana.food.per_unit.calories, banana.stats.times], ['piece', 105, 1]);
});
