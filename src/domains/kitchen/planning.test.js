// Phase 8 (planning): recipe scaling, reusable menus, nutrition per serving and the household's
// diet, allergies and dislikes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import { runBackfills } from '../../core/backfill.js';
import kitchen from './index.js';
import food from '../food/index.js';
import fitness from '../fitness/index.js';
import { scaleLine, scaleQuantity, planFactor, fmtAmount } from './scale.js';
import { conflicts, changePrefs } from '../food/preferences.js';
import { recipeNutritionBackfill } from '../food/recipe-nutrition.js';

const tools = new Map([...kitchen.tools, ...food.tools, ...fitness.tools].map((t) => [t.name, t]));
const call = (ctx, n, args = {}) => runTool(tools.get(n), args, ctx);

// testContext clock: 2026-12-01 (a Tuesday) in Los Angeles.

const TIKKA = ['1 lb chicken thighs', '1 cup plain yogurt', '2 tbsp olive oil', '1 onion', '1 (14 oz) can crushed tomatoes', 'salt to taste'];

test('scaling: amounts multiply, sizes in brackets and text without an amount stay', () => {
  assert.equal(scaleLine('1 lb chicken thighs', 2), '2 lb chicken thighs');
  assert.equal(scaleLine('1 1/2 cups rice', 2), '3 cups rice');
  assert.equal(scaleLine('½ tsp cumin', 0.5), '1/4 tsp cumin');
  assert.equal(scaleLine('1 (14 oz) can crushed tomatoes', 2), '2 (14 oz) cans crushed tomatoes');
  assert.equal(scaleLine('2-3 cloves garlic', 2), '4-6 cloves garlic');
  assert.match(scaleLine('an onion', 3), /^3 onions?$/);
  assert.equal(scaleLine('salt to taste', 2), 'salt to taste', 'no amount, nothing guessed');
  assert.equal(scaleQuantity('a pinch', 2), '2 pinches');
  assert.equal(planFactor(8, 4), 2);
  assert.equal(planFactor(undefined, 4), 1);
  assert.equal(planFactor(4, undefined), 1);
  assert.equal(fmtAmount(0.333), '1/3');
});

test('a meal planned for more servings scales the plan and the grocery list', async () => {
  const ctx = testContext();
  await call(ctx, 'food_save_recipe', { name: 'Chicken tikka', servings: 4, ingredients: TIKKA });
  await call(ctx, 'kitchen_plan_meals', { add: [{ date: '2026-12-03', meal: 'dinner', recipe: 'chicken tikka', servings: 8 }] });
  const plan = await call(ctx, 'kitchen_meal_plan', {});
  const meal = plan.days.find((d) => d.date === '2026-12-03').meals[0];
  assert.equal(meal.scale, 2);
  const r = Object.values(plan.recipes)[0];
  assert.match(r.scaled, /×2/);
  assert.ok(r.ingredients.includes('2 lb chicken thighs'));
  assert.ok(r.ingredients.includes('salt to taste'));
  assert.ok(r.kcal_per_serving > 0, 'nutrition per serving is on the plan for the owner');

  const g = await call(ctx, 'kitchen_groceries', { from_plan: true });
  assert.equal(g.from_plan.scaled.length, 1);
  const list = await call(ctx, 'kitchen_groceries', {});
  const chicken = JSON.stringify(list).match(/chicken thigh[^"]*"[^}]*/i)?.[0] || '';
  assert.match(JSON.stringify(list), /2 lb/, `chicken doubled: ${chicken}`);
});

