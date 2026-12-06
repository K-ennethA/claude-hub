// The pantry, item prices and the grocery budget (phase 8). Used by kitchen_groceries, the meal
// plan, food_recommend {mode:"cook"} and the kitchen page.
//
// Pantry records (domain 'kitchen', a small catalog, read whole):
//   pantry { name, key, qty?, unit?, expires?, opened?, out? }
// A record with no qty is a staple ("salt": always there). qty and unit say how much is left
// ("12 eggs", "2 lb"), expires is the use-by day and opened the day it was opened. `out: true` is
// used up: it no longer keeps the item off the grocery list, and the item went on the list when
// it ran out. Buying it again (checking it off the list, or pantry_add) restocks it.
//
// Prices: a grocery item may carry the owner's `price` (what the line costs). Otherwise its cost
// is estimated from the best matching store deal, only where the units allow it (a weight for a
// per-lb deal, a count or packages for a per-item deal); everything else stays unpriced and the
// estimate says how many items it leaves out. No price is ever made up.
//
// The budget is one record: budget { weekly } (id kb_budget), compared with the list's estimate.

import { ToolError } from '../../core/tools.js';
import { dealsFor, sameIngredient, recipeKeys } from './deals.js';
import { weekday } from './lib.js';

export const BUDGET_ID = 'kb_budget';
/** Items whose use-by day is this many days away or less (or past) are "use soon". */
export const SOON_DAYS = 4;
/** At most this many use-soon items in a tool's answer. */
export const SOON_SHOWN = 8;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const round2 = (n) => Math.round(n * 100) / 100;
export const money = (n) => `$${n.toFixed(2)}`;

// ---------------------------------------------------------------- amounts

const FRAC = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875 };
const UNIT_OF = {
  lb: 'lb', lbs: 'lb', pound: 'lb', oz: 'oz', ounce: 'oz', g: 'g', gram: 'g', kg: 'kg', kilogram: 'kg', kilo: 'kg',
  cup: 'cup', c: 'cup', tablespoon: 'tbsp', tbsp: 'tbsp', tbs: 'tbsp', teaspoon: 'tsp', tsp: 'tsp', ml: 'ml', milliliter: 'ml', millilitre: 'ml',
  l: 'l', liter: 'l', litre: 'l', gallon: 'gallon', gal: 'gallon', quart: 'quart', qt: 'quart', pint: 'pint', pt: 'pint',
  can: 'can', tin: 'can', jar: 'jar', bag: 'bag', bottle: 'bottle', box: 'box', package: 'package', pkg: 'package', packet: 'package', pack: 'package',
  bunch: 'bunch', head: 'head', carton: 'carton', loaf: 'loaf', tub: 'tub', container: 'container', dozen: 'dozen', clove: 'clove', slice: 'slice',
  stick: 'stick', sprig: 'sprig', stalk: 'stalk', piece: 'piece', fillet: 'fillet', breast: 'breast', thigh: 'thigh', pinch: 'pinch', dash: 'dash', handful: 'handful',
};
// Units you buy one of: a per-item deal prices one of these.
const PACKAGES = new Set(['can', 'jar', 'bag', 'bottle', 'box', 'package', 'carton', 'loaf', 'tub', 'container', 'bunch', 'head', 'gallon']);
const TO_LB = { lb: 1, oz: 1 / 16, g: 1 / 453.592, kg: 2.20462 };

/** "lbs." -> "lb", "Cans" -> "can"; unknown words come back singular, lowercase. */
export function unitOf(word) {
  const w = String(word ?? '').toLowerCase().replace(/\.$/, '').trim();
  if (!w) return undefined;
  if (UNIT_OF[w]) return UNIT_OF[w];
  const one = /(?:ches|shes|xes)$/.test(w) ? w.slice(0, -2) : /s$/.test(w) ? w.slice(0, -1) : w;
  return UNIT_OF[one] || one;
}

/** "1 1/2" -> 1.5, "½" -> 0.5, "a" -> 1; null when it is not a plain number (a range, words). */
function number(s) {
  const t = String(s ?? '').trim();
  if (/^an?$/i.test(t)) return 1;
  let total = 0;
  let any = false;
  for (const part of t.split(/\s+/)) {
    let m;
    if ((m = /^(\d+)?([¼½¾⅓⅔⅛⅜⅝⅞])$/.exec(part))) total += Number(m[1] || 0) + FRAC[m[2]];
    else if ((m = /^(\d+)\/(\d+)$/.exec(part)) && Number(m[2])) total += Number(m[1]) / Number(m[2]);
    else if (/^\d+(?:[.,]\d+)?$/.test(part)) total += Number(part.replace(',', '.'));
    else return null;
    any = true;
  }
  return any ? total : null;
}

