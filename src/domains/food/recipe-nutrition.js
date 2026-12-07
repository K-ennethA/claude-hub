// Nutrition per serving of a recipe, from its ingredients (docs/DATA-MODEL.md, phase 8).
//
// Derived, and stored on the recipe when it is saved or its ingredients or servings change:
//   recipe.nutrition { v, per_serving? {calories, protein_g, ...}, servings_unknown?, matched, of,
//                      missing[]?, not_counted[]? }
// Each ingredient line is looked up like a meal item (food memory: the owner's facts, then what
// their logs say, then the bundled USDA table in nutrition.js), its amount converted to that
// food's unit and the values summed, then divided by the servings.
//
// A recipe's amounts are as bought: meat raw, rice and pasta dry. So a line is looked up as "raw
// X", "uncooked X" and "dry X" first, unless it says it is cooked ("2 cups shredded chicken").
// "kidney or pinto beans" is looked up as kidney beans, then pinto beans; "4 salmon fillets
// (6 oz each)" is 24 oz; "1 can (15 oz)" is 15 oz.
//
// Never a partial total passed off as the whole: per_serving is given only when every line that
// matters was counted. A line that is not found, or whose amount can't be converted, goes in
// `missing` and there is no per_serving. Lines that can't change the answer much are left out
// and listed in `not_counted`: seasoning (spices, herbs, dried chiles), low-calorie vegetables
// and garnishes, and lines with no amount ("Salsa", "oil for frying"). Water and salt count as
// nothing. Always an estimate.
// Used for recipe cards, food_get, the meal plan, and as the last resort when a cooked recipe is
// logged as a meal (memory.js fillMeal: after the owner's numbers and their history).
import { parseIngredient } from '../kitchen/lib.js';
import { fold } from '../../core/search.js';
import { foodKey, foodIdOf, loadMemory, knowledge, parseQuantity, amountIn, NUTRIENTS } from './memory.js';

export const NUTRITION_V = 2;
const KEPT = 8;

// Words that say which kind or cut of a food, or how it is prepared, not what it is
// ("boneless skinless chicken thighs" is chicken thigh, "thinly sliced ribeye" is ribeye).
const MODIFIERS = new Set([
  'boneless', 'skinless', 'bone', 'in', 'skin', 'on', 'kosher', 'sea', 'coarse', 'fine', 'flaky', 'extra', 'virgin', 'light', 'dark',
  'unsalted', 'salted', 'low', 'sodium', 'reduced', 'fat', 'lean', 'organic', 'frozen', 'canned', 'yellow', 'white', 'red', 'green',
  'baby', 'roma', 'san', 'marzano', 'hass', 'russet', 'yukon', 'gold', 'idaho', 'vine', 'ripened', 'english', 'persian', 'napa',
  'savoy', 'flat', 'leaf', 'italian', 'curly', 'flank', 'skirt', 'whole', 'block', 'shredded', 'crumbled', 'grated', 'cold', 'warm',
  'hot', 'boiling', 'room', 'temperature', 'store', 'bought', 'homemade', 'good', 'quality', 'favorite', 'thick', 'cut', 'center',
  'jumbo', 'peeled', 'deveined', 'tail', 'off', 'wild', 'caught', 'farmed', 'atlantic', 'fresh', 'dried', 'plain', 'unsweetened',
  'thin', 'thinly', 'sliced', 'diced', 'chopped', 'minced', 'cubed', 'trimmed', 'florets', 'floret', 'fillet', 'fillets', 'jasmine',
  'basmati', 'long', 'grain', 'toasted', 'pickled', 'ground', 'freshly', 'cracked', 'cooked',
]);
// Foods that add nothing, whatever the amount.
const NOTHING = new Set(['salt', 'black-pepper', 'white-pepper', 'pepper-salt', 'black-pepper-salt', 'water', 'ice', 'sparkling-water',
  'club-soda', 'cooking-spray', 'spray']);
