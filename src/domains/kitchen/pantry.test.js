import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool, ToolError } from '../../core/tools.js';
import kitchen, { groceryState, groceryBudget, kitchenReads } from './index.js';
import food from '../food/index.js';
import { parseAmount, itemCost, dayInput, amountText, useSoon } from './pantry.js';
import { dealMatcher, parsePrice, dealKeys } from './deals.js';

const tools = new Map([...kitchen.tools, ...food.tools].map((t) => [t.name, t]));
const call = (ctx, n, args = {}) => runTool(tools.get(n), args, ctx);

test('amounts: numbers, units, alternatives and sums', () => {
  assert.deepEqual(parseAmount('2 lb'), { qty: 2, unit: 'lb' });
  assert.deepEqual(parseAmount('12'), { qty: 12, unit: undefined });
  assert.deepEqual(parseAmount('1 1/2 lbs'), { qty: 1.5, unit: 'lb' });
  assert.deepEqual(parseAmount('½ cup'), { qty: 0.5, unit: 'cup' });
  assert.deepEqual(parseAmount('2 cups (300 g)'), { qty: 2, unit: 'cup', alt: { qty: 300, unit: 'g' } });
  assert.deepEqual(parseAmount('1 + 1'), { qty: 2, unit: undefined });
  assert.deepEqual(parseAmount('2 Cans'), { qty: 2, unit: 'can' });
  assert.equal(parseAmount('1 cup + 2 tbsp'), null, 'different units are not added');
  assert.equal(parseAmount('2-3'), null);
  assert.equal(parseAmount('some'), null);
  assert.equal(amountText(2, 'stick'), '2 sticks');
  assert.equal(amountText(1, 'bunch'), '1 bunch');
  assert.equal(amountText(3, 'bunch'), '3 bunches');
  assert.equal(amountText(8, 'oz'), '8 oz');
  assert.equal(dayInput('friday', '2026-12-01'), '2026-12-04');
  assert.equal(dayInput('in 5 days', '2026-12-01'), '2026-12-06');
  assert.equal(dayInput('2 weeks', '2026-12-01'), '2026-12-15');
  assert.throws(() => dayInput('soonish', '2026-12-01', 'expires'), ToolError);
});

test('costs: only where the units allow, never made up', () => {
  const deal = (item, text) => ({ store: 'S', item, deal: text, ...parsePrice(text), keys: dealKeys(item), valid_until: '2026-12-07' });
  const deals = dealMatcher([
    deal('Boneless Chicken Thighs', '$1.99 lb'), deal('Large Eggs 18 ct', '$4.99'), deal('Hass Avocados', '2 for $4'),
    deal('Pork Shoulder Roast 2 lb bag', '$5.00'), deal('Baby Spinach', 'Buy one get one free'), deal('Crushed Tomatoes 28 oz', '$1.49'),
  ]);
  const cost = (name, quantity, price) => itemCost({ id: 'x', name, key: name, quantity, price }, deals)?.cost ?? null;
  assert.equal(cost('chicken thigh', '2 lb'), 3.98);
  assert.equal(cost('chicken thigh', '24 oz'), 2.99);
  assert.equal(cost('chicken thigh', '4'), null, 'per lb, and no weight given');
  assert.equal(cost('egg', '3'), 4.99, 'one carton of 18');
  assert.equal(cost('egg', '24'), 9.98, 'two cartons');
  assert.equal(cost('avocado', '3'), 6);
  assert.equal(cost('avocado', undefined), 2, 'no amount counts as one');
  assert.equal(cost('avocado', '1 cup'), null);
  assert.equal(cost('pork shoulder', '3 lb'), 10, 'two 2 lb bags');
  assert.equal(cost('tomato', '2 cans'), 2.98);
  assert.equal(cost('spinach', '1 bag'), null, 'a deal with no price');
  assert.equal(cost('saffron', '1 g'), null, 'no deal');
  assert.equal(cost('saffron', '1 g', 12.5), 12.5, 'the owner\'s price wins');
});

