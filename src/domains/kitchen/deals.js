// Store deals: parsing weekly-ad lines and matching them to ingredients.
// Matching is by whole words, so "ground beef" finds "Fresh 80% Lean Ground Beef 3 lbs." but
// "rice" does not find "Price". It can still be loose ("rice" also finds "Rice Krispies"), so
// views always show the deal's own text.

import { parseIngredient, pantryCovers } from './lib.js';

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

function phraseIn(words, phrase) {
  return phrase && ` ${words} `.includes(` ${phrase} `);
}

/** Deals that match an ingredient key ("ground beef"), cheapest first within the same unit. */
export function dealsFor(key, deals) {
  if (!key) return [];
  let phrase = dealWords(key);
  let found = deals.filter((d) => phraseIn(d.words, phrase));
  // "white rice" -> "rice", "boneless chicken thigh" -> "chicken thigh"
  while (!found.length && phrase.includes(' ') && MODIFIERS.has(phrase.split(' ')[0])) {
    phrase = phrase.split(' ').slice(1).join(' ');
    found = deals.filter((d) => phraseIn(d.words, phrase));
  }
  return found.sort((a, b) => (a.unit === b.unit ? (a.price ?? 1e9) - (b.price ?? 1e9) : 0));
}

export function dealLabel(d) {
  return `${d.store}: ${d.deal || 'on sale'}`;
}

// ---------------------------------------------------------------- deals and recipes
// Used by kitchen (deals, the meal plan, the grocery list) and by food_recommend, so cooking
// suggestions can lean toward what is on sale and what shares ingredients with the week.


/** Deals still running on `today` (YYYY-MM-DD). */
export async function currentDeals(ctx, today) {
  const all = await ctx.store.list('kitchen', { type: 'deal' });
  return all.filter((d) => !d.valid_until || d.valid_until >= today);
}

/** The same thing to buy: "onion" and "yellow onion", "chicken thigh" and "boneless chicken thigh". */
export function sameIngredient(a, b) {
  if (!a || !b) return false;
  return a === b || a.endsWith(' ' + b) || b.endsWith(' ' + a);
}

/** Ingredient keys of a recipe that need buying (pantry staples left out). */
export function recipeKeys(recipe, staples = []) {
  const keys = [];
  for (const line of recipe.ingredients || []) {
    const { key } = parseIngredient(line);
    if (key && !pantryCovers(staples, key) && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** Ingredients of a recipe that are on sale: [{ ingredient, deal: "Albertsons: $3.99 lb" }]. */
export function recipeOnSale(recipe, deals, staples = []) {
  if (!deals.length) return [];
  const out = [];
  for (const key of recipeKeys(recipe, staples)) {
    const [best] = dealsFor(key, deals);
    if (best) out.push({ ingredient: key, deal: dealLabel(best), item: best.item });
  }
  return out;
}

/** Ingredients a recipe shares with a set of keys (the week's other meals or the grocery list). */
export function sharedIngredients(recipe, keys, staples = []) {
  if (!keys.length) return [];
  return recipeKeys(recipe, staples).filter((k) => keys.some((o) => sameIngredient(k, o)));
}