test('menus: save a week, apply it to another, apply again adds nothing, clashes are reported', async () => {
  const ctx = testContext();
  await call(ctx, 'food_save_recipe', { name: 'Chicken tikka', servings: 4, ingredients: TIKKA });
  await call(ctx, 'food_save_recipe', { name: 'Black bean tacos', servings: 4, ingredients: ['1 can black beans', '8 tortillas'] });
  await call(ctx, 'kitchen_plan_meals', {
    add: [
      { date: '2026-12-01', meal: 'dinner', recipe: 'chicken tikka', servings: 6 },
      { date: '2026-12-03', meal: 'dinner', recipe: 'black bean tacos' },
      { date: '2026-12-05', meal: 'lunch', recipe: 'leftovers' },
    ],
  });
  const saved = await call(ctx, 'kitchen_plan_meals', { menu: { save: 'Our usual week', since: '2026-12-01', until: '2026-12-07' } });
  assert.match(saved.saved, /Our usual week: 3 meals over 7 days from Tue/);
  let plan = await call(ctx, 'kitchen_meal_plan', { menu: 'usual week' });
  assert.equal(plan.menu, 'Our usual week');
  assert.deepEqual(plan.meals, ['Tue dinner: Chicken tikka (6 servings)', 'Thu dinner: Black bean tacos', 'Sat lunch: leftovers']);

  // Nothing changes on the plan until it is applied.
  const before = await call(ctx, 'kitchen_meal_plan', { since: '2026-12-08', until: '2026-12-14' });
  assert.equal(before.days.flatMap((d) => d.meals).length, 0);

  const applied = await call(ctx, 'kitchen_plan_meals', { menu: { apply: 'our usual week', start: '2026-12-08' } });
  assert.equal(applied.added.length, 3);
  assert.deepEqual(applied.clashes ?? [], []);
  assert.match(applied.added[0], /Tue 2026-12-08 dinner: Chicken tikka \(6 servings\)/);
  plan = await call(ctx, 'kitchen_meal_plan', { since: '2026-12-08', until: '2026-12-14' });
  const tikka = plan.days.find((d) => d.date === '2026-12-08').meals[0];
  assert.equal(tikka.servings, 6);
  assert.equal(tikka.scale, 1.5);

  const again = await call(ctx, 'kitchen_plan_meals', { menu: { apply: 'Our usual week', start: '2026-12-08' } });
  assert.equal(again.added, undefined);
  assert.equal(again.already_planned, 3);
  assert.match(again.message, /^0 meals added; 3 already on the plan/);

  // A different dinner already planned is kept and reported.
  await call(ctx, 'kitchen_plan_meals', { add: [{ date: '2026-12-15', meal: 'dinner', recipe: 'pizza night' }] });
  const clash = await call(ctx, 'kitchen_plan_meals', { menu: { apply: 'Our usual week', start: '2026-12-15' } });
  assert.equal(clash.added.length, 2);
  assert.equal(clash.clashes.length, 1);
  assert.match(clash.clashes[0], /pizza night .* is planned; the menu has Chicken tikka/);
  assert.match(clash.message, /2 meals added; 1 skipped/);

  // Saving the same name replaces it; deleting leaves the plan alone.
  const replaced = await call(ctx, 'kitchen_plan_meals', { menu: { save: 'our usual week', since: '2026-12-15', until: '2026-12-21' } });
  assert.equal(replaced.replaced, true);
  const del = await call(ctx, 'kitchen_plan_meals', { menu: { delete: 'Our usual week' } });
  assert.match(del.message, /plan is unchanged/);
  plan = await call(ctx, 'kitchen_meal_plan', { since: '2026-12-15', until: '2026-12-21' });
  assert.equal(plan.days.flatMap((d) => d.meals).length, 3);
  await assert.rejects(call(ctx, 'kitchen_plan_meals', { menu: { apply: 'Our usual week' } }), /No menu named/);
  await assert.rejects(call(ctx, 'kitchen_plan_meals', { menu: { save: 'Empty', since: '2027-03-01', until: '2027-03-07' } }), /Nothing is planned/);
});

test('preferences: allergens are matched by group, not by letters', () => {
  const p = { diet: ['vegetarian'], allergies: ['peanuts', 'shellfish'], dislikes: ['cilantro'] };
  const c = conflicts(p, ['Shrimp pad thai', 'peanut', 'shrimp', 'rice noodle', 'cilantro']);
  assert.ok(c.allergy.includes('peanuts') && c.allergy.includes('shellfish'));
  assert.ok(c.diet);
  assert.ok(c.dislike);
  assert.equal(conflicts({ allergies: ['dairy'] }, ['coconut milk', 'rice']), null);
  assert.equal(conflicts({ allergies: ['tree nuts'] }, ['nutmeg', 'butternut squash']), null);
  assert.deepEqual(changePrefs({ allergies: ['peanuts'] }, { allergies: ['sesame'], mode: 'add' }).allergies, ['peanuts', 'sesame']);
});