test('pantry: amounts and use-by days, used up goes on the list, buying restocks', async () => {
  const ctx = testContext(); // 2026-12-01
  await call(ctx, 'food_save_recipe', { name: 'Shakshuka', ingredients: ['6 eggs', '1 can crushed tomatoes', '1 onion', '2 tbsp olive oil', '1 bunch cilantro'] });
  await call(ctx, 'kitchen_plan_meals', { add: [{ date: 'thursday', recipe: 'shakshuka' }] });

  const added = await call(ctx, 'kitchen_groceries', {
    pantry_add: ['olive oil', '12 eggs', { name: 'cilantro', qty: 1, unit: 'bunches', expires: 'tomorrow' }, { name: 'whole milk', qty: '1 gallon', expires: '2026-11-30', opened: '3 days ago' }],
  });
  assert.deepEqual(added.pantry_added, ['olive oil', 'eggs: 12 left', 'cilantro: 1 bunch left, use by Wed 12-02', 'whole milk: 1 gallon left, expired Mon 11-30, opened 11-28']);
  const again = await call(ctx, 'kitchen_groceries', { pantry_add: 'olive oil' });
  assert.equal(again.pantry_updated, undefined, 'a staple named again changes nothing');

  // What is in stock stays off the list built from the plan.
  await call(ctx, 'kitchen_groceries', { from_plan: true });
  let list = await call(ctx, 'kitchen_groceries');
  assert.deepEqual(list.to_buy.map((g) => g.name).sort(), ['crushed tomatoes', 'onion']);
  assert.ok(list.pantry.includes('eggs: 12 left'));

  // The plan and cooking ideas see what to use soon.
  const plan = await call(ctx, 'kitchen_meal_plan');
  assert.deepEqual(plan.use_soon, ['whole milk (1 gallon): expired Mon 11-30, not in the plan', 'cilantro (1 bunch): use by Wed 12-02, in Shakshuka (Thu, after its use-by)']);
  assert.match(plan.note, /use_soon/);

  // Used some, then the rest; an item not in the pantry that ran out goes on the list too.
  let used = await call(ctx, 'kitchen_groceries', { pantry_use: ['4 eggs', '1 cup whole milk'] });
  assert.equal(used.pantry_used[0], 'eggs: 8 left');
  assert.match(used.pantry_used[1], /whole milk: has 1 gallon, used 1 cup; unchanged/);
  used = await call(ctx, 'kitchen_groceries', { pantry_use: ['8 eggs', 'olive oil', 'butter', '2 oz parmesan'] });
  assert.deepEqual(used.out_now_on_list, ['eggs', 'olive oil', 'butter']);
  assert.deepEqual(used.not_in_pantry, ['parmesan']);
  list = await call(ctx, 'kitchen_groceries');
  assert.deepEqual(list.to_buy.map((g) => g.name).sort(), ['butter', 'crushed tomatoes', 'eggs', 'olive oil', 'onion']);
  assert.ok(list.pantry.includes('eggs: out'));

  // Out, so the plan needs it again.
  await call(ctx, 'kitchen_groceries', { remove: ['eggs'] });
  const rebuilt = await call(ctx, 'kitchen_groceries', { from_plan: true });
  assert.ok(rebuilt.from_plan.added.includes('6 eggs'));

  // Bought: what was out is restocked (with the list's amount); stock: true puts the rest in.
  const checked = await call(ctx, 'kitchen_groceries', { check: ['eggs', 'olive oil', 'onion'] });
  assert.deepEqual(checked.restocked, ['eggs', 'olive oil']);
  assert.equal(checked.stocked, undefined, 'only with stock: true');
  const cleared = await call(ctx, 'kitchen_groceries', { check: ['crushed tomatoes'], clear_checked: true, stock: true });
  assert.deepEqual(cleared.stocked.sort(), ['crushed tomatoes', 'onion']);
  list = await call(ctx, 'kitchen_groceries');
  assert.ok(list.pantry.includes('eggs: 6 left'), list.pantry.join('; '));
  assert.ok(list.pantry.includes('olive oil'));
  assert.ok(list.pantry.includes('crushed tomatoes: 1 can left'));

  // 0 left from the page is used up.
  const zero = await call(ctx, 'kitchen_groceries', { pantry_add: [{ name: 'eggs', qty: 0 }] });
  assert.deepEqual(zero.out_now_on_list, ['eggs']);
});

