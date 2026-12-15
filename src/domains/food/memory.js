// Food memory (docs/DATA-MODEL.md, sections 1 and 2): what the hub knows about each food the
// owner eats, so logging a meal fills in nutrition instead of guessing.
//
// A food is a record of type `food` in the `food` domain:
//   food { name, key, keys[] (the keys that find it by name: its own; none for a restaurant dish),
//          kind: generic|home|restaurant, unit (its base unit: g, cup, piece, slice...), grams_per_unit?,
//          per_unit? {calories, protein_g, ...} + nutrition_source 'owner' (facts only),
//          place_id? + dish_id? (a restaurant dish), recipe_id? (cooked from a recipe) }
// Its id comes from what it is, so two writers agree: `fd_<key>` for a food anywhere, and
// `fd_<dish id>` for a dish at one restaurant (a burrito there is not a burrito at home).
// The record holds facts: identity, the weight of a unit, numbers the owner gave or corrected.
// What meals say about the food (portions, the usual amount, nutrition per unit from the latest
// log) is derived into the `food_stats` table (Store.foodStats), rebuilt from meals.
// Each meal item stores its food (`food`) and its amount (`amount` in `unit`, the unit its
// nutrition was scaled in); the meal lists its foods (`foods`, sorted), so a food's meals are one
// SQL filter and the same foods give the same list ("my usual lunch").
//
// Where nutrition comes from, best first: numbers given for the item (estimated or not; only
// those without `estimated` are saved as facts); the food's saved facts; its history
// (food_stats); the bundled USDA table (nutrition.js). Details, and the order at a restaurant, in fillMeal(). Nothing copies last time's calories: nutrition is kept per unit and scaled to the
// amount said, or to the usual amount when none was said (reported as assumed).
import { ToolError } from '../../core/tools.js';
import { fold } from '../../core/search.js';
import { usdaFood } from './nutrition.js';

export const FOOD = 'food';
export const NUTRIENTS = ['calories', 'protein_g', 'carbs_g', 'fat_g', 'fiber_g', 'sugar_g', 'sat_fat_g', 'sodium_mg'];
const MAIN_MACROS = ['protein_g', 'carbs_g', 'fat_g'];
const PORTIONS_KEPT = 20;

// ---------- names ----------

// Words that don't change what a food is: articles, "leftover", sizes (a size is a portion).
const DROP = new Set(['the', 'a', 'an', 'and', 'n', 'of', 'with', 'some', 'my', 'our', 'leftover', 'leftovers', 'homemade', 'home', 'made', 'fresh', 'large', 'small', 'medium', 'big', 'regular', 'plain', 'side', 'serving']);

/** One word in a comparable form: plurals folded the same way whatever the spelling. */
function word(t) {
  if (t.length > 4 && t.endsWith('ies')) return `${t.slice(0, -3)}y`;
  if (t.length > 3 && t.endsWith('ie')) return `${t.slice(0, -2)}y`;
  if (t.length > 4 && t.endsWith('oes')) return t.slice(0, -2);
  if (/(ches|shes|xes|sses)$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !/(ss|us|is)$/.test(t)) return t.slice(0, -1);
  return t;
}

