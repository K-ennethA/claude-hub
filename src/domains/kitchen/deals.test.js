import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import kitchen from './index.js';
import food from '../food/index.js';
import { parsePrice, parseDealLine, dealsFor, dealWords, sameIngredient, meatKind } from './deals.js';
import { pantryCovers } from './lib.js';

const tools = new Map([...kitchen.tools, ...food.tools].map((t) => [t.name, t]));
const call = (ctx, n, args = {}) => runTool(tools.get(n), args, ctx);

test('deal lines and prices', () => {
  assert.deepEqual(parsePrice('$3.99 lb Member Price'), { price: 3.99, unit: 'lb' });
  assert.deepEqual(parsePrice('2 for $5'), { price: 2.5, unit: 'ea' });
  assert.deepEqual(parsePrice('2 lbs $1.00'), { price: 0.5, unit: 'lb' });
  assert.deepEqual(parsePrice('$1.29'), { price: 1.29, unit: 'ea' });
  assert.deepEqual(parsePrice('Buy one get one free'), {});
  assert.deepEqual(parseDealLine('Fresh Lean Ground Beef | $3.99 lb'), { item: 'Fresh Lean Ground Beef', deal: '$3.99 lb' });
  assert.deepEqual(parseDealLine('Guerrero Tortillas, $2.99'), { item: 'Guerrero Tortillas', deal: '$2.99' });
  assert.deepEqual(parseDealLine({ item: 'Avocados', deal: '$0.99 ea' }), { item: 'Avocados', deal: '$0.99 ea' });
  assert.equal(dealWords('Hass Avocados, Jalapeño'), 'hass avocado jalapeno');
});

test('deals match whole words, cheapest first, ignoring words like "white"', () => {
  const deal = (item, deal, store = 'A') => ({ store, item, deal, ...parsePrice(deal), words: dealWords(item) });
  const deals = [deal('Long Grain Rice 2 lb', '2 lbs $1.00'), deal('Low Price Cereal', '$2.99'), deal('Chicken Thighs', '$2.99 lb', 'S'), deal('Chicken Thighs Value Pack', '$1.99 lb')];
  assert.deepEqual(dealsFor('rice', deals).map((d) => d.item), ['Long Grain Rice 2 lb'], '"rice" is not "Price"');
  assert.deepEqual(dealsFor('white rice', deals).map((d) => d.item), ['Long Grain Rice 2 lb']);
  assert.deepEqual(dealsFor('boneless chicken thigh', deals).map((d) => d.price), [1.99, 2.99]);
  assert.deepEqual(dealsFor('saffron', deals), []);
  assert.ok(sameIngredient('onion', 'yellow onion'));
  assert.ok(!sameIngredient('onion', 'green onion powder'));
});

test('a word that makes another product keeps two ingredients apart: shared meals and the pantry', () => {
  assert.ok(!sameIngredient('onion', 'green onion'));
  assert.ok(!sameIngredient('green onion', 'onion'));
  assert.ok(!sameIngredient('milk', 'coconut milk'));
  assert.ok(!sameIngredient('potato', 'sweet potato'));
  assert.ok(sameIngredient('chicken thigh', 'boneless chicken thigh'));
  assert.ok(!pantryCovers(['onion'], 'green onion'));
  assert.ok(!pantryCovers(['butter'], 'peanut butter'));
  assert.ok(pantryCovers(['olive oil'], 'extra virgin olive oil'));
  assert.ok(pantryCovers(['onion'], 'onion'));
});