const NO_AMOUNT = /\b(to taste|for garnish|for serving|to serve|as needed|optional)\b/i;
// Lines that can't change a serving's calories much, whatever the amount: seasoning, and
// low-calorie vegetables and garnishes. Left out of the total and listed.
const MINOR_WORDS = new Set([
  'cumin', 'paprika', 'oregano', 'turmeric', 'cayenne', 'cinnamon', 'nutmeg', 'allspice', 'thyme', 'rosemary', 'sage', 'basil',
  'cilantro', 'parsley', 'dill', 'mint', 'chive', 'chives', 'clove', 'cloves', 'bay', 'masala', 'seasoning', 'spice', 'spices',
  'flakes', 'extract', 'zest', 'chile', 'chiles', 'guajillo', 'ancho', 'arbol', 'chipotle', 'pasilla', 'cucumber', 'cucumbers',
  'cabbage', 'lettuce', 'scallion', 'scallions', 'celery', 'radish', 'radishes', 'jalapeno', 'jalapenos', 'pickle', 'pickles',
  'spinach', 'arugula', 'sprouts', 'lime', 'limes', 'lemon', 'lemons', 'wedges', 'ginger', 'garlic', 'shallot', 'shallots',
]);
const MINOR_PHRASES = [/\b(chili|garlic|onion|curry|baking) powder\b/, /\bbaking soda\b/, /\bgreen onions?\b/, /\bspring onions?\b/];
const COOKED = /\b(cooked|roasted|grilled|baked|fried|steamed|boiled|leftover|rotisserie|shredded chicken|shredded beef|shredded pork|pulled)\b/i;
const EACH = /\(\s*([\d.\/½¼¾⅓⅔]+(?:\s+[\d\/]+)?)\s*(oz|ounces?|g|grams?|lbs?|pounds?|kg)\s+each\s*\)/i;
const SIZE = /^\s*([\d.\/\s½¼¾⅓⅔]+?)\s*(?:[a-z]+\s*)?\(\s*([\d.\/]+)\s*(oz|ounces?|g|grams?|lbs?|pounds?|ml|kg)\s*\)/i;

const words = (s) => fold(s).replace(/\([^)]*\)/g, ' ').split(/[^a-z0-9%]+/).filter(Boolean);

/** "kidney or pinto beans" -> ["kidney beans", "pinto beans"]; "flank or skirt steak" -> ["flank steak", "skirt steak"]. */
function alternatives(name) {
  const parts = fold(name).replace(/\([^)]*\)/g, ' ').split(/\s+or\s+|\//).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return parts;
  const last = parts.at(-1).split(/\s+/);
  return parts.map((p) => (p.split(/\s+/).length === 1 && last.length > 1 ? `${p} ${last.at(-1)}` : p));
}

/**
 * The ways to look an ingredient up, best first: for each way of reading it (alternatives), as
 * bought ("raw X", "uncooked X", "dry X") unless it says it is cooked, then as written, then
 * without the words for its kind, cut or preparation. Each is { key, alt, core }.
 */
function readings(name, line, asBought) {
  const out = [];
  const cooked = !asBought || COOKED.test(line);
  alternatives(name).forEach((a, alt) => {
    const w = words(a);
    if (!w.length) return;
    const kept = w.filter((x) => !MODIFIERS.has(x));
    const names = [[w.join(' '), false], ...(kept.length && kept.length < w.length ? [[kept.join(' '), true]] : [])];
    if (!cooked) for (const [n, core] of names) for (const p of ['raw', 'uncooked', 'dry']) out.push({ key: foodKey(`${p} ${n}`), alt, core });
    for (const [n, core] of names) out.push({ key: foodKey(n), alt, core, written: !core });
  });
  const seen = new Set();
  return out.filter((r) => !seen.has(r.key) && seen.add(r.key));
}

/** The food keys an ingredient is looked up by, best first (see readings). */
export function ingredientFoodKeys(name, line = name, { asBought = true } = {}) {
  return readings(name, line, asBought).map((r) => r.key);
}

/** The amount of a line: "1 can (14 oz)" and "1 (14 oz) can" are 14 oz, "4 fillets (6 oz each)" 24 oz; otherwise as said. */
function quantityOf(q, name = '') {
  if (!q) return null;
  const each = EACH.exec(name);
  if (each) {
    const n = parseQuantity(q);
    const one = parseQuantity(`${each[1]} ${each[2]}`);
    if (n?.amount && !n.unit && one?.amount) return { amount: n.amount * one.amount, unit: one.unit };
  }
  const size = SIZE.exec(q);
  if (size) {
    const n = parseQuantity(size[1]);
    const one = parseQuantity(`${size[2]} ${size[3]}`);
    if (n?.amount && one?.amount) return { amount: n.amount * one.amount, unit: one.unit };
  }
  return parseQuantity(q);
}

/** True for a line that can't change a serving's calories much (see the top of this file). */
function minor(name, quantity, line) {
  if (!quantity || NO_AMOUNT.test(line)) return true;
  const f = fold(name).replace(/\([^)]*\)/g, ' ');
  return MINOR_PHRASES.some((re) => re.test(f)) || words(f).some((x) => MINOR_WORDS.has(x));
}