/** The words of a food name, folded, without filler words. */
export function foodWords(name) {
  const raw = fold(name).replace(/['’`]/g, '').split(/[^a-z0-9%]+/).filter(Boolean);
  const kept = raw.filter((t) => !DROP.has(t));
  return (kept.length ? kept : raw).map(word);
}

/** A food's identity key: its words, sorted ("Grilled Chicken Breasts" = "chicken breast, grilled"). */
export function foodKey(name) {
  const words = [...new Set(foodWords(name))].sort();
  if (words.length) return words.join('-').slice(0, 80);
  return fold(name).trim().replace(/\s+/g, '-').slice(0, 80) || 'food';
}

export const foodIdOf = (key) => `fd_${key}`;
export const dishFoodId = (dishId) => `fd_${dishId}`;

// ---------- amounts and units ----------

const MASS = { g: 1, kg: 1000, oz: 28.35, lb: 453.6 };
const VOLUME = { ml: 1, l: 1000, cup: 240, tbsp: 15, tsp: 5, 'fl oz': 29.57, pint: 473, quart: 946 };
const UNIT_WORDS = {
  g: 'g', gram: 'g', grams: 'g', gr: 'g', gm: 'g', kg: 'kg', kilo: 'kg', kilos: 'kg', kilogram: 'kg', kilograms: 'kg',
  oz: 'oz', ozs: 'oz', ounce: 'oz', ounces: 'oz', lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb',
  ml: 'ml', mls: 'ml', milliliter: 'ml', milliliters: 'ml', millilitre: 'ml', millilitres: 'ml', l: 'l', liter: 'l', liters: 'l', litre: 'l', litres: 'l',
  cup: 'cup', cups: 'cup', c: 'cup', tbsp: 'tbsp', tbsps: 'tbsp', tbs: 'tbsp', tbl: 'tbsp', tablespoon: 'tbsp', tablespoons: 'tbsp',
  tsp: 'tsp', tsps: 'tsp', teaspoon: 'tsp', teaspoons: 'tsp', pint: 'pint', pints: 'pint', quart: 'quart', quarts: 'quart',
  piece: 'piece', pieces: 'piece', pc: 'piece', pcs: 'piece', each: 'piece', ea: 'piece', item: 'piece', items: 'piece', whole: 'piece', unit: 'piece', units: 'piece',
  serving: 'piece', servings: 'piece', portion: 'piece', portions: 'piece', helping: 'piece', helpings: 'piece',
};
const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, couple: 2, few: 3, several: 3, dozen: 12, quarter: 0.25, half: 0.5 };
const MULTIPLIERS = { double: 2, triple: 3, half: 0.5 };
const FILLER = new Set(['about', 'around', 'approx', 'approximately', 'roughly', 'maybe', 'like', 'nearly', 'almost', 'just', 'over', 'under']);
const SIZE = new Set(['large', 'small', 'medium', 'big', 'regular', 'heaping', 'heaped', 'level', 'full', 'extra', 'jumbo', 'mini', 'thick', 'thin', 'generous', 'scant', 'good', 'of', 'a', 'an', 'cooked', 'raw', 'dry']);

export const dimOf = (u) => (u in MASS ? 'mass' : u in VOLUME ? 'volume' : 'count');
const isCount = (u) => dimOf(u) === 'count';

/** A unit word as stored: known units by their short name, other words singular ("slices" -> "slice"). */
export function unitName(w) {
  const s = String(w ?? '').trim().toLowerCase();
  if (!s) return null;
  return UNIT_WORDS[s] ?? word(s);
}

const FRACTIONS = { '½': ' 1/2', '¼': ' 1/4', '¾': ' 3/4', '⅓': ' 1/3', '⅔': ' 2/3', '⅛': ' 1/8' };

/**
 * An amount as said: "1.5 cups", "2 eggs", "1/2 cup", "8 oz", "200g", "a double", "half", "3".
 * Returns { amount, unit } (unit null for a bare number), { amount, rel: true } for a multiple of
 * the usual portion ("a double", "half"), or null when there is no amount in it.
 */
export function parseQuantity(text) {
  let s = String(text ?? '').replace(/[½¼¾⅓⅔⅛]/g, (c) => FRACTIONS[c]).replace(/⁄/g, '/');
  s = fold(s).replace(/[(),~]/g, ' ').replace(/(\d)([a-z])/g, '$1 $2').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const toks = s.split(' ');
  let i = 0;
  while (FILLER.has(toks[i])) i++;
  let amount = null;
  let multiplier = null;
  const num = (t) => (/^\d+(\.\d+)?$/.test(t ?? '') ? Number(t) : /^\d+\/\d+$/.test(t ?? '') ? Number(t.split('/')[0]) / Number(t.split('/')[1]) : null);
  if (num(toks[i]) !== null) {
    amount = num(toks[i++]);
    if (/^\d+\/\d+$/.test(toks[i] ?? '')) amount += num(toks[i++]);
    else if (toks[i] === 'and' && num(toks[i + 1]) !== null) {
      amount += num(toks[i + 1]);
      i += 2;
    }
  } else if (/^\d+(\.\d+)?-\d+(\.\d+)?$/.test(toks[i] ?? '')) {
    const [a, b] = toks[i++].split('-').map(Number);
    amount = (a + b) / 2;
  } else {
    if ((toks[i] === 'a' || toks[i] === 'an') && (toks[i + 1] in MULTIPLIERS || toks[i + 1] in NUMBER_WORDS)) i++;
    const t = toks[i];
    if (t in MULTIPLIERS) {
      multiplier = MULTIPLIERS[t];
      i++;
    } else if (t in NUMBER_WORDS) {
      amount = NUMBER_WORDS[t];
      i++;
    } else if (t in UNIT_WORDS) amount = 1; // "cup of rice"
  }
  if (toks[i] === 'and' && toks[i + 1] === 'a' && toks[i + 2] === 'half') {
    amount = (amount ?? 0) + 0.5;
    i += 3;
  }
  while (SIZE.has(toks[i]) || FILLER.has(toks[i])) i++;
  let unit = null;
  if ((toks[i] === 'fl' || toks[i] === 'fluid') && /^(oz|ounces?)$/.test(toks[i + 1] ?? '')) unit = 'fl oz';
  else if (toks[i]) unit = unitName(toks[i]);
  if (multiplier !== null) {
    if (!unit) return { amount: multiplier, rel: true };
    amount = multiplier;
  }
  if (amount === null || !(amount > 0)) return null;
  return { amount, unit };
}

/** The unit a new food is kept in, for an amount said: mass in grams, a name's own noun is a piece. */
export function baseUnitFor(q, name) {
  if (!q?.unit) return 'piece';
  if (dimOf(q.unit) === 'mass') return 'g';
  if (isCount(q.unit) && foodWords(name).includes(q.unit)) return 'piece';
  return q.unit;
}

/**
 * An amount in a food's unit, or null when it can't be converted. `unit` is the food's unit,
 * `perUnit` the grams one unit weighs (when known), `name` the food's name (so "2 eggs" is 2
 * pieces of scrambled eggs), `typical` the usual amount (for "a double", or a bare "1" of
 * something kept by weight), `grams` what the owner or Claude said this portion weighs.
 */
export function amountIn(q, { unit, perUnit, name, typical, grams } = {}) {
  if (!unit) return null;
  if (q?.rel) return typical ? q.amount * typical : null;
  if (!q) return null;
  let said = q.unit;
  if (said && isCount(said) && name && foodWords(name).includes(said)) said = 'piece';
  const base = unit;
  if (!said) return isCount(base) ? q.amount : typical ? q.amount * typical : null;
  if (said === base) return q.amount;
  const d = dimOf(said);
  if (d !== 'count' && d === dimOf(base)) return (q.amount * (MASS[said] ?? VOLUME[said])) / (MASS[base] ?? VOLUME[base]);
  const g = d === 'mass' ? q.amount * MASS[said] : grams;
  if (g && perUnit) return g / perUnit;
  if (g && dimOf(base) === 'mass') return g / MASS[base];
  return null;
}

const r1 = (n) => Math.round(n * 10) / 10;
const r4 = (n) => Math.round(n * 1e4) / 1e4;

/** "1.5 cups", "2", "226 g": an amount in a unit, as a meal item's quantity. */
export function fmtAmount(amount, unit) {
  const n = Math.round(amount * 100) / 100 || r4(amount);
  if (unit === 'piece') return String(n);
  if (n === 1 || dimOf(unit) !== 'count' && unit !== 'cup' && unit !== 'pint' && unit !== 'quart') return `${n} ${unit}`;
  return `${n} ${/(s|x|ch|sh)$/.test(unit) ? `${unit}es` : `${unit}s`}`;
}

/** Nutrition for an amount from per-unit values: kcal whole, the rest to 0.1. */
export function scale(perUnit, amount) {
  const out = {};
  for (const k of NUTRIENTS) {
    if (perUnit?.[k] === undefined || perUnit[k] === null) continue;
    out[k] = k === 'calories' || k === 'sodium_mg' ? Math.round(perUnit[k] * amount) : r1(perUnit[k] * amount);
  }
  return out;
}

/** Per-unit values from an item's nutrition and its amount. */
export function perUnitOf(item, amount) {
  if (!(amount > 0) || item.calories === undefined) return null;
  const out = {};
  for (const k of NUTRIENTS) if (typeof item[k] === 'number') out[k] = r4(item[k] / amount);
  return out;
}

// ---------- food_stats: derived from meals ----------

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * One meal's portion of a food applied to its stats: `p` is { amount (in `unit`) or null,
 * per_unit or null, date, meal_id }. Pure; the same rule builds stats when logging and when
 * rebuilding, so replaying meals in any order gives the same per_unit (the newest meal's) and
 * range. A meal already in the kept portions is replaced, not counted twice; `counted` says the
 * meal was counted before (an edited meal older than the kept portions).
 */
export function applyPortion(stats, foodId, unit, p, { counted = false } = {}) {
  const s = stats ? { ...stats, portions: [...(stats.portions || [])] } : { food_id: foodId, unit, per_unit: {}, portions: [], times: 0 };
  if (s.unit !== unit) Object.assign(s, { unit, portions: [], per_unit: {}, typical: undefined, min: undefined, max: undefined });
  const seen = s.portions.findIndex((x) => x.meal_id === p.meal_id);
  if (seen >= 0) s.portions.splice(seen, 1);
  else if (!counted) s.times = (s.times || 0) + 1;
  if (p.amount > 0) {
    s.portions.push({ amount: r4(p.amount), date: p.date, meal_id: p.meal_id });
    s.portions.sort((a, b) => a.date.localeCompare(b.date));
    s.portions = s.portions.slice(-PORTIONS_KEPT);
  }
  if (p.per_unit && (!s.last_eaten || p.date >= s.last_eaten)) s.per_unit = p.per_unit;
  if (!s.last_eaten || p.date > s.last_eaten) s.last_eaten = p.date;
  return withRange(s);
}

function withRange(s) {
  const amounts = s.portions.map((x) => x.amount);
  s.typical = amounts.length ? r4(median(amounts)) : undefined;
  s.min = amounts.length ? Math.min(...amounts) : undefined;
  s.max = amounts.length ? Math.max(...amounts) : undefined;
  return s;
}

/** A meal taken out of a food's stats (the meal was deleted or no longer has the food). */
export function removePortion(stats, foodId, mealId) {
  if (!stats) return { food_id: foodId, times: 0 };
  const s = { ...stats, portions: (stats.portions || []).filter((x) => x.meal_id !== mealId), times: Math.max(0, (stats.times || 0) - 1) };
  return withRange(s);
}

/** Whether an amount is outside the usual range (needs 3 logs): 'more' | 'less' | null. */
export function unusual(stats, amount) {
  if (!stats || stats.times < 3 || !(amount > 0) || stats.min === undefined) return null;
  if (amount > stats.max * 1.25) return 'more';
  if (amount < stats.min * 0.75) return 'less';
  return null;
}

/**
 * Each food of a meal once: { food, amount (summed, null if any part can't be), per_unit (the
 * last item's) }. `foods` maps id -> food record (for converting items stored in another unit).
 */
export function mealPortions(meal, foods) {
  const out = new Map();
  for (const it of meal.items || []) {
    if (!it.food) continue;
    const f = foods.get(it.food);
    const unit = f?.unit ?? it.unit;
    const amt = it.unit && unit && it.amount > 0 ? amountIn({ amount: it.amount, unit: it.unit }, { unit, perUnit: f?.grams_per_unit }) : null;
    const prev = out.get(it.food);
    const per = perUnitOf(it, amt);
    out.set(it.food, {
      food: it.food, unit,
      amount: prev ? (prev.amount === null || amt === null ? null : prev.amount + amt) : amt,
      per_unit: per ?? prev?.per_unit ?? null,
    });
  }
  return [...out.values()];
}

// ---------- reading memory ----------

/**
 * Food records and their stats for a meal's items. `wanted` are { id, key } pairs (a dish's
 * food id and the generic key are both asked for when logging at a restaurant). Reads: the
 * records by id, then (only for misses) by alias, then the stats: at most three queries.
 * Returns { foods: Map id -> record, byKey: Map key -> record, stats: Map id -> row }, and
 * `recipe`: the nutrition worked out from a recipe's ingredients (recipe-nutrition.js) when
 * `recipeId` names one, read in the same query as the foods.
 */
export async function loadMemory(store, wanted, { recipeId, near = false } = {}) {
  const ids = [...new Set([...wanted.map((w) => w.id), ...(recipeId ? [recipeId] : [])])];
  const found = await store.getMany(FOOD, ids);
  const recipe = recipeId ? found.find((f) => f.id === recipeId && f.type === 'recipe')?.nutrition ?? null : null;
  const foods = new Map(found.filter((f) => f.type === 'food').map((f) => [f.id, f]));
  const byKey = new Map();
  for (const f of foods.values()) for (const k of f.keys || [f.key]) byKey.set(k, f);
  const missing = [...new Set(wanted.filter((w) => w.key && !foods.has(w.id) && !byKey.has(w.key) && w.id === foodIdOf(w.key)).map((w) => w.key))];
  for (let i = 0; i < missing.length; i += 90) {
    const chunk = missing.slice(i, i + 90);
    for (const f of await store.list(FOOD, { type: 'food', where: { keys: { hasAny: chunk } }, limit: chunk.length * 2 })) {
      foods.set(f.id, f);
      for (const k of f.keys || []) if (!byKey.has(k)) byKey.set(k, f);
    }
  }
  // Names the owner hasn't given numbers for: their other foods named with the same words and
  // more ("bagel" -> "Sara Lee toaster-size bagel"), one query for all of them; fillMeal() decides.
  const similar = new Map();
  if (near) {
    const loose = [...new Set(wanted.filter((w) => w.key && w.id === foodIdOf(w.key) && !byKey.get(w.key)?.per_unit).map((w) => w.key))];
    const texts = loose.map((k) => looseWords(k).join(' ')).filter(Boolean);
    const found = texts.length ? await store.find(FOOD, { type: 'food', text: texts, limit: 50 }) : [];
    for (const key of loose) {
      const list = similarFoods(key, found);
      if (!list.length) continue;
      similar.set(key, list);
      for (const f of list) if (!foods.has(f.id)) foods.set(f.id, f);
    }
  }
  const stats = await store.foodStats([...foods.keys()]);
  return { foods, byKey, stats, recipe, similar };
}

// Ways of serving that don't change the food: a toasted bagel is the bagel.
const SERVED = new Set(['toasted', 'warmed', 'reheated', 'microwaved', 'heated']);
const looseWords = (key) => key.split('-').filter((w) => !SERVED.has(w));

/**
 * The owner's foods whose name has every word of `key` and more: "bagel" finds "Sara Lee
 * toaster-size bagel" and "toasted bagel" finds it too, but "everything bagel" doesn't. Whole words
 * only (no typos: Claude spells the names), never a restaurant's dish, never the food itself.
 */
export function similarFoods(key, foods) {
  const want = looseWords(key);
  if (!want.length) return [];
  return foods.filter((f) => {
    if (f.type !== 'food' || f.kind === 'restaurant' || !f.keys?.length || f.key === key) return false;
    const have = new Set(f.key.split('-'));
    return want.every((w) => have.has(w));
  });
}

/**
 * What a food is, as opposed to what it's like: the last word of its name before any "with", comma
 * or bracket ("Sara Lee toaster-size bagel" -> bagel, "protein smoothie with milk" -> smoothie).
 */
export function headWord(name) {
  const words = foodWords(fold(name).split(/[(,;]|\bwith\b|\bw\//)[0]);
  return words.length ? words[words.length - 1] : foodWords(name).at(-1);
}

/**
 * The one food of the owner's that a name means, among similarFoods() that are the same thing
 * (headWord: "milk" is their 2% milk, not their smoothie with milk): the only one that knows its
 * numbers (owner's or from history), or the most eaten when they all agree within 5% per unit.
 * Otherwise null, and `unsure` gets the names so the answer can ask which.
 * `askOnly`: the name has history of its own (estimates only, never the owner's numbers), which is
 * used; this only asks which, when two or more of the owner's own foods with their numbers differ,
 * so a plain "bagel" logged once from a guess doesn't quietly stand for every bagel after.
 */
function closest(mem, key, name, unsure, { askOnly = false } = {}) {
  const head = headWord(name);
  const known = (mem.similar?.get(key) || [])
    .filter((f) => headWord(f.name) === head)
    .map((f) => ({ f, k: knowledge(f, mem.stats.get(f.id), null), times: mem.stats.get(f.id)?.times || 0 }))
    .filter((c) => c.k && (!askOnly || c.k.source !== 'log'));
  if (!known.length || (askOnly && known.length < 2)) return null;
  const [first] = known;
  const agree = known.every((c) => c.k.unit === first.k.unit && Math.abs(c.k.per_unit.calories - first.k.per_unit.calories) <= 0.05 * Math.max(1, first.k.per_unit.calories));
  if (!askOnly && (known.length === 1 || agree)) return known.sort((a, b) => b.times - a.times)[0].f;
  if (!agree) unsure.push(`${name}: your ` + known.slice(0, 3).map((c) => `${c.f.name} (${Math.round(c.k.per_unit.calories)} kcal per ${c.k.unit})`).join(' or '));
  return null;
}

/**
 * Whether a name is two foods, one with its own amount ("half bagel with 1 tbsp peanut butter",
 * "toast and 2 eggs"), rather than one dish ("mac and cheese", "chicken with rice").
 */
export function looksCombined(name) {
  return fold(name).split(/\s+(?:with|and|plus|&|\+)\s+|\s*[,;]\s*/).slice(1).some((part) => {
    const q = parseQuantity(part);
    return !!q && !q.rel;
  });
}

/** What memory knows about one food: per-unit nutrition, its unit and where it came from. */
export function knowledge(food, stats, key) {
  if (food?.per_unit && food.unit) return { per_unit: food.per_unit, unit: food.unit, source: food.nutrition_source || 'owner' };
  if (stats?.per_unit && Object.keys(stats.per_unit).length && stats.unit) return { per_unit: stats.per_unit, unit: stats.unit, source: 'log' };
  const row = key ? usdaFood(key, foodKey) : null;
  if (row) return { per_unit: row.per_unit, unit: row.unit, grams: row.grams, source: 'usda' };
  return null;
}

/** The USDA table row for a name, or null. */
export const usdaFor = (name) => usdaFood(foodKey(name), foodKey);

// ---------- filling a meal from memory ----------

/**
 * What to look up for each item of a meal: its food id (the item's own `food` when it has one,
 * a restaurant dish's food at a place, else the food of its name) and its key. `dishIds[i]` is
 * the dish item i was at a restaurant; `recipe` ({ id, name }) the recipe cooked at home, which
 * is the only item or the one named like it.
 */
export function planItems(items, { dishIds = [], recipe } = {}) {
  return items.map((it, i) => {
    const key = foodKey(it.name);
    const dish = dishIds[i] || null;
    const id = it.food || (dish ? dishFoodId(dish) : foodIdOf(key));
    const isRecipe = !!recipe && !dish && (items.length === 1 || key === foodKey(recipe.name));
    return { it, key, id, dish, isRecipe };
  });
}

/** The { id, key } pairs loadMemory() needs for planned items (and an edited meal's old items). */
export function wantedFor(plan, previous) {
  const out = [];
  for (const p of plan) {
    const generic = foodIdOf(p.key);
    if (p.id === generic) out.push({ id: p.id, key: p.key });
    else out.push({ id: p.id, key: null }, { id: generic, key: p.key });
  }
  for (const it of previous?.items || []) if (it.food) out.push({ id: it.food, key: null });
  return out;
}

/** A meal's food ids, sorted (so the same foods give the same list: "my usual lunch"). */
export const foodsOf = (items) => [...new Set(items.map((it) => it.food).filter(Boolean))].sort();

const unitLabel = (u) => (u === 'piece' ? 'pieces' : u);

/**
 * Fills a meal's items from memory and works out what the meal teaches it. Synchronous: `mem`
 * comes from loadMemory() and is updated in place (new foods, new stats), so a backfill can run
 * many meals against one load. Per item, best first:
 *   - numbers given: kept as given, estimated or not (the owner's "about 170" is often an
 *     estimate); without estimated they are saved on the food as facts, keeping nutrients the
 *     food had that were left out when its calories agree. When memory had different numbers
 *     the notes say so (`kept`);
 *   - the food's saved facts, then its history (the latest log's nutrition per unit), scaled to
 *     the amount said, or to the usual amount when none was said (reported as assumed);
 *   - the USDA table. At a restaurant, the dish's own memory comes first, then what is known
 *     about the food in general.
 *   Notes also flag calories with no protein, carbs or fat (`bare`) and a name that is two foods (`combined`).
 *   - The recipe cooked (`recipe`, with `mem.recipe` its nutrition from its ingredients): a
 *     serving of it, when nothing above but the USDA table knows the food and no estimate was given.
 * `keep`: leave every item's numbers as they are (backfill); an item's own `keep` does that for it. `previous`: the meal before an edit,
 * so foods it no longer has lose this meal. Throws a ToolError when an item has no calories and
 * memory can't supply them. Returns { items, foods (records to save), stats (rows), notes }.
 */
export function fillMeal(mem, plan, { date, mealId, placeId, recipe, previous, keep = false } = {}) {
  const notes = { reused: [], usda: [], unusual: [], recipe: [], unsure: [], kept: [], bare: [], combined: [] };
  const changed = new Map();
  const rn = mem.recipe;
  const fromRecipe = rn?.per_serving && !rn.servings_unknown ? { per_unit: rn.per_serving, unit: 'piece', source: 'recipe' } : null;
  const items = plan.map((p) => {
    const { keep: kept, ...it } = p.it;
    const name = it.name;
    let food = mem.foods.get(p.id) ?? (p.dish ? null : mem.byKey.get(p.key)) ?? null;
    const generic = p.dish ? (mem.foods.get(foodIdOf(p.key)) ?? mem.byKey.get(p.key) ?? null) : null;
    let st = food ? mem.stats.get(food.id) : null;
    const q = parseQuantity(it.quantity);
    const given = it.calories !== undefined;
    const fact = given && !it.estimated;
    let k = null;
    let like = null;
    let had = null; // what memory knows about a food given numbers for, to say when they differ
    if (!keep && !kept && looksCombined(name)) notes.combined.push(name);
    if (!keep && !kept && !fact) {
      let own = knowledge(food, st, p.dish ? null : p.key);
      let near = null;
      // Not known by this name: the owner's own food with these words and more, before USDA's or Claude's guess.
      if ((!own || own.source === 'usda') && !p.dish && !p.isRecipe && !p.it.food) {
        near = closest(mem, p.key, name, notes.unsure);
        if (near) own = knowledge(near, mem.stats.get(near.id), null);
      } else if (own?.source === 'log' && !p.dish && !p.isRecipe && !p.it.food) closest(mem, p.key, name, notes.unsure, { askOnly: true });
      if (given) {
        // Numbers given win, estimated or not ("2 tenders, about 170"): memory only says what it had.
        if (own && own.source !== 'usda') had = { k: own, food: near ?? food, st: near ? mem.stats.get(near.id) : st, like: near?.name };
      } else {
        if (near) {
          food = near;
          st = mem.stats.get(near.id);
          like = near.name;
        }
        k = own;
        if (!k && p.dish) k = knowledge(generic, generic && mem.stats.get(generic.id), p.key);
        if (p.isRecipe && fromRecipe && (!own || own.source === 'usda')) k = fromRecipe;
      }
    }
    const unit = food?.unit ?? k?.unit ?? baseUnitFor(q, name);
    const typical = st && st.unit === unit ? st.typical : undefined;
    let amount = null;
    let assumed = false;
    if (k) {
      const kTypical = st && st.unit === k.unit ? st.typical : undefined;
      amount = amountIn(q, { unit: k.unit, perUnit: (k.unit === food?.unit && food?.grams_per_unit) || k.grams, name, typical: kTypical, grams: it.grams });
      if (amount === null && !q && !it.grams) {
        amount = kTypical || 1;
        assumed = true;
      }
      if (amount === null) {
        const u = k.source === 'recipe' ? 'servings' : unitLabel(k.unit);
        throw new ToolError(`can't tell how much "${it.quantity}" of ${name} is in ${u}, which is how the hub knows it: give the amount in ${u}${k.source === 'recipe' ? '' : ' or grams'}, or estimate calories (estimated: true)`);
      } else {
        for (const n of NUTRIENTS) delete it[n];
        Object.assign(it, scale(k.per_unit, amount));
        if (k.source === 'owner' || k.source === 'label') delete it.estimated;
        else it.estimated = true;
        it.amount = r4(amount);
        it.unit = k.unit;
        it.src = k.source === 'owner' || k.source === 'label' ? 'saved' : k.source;
        if (assumed && !it.quantity) it.quantity = fmtAmount(amount, k.unit);
        if (k.source === 'recipe') notes.recipe.push(`${name} (${r4(amount)} serving${amount === 1 ? '' : 's'})`);
        else {
          const said = like ? `${name} as your ${like}` : name;
          const label = assumed ? `${said} (${fmtAmount(amount, k.unit)}${k.source === 'usda' ? '' : ', usual'})` : said;
          (k.source === 'usda' ? notes.usda : notes.reused).push(label);
        }
      }
    } else if (!given) {
      if (looksCombined(name)) throw new ToolError(`"${name}" looks like more than one food: give each as its own item with its quantity (e.g. {"name": "bagel", "quantity": "1/2"}, {"name": "peanut butter", "quantity": "1 tbsp"}), so the hub can use what it knows of each`);
      const which = notes.unsure.find((u) => u.startsWith(`${name}: `));
      throw new ToolError(which
        ? `calories missing for "${name}", which could be ${which.slice(name.length + 2)}: log it by that food's name to reuse its numbers, or estimate calories (estimated: true)`
        : `calories missing for "${name}" and the hub has nothing on it yet: estimate calories (and macros) and set estimated: true`);
    }
    if (!k) {
      amount = amountIn(q, { unit, perUnit: food?.grams_per_unit, name, typical, grams: it.grams });
      if (amount === null && !q && !it.grams) amount = typical || (food ? null : 1);
      if (amount !== null) {
        it.amount = r4(amount);
        it.unit = unit;
      }
    }
    if (had) {
      const kt = had.st && had.st.unit === had.k.unit ? had.st.typical : undefined;
      let a = amountIn(q, { unit: had.k.unit, perUnit: (had.k.unit === had.food?.unit && had.food?.grams_per_unit) || had.k.grams, name, typical: kt, grams: it.grams });
      if (a === null && !q && !it.grams) a = kt || 1;
      const kcal = a > 0 && typeof had.k.per_unit.calories === 'number' ? Math.round(had.k.per_unit.calories * a) : null;
      if (kcal !== null && Math.abs(kcal - it.calories) > Math.max(10, 0.05 * kcal)) {
        const was = had.like ? `your ${had.like} is ${kcal}: name it to use that`
          : had.k.source === 'log' ? `your history had ${kcal}` : `your saved numbers had ${kcal}: give them without estimated to replace those`;
        notes.kept.push(`${name} ${it.calories} kcal (${was})`);
      }
    }
    // Nutrients the owner left out stay as the food had them, when its calories agree ("190 cal" off the same label).
    if (fact && !keep && !kept && it.amount > 0) {
      const before = knowledge(food, st, null);
      const perCal = it.calories / it.amount;
      if (before && before.unit === it.unit && before.per_unit.calories > 0 && Math.abs(perCal - before.per_unit.calories) <= 0.05 * before.per_unit.calories) {
        for (const n of NUTRIENTS) if (it[n] === undefined && typeof before.per_unit[n] === 'number') Object.assign(it, scale({ [n]: before.per_unit[n] }, it.amount));
      }
    }
    // Calories with no protein, carbs or fat would count as 0 g every time: say so until they're given.
    if ((fact || k) && !keep && !kept && it.calories > 0 && MAIN_MACROS.every((n) => it[n] === undefined)) notes.bare.push(name);
    if (st && !assumed && st.unit === it.unit) {
      const odd = unusual(st, it.amount);
      if (odd) notes.unusual.push(`${name}, ${odd} than your usual ${fmtAmount(st.typical, st.unit)}`);
    }

    // The food: created on first sight; facts learned from this item saved on it.
    let next = food;
    if (!next) {
      next = {
        id: p.id, type: 'food', name, key: p.key, keys: p.dish ? [] : [p.key], kind: p.dish ? 'restaurant' : p.isRecipe ? 'home' : 'generic', unit: it.unit ?? unit,
      };
      if (k?.grams && k.unit === next.unit) next.grams_per_unit = k.grams;
      if (p.dish) Object.assign(next, { dish_id: p.dish, ...(placeId ? { place_id: placeId } : {}) });
    } else next = { ...next };
    if (p.isRecipe && next.recipe_id !== recipe.id) Object.assign(next, { kind: 'home', recipe_id: recipe.id });
    if (it.grams > 0 && it.amount > 0 && it.unit === next.unit && dimOf(next.unit) !== 'mass' && !next.grams_per_unit) next.grams_per_unit = r1(it.grams / it.amount);
    if (fact && it.amount > 0 && it.unit === next.unit) {
      const per = perUnitOf(it, it.amount);
      if (JSON.stringify(per) !== JSON.stringify(next.per_unit)) Object.assign(next, { per_unit: per, nutrition_source: 'owner' });
    }
    if (!food || JSON.stringify(next) !== JSON.stringify(food)) {
      mem.foods.set(next.id, next);
      for (const key of next.keys || []) if (!mem.byKey.has(key)) mem.byKey.set(key, next);
      changed.set(next.id, next);
    }
    it.food = next.id;
    if (like) it.matched = like;
    return it;
  });

  // What this meal says about each food, and what the edited meal no longer says.
  const portions = mealPortions({ items }, mem.foods);
  const before = previous ? mealPortions(previous, mem.foods) : [];
  const now = new Set(portions.map((x) => x.food));
  const was = new Set(before.map((x) => x.food));
  const stats = [];
  for (const b of before) {
    if (now.has(b.food)) continue;
    const s = removePortion(mem.stats.get(b.food), b.food, mealId);
    mem.stats.set(b.food, s);
    stats.push(s);
  }
  for (const x of portions) {
    if (!x.unit) continue;
    const s = applyPortion(mem.stats.get(x.food), x.food, x.unit, { amount: x.amount, per_unit: x.per_unit, date, meal_id: mealId }, { counted: was.has(x.food) });
    mem.stats.set(x.food, s);
    stats.push(s);
  }
  return { items, foods: [...changed.values()], stats, notes };
}

/** loadMemory() and fillMeal() for one meal: at most four queries. */
export async function remember(store, items, opts = {}) {
  const plan = planItems(items, opts);
  const mem = await loadMemory(store, wantedFor(plan, opts.previous), { recipeId: opts.recipe?.id, near: true });
  return fillMeal(mem, plan, opts);
}

/** Foods a deleted meal no longer counts for: stats rows to write. One query. */
export async function forget(store, meal) {
  const ids = foodsOf(meal.items || []);
  if (!ids.length) return [];
  const stats = await store.foodStats(ids);
  return ids.map((id) => removePortion(stats.get(id), id, meal.id));
}

/**
 * After hub_changes undid a change: meals it took away no longer count for their foods, and
 * meals it put back count again. `records` are the meal records the change touched, each
 * { id, was, now } (before and after the undo, null when absent). Three queries at most.
 */
export async function undoneMeals(store, records) {
  const meals = records.filter((r) => r.was?.type === 'meal' || r.now?.type === 'meal');
  const ids = [...new Set(meals.flatMap((r) => [...foodsOf(r.was?.items || []), ...foodsOf(r.now?.items || [])]))];
  if (!ids.length) return;
  const [found, stats] = await Promise.all([store.getMany(FOOD, ids), store.foodStats(ids)]);
  const foods = new Map(found.map((f) => [f.id, f]));
  const touched = new Set();
  for (const { id, was, now } of meals) {
    for (const x of was?.type === 'meal' ? mealPortions(was, foods) : []) {
      stats.set(x.food, removePortion(stats.get(x.food), x.food, id));
      touched.add(x.food);
    }
    for (const x of now?.type === 'meal' ? mealPortions(now, foods) : []) {
      if (!x.unit) continue;
      stats.set(x.food, applyPortion(stats.get(x.food), x.food, x.unit, { amount: x.amount, per_unit: x.per_unit, date: now.date, meal_id: id }));
      touched.add(x.food);
    }
  }
  await store.commit({ foodStats: [...touched].map((f) => stats.get(f)) });
}

/** One line on what memory did, for a logging answer ('' when nothing). */
export function memoryMessage(notes) {
  const parts = [];
  if (notes.reused.length) parts.push(`From your history: ${notes.reused.join(', ')}.`);
  if (notes.usda.length) parts.push(`USDA values: ${notes.usda.join(', ')}.`);
  if (notes.recipe?.length) parts.push(`From the recipe's ingredients (estimated): ${notes.recipe.join(', ')}.`);
  if (notes.kept?.length) parts.push(`Kept the numbers given: ${notes.kept.join('; ')}.`);
  if (notes.unusual.length) parts.push(`Check: ${notes.unusual.join('; ')}.`);
  if (notes.unsure?.length) parts.push(`Which one? ${notes.unsure.join('; ')}: name it to reuse its numbers.`);
  if (notes.combined?.length) parts.push(`${notes.combined.map((n) => `"${n}"`).join(', ')} looks like more than one food: log each as its own item with its quantity, so each is remembered and repeats exactly.`);
  if (notes.bare?.length) parts.push(`No protein, carbs or fat for ${notes.bare.join(', ')}: give them (from the label) with fitness_update_entry item, and later logs use them.`);
  return parts.join(' ');
}

/**
 * Backfill for hubs with meals logged before food memory: gives each meal's items their food
 * (creating food records) and builds food_stats, oldest meals first, 200 per step, without
 * changing any meal's numbers. The cursor is the meals themselves (those without `foods`), so a
 * step that is cut short is simply done again. A meal logged while a step runs is counted by
 * its own call; the step only touches meals it read, so nothing is counted twice.
 */
export function foodMemoryBackfill(domain) {
  return {
    name: 'fitness-food-memory',
    async step({ store }) {
      const meals = await store.list(domain, { type: 'meal', where: { foods: { exists: false } }, order: { by: 'when', desc: false }, limit: 200 });
      if (!meals.length) return { done: true };
      const plans = meals.map((m) => planItems(m.items || []));
      const mem = await loadMemory(store, plans.flatMap((p) => wantedFor(p)));
      const foods = new Map();
      const stats = new Map();
      const put = meals.map((m, i) => {
        const r = fillMeal(mem, plans[i], { date: m.date, mealId: m.id, keep: true });
        for (const f of r.foods) foods.set(f.id, f);
        for (const s of r.stats) stats.set(s.food_id, s);
        return { ...m, items: r.items, foods: foodsOf(r.items) };
      });
      await store.commit({ put: { [domain]: put, [FOOD]: [...foods.values()] }, foodStats: [...stats.values()] });
      return meals.length < 200 ? { done: true } : {};
    },
  };
}
