// Nutrition per serving of a recipe, from its ingredients (docs/DATA-MODEL.md, phase 8).
//
// Derived, and stored on the recipe when it is saved or its ingredients or servings change:
//   recipe.nutrition { v, per_serving? {calories, protein_g, ...}, servings_unknown?, matched, of, missing[]? }
// Each ingredient line is looked up like a meal item (food memory: the owner's facts, then what
// their logs say, then the bundled USDA table in nutrition.js), its amount converted to that
// food's unit and the values summed, then divided by the servings. Lines with no amount that are
// seasoning ("salt", "pepper to taste") count as nothing; anything without a match or an amount
// the hub can convert is listed in `missing`, never guessed. Always an estimate.
// Used for recipe cards, food_get, the meal plan, and as the last resort when a cooked recipe is
// logged as a meal (memory.js fillMeal: after the owner's numbers and their history).
import { parseIngredient } from '../kitchen/lib.js';
import { fold } from '../../core/search.js';
import { foodKey, foodIdOf, loadMemory, knowledge, parseQuantity, amountIn, NUTRIENTS } from './memory.js';

export const NUTRITION_V = 1;
const MISSING_KEPT = 12;

// Words that say which kind or cut of a food, not what it is ("boneless skinless chicken thighs" is chicken thigh).
const MODIFIERS = new Set([
  'boneless', 'skinless', 'bone', 'in', 'skin', 'on', 'kosher', 'sea', 'coarse', 'fine', 'flaky', 'extra', 'virgin', 'light', 'dark',
  'unsalted', 'salted', 'low', 'sodium', 'reduced', 'fat', 'lean', 'organic', 'frozen', 'canned', 'yellow', 'white', 'red', 'green',
  'baby', 'roma', 'san', 'marzano', 'hass', 'russet', 'yukon', 'gold', 'idaho', 'vine', 'ripened', 'english', 'persian', 'napa',
  'savoy', 'flat', 'leaf', 'italian', 'curly', 'flank', 'skirt', 'whole', 'block', 'shredded', 'crumbled', 'grated', 'cold', 'warm',
  'hot', 'boiling', 'room', 'temperature', 'store', 'bought', 'homemade', 'good', 'quality', 'favorite', 'thick', 'cut', 'center',
  'jumbo', 'peeled', 'deveined', 'tail', 'off', 'wild', 'caught', 'farmed', 'atlantic', 'fresh', 'dried', 'plain', 'unsweetened',
]);
// Foods with no amount that add next to nothing.
const NEGLIGIBLE = new Set(['salt', 'pepper', 'black-pepper', 'pepper-salt', 'black-pepper-salt', 'water', 'ice', 'cooking-spray', 'spray']);
const NO_AMOUNT = /\b(to taste|for garnish|for serving|to serve|as needed|optional)\b/i;

