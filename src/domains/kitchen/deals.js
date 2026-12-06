// Store deals: parsing weekly-ad lines and matching them to ingredients.
// Matching is by whole words AND by what the item is: an ingredient matches only words that end
// at the item's head, the noun the product is ("Fresh 80% Lean Ground Beef 3 lbs." is beef, so
// "ground beef" and "beef" find it), or that are followed only by cuts ("Beef Chuck Roast" is
// still beef; "Beef Tripe" is tripe, "Clamato Tomato Cocktail" a cocktail, "Honey Bunches of
// Oats" a cereal named bunches, "Peeled Sugar Cane" cane). A word that turns the product into
// something else is kept with it: "Evaporated Milk" is found by "evaporated milk", not "milk".
// Item text is split into its alternatives first ("White or Red Potatoes", "Thighs/Drumsticks",
// "Apples, Gala"). It is still words, so views always show the deal's own text.
//
// The matching work is done once, when deals are saved: each deal gets match `keys` (every run of
// 1 to 4 words of its item), and each store gets one `sale` record holding its deals and an index
// from key to deal. Reading every current deal is then one row per store, and matching an
// ingredient is a lookup. Recipes keep their ingredient `keys` the same way (food_save_recipe).

import { ingredientKeys, pantryCovers } from './lib.js';

/** Words of a text, lowercased, singular, for matching. */
export function dealWords(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w.length <= 3 || /ss$|us$|is$/.test(w) ? w : /ies$/.test(w) ? w.slice(0, -3) + 'y' : /(?:oes|ches|shes|xes)$/.test(w) ? w.slice(0, -2) : /s$/.test(w) ? w.slice(0, -1) : w))
    .join(' ');
}

// Words that describe an ingredient without changing what to look for in an ad.
const MODIFIERS = new Set([
  'white', 'yellow', 'red', 'green', 'plain', 'fresh', 'boneless', 'skinless', 'thinly', 'sliced', 'large', 'small',
  'cooked', 'frozen', 'shredded', 'grated', 'dried', 'unsalted', 'salted', 'whole', 'extra', 'virgin', 'lean', 'russet', 'baby',
]);
// Colours: "white rice" may fall back to "rice", but not to brown rice; "red onion" not to white onions.
const COLORS = new Set(['white', 'yellow', 'red', 'green', 'brown', 'black', 'purple', 'orange', 'gold', 'golden']);
// Ingredients that are their own product: never shortened ("green onion" is not any onion).
const NO_FALLBACK = new Set(['green onion', 'green bean', 'red pepper flake', 'white wine', 'red wine', 'brown sugar', 'white vinegar', 'baby carrot', 'sweet potato']);

// Item words that are not what the product is: sizes, packs, counts and ad wording.
const NOISE = new Set([
  'lb', 'lbs', 'oz', 'fl', 'pc', 'pcs', 'ct', 'count', 'pk', 'pack', 'package', 'pkg', 'family', 'value', 'size', 'bag', 'box', 'can', 'jar', 'bottle',
  'ea', 'each', 'per', 'gal', 'gallon', 'qt', 'quart', 'pint', 'liter', 'ml', 'kilo', 'kg', 'g', 'dozen', 'doz', 'assorted', 'variety',
  'select', 'selected', 'approx', 'avg', 'bulk', 'clamshell', 'bunch', 'jumbo', 'medium', 'xl', 'up', 'crv', 'raw', 'clean', 'peeled',
  'cob', 'vine', 'the', 's',
]);
// Trailing words like these end a name without being its noun ("Corn on the Cob", "Thighs Bone-In").
const TRAILING = new Set(['on', 'in', 'with', 'and']);
// Cuts and forms: an ingredient followed only by these is still that ingredient ("chicken" in
// "Chicken Thigh Fillet", "beef" in "Beef Chuck Tender Steak", "pork" in "Pork Loin Center Cut Chops").
const CUTS = new Set([
  'thigh', 'breast', 'drumstick', 'wing', 'leg', 'quarter', 'tender', 'tenderloin', 'loin', 'steak', 'roast', 'chop', 'rib',
  'sparerib', 'ribeye', 'sirloin', 'chuck', 'clod', 'flap', 'brisket', 'shank', 'shoulder', 'butt', 'picnic', 'fillet', 'filet',
  'cutlet', 'patty', 'strip', 'cube', 'tip', 'flank', 'skirt', 'round', 'meat', 'stew', 'center', 'cut', 'split', 'half', 'piece',
  'bone', 'in', 'skin', 'on', 'fryer', 'roaster', 'whole',
]);
// Words that make the next word a different product ("evaporated milk", "coconut milk", "chicken broth" is caught by its head).
const TRANSFORMS = new Set([
  'evaporated', 'condensed', 'powdered', 'almond', 'soy', 'oat', 'coconut', 'rice', 'chocolate', 'strawberry', 'vanilla', 'flavored',
  'peanut', 'cashew', 'cocktail', 'instant', 'imitation', 'dry', 'fried', 'breaded', 'rotisserie', 'smoked', 'roasted',
]);
const NUMBER = /^\d/;