test('saved deals reach recipes, the grocery list and cooking suggestions', async () => {
  const ctx = testContext(); // 2026-12-01
  await call(ctx, 'food_save_recipe', { name: 'Sopes', ingredients: ['1 lb ground beef', '2 cups masa harina', '1 onion', 'queso fresco'] });
  await call(ctx, 'food_save_recipe', { name: 'Tortas', ingredients: ['4 bolillo rolls', '1 lb carne asada', '1 onion', '1 avocado'] });
  await call(ctx, 'food_save_recipe', { name: 'Pad thai', ingredients: ['rice noodles', 'shrimp', 'peanuts'] });
  await call(ctx, 'kitchen_groceries', { pantry_add: ['salt'] });

  const saved = await call(ctx, 'kitchen_save_deals', {
    store: 'Superior', valid_from: '2026-11-30', valid_until: '2026-12-06',
    deals: ['Queso Fresco | 2 for $5', 'Hass Avocados | $0.99 ea', 'Yellow Onions | $0.69 lb', { item: 'Tide Pods', deal: '$9.99' }],
  });
  assert.equal(saved.saved, 4);
  assert.deepEqual(saved.recipes_on_sale.map((r) => r.name).sort(), ['Sopes', 'Tortas'], 'not Pad thai');
  await call(ctx, 'kitchen_save_deals', { store: 'Albertsons', deals: ['Ground Beef 80% Lean | $3.99 lb'] });

  // Saving a store again replaces its deals; an old ad is ignored.
  const again = await call(ctx, 'kitchen_save_deals', { store: 'superior', deals: ['Queso Fresco | 2 for $5', 'Hass Avocados | $0.99 ea', 'Yellow Onions | $0.69 lb'] });
  assert.equal(again.replaced, 4);
  await call(ctx, 'kitchen_save_deals', { store: 'Old Mart', valid_from: '2026-11-01', valid_until: '2026-11-07', deals: ['Shrimp | $1.00 lb'] });

  const d = await call(ctx, 'kitchen_deals');
  assert.deepEqual(d.stores.map((s) => s.store).sort(), ['Albertsons', 'superior']);
  assert.equal(d.recipes_on_sale[0].name, 'Sopes');
  assert.ok(d.recipes_on_sale[0].on_sale.some((x) => x.includes('Albertsons')));
  assert.ok(!d.recipes_on_sale.some((r) => r.name === 'Pad thai'), 'expired deals are left out');
  assert.ok(d.shared_ingredients.some((x) => x.startsWith('onion')));
  const q = await call(ctx, 'kitchen_deals', { query: 'avocados' });
  assert.equal(q.query_deals[0].item, 'Hass Avocados');

  const added = await call(ctx, 'kitchen_groceries', { add: ['2 avocados', 'milk'] });
  assert.deepEqual(added.list, { to_buy: 2, on_sale: 1, in_cart: 0 });
  const list = await call(ctx, 'kitchen_groceries');
  assert.match(list.to_buy.find((g) => g.name === 'avocados').sale, /superior: \$0\.99 ea/);
  assert.equal(list.to_buy.find((g) => g.name === 'milk').sale, undefined);

  // Plan Tortas: Sopes shares the onion with it, and has deals of its own.
  await call(ctx, 'kitchen_plan_meals', { add: [{ date: 'today', recipe: 'tortas' }, { date: 'tomorrow', recipe: 'sopes' }] });
  const plan = await call(ctx, 'kitchen_meal_plan');
  assert.ok(plan.shared_ingredients.some((x) => /onion: (Tortas, Sopes|Sopes, Tortas)/.test(x)));
  assert.ok(Object.values(plan.recipes).some((r) => r.on_sale?.length));

  await call(ctx, 'kitchen_plan_meals', { remove: [plan.days[1].meals[0].id] });
  const rec = await call(ctx, 'food_recommend', { mode: 'cook' });
  const sopes = rec.recipes.untried.find((r) => r.name === 'Sopes');
  assert.ok(sopes.on_sale.length >= 2);
  assert.ok(sopes.shares_with_this_week.includes('onion'));
  assert.ok(sopes.matches.includes('on_sale'));
  assert.equal(rec.recipes.untried.find((r) => r.name === 'Tortas').planned_this_week, true);
  assert.match(rec.guidance, /on sale/);
});

test('requests: listed, answered, and shown in the meal plan while open', async () => {
  const { addRequest } = await import('./index.js');
  const ctx = testContext();
  const link = { id: 'sh_1', name: 'Mom' };
  const r = await addRequest(ctx, 'Tacos on Friday?', link);
  await assert.rejects(addRequest(ctx, '   ', link), /Write what/);
  let plan = await call(ctx, 'kitchen_meal_plan');
  assert.equal(plan.open_requests[0].text, 'Tacos on Friday?');
  assert.equal(plan.open_requests[0].from, 'Mom');

  const out = await call(ctx, 'kitchen_requests', { resolve: [{ id: r.id, reply: 'Yes, planned!' }] });
  assert.equal(out.resolved[0].status, 'done');
  assert.equal(out.recently_resolved[0].reply, 'Yes, planned!');
  assert.equal(out.open, undefined);
  plan = await call(ctx, 'kitchen_meal_plan');
  assert.equal(plan.open_requests, undefined);
  await assert.rejects(call(ctx, 'kitchen_requests', { resolve: [{ id: 'nope' }] }), /no request/);
});