const NUM = '(?:\\d+(?:[.,]\\d+)?|\\d+\\/\\d+|\\d*[¼½¾⅓⅔⅛⅜⅝⅞])';
const TERM = new RegExp(`^\\s*(${NUM}(?:\\s+${NUM})?|an?)\\s*(?:\\(([^)]*)\\)\\s*)?(?:([a-zA-Z]+\\.?)\\s*)?(?:\\(([^)]*)\\))?\\s*$`);

function term(text) {
  const m = TERM.exec(text);
  if (!m) return null;
  const qty = number(m[1]);
  if (qty === null) return null;
  const out = { qty, unit: unitOf(m[3]) };
  const inner = m[2] || m[4];
  const alt = inner && TERM.exec(inner);
  if (alt && alt[3]) {
    const q = number(alt[1]);
    if (q !== null) out.alt = { qty: q, unit: unitOf(alt[3]) };
  }
  return out;
}

/**
 * A quantity from the list or the owner as { qty, unit?, alt? }: "2 lb" -> {2, lb}, "12" -> {12},
 * "2 cups (300 g)" -> {2, cup, alt: {300, g}}, "1 + 1" -> {2}. null when it is not that simple
 * ("2-3", "1 cup + 2 tbsp", "some").
 */
export function parseAmount(text) {
  if (text === undefined || text === null || String(text).trim() === '') return null;
  const parts = String(text).split(/\s\+\s/).map(term);
  if (parts.some((p) => !p)) return null;
  if (parts.some((p) => p.unit !== parts[0].unit)) return null;
  return parts.length === 1 ? parts[0] : { qty: parts.reduce((n, p) => n + p.qty, 0), unit: parts[0].unit };
}

const fmtQty = (n) => String(round2(n));
// Units shown in the plural past one: "2 sticks", "3 bunches" (not "2 lbs" or "8 ozs").
const PLURAL = { box: 'boxes', bunch: 'bunches', pinch: 'pinches', dash: 'dashes', loaf: 'loaves' };
const COUNTED = new Set(['cup', 'gallon', 'quart', 'pint', 'can', 'jar', 'bag', 'bottle', 'package', 'head', 'carton', 'tub', 'container', 'clove', 'slice', 'stick', 'sprig', 'stalk', 'piece', 'fillet', 'breast', 'thigh', 'handful', ...Object.keys(PLURAL)]);
const unitLabel = (qty, unit) => (qty !== 1 && COUNTED.has(unit) ? PLURAL[unit] || `${unit}s` : unit);
export const amountText = (qty, unit) => (qty === undefined ? undefined : unit ? `${fmtQty(qty)} ${unitLabel(qty, unit)}` : fmtQty(qty));

/** The amount in pounds, if it is a weight. */
function pounds(a) {
  if (!a) return null;
  if (TO_LB[a.unit]) return a.qty * TO_LB[a.unit];
  if (a.alt && TO_LB[a.alt.unit]) return a.alt.qty * TO_LB[a.alt.unit];
  return null;
}

// ---------------------------------------------------------------- dates

/** An expiry or opened day: YYYY-MM-DD, today, tomorrow, yesterday, a weekday (the next one), "in 5 days", "2 weeks". */
export function dayInput(v, today, field) {
  const s = String(v ?? '').trim().toLowerCase().replace(/^(?:this|next)\s+/, '');
  if (DATE_RE.test(s)) return s;
  if (s === 'today') return today;
  if (s === 'tomorrow') return addDays(today, 1);
  if (s === 'yesterday') return addDays(today, -1);
  const rel = /^(?:in\s+)?(\d+)\s*(day|week)s?$/.exec(s);
  if (rel) return addDays(today, Number(rel[1]) * (rel[2] === 'week' ? 7 : 1));
  const ago = /^(\d+)\s*(day|week)s?\s+ago$/.exec(s);
  if (ago) return addDays(today, -Number(ago[1]) * (ago[2] === 'week' ? 7 : 1));
  const names = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const i = names.findIndex((d) => d === s || d.slice(0, 3) === s);
  if (i >= 0) return addDays(today, (i - new Date(`${today}T12:00:00Z`).getUTCDay() + 7) % 7);
  throw new ToolError(`${field} must be YYYY-MM-DD, "tomorrow", a weekday or "in 5 days", got "${v}"`);
}

// ---------------------------------------------------------------- the pantry

export const inStock = (p) => !p.out;
/** Keys of what is in the kitchen: these keep items off lists built from the plan. */
export const stockKeys = (pantry) => pantry.filter(inStock).map((p) => p.key);

/** The pantry record for a name or id: same key, else the same ingredient ("eggs" and "large eggs"). */
export function findPantry(pantry, text, key) {
  const t = String(text ?? '').trim();
  return pantry.find((p) => p.id === t) || pantry.find((p) => p.key === key) || (key ? pantry.find((p) => sameIngredient(p.key, key)) : undefined);
}