/**
 * The item's alternatives, each as words with its head (the last word that is not size, pack or
 * a describing word): "White or Red Potatoes" -> white potato | red potato; "Beef Clod Steak or
 * Roast" -> beef clod steak | beef clod roast; "Bunches of Oats" keeps "bunch" as its head.
 */
export function dealParts(item) {
  const raw = String(item ?? '').toLowerCase().replace(/[()]/g, ',').split(/,|\/|;|\bor\b|\+/);
  const parts = raw.map((p) => dealWords(p).split(' ').filter(Boolean)).filter((w) => w.length);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    let words = parts[i];
    // "White or Red Potatoes": a part of only describing words borrows the next part's noun.
    if (words.every((w) => MODIFIERS.has(w) || COLORS.has(w)) && parts[i + 1]) words = [...words, parts[i + 1].at(-1)];
    // "Beef Clod Steak or Roast": a lone word after the first part takes that part's opening words.
    else if (i > 0 && words.length === 1 && out[0]?.words.length > 1) words = [...out[0].words.slice(0, -1), words[0]];
    const ofAt = words.indexOf('of');
    let end;
    if (ofAt > 0) {
      // "Bag of Carrots" is carrots; "Honey Bunches of Oats" is bunches.
      const before = words.slice(0, ofAt);
      end = before.every((w) => NOISE.has(w) || NUMBER.test(w)) ? words.length : ofAt;
    } else end = words.length;
    let head = end - 1;
    // Before "of" the last word is the noun as it stands ("Honey Bunches of Oats" is bunches).
    if (end === words.length) while (head > 0 && (NOISE.has(words[head]) || NUMBER.test(words[head]) || MODIFIERS.has(words[head]) || TRAILING.has(words[head]))) head--;
    const cut = words.slice(ofAt > 0 && end === words.length ? ofAt + 1 : 0, head + 1).filter((w) => !NUMBER.test(w));
    if (cut.length) out.push({ words: cut, head: cut.length - 1 });
  }
  return out;
}

/** "$3.99 lb Member Price" -> { price: 3.99, unit: 'lb' }; "2 for $5" -> { price: 2.5, unit: 'ea' }. */
export function parsePrice(text) {
  const t = String(text ?? '').toLowerCase();
  const multi = /(\d+)\s*(?:for|ea)\s*\$\s*(\d+(?:\.\d{1,2})?)/.exec(t);
  if (multi) return { price: Math.round((Number(multi[2]) / Number(multi[1])) * 100) / 100, unit: 'ea' };
  const lbs = /(\d+)\s*lbs?\s*(?:for\s*)?\$\s*(\d+(?:\.\d{1,2})?)/.exec(t);
  if (lbs) return { price: Math.round((Number(lbs[2]) / Number(lbs[1])) * 100) / 100, unit: 'lb' };
  const one = /\$\s*(\d+(?:\.\d{1,2})?)\s*(lb|ea|each)?/.exec(t);
  if (one) return { price: Number(one[1]), unit: one[2] === 'lb' ? 'lb' : 'ea' };
  return {};
}

/** A weekly-ad line "Item name | price text" (or an object) -> { item, deal }. */
export function parseDealLine(line) {
  if (line && typeof line === 'object') return { item: String(line.item ?? '').trim(), deal: String(line.deal ?? line.price ?? '').trim() };
  const s = String(line ?? '').trim();
  const bar = s.lastIndexOf('|');
  if (bar > 0) return { item: s.slice(0, bar).trim(), deal: s.slice(bar + 1).trim() };
  const m = /^(.*?)[,\s]+((?:\d+\s*for\s*)?\$.*|buy one.*|bogo.*)$/i.exec(s);
  return m ? { item: m[1].trim(), deal: m[2].trim() } : { item: s, deal: '' };
}

const MAX_KEY_WORDS = 4;

