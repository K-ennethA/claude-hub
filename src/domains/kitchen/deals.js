// Store deals: parsing weekly-ad lines and matching them to ingredients.
// Matching is by whole words, so "ground beef" finds "Fresh 80% Lean Ground Beef 3 lbs." but
// "rice" does not find "Price". It can still be loose ("rice" also finds "Rice Krispies"), so
// views always show the deal's own text.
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

/** Match keys of a deal's item text: each run of 1-4 consecutive words ("chicken thigh"). */
export function dealKeys(item) {
  const w = dealWords(item).split(' ').filter(Boolean);
  const out = new Set();
  for (let i = 0; i < w.length; i++) {
    for (let n = 1; n <= MAX_KEY_WORDS && i + n <= w.length; n++) out.add(w.slice(i, i + n).join(' '));
  }
  return [...out];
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
  // "white rice" -> "rice", "boneless chicken thigh" -> "chicken thigh"
  while (!found.length && phrase.includes(' ') && MODIFIERS.has(phrase.split(' ')[0])) {
    phrase = phrase.split(' ').slice(1).join(' ');
    found = m.byKey.get(phrase) || [];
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
