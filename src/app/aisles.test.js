import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aisleOf, byAisle } from './aisles.js';

test('grocery items land in a sensible store section', () => {
  const cases = {
    avocado: 'Produce', 'green onions': 'Produce', 'bell pepper': 'Produce', 'black pepper': 'Spices & sauces',
    'sourdough bread': 'Bakery & bread', 'corn tortillas': 'Bakery & bread',
    'chicken thighs': 'Meat & seafood', 'salmon fillets': 'Meat & seafood', 'ground beef': 'Meat & seafood',
    butter: 'Dairy & eggs', 'peanut butter': 'Pantry', eggs: 'Dairy & eggs', 'shredded cheddar cheese': 'Dairy & eggs',
    'frozen berries': 'Frozen', 'frozen peas': 'Frozen', 'chicken broth': 'Pantry', 'cooked rice': 'Pantry',
    'garlic powder': 'Spices & sauces', garlic: 'Produce', 'olive oil': 'Spices & sauces',
    'sparkling water': 'Drinks', 'paper towels': 'Household', 'dish soap': 'Household', 'mystery item': 'Other',
  };
  for (const [name, aisle] of Object.entries(cases)) assert.equal(aisleOf(name), aisle, name);
  assert.equal(aisleOf('diced tomatoes', '1 can'), 'Pantry');
  assert.equal(aisleOf('price tag'), 'Other', 'whole words only: "rice" is not in "price"');
});

test('groups come out in store order and keep item order', () => {
  const groups = byAisle([{ name: 'milk' }, { name: 'zzz' }, { name: 'apples' }, { name: 'bananas' }]);
  assert.deepEqual(groups.map((g) => g.aisle), ['Produce', 'Dairy & eggs', 'Other']);
  assert.deepEqual(groups[0].items.map((i) => i.name), ['apples', 'bananas']);
});