/**
 * Match keys of a deal's item text: runs of 1-4 words that end at the head of one of its
 * alternatives, or are followed only by cuts ("chicken" and "chicken thigh" in "Chicken Thigh
 * Fillet"). A run right after a word like "evaporated" is left out: the product is the longer run.
 */
export function dealKeys(item) {
  const out = new Set();
  for (const { words: w, head } of dealParts(item)) {
    for (let j = 0; j <= head; j++) {
      if (j < head && !w.slice(j + 1, head + 1).every((x) => CUTS.has(x) || MODIFIERS.has(x))) continue;
      if (j < head && !CUTS.has(w[head])) continue;
      for (let i = Math.max(0, j - MAX_KEY_WORDS + 1); i <= j; i++) {
        if (i > 0 && TRANSFORMS.has(w[i - 1])) continue;
        // "Green Onions" is not found by "onion": the shorter run would be another product.
        if (i > 0 && NO_FALLBACK.has(`${w[i - 1]} ${w.slice(i, j + 1).join(' ')}`)) continue;
        out.add(w.slice(i, j + 1).join(' '));
      }
    }
  }
  return [...out];
}

/** What kind of meat or seafood a deal is, judged by its head: 'beef', 'pork', ..., 'seafood', or undefined. */
const MEATS = {
  beef: ['beef', 'res', 'steak'], pork: ['pork', 'puerco', 'cerdo'], chicken: ['chicken', 'pollo'], turkey: ['turkey'], lamb: ['lamb'], goat: ['goat'], veal: ['veal'],
  seafood: ['fish', 'salmon', 'tilapia', 'catfish', 'cod', 'swai', 'pollock', 'trout', 'tuna', 'shrimp', 'prawn', 'crab', 'lobster', 'clam', 'mussel', 'scallop', 'oyster', 'squid', 'calamari', 'calamar', 'octopus', 'mojarra', 'camaron', 'pescado', 'halibut', 'snapper', 'bass', 'sardine', 'mackerel'],
};
const MEAT_OF = new Map(Object.entries(MEATS).flatMap(([k, ws]) => ws.map((w) => [w, k])));
export function meatKind(item) {
  for (const { words, head } of dealParts(item)) {
    const h = words[head];
    if (MEAT_OF.has(h)) return MEAT_OF.get(h);
    if (CUTS.has(h)) for (let i = head - 1; i >= 0; i--) if (MEAT_OF.has(words[i])) return MEAT_OF.get(words[i]);
  }
  return undefined;
}

export const storeKey = (s) => String(s ?? '').trim().toLowerCase();

function storesOf(deals) {
  const stores = [];
  for (const d of deals) {
    const s = stores.find((x) => storeKey(x.store) === storeKey(d.store));
    if (s) {
      s.deals++;
      if (d.valid_until > s.valid_until) s.valid_until = d.valid_until;
    } else stores.push({ store: d.store, deals: 1, valid_until: d.valid_until });
  }
  return stores;
}

function push(map, k, v) {
  const list = map.get(k);
  if (list) list.push(v);
  else map.set(k, [v]);
}

/** A lookup from match key to deals: { deals, byKey, stores }. Deals need `keys` (or `item`). */
export function dealMatcher(deals) {
  const byKey = new Map();
  for (const d of deals) for (const k of d.keys || dealKeys(d.item)) push(byKey, k, d);
  return { deals, byKey, stores: storesOf(deals) };
}

/** Deals that match an ingredient key ("ground beef"), cheapest first within the same unit. `deals`: a matcher or an array. */
export function dealsFor(key, deals) {
  if (!key || !deals) return [];
  const m = Array.isArray(deals) ? dealMatcher(deals) : deals;
  if (!m.byKey.size) return [];
  let phrase = dealWords(key);
  let found = m.byKey.get(phrase) || [];
  // "white rice" -> "rice", "boneless chicken thigh" -> "chicken thigh"; a dropped colour must not
  // meet another colour in the item ("white rice" is not "Brown Rice").
  const dropped = [];
  while (!found.length && phrase.includes(' ') && !NO_FALLBACK.has(phrase) && MODIFIERS.has(phrase.split(' ')[0])) {
    dropped.push(phrase.split(' ')[0]);
    phrase = phrase.split(' ').slice(1).join(' ');
    found = m.byKey.get(phrase) || [];
  }
  // "whole chicken" -> "chicken" must still be the bird, not Chicken Thighs: the item's noun is the word itself.
  if (dropped.includes('whole')) {
    const noun = phrase.split(' ').at(-1);
    found = found.filter((d) => dealParts(d.item).some((p) => p.words[p.head] === noun));
  }
  if (dropped.some((w) => COLORS.has(w))) {
    found = found.filter((d) => !dealWords(d.item).split(' ').some((w) => COLORS.has(w) && !dropped.includes(w)));
  }
  return [...found].sort((a, b) => (a.unit === b.unit ? (a.price ?? 1e9) - (b.price ?? 1e9) : 0));
}