test('prices and a weekly budget: the estimate says what it leaves out', async () => {
  const ctx = testContext();
  await call(ctx, 'kitchen_save_deals', { store: 'Vons', deals: ['Boneless Chicken Thighs | $1.99 lb', 'Hass Avocados | 2 for $4'] });
  await call(ctx, 'kitchen_groceries', { add: ['2 lb chicken thighs', '3 avocados', 'paper towels', 'saffron'] });
  const set = await call(ctx, 'kitchen_groceries', { price: { 'paper towels': '$12.99' }, budget: 30 });
  assert.deepEqual(set.priced, ['paper towels: $12.99']);
  assert.equal(set.budget_set, '$30.00 a week');
  assert.equal(set.estimate, '$22.97 for 3 of 4 items (2 from deals, 1 yours); 1 have no price, so it is a floor');
  assert.equal(set.budget, '$30.00 a week: the estimate leaves $7.03 (before 1 unpriced items)');
  const list = await call(ctx, 'kitchen_groceries');
  assert.equal(list.to_buy.find((g) => g.name === 'paper towels').price, 12.99);
  assert.equal(list.budget, set.budget);

  await call(ctx, 'kitchen_groceries', { price: { saffron: 20 } });
  const over = await call(ctx, 'kitchen_groceries');
  assert.equal(over.estimate, '$42.97 for all 4 items (2 from deals, 2 yours)');
  assert.equal(over.budget, '$30.00 a week: the estimate is $12.97 over');
  const page = groceryBudget(await groceryState(ctx, kitchenReads(ctx)), await kitchenReads(ctx).budget());
  assert.equal(page.estimate.costs.size, 4);

  await assert.rejects(call(ctx, 'kitchen_groceries', { price: { saffron: 'lots' } }), /dollars/);
  const removed = await call(ctx, 'kitchen_groceries', { budget: 0 });
  assert.equal(removed.budget_set, 'removed');
  assert.equal((await call(ctx, 'kitchen_groceries')).budget, undefined);
});

test('a share link changes only the list, never the pantry, prices or budget', async () => {
  const ctx = testContext();
  await call(ctx, 'kitchen_groceries', { pantry_add: ['milk'], pantry_use: ['milk'] });
  const guest = { ...ctx, grant: { id: 'sh_x', name: 'Mom' }, actor: 'Mom' };
  for (const args of [{ pantry_add: ['eggs'] }, { pantry_use: ['milk'] }, { price: { milk: 1 } }, { budget: 10 }, { check: ['milk'], stock: true }]) {
    await assert.rejects(call(guest, 'kitchen_groceries', args), /share link/);
  }
  const checked = await call(guest, 'kitchen_groceries', { check: ['milk'] });
  assert.equal(checked.restocked, undefined, 'a guest ticking it off does not restock');
  assert.ok((await call(ctx, 'kitchen_groceries')).pantry.includes('milk: out'));
  // The owner clearing the list after shopping does.
  const cleared = await call(ctx, 'kitchen_groceries', { clear_checked: true });
  assert.deepEqual(cleared.restocked, ['milk']);
});

test('food_recommend favours recipes that use what expires soon', async () => {
  const ctx = testContext();
  await call(ctx, 'food_save_recipe', { name: 'Palak paneer', ingredients: ['10 oz spinach', '8 oz paneer', '1 onion'] });
  await call(ctx, 'food_save_recipe', { name: 'Plain rice', ingredients: ['2 cups rice'] });
  await call(ctx, 'kitchen_groceries', { pantry_add: [{ name: 'baby spinach', qty: 10, unit: 'oz', expires: 'tomorrow' }, { name: 'paneer', expires: 'in 20 days' }] });
  const out = await call(ctx, 'food_recommend', { mode: 'cook' });
  const palak = out.recipes.untried.find((r) => r.name === 'Palak paneer');
  assert.deepEqual(palak.uses_soon, ['spinach']);
  assert.ok(palak.matches.includes('uses_soon'));
  assert.equal(out.recipes.untried[0].name, 'Palak paneer');
  assert.match(out.guidance, /uses_soon/);
  assert.equal(useSoon(await kitchenReads(ctx).pantry(), '2026-12-01').length, 1, 'paneer is not soon');
});