/** In-stock items with a use-by day within SOON_DAYS (or past), soonest first. */
export function useSoon(pantry, today, days = SOON_DAYS) {
  const until = addDays(today, days);
  return pantry.filter((p) => inStock(p) && p.expires && p.expires <= until).sort((a, b) => a.expires.localeCompare(b.expires) || a.name.localeCompare(b.name));
}

/** "use by Thu 12-03" / "expired Mon 11-30" / "use by today". */
export function expiryText(p, today) {
  if (!p.expires) return undefined;
  const when = p.expires === today ? 'today' : `${weekday(p.expires)} ${p.expires.slice(5)}`;
  return p.expires < today ? `expired ${when}` : `use by ${when}`;
}

/** One pantry item as a short line: "salt", "eggs: 6 left, use by Thu 12-03", "milk: out". */
export function pantryLine(p, today) {
  if (p.out) return `${p.name}: out`;
  const bits = [p.qty !== undefined && `${amountText(p.qty, p.unit)} left`, expiryText(p, today), p.opened && `opened ${p.opened.slice(5)}`].filter(Boolean);
  return bits.length ? `${p.name}: ${bits.join(', ')}` : p.name;
}

/** Days until the use-by day (negative: past). */
export const daysLeft = (p, today) => (p.expires ? daysBetween(today, p.expires) : undefined);

/**
 * Use-soon items with the planned meals that use them, for kitchen_meal_plan:
 * "baby spinach (10 oz): use by Wed 12-02, in Bibimbap (Thu)" or "...: not in the plan".
 */
export function useSoonLines(soon, planned, today) {
  const ahead = planned.filter((x) => x.date >= today);
  return soon.map((p) => {
    const uses = ahead.filter((x) => recipeKeys(x.recipe).some((k) => sameIngredient(k, p.key)));
    const amount = p.qty !== undefined ? ` (${amountText(p.qty, p.unit)})` : '';
    const when = (x) => `${weekday(x.date)}${x.date > p.expires ? ', after its use-by' : ''}`;
    const where = uses.length ? `in ${uses.slice(0, 2).map((x) => `${x.recipe.name} (${when(x)})`).join(', ')}` : 'not in the plan';
    return `${p.name}${amount}: ${expiryText(p, today)}, ${where}`;
  });
}

/** Ingredient keys of a recipe that use a use-soon item. */
export function usesSoon(recipe, soon) {
  if (!soon.length) return [];
  return recipeKeys(recipe).filter((k) => soon.some((p) => sameIngredient(k, p.key)));
}

// ---------------------------------------------------------------- pantry changes

/** An item to add or use: a line ("12 eggs", "2 lb chicken") or { name, qty?, unit?, expires?, opened? }. */
export function pantryItem(x, parse, today, field) {
  if (x && typeof x === 'object') {
    const parsed = parse(String(x.name ?? x.item ?? ''));
    if (!parsed.key) throw new ToolError(`${field} needs a name`);
    let qty = x.qty ?? x.quantity;
    let unit = x.unit ? unitOf(x.unit) : undefined;
    if (typeof qty === 'string') {
      const a = parseAmount(qty);
      if (!a) throw new ToolError(`${field}.qty must be a number, got "${qty}"`);
      qty = a.qty;
      unit ??= a.unit;
    }
    if (qty === undefined && parsed.quantity) {
      const a = parseAmount(parsed.quantity);
      if (a) {
        qty = a.qty;
        unit ??= a.unit;
      }
    }
    if (qty !== undefined && (!Number.isFinite(qty) || qty < 0)) throw new ToolError(`${field}.qty must be 0 or more`);
    return {
      name: parsed.name, key: parsed.key, qty, unit,
      expires: x.expires ? dayInput(x.expires, today, `${field}.expires`) : x.expires === null ? null : undefined,
      opened: x.opened ? dayInput(x.opened, today, `${field}.opened`) : undefined,
    };
  }
  const parsed = parse(String(x ?? ''));
  const a = parseAmount(parsed.quantity);
  return { name: parsed.name, key: parsed.key, qty: a?.qty, unit: a?.unit, quantity: parsed.quantity };
}

/** What a used amount does to what is left: { left } (same unit), or { mismatch } when the units differ. */
export function usedFrom(p, used) {
  if (p.qty === undefined || used.qty === undefined) return {};
  if ((p.unit || '') !== (used.unit || '')) {
    const a = pounds({ qty: p.qty, unit: p.unit });
    const b = pounds({ qty: used.qty, unit: used.unit });
    if (a === null || b === null) return { mismatch: true };
    return { left: round2((a - b) / TO_LB[p.unit]) };
  }
  return { left: round2(p.qty - used.qty) };
}