export function dealLabel(d) {
  return `${d.store}: ${d.deal || 'on sale'}`;
}

// ---------------------------------------------------------------- the sale index

/** Id of a store's sale record: one per store, so saving the store again replaces it. */
export const saleId = (store) => `sl_${encodeURIComponent(storeKey(store))}`;

/** A store's sale record, from its deal records: the deals (sorted, so any order gives the same record) plus an index from match key to deal. */
export function saleRecord(store, list) {
  const deals = [...list].sort((a, b) => a.item.localeCompare(b.item) || String(a.deal).localeCompare(String(b.deal)) || String(a.valid_until).localeCompare(String(b.valid_until)));
  const until = deals.reduce((m, d) => (d.valid_until > m ? d.valid_until : m), '');
  const from = deals.reduce((m, d) => (d.date && (!m || d.date < m) ? d.date : m), undefined);
  const index = {};
  const rows = deals.map((d, i) => {
    for (const k of d.keys || dealKeys(d.item)) (index[k] ||= []).push(i);
    const row = { item: d.item, deal: d.deal || undefined, price: d.price, unit: d.unit, until: d.valid_until !== until ? d.valid_until : undefined };
    for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k];
    return row;
  });
  return { id: saleId(store), type: 'sale', date: from, valid_until: until, store, count: deals.length, deals: rows, index };
}

/** The deals of sale records still running on `today`, as a matcher. */
export function matcherFromSales(sales, today) {
  const deals = [];
  const byKey = new Map();
  for (const s of sales) {
    const live = (s.deals || []).map((d) => {
      const until = d.until || s.valid_until;
      if (until && until < today) return null;
      const deal = { store: s.store, item: d.item, deal: d.deal, price: d.price, unit: d.unit, valid_until: until };
      deals.push(deal);
      return deal;
    });
    for (const [k, idx] of Object.entries(s.index || {})) for (const i of idx) if (live[i]) push(byKey, k, live[i]);
  }
  return { deals, byKey, stores: storesOf(deals) };
}

// ---------------------------------------------------------------- deals and recipes
// Used by kitchen (deals, the meal plan, the grocery list) and by food_recommend, so cooking
// suggestions can lean toward what is on sale and what shares ingredients with the week.

/** Deals still running on `today` (YYYY-MM-DD), as a matcher. One row per store. */
export async function currentDeals(ctx, today) {
  const sales = await ctx.store.list('kitchen', { type: 'sale', where: { valid_until: { gte: today } }, all: true });
  return matcherFromSales(sales, today);
}

/** The same thing to buy: "onion" and "yellow onion", "chicken thigh" and "boneless chicken thigh". */
export function sameIngredient(a, b) {
  if (!a || !b) return false;
  return a === b || a.endsWith(' ' + b) || b.endsWith(' ' + a);
}

/** Ingredient keys of a recipe that need buying (pantry staples left out). Uses the recipe's saved `keys`. */
export function recipeKeys(recipe, staples = []) {
  const keys = Array.isArray(recipe.keys) ? recipe.keys : ingredientKeys(recipe.ingredients);
  return staples.length ? keys.filter((k) => !pantryCovers(staples, k)) : keys;
}

/** Ingredients of a recipe that are on sale: [{ ingredient, deal: "Albertsons: $3.99 lb", item }]. */
export function recipeOnSale(recipe, deals, staples = []) {
  const m = Array.isArray(deals) ? dealMatcher(deals) : deals;
  if (!m?.deals.length) return [];
  const out = [];
  for (const key of recipeKeys(recipe, staples)) {
    const [best] = dealsFor(key, m);
    if (best) out.push({ ingredient: key, deal: dealLabel(best), item: best.item });
  }
  return out;
}

/** Ingredients a recipe shares with a set of keys (the week's other meals or the grocery list). */
export function sharedIngredients(recipe, keys, staples = []) {
  if (!keys.length) return [];
  return recipeKeys(recipe, staples).filter((k) => keys.some((o) => sameIngredient(k, o)));
}
