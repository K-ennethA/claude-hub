import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import kitchen, { planDate } from './index.js';
import food from '../food/index.js';
import { parseIngredient, ingredientKey, pantryCovers } from './lib.js';

const tools = new Map([...kitchen.tools, ...food.tools].map((t) => [t.name, t]));
const call = (ctx, n, args = {}) => runTool(tools.get(n), args, ctx);

test('ingredients: amounts, units and names are split', () => {
  assert.deepEqual(parseIngredient('2 cups (300 g) basmati rice, rinsed'), { name: 'basmati rice', quantity: '2 cups (300 g)', key: 'basmati rice' });
  assert.deepEqual(parseIngredient('1 1/2 lb boneless chicken thighs'), { name: 'boneless chicken thighs', quantity: '1 1/2 lb', key: 'boneless chicken thigh' });
  assert.deepEqual(parseIngredient('3 large eggs'), { name: 'large eggs', quantity: '3', key: 'egg' });
  assert.deepEqual(parseIngredient('½ tsp cumin'), { name: 'cumin', quantity: '½ tsp', key: 'cumin' });
  assert.deepEqual(parseIngredient('a pinch of salt'), { name: 'salt', quantity: 'a pinch', key: 'salt' });
  assert.deepEqual(parseIngredient('an avocado'), { name: 'avocado', quantity: '1', key: 'avocado' });
  assert.deepEqual(parseIngredient('Salt and pepper to taste'), { name: 'Salt and pepper to taste', quantity: undefined, key: 'salt and pepper' });
  assert.deepEqual(parseIngredient('2 carrots, diced'), { name: 'carrots', quantity: '2', key: 'carrot' });
  assert.deepEqual(parseIngredient('apples'), { name: 'apples', quantity: undefined, key: 'apple' });
  assert.equal(ingredientKey('Yellow Onions, finely chopped'), 'yellow onion');
  assert.equal(ingredientKey('tomatoes'), 'tomato');
  assert.equal(ingredientKey('cherries'), 'cherry');
  assert.ok(pantryCovers(['olive oil'], 'extra virgin olive oil'));
  assert.ok(!pantryCovers(['salt'], 'unsalted butter'));
});

test('plan dates: weekday names mean the next one, today included', () => {
  const ctx = testContext(); // 2026-12-01 is a Tuesday in Los Angeles
  assert.equal(planDate('tuesday', ctx), '2026-12-01');
  assert.equal(planDate('Wed', ctx), '2026-12-02');
  assert.equal(planDate('next monday', ctx), '2026-12-07');
  assert.equal(planDate('tomorrow', ctx), '2026-12-02');
  assert.throws(() => planDate('someday', ctx), /weekday/);
});

test('plan the week, then build a grocery list that skips the pantry', async () => {
  const ctx = testContext();
  await call(ctx, 'food_save_recipe', { name: 'Chicken tikka', ingredients: ['1 lb chicken thighs', '1 cup yogurt', '2 tbsp olive oil', '1 onion'] });
  await call(ctx, 'food_save_recipe', { name: 'Fried rice', ingredients: '2 cups cooked rice\n2 eggs\n1 onion, diced' });

  const planned = await call(ctx, 'kitchen_plan_meals', {
    add: [
      { date: 'tuesday', recipe: 'chicken tikka' },
      { date: 'wednesday', recipe: 'fried rice', meal: 'lunch' },
      { date: 'thursday', recipe: 'leftovers' },
    ],
  });
  assert.equal(planned.planned[0].name, 'Chicken tikka');
  assert.ok(planned.planned[0].recipe_id);
  assert.deepEqual(planned.not_saved_recipes, ['leftovers']);

  const week = await call(ctx, 'kitchen_meal_plan');
  assert.equal(week.days.length, 7);
  assert.equal(week.days[0].date, '2026-12-01');
  assert.equal(week.days[0].meals[0].name, 'Chicken tikka');
  assert.ok(week.open_dinners.includes('Wed 2026-12-02'), 'lunch does not fill dinner');
  assert.equal(Object.keys(week.recipes).length, 2);

  await call(ctx, 'kitchen_groceries', { pantry_add: ['olive oil', 'rice'] });
  const built = await call(ctx, 'kitchen_groceries', { from_plan: true, add: ['milk'] });
  assert.deepEqual(built.from_plan.free_text_meals, ['leftovers']);
  assert.equal(built.to_buy, undefined, 'a change answers with counts, not the whole list');
  const list = await call(ctx, 'kitchen_groceries');
  assert.equal(built.list.to_buy, list.to_buy.length);
  const names = list.to_buy.map((g) => g.name);
  assert.ok(names.includes('chicken thighs'));
  assert.ok(names.includes('milk'));
  assert.ok(!names.some((n) => /olive oil|rice/.test(n)), 'pantry staples are skipped');
  const onion = list.to_buy.find((g) => g.name === 'onion');
  assert.equal(onion.qty, '1 + 1');
  assert.ok(onion.id);
  // The pages see who each item is for.
  const { groceryState, groceryLists } = await import('./index.js');
  const page = groceryLists(await groceryState(ctx));
  assert.deepEqual(page.to_buy.find((g) => g.name === 'onion').for, ['Chicken tikka', 'Fried rice']);

  // Building again does not double anything.
  await call(ctx, 'kitchen_groceries', { from_plan: true });
  const again = await call(ctx, 'kitchen_groceries');
  assert.equal(again.to_buy.length, list.to_buy.length);
  assert.equal(again.to_buy.find((g) => g.name.startsWith('onion')).qty, '1 + 1');

  // Shopping: check off, then clear.
  const checked = await call(ctx, 'kitchen_groceries', { check: ['milk', 'eggs'] });
  assert.deepEqual(checked.checked, ['milk', 'eggs']);
  assert.equal(checked.list.in_cart, 2);
  const cleared = await call(ctx, 'kitchen_groceries', { clear_checked: true });
  assert.deepEqual(cleared.cleared.sort(), ['eggs', 'milk']);
  assert.deepEqual(cleared.list, { to_buy: list.to_buy.length - 2, on_sale: 0, in_cart: 0 });
  const after = await call(ctx, 'kitchen_groceries');
  assert.equal(after.in_cart, undefined);
  assert.equal(after.to_buy.length, list.to_buy.length - 2);

  // Remove a planned meal.
  const removed = await call(ctx, 'kitchen_plan_meals', { remove: [planned.planned[2].id] });
  assert.equal(removed.removed[0].name, 'leftovers');
  await assert.rejects(call(ctx, 'kitchen_plan_meals', { remove: ['nope'] }), /No plan entries/);
});

test('an item needed again goes back on the list', async () => {
  const ctx = testContext();
  await call(ctx, 'kitchen_groceries', { add: ['2 lemons'] });
  await call(ctx, 'kitchen_groceries', { check: ['lemon'] });
  await call(ctx, 'kitchen_groceries', { add: ['1 lemon'] });
  const out = await call(ctx, 'kitchen_groceries');
  assert.equal(out.to_buy[0].qty, '2 + 1');
  assert.equal(out.in_cart, undefined);
});

test('kitchen records stay out of food searches', async () => {
  const ctx = testContext();
  await call(ctx, 'food_save_recipe', { name: 'Pad thai', ingredients: ['rice noodles'] });
  await call(ctx, 'kitchen_plan_meals', { add: [{ date: 'today', recipe: 'pad thai' }] });
  await call(ctx, 'kitchen_groceries', { from_plan: true });
  const found = await call(ctx, 'food_search', { query: 'pad thai' });
  assert.equal(JSON.stringify(found).includes('pl_'), false);
});