test('backfills rebuild deal keys and sale indexes exactly as saving deals writes them', async () => {
  const ctx = testContext();
  await call(ctx, 'kitchen_save_deals', { store: 'Superior', deals: ['Queso Fresco | 2 for $5', 'Hass Avocados | $0.99 ea', 'Fresh Boneless Skinless Chicken Thighs | $1.99 lb'] });
  await call(ctx, 'kitchen_save_deals', { store: 'Vons', deals: ['Yellow Onions 3 lb bag | $2.49', 'Rice Krispies | $3.99'] });
  await call(ctx, 'kitchen_save_deals', { store: 'vons', replace: false, deals: ['Corn Tortillas 30 ct | $2.29'] });
  const saved = await ctx.store.list('kitchen', { all: true });
  const sales = saved.filter((r) => r.type === 'sale');
  assert.equal(sales.length, 2, 'one sale record per store');
  assert.equal(sales.find((s) => s.store === 'vons').count, 3, 'kept deals are indexed with the new ones');
  const deals = saved.filter((r) => r.type === 'deal');
  const keysOf = (item) => deals.find((d) => d.item === item).keys;
  assert.ok(keysOf('Fresh Boneless Skinless Chicken Thighs').includes('chicken thigh') && keysOf('Fresh Boneless Skinless Chicken Thighs').includes('chicken'));
  assert.ok(keysOf('Yellow Onions 3 lb bag').includes('onion'));
  assert.ok(keysOf('Rice Krispies').includes('rice krispy') && !keysOf('Rice Krispies').includes('rice'), 'a cereal is not rice');

  // An old hub: deals without keys, and no sale records.
  await ctx.store.removeMany('kitchen', sales.map((s) => s.id));
  await ctx.store.putMany('kitchen', deals.map(({ device, created_at, updated_at, keys, ...d }) => d));
  const { runBackfills } = await import('../../core/backfill.js');
  for (let r = { pending: true }; r.pending; ) {
    r = await runBackfills(ctx.store.db, { backfills: kitchen.backfills, maxSteps: 1 });
    assert.deepEqual(r.errors, []);
  }
  const rebuilt = await ctx.store.list('kitchen', { all: true });
  const strip = ({ device, created_at, updated_at, ...r }) => r;
  for (const d of rebuilt.filter((r) => r.type === 'deal')) assert.deepEqual(d.keys, deals.find((x) => x.id === d.id).keys);
  const again = rebuilt.filter((r) => r.type === 'sale');
  assert.equal(again.length, 2);
  for (const s of again) {
    const before = sales.find((x) => x.id === s.id);
    assert.deepEqual({ ...strip(s), store: undefined }, { ...strip(before), store: undefined }, s.id);
    assert.equal(s.store.toLowerCase(), before.store.toLowerCase());
  }
  // Matching from the rebuilt index finds the same deals.
  const d = await call(ctx, 'kitchen_deals', { query: 'chicken thighs' });
  assert.equal(d.query_deals[0].item, 'Fresh Boneless Skinless Chicken Thighs');
  assert.equal((await call(ctx, 'kitchen_deals', { query: 'rice' })).query_deals, undefined, 'a rice cereal is not rice');
});

test('deals match what the item is, not any word in it', () => {
  const deals = [
    'Beef Tripe or Feet', 'Beef Chuck Tender Steak', 'Clamato Tomato Cocktail', 'Roma Tomatoes', 'Post Honey Bunches of Oats or Pebbles Cereal',
    'Peeled Sugar Cane', 'Zulka Pure Cane Sugar', 'Nestle Carnation Evaporated Milk', 'Lactaid Milk', 'White Onions', 'White or Red Potatoes',
    'Chicken Thigh Fillet', 'Chicken Broth', 'Green Giant Corn on Cob', 'Fresh 80% Lean Ground Beef 3 lbs.', 'Brown Rice', 'Long Grain Rice 2 lb',
  ].map((item) => ({ store: 'S', item, deal: '$1.99 lb', ...parsePrice('$1.99 lb') }));
  const found = (k) => dealsFor(k, deals).map((d) => d.item);
  assert.deepEqual(found('beef'), ['Beef Chuck Tender Steak', 'Fresh 80% Lean Ground Beef 3 lbs.'], 'not tripe');
  assert.deepEqual(found('ground beef'), ['Fresh 80% Lean Ground Beef 3 lbs.']);
  assert.deepEqual(found('tomato'), ['Roma Tomatoes'], 'not Clamato');
  assert.deepEqual(found('honey'), [], 'not a cereal');
  assert.deepEqual(found('oats'), [], 'Honey Bunches of Oats is a cereal');
  assert.deepEqual(found('sugar'), ['Zulka Pure Cane Sugar'], 'not sugar cane');
  assert.deepEqual(found('milk'), ['Lactaid Milk'], 'not evaporated milk');
  assert.deepEqual(found('evaporated milk'), ['Nestle Carnation Evaporated Milk']);
  assert.deepEqual(found('green onion'), [], 'not white onions');
  assert.deepEqual(found('red onion'), [], 'not white onions');
  assert.deepEqual(found('yellow onion'), [], 'not white onions');
  assert.deepEqual(found('onion'), ['White Onions']);
  const more = [{ store: 'S', item: 'Green Onions', deal: '2 for $1' }, { store: 'S', item: 'Chicken Thighs', deal: '$1.99 lb' }, { store: 'S', item: 'Whole Fryer Chicken', deal: '$1.29 lb' }];
  assert.deepEqual(dealsFor('onion', more).map((d) => d.item), [], 'green onions are not onions');
  assert.deepEqual(dealsFor('green onion', more).map((d) => d.item), ['Green Onions']);
  assert.deepEqual(dealsFor('whole chicken', more).map((d) => d.item), ['Whole Fryer Chicken'], 'not thighs');
  assert.deepEqual(found('red potatoes'), ['White or Red Potatoes']);
  assert.deepEqual(found('chicken'), ['Chicken Thigh Fillet'], 'not broth');
  assert.deepEqual(found('corn'), ['Green Giant Corn on Cob']);
  assert.deepEqual(found('white rice'), ['Long Grain Rice 2 lb'], 'not brown rice');
  assert.equal(meatKind('Pork Loin Center Cut Chops'), 'pork');
  assert.equal(meatKind('Whole Clean Tilapia'), 'seafood');
  assert.equal(meatKind('Beef Tripe or Feet'), undefined);
  assert.equal(meatKind('Chicken Broth'), undefined);
});