const words = (s) => fold(s).replace(/\([^)]*\)/g, ' ').split(/\bor\b|\//)[0].split(/[^a-z0-9%]+/).filter(Boolean);

/** Keys to look an ingredient up by, best first: as written, then without the words for its kind or cut. */
export function ingredientFoodKeys(name) {
  const w = words(name);
  if (!w.length) return [];
  const keys = [foodKey(w.join(' '))];
  const core = w.filter((x) => !MODIFIERS.has(x));
  if (core.length && core.length < w.length) keys.push(foodKey(core.join(' ')));
  return [...new Set(keys)];
}

/** "1 (14 oz) can" is 14 oz; "2 (15 oz) cans" 30 oz; otherwise the amount as said. */
function quantityOf(q) {
  if (!q) return null;
  const size = /^\s*([\d.\/\s½¼¾⅓⅔]+)\s*\(\s*([\d.\/]+)\s*(oz|ounces?|g|grams?|lbs?|pounds?|ml|kg)\s*\)/i.exec(q);
  if (size) {
    const n = parseQuantity(size[1]);
    const each = parseQuantity(`${size[2]} ${size[3]}`);
    if (n?.amount && each?.amount) return { amount: n.amount * each.amount, unit: each.unit };
  }
  return parseQuantity(q);
}

const round = (k, v) => (k === 'calories' || k === 'sodium_mg' ? Math.round(v) : Math.round(v * 10) / 10);

/**
 * One recipe's nutrition from loaded memory (see loadMemory), or null when it has no ingredients.
 * Pure: the same memory and recipe give the same answer.
 */
export function nutritionFrom(mem, recipe) {
  const lines = (recipe.ingredients || []).filter((l) => String(l).trim());
  if (!lines.length) return null;
  const total = {};
  const missing = [];
  let matched = 0;
  let counted = 0;
  for (const line of lines) {
    const { name, quantity, key } = parseIngredient(line);
    if (!key) continue;
    const keys = ingredientFoodKeys(name);
    if (!quantity && (NO_AMOUNT.test(line) || keys.some((k) => NEGLIGIBLE.has(k)))) continue; // seasoning: nothing to count
    counted++;
    let done = false;
    for (const k of keys) {
      const food = mem.foods.get(foodIdOf(k)) ?? mem.byKey.get(k) ?? null;
      const known = knowledge(food, food ? mem.stats.get(food.id) : null, k);
      if (!known) continue;
      const q = quantityOf(quantity);
      const amount = q ? amountIn(q, { unit: known.unit, perUnit: (known.unit === food?.unit && food?.grams_per_unit) || known.grams, name }) : null;
      if (amount === null) break; // known food, but an amount the hub can't convert: listed below
      for (const n of NUTRIENTS) if (typeof known.per_unit[n] === 'number') total[n] = (total[n] || 0) + known.per_unit[n] * amount;
      matched++;
      done = true;
      break;
    }
    if (!done) missing.push(quantity ? `${quantity} ${name}` : name);
  }
  const servings = Number(recipe.servings) > 0 ? Number(recipe.servings) : null;
  const out = { v: NUTRITION_V, matched, of: counted };
  if (matched && total.calories !== undefined) {
    out.per_serving = Object.fromEntries(NUTRIENTS.filter((n) => total[n] !== undefined).map((n) => [n, round(n, total[n] / (servings || 1))]));
    if (!servings) out.servings_unknown = true;
  }
  if (missing.length) out.missing = missing.slice(0, MISSING_KEPT);
  return out;
}

/** The { id, key } pairs memory needs for these recipes' ingredients. */
function wantedFor(recipes) {
  const out = new Map();
  for (const r of recipes) {
    for (const line of r.ingredients || []) {
      for (const k of ingredientFoodKeys(parseIngredient(line).name)) out.set(k, { id: foodIdOf(k), key: k });
    }
  }
  return [...out.values()];
}

/** Nutrition for several recipes, from one load of food memory (at most three queries): a Map id -> nutrition|null. */
export async function recipesNutrition(store, recipes) {
  const withIngredients = recipes.filter((r) => r.ingredients?.length);
  const mem = withIngredients.length ? await loadMemory(store, wantedFor(withIngredients)) : null;
  return new Map(recipes.map((r) => [r.id, mem && r.ingredients?.length ? nutritionFrom(mem, r) : null]));
}

/** The recipe with its nutrition worked out again (a copy; `nutrition` removed when there are no ingredients). */
export async function withNutrition(store, recipe) {
  const n = (await recipesNutrition(store, [recipe])).get(recipe.id);
  const { nutrition, ...rest } = recipe;
  return n ? { ...rest, nutrition: n } : rest;
}

const MACROS = [['protein_g', 'protein'], ['carbs_g', 'carbs'], ['fat_g', 'fat']];

/** "540 kcal, 38 g protein, 52 g carbs, 18 g fat per serving (estimated)", or undefined. */
export function perServingText(n) {
  const p = n?.per_serving;
  if (!p) return undefined;
  const parts = [`${p.calories} kcal`, ...MACROS.filter(([k]) => p[k] !== undefined).map(([k, label]) => `${Math.round(p[k])} g ${label}`)];
  return `${parts.join(', ')} ${n.servings_unknown ? 'for the whole recipe (servings not set)' : 'per serving'} (estimated${n.matched < n.of ? `, ${n.matched} of ${n.of} ingredients` : ''})`;
}

/**
 * Backfill: nutrition on every recipe, 50 per step in id order (one memory load each), written
 * only where it changed. Safe to run again.
 */
export const recipeNutritionBackfill = {
  name: 'food-recipe-nutrition',
  async step({ store }, cursor) {
    const PAGE = 50;
    const recs = await store.list('food', { type: 'recipe', where: cursor ? { id: { gt: cursor } } : {}, order: { by: 'id', desc: false }, limit: PAGE });
    if (!recs.length) return { done: true };
    const computed = await recipesNutrition(store, recs);
    const changed = [];
    for (const { device, created_at, updated_at, ...r } of recs) {
      const n = computed.get(r.id);
      if (JSON.stringify(n ?? null) === JSON.stringify(r.nutrition ?? null)) continue;
      const { nutrition, ...rest } = r;
      changed.push(n ? { ...rest, nutrition: n } : rest);
    }
    if (changed.length) await store.putMany('food', changed);
    return recs.length < PAGE ? { done: true } : { cursor: recs.at(-1).id };
  },
};