/** Water, salt, pepper: nothing to count, whatever the amount ("1 red pepper" is a vegetable). */
function addsNothing(name) {
  const w = words(name.replace(NO_AMOUNT, ' '));
  const full = foodKey(w.join(' '));
  return full === 'pepper' || NOTHING.has(full) || NOTHING.has(foodKey(w.filter((x) => !MODIFIERS.has(x)).join(' ')));
}

const round = (k, v) => (k === 'calories' || k === 'sodium_mg' ? Math.round(v) : Math.round(v * 10) / 10);
const said = (quantity, name) => (quantity ? `${quantity} ${name}` : name);

/**
 * One recipe's nutrition from loaded memory (see loadMemory), or null when it has no ingredients.
 * Pure: the same memory and recipe give the same answer.
 */
export function nutritionFrom(mem, recipe) {
  const lines = (recipe.ingredients || []).filter((l) => String(l).trim());
  if (!lines.length) return null;
  const total = {};
  const missing = [];
  const notCounted = [];
  let matched = 0;
  let counted = 0;
  for (const line of lines) {
    const { name, quantity, key } = parseIngredient(line);
    if (!key) continue;
    if (addsNothing(name)) continue; // water, salt: nothing to count
    const q = quantityOf(quantity, name);
    let done = false;
    if (q) {
      // A food known by the name as written is never swapped for a plainer one: "2 green onions"
      // that can't be converted stays unconverted, rather than becoming 2 onions.
      const knownAs = new Set();
      for (const { key: k, alt, core, written } of readings(name, line, true)) {
        if (core && knownAs.has(alt)) continue;
        const food = mem.foods.get(foodIdOf(k)) ?? mem.byKey.get(k) ?? null;
        const known = knowledge(food, food ? mem.stats.get(food.id) : null, k);
        if (!known) continue;
        if (written) knownAs.add(alt);
        const amount = amountIn(q, { unit: known.unit, perUnit: (known.unit === food?.unit && food?.grams_per_unit) || known.grams, name });
        if (amount === null) continue; // known, but not in a unit this amount converts to: try the next reading
        for (const n of NUTRIENTS) if (typeof known.per_unit[n] === 'number') total[n] = (total[n] || 0) + known.per_unit[n] * amount;
        done = true;
        break;
      }
    }
    if (done) {
      matched++;
      counted++;
    } else if (minor(name, quantity, line)) {
      notCounted.push(said(quantity, name));
    } else {
      counted++;
      missing.push(said(quantity, name));
    }
  }
  const servings = Number(recipe.servings) > 0 ? Number(recipe.servings) : null;
  const out = { v: NUTRITION_V, matched, of: counted };
  if (!missing.length && matched && total.calories !== undefined) {
    out.per_serving = Object.fromEntries(NUTRIENTS.filter((n) => total[n] !== undefined).map((n) => [n, round(n, total[n] / (servings || 1))]));
    if (!servings) out.servings_unknown = true;
  }
  if (missing.length) out.missing = missing.slice(0, KEPT);
  if (notCounted.length) out.not_counted = notCounted.slice(0, KEPT);
  return out;
}

/**
 * The { id, key } pairs memory needs for these recipes' ingredients: the names as written. The
 * as-bought readings ("raw X") are only looked up in the bundled table, so they cost no query.
 */
function wantedFor(recipes) {
  const out = new Map();
  for (const r of recipes) {
    for (const line of r.ingredients || []) {
      for (const k of ingredientFoodKeys(parseIngredient(line).name, line, { asBought: false })) out.set(k, { id: foodIdOf(k), key: k });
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

/**
 * "540 kcal, 38 g protein, 52 g carbs, 18 g fat per serving (estimated; not counted: cumin, salsa)",
 * "Not estimated: no numbers for 3 lb beef chuck roast", or undefined (no ingredients).
 */
export function perServingText(n) {
  const p = n?.per_serving;
  const list = (xs) => xs.join(', ');
  if (!p) return n?.missing?.length ? `Not estimated: no numbers for ${list(n.missing)}` : undefined;
  const parts = [`${p.calories} kcal`, ...MACROS.filter(([k]) => p[k] !== undefined).map(([k, label]) => `${Math.round(p[k])} g ${label}`)];
  return `${parts.join(', ')} ${n.servings_unknown ? 'for the whole recipe (servings not set)' : 'per serving'} (estimated${n.not_counted?.length ? `; not counted: ${list(n.not_counted)}` : ''})`;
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