test('potential deals: meat and seafood by price per lb, on their own merit', async () => {
  const ctx = testContext();
  await call(ctx, 'kitchen_save_deals', {
    store: 'Superior',
    deals: ['Beef Flap Meat | $12.99 lb', 'Pork Loin Center Cut Chops | $2.99 lb', 'Whole Clean Tilapia | $2.69 lb', 'Beef Tripe or Feet | $2.99 lb',
      'Chicken Broth | $1.99 ea', 'Superior Ranch Ground Beef 85% | $7.69 ea', 'Navel Oranges | $0.69 lb'],
  });
  await call(ctx, 'kitchen_save_deals', { store: 'Albertsons', deals: ['Boneless Skinless Chicken Thighs | $1.99 lb'] });
  const d = await call(ctx, 'kitchen_deals');
  assert.deepEqual(d.potential_deals.map((x) => x.split(':')[0]), ['Boneless Skinless Chicken Thighs', 'Whole Clean Tilapia', 'Pork Loin Center Cut Chops', 'Beef Flap Meat'],
    'cheapest per lb first; no tripe, broth or oranges');
  assert.match(d.potential_deals[0], /\$1\.99\/lb at Albertsons, until \d{4}-\d{2}-\d{2}/);
  assert.deepEqual(d.meat_priced_each, ['Superior Ranch Ground Beef 85%: $7.69 ea at Superior']);
});

test('swap ideas sit on the plan and never change it', async () => {
  const ctx = testContext(); // 2026-12-01, a Tuesday
  await call(ctx, 'food_save_recipe', { name: 'Tortas', ingredients: ['bolillo rolls', 'carne asada'] });
  await call(ctx, 'kitchen_plan_meals', { add: [{ date: 'today', recipe: 'tortas' }] });
  const before = await call(ctx, 'kitchen_meal_plan');

  const r = await call(ctx, 'kitchen_suggest_swaps', {
    suggest: [
      { day: 'today', meal: 'dinner', text: 'Tortas: use leftover birria instead of carne asada', deal: 'flap meat is $12.99 lb at Superior' },
      { day: 'thursday', text: 'Chicken pozole rojo', deal: 'Superior: thighs $2.99 lb' },
    ],
  });
  assert.equal(r.saved, 2);
  assert.match(r.message, /plan itself is unchanged/);
  const plan = await call(ctx, 'kitchen_meal_plan');
  assert.deepEqual(plan.days, before.days, 'the plan is untouched');
  assert.equal(plan.swaps, undefined, 'raw records stay out of the answer');
  assert.equal(plan.swap_ideas.length, 2);
  assert.match(plan.swap_ideas[1], /^sw_\S+ Thu 2026-12-03: Chicken pozole rojo \(Superior: thighs \$2\.99 lb\)$/);
  assert.match(plan.note, /suggestions only/);

  // A new set replaces the open ones; resolving takes one off the plan.
  const again = await call(ctx, 'kitchen_suggest_swaps', { suggest: [{ day: 'friday', text: 'Pork carnitas', deal: 'picnic $2.99 lb' }] });
  assert.equal(again.replaced, 2);
  const id = again.swap_ideas[0].split(' ')[0];
  const done = await call(ctx, 'kitchen_suggest_swaps', { resolve: [{ id, status: 'dismissed' }] });
  assert.equal(done.resolved, 1);
  assert.equal(done.swap_ideas, undefined);
  await assert.rejects(call(ctx, 'kitchen_suggest_swaps', {}), /Pass suggest/);
  await assert.rejects(call(ctx, 'kitchen_suggest_swaps', { suggest: [{ day: 'today', text: 'x', meal: 'second breakfast' }] }), /meal must be/);
});
