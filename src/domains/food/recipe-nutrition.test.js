// Recipe nutrition from ingredients, against the bundled USDA table only (no food memory).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nutritionFrom, perServingText } from './recipe-nutrition.js';

const mem = { foods: new Map(), byKey: new Map(), stats: new Map() };
const kcal = (ingredients, servings = 1) => nutritionFrom(mem, { ingredients, servings });
const near = (a, b, tol = 0.02) => assert.ok(Math.abs(a - b) <= Math.abs(b) * tol, `${a} is not about ${b}`);

test('a partial total is never given: anything that matters and is unknown means no per_serving', () => {
  const n = kcal(['1 lb mystery meat', '1 cup white rice'], 4);
  assert.equal(n.per_serving, undefined);
  assert.deepEqual(n.missing, ['1 lb mystery meat']);
  assert.equal(n.matched, 1);
  assert.equal(n.of, 2);
  assert.match(perServingText(n), /^Not estimated: no numbers for 1 lb mystery meat$/);
});

test('seasoning, low-calorie vegetables and lines with no amount are left out and listed; water and salt count as nothing', () => {
  const n = kcal(['1 lb chicken breast', '1 tsp cumin', '2 tbsp chili powder', '4 dried guajillo chiles', '2 green onions', 'salsa', '2 1/4 cups water', 'salt and pepper', '1/2 tsp black pepper', 'salt to taste', 'kosher salt'], 4);
  assert.ok(n.per_serving.calories > 100);
  assert.deepEqual(n.not_counted, ['1 tsp cumin', '2 tbsp chili powder', '4 dried guajillo chiles', '2 green onions', 'salsa']);
  assert.equal(n.missing, undefined);
  assert.equal(n.of, 1);
  assert.match(perServingText(n), /per serving \(estimated; not counted: 1 tsp cumin, /);
});

test('amounts are as bought: raw meat, dry rice and pasta, unless the line says cooked', () => {
  near(kcal(['1 cup jasmine rice']).per_serving.calories, 365 * 1.85);
  near(kcal(['1 cup cooked rice']).per_serving.calories, 130 * 1.58);
  near(kcal(['1 lb spaghetti']).per_serving.calories, 371 * 4.536);
  near(kcal(['1 lb chicken breast']).per_serving.calories, 120 * 4.536);
  near(kcal(['1 lb broccoli florets (or green beans)']).per_serving.calories, 34 * 4.536);
});

test('sizes: "1 can (15 oz)", "1 (14 oz) can" and "4 fillets (6 oz each)" are weights', () => {
  near(kcal(['1 can (15 oz) tomato sauce']).per_serving.calories, 50 * 15 * 0.2835);
  near(kcal(['1 (15 oz) can tomato sauce']).per_serving.calories, 50 * 15 * 0.2835);
  near(kcal(['4 salmon fillets (6 oz each)']).per_serving.calories, 208 * 24 * 0.2835);
});

test('"X or Y" tries each, and a lone first word borrows the noun', () => {
  near(kcal(['2 cans (15 oz) kidney or pinto beans']).per_serving.calories, 127 * 30 * 0.2835);
  near(kcal(['1 cup cooked mystery grain or white rice']).per_serving.calories, 130 * 1.58);
});

test('a food known by its name is never swapped for a plainer one ("2 green onions" are not 2 onions)', () => {
  const n = kcal(['1 lb chicken breast', '2 green onions']);
  near(n.per_serving.calories, 120 * 4.536);
  assert.deepEqual(n.not_counted, ['2 green onions']);
});

test('"1 red pepper" is a vegetable, not seasoning', () => {
  const n = kcal(['1 red pepper']);
  near(n.per_serving.calories, 31 * 1.19);
});