// A recipe's measure, not what you buy: "2 tbsp olive oil" on the list still buys a bottle.
const MEASURES = new Set(['cup', 'tbsp', 'tsp', 'ml', 'pinch', 'dash', 'handful', 'clove', 'sprig', 'slice', 'stalk']);

/** The pantry fields a purchase restocks from a grocery item: its amount when it is simple and a buying amount. */
export function boughtAmount(g) {
  const a = parseAmount(g.quantity);
  return a && !MEASURES.has(a.unit) ? { qty: a.qty, unit: a.unit } : {};
}

// ---------------------------------------------------------------- prices and the budget

const SIZE_IN_ITEM = /\b\d+(?:\.\d+)?\s*-?\s*(?:oz|fl|lbs?|ct|count|pk|pack|g|kg|ml|l|gal|qt|pint|dozen|doz)\b|\b(?:bag|box|pack|package|jar|bottle|carton|dozen|loaf|tub|container|clamshell)\b/i;
const COUNT_IN_ITEM = /\b(\d+)\s*(?:ct|count|pk|pack)\b/i;
const WEIGHT_IN_ITEM = /\b(\d+(?:\.\d+)?)\s*-?\s*(lbs?|oz|g|kg)\b/i;

/**
 * What one list item will cost: the owner's price, else from its best deal where units allow.
 * { cost, from: 'yours' | 'deal' } or null. Items without an amount count as one.
 */
export function itemCost(g, deals) {
  if (Number.isFinite(g.price)) return { cost: g.price, from: 'yours' };
  if (!deals?.deals?.length) return null;
  const [d] = dealsFor(g.key, deals);
  if (!d || !Number.isFinite(d.price)) return null;
  const a = g.quantity ? parseAmount(g.quantity) : { qty: 1 };
  if (!a) return null;
  let cost = null;
  if (d.unit === 'lb') {
    const lb = pounds(a);
    if (lb !== null) cost = lb * d.price;
  } else if (SIZE_IN_ITEM.test(d.item)) {
    // A package ("Large Eggs 18 ct", "Crushed Tomatoes 28 oz"): packages named, else as many as the count needs, else one.
    if (a.unit && PACKAGES.has(a.unit)) cost = a.qty * d.price;
    else if (!a.unit) {
      const per = Number(COUNT_IN_ITEM.exec(d.item)?.[1]);
      cost = (per > 0 ? Math.ceil(a.qty / per) : 1) * d.price;
    } else {
      // A weight against a package of known weight ("3 lb" of a "2 lb bag": two bags).
      const w = WEIGHT_IN_ITEM.exec(d.item);
      const need = pounds(a);
      if (w && need !== null) cost = Math.ceil(need / (Number(w[1]) * TO_LB[unitOf(w[2])]) - 1e-9) * d.price;
    }
  } else if (!a.unit || PACKAGES.has(a.unit)) {
    cost = a.qty * d.price; // priced per piece: "Limes 5 for $2", "Red Bell Peppers $0.99 ea"
  }
  return cost === null ? null : { cost: round2(cost), from: 'deal' };
}

/** The estimate for the list (to buy and in the cart): { total, priced, items, yours, from_deals, costs: Map(id -> cost) }. */
export function listEstimate(items, deals) {
  const costs = new Map();
  let total = 0;
  let yours = 0;
  for (const g of items) {
    const c = itemCost(g, deals);
    if (!c) continue;
    costs.set(g.id, c);
    total += c.cost;
    if (c.from === 'yours') yours++;
  }
  return { total: round2(total), priced: costs.size, items: items.length, yours, from_deals: costs.size - yours, costs };
}

/** "$42.50 for 12 of 70 items (8 from deals, 4 yours); 58 have no price". */
export function estimateText(e) {
  if (!e.items) return undefined;
  if (!e.priced) return `no prices yet for the ${e.items} items: set them with price, or save store deals`;
  const from = [e.from_deals && `${e.from_deals} from deals`, e.yours && `${e.yours} yours`].filter(Boolean).join(', ');
  if (e.priced === e.items) return `${money(e.total)} for all ${e.items} items (${from})`;
  return `${money(e.total)} for ${e.priced} of ${e.items} items (${from}); ${e.items - e.priced} have no price, so it is a floor`;
}

/** "$150 a week: the estimate leaves $107.50" / "...is $12.10 over" (+ partial). */
export function budgetText(weekly, e) {
  if (!Number.isFinite(weekly) || weekly <= 0) return undefined;
  const partial = e.priced < e.items;
  const diff = round2(weekly - e.total);
  const vs = diff >= 0 ? `the estimate leaves ${money(diff)}` : `the estimate is ${money(-diff)} over`;
  return `${money(weekly)} a week: ${vs}${partial && diff >= 0 ? ` (before ${e.items - e.priced} unpriced items)` : ''}`;
}