test('preferences: set on food_update, honoured by recommend, the plan and recipes', async () => {
  const ctx = testContext();
  const noodles = await call(ctx, 'food_save_recipe', { name: 'Peanut noodles', ingredients: ['8 oz noodles', '1/4 cup peanut butter', '2 tbsp soy sauce'] });
  await call(ctx, 'food_save_recipe', { name: 'Herb salad', ingredients: ['1 bunch cilantro', '1 cucumber'] });
  await call(ctx, 'food_save_recipe', { name: 'Chicken tikka', servings: 4, ingredients: TIKKA });

  const set = await call(ctx, 'food_update', { preferences: { allergies: ['peanuts'], dislikes: ['cilantro'] } });
  assert.deepEqual(set.preferences.allergies, ['peanuts']);
  await assert.rejects(call(ctx, 'food_update', { preferences: { allergies: ['egg'] }, id: 'x' }), /preferences/);

  const rec = await call(ctx, 'food_recommend', { mode: 'cook' });
  const json = JSON.stringify(rec);
  assert.match(rec.preferences, /Allergies: peanuts/);
  assert.ok(!json.includes('Peanut noodles'), 'the allergen recipe is left out');
  assert.match(json, /Herb salad/, 'a dislike is only leaned away from');
  assert.ok(rec.guidance.includes("Never pick against the preferences' allergies or diet (1 recipe left out). Lean away from dislikes."));

  const plan = await call(ctx, 'kitchen_plan_meals', { add: [{ date: '2026-12-02', meal: 'dinner', recipe: 'peanut noodles' }] });
  assert.match(plan.preferences_flags.join(' '), /Peanut noodles: allergy: peanuts/);
  const week = await call(ctx, 'kitchen_meal_plan', {});
  assert.match(Object.values(week.recipes)[0].flag, /allergy: peanuts/);

  const got = await call(ctx, 'food_get', { id: noodles.recipe?.id || noodles.id });
  assert.match(got.preferences_flag, /allergy: peanuts/);

  const saved = await call(ctx, 'food_save_recipe', { name: 'Satay', ingredients: ['1 lb chicken', '1/2 cup peanuts'] });
  assert.match(saved.preferences_flag, /allergy: peanuts/);

  const cleared = await call(ctx, 'food_update', { preferences: { allergies: [], dislikes: [], mode: 'replace' } });
  assert.deepEqual(cleared.preferences.allergies ?? [], []);
  const again = await call(ctx, 'food_recommend', { mode: 'cook' });
  assert.match(JSON.stringify(again), /Peanut noodles/);
});

test('guests cannot change the preferences', async () => {
  const ctx = testContext();
  const guest = { ...ctx, grant: { id: 'sh_1', scope: 'kitchen', can_edit: true, name: 'Mom' } };
  await assert.rejects(call(guest, 'food_update', { preferences: { allergies: ['egg'] } }));
});

test('nutrition per serving comes from the ingredients, and the backfill fills old recipes once', async () => {
  const ctx = testContext();
  const saved = await call(ctx, 'food_save_recipe', { name: 'Chicken tikka', servings: 4, ingredients: TIKKA });
  const id = saved.recipe?.id || saved.id;
  let r = await ctx.store.get('food', id);
  assert.ok(r.nutrition.per_serving.calories > 100);
  assert.ok(r.nutrition.matched >= 4 && r.nutrition.matched <= r.nutrition.of);
  const got = await call(ctx, 'food_get', { id });
  assert.match(got.recipe.per_serving, /kcal.*per serving \(estimated/);

  // Twice the servings, half per serving.
  const kcal = r.nutrition.per_serving.calories;
  await call(ctx, 'food_update', { id, servings: 8 });
  r = await ctx.store.get('food', id);
  assert.ok(Math.abs(r.nutrition.per_serving.calories - kcal / 2) <= 1);

  // A recipe saved before phase 8 gets it from the backfill, and a second run changes nothing.
  const { nutrition, ...old } = r;
  ctx.store.log = false;
  await ctx.store.put('food', old);
  ctx.store.log = true;
  for (let i = 0; i < 10; i++) {
    const res = await runBackfills(ctx.store.db, { backfills: [recipeNutritionBackfill], maxSteps: 5 });
    assert.deepEqual(res.errors, []);
    if (!res.pending) break;
  }
  const filled = await ctx.store.get('food', id);
  assert.deepEqual(filled.nutrition, nutrition);
  const step = await recipeNutritionBackfill.step({ store: ctx.store }, undefined);
  assert.ok(step.done || step.cursor);
  assert.deepEqual((await ctx.store.get('food', id)).nutrition, nutrition);
});

test('logging a cooked recipe uses its nutrition per serving when nothing better is known', async () => {
  const ctx = testContext();
  const saved = await call(ctx, 'food_save_recipe', { name: 'Chicken tikka', servings: 4, ingredients: TIKKA });
  const id = saved.recipe?.id || saved.id;
  const per = (await ctx.store.get('food', id)).nutrition.per_serving.calories;
  const logged = await call(ctx, 'fitness_log_meal', { recipe: 'chicken tikka' });
  assert.equal(logged.entry.totals.calories, per);
  assert.equal(logged.entry.estimated, true);
  assert.match(logged.message, /From the recipe's ingredients \(estimated\): Chicken tikka \(1 serving\)/);
  assert.equal(logged.cooked.recipe_id, id);
});
