// Recipe scaling: a plan entry's servings against the recipe's servings scales its ingredient
// amounts, in the meal plan and in the grocery list built from it. Only an amount written as a
// number at the start of a line (or of a quantity) is scaled: "1 1/2 cups", "2-3", "½ tsp", "a
// pinch" (one). A size in brackets after the amount ("1 (14 oz) can") is the size of each one and
// stays; an amount in brackets after a unit ("2 cups (300 g)") is scaled too. Anything else is
// never guessed: the text stays as it was, marked "(×2)" when it holds a number ("juice of 1 lime").

const UNI = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875 };
const NUM = '(?:\\d+\\s+\\d+\\/\\d+|\\d+\\/\\d+|\\d*\\s*[¼½¾⅓⅔⅛⅜⅝⅞]|\\d+(?:[.,]\\d+)?)';
const LEAD = new RegExp(`^(\\s*)(${NUM}|an?(?=\\s))(\\s*(?:-|–|to)\\s*(${NUM}))?`, 'i');
const IN_BRACKETS = new RegExp(`\\((${NUM})(\\s*[a-zA-Z]+[^)]*)\\)`, 'g');

/** "1 1/2" -> 1.5, "½" -> 0.5, "2,5" -> 2.5, "a" -> 1. */
function value(s) {
  const t = String(s).trim().toLowerCase();
  if (t === 'a' || t === 'an') return 1;
  const uni = /^(\d*)\s*([¼½¾⅓⅔⅛⅜⅝⅞])$/.exec(t);
  if (uni) return Number(uni[1] || 0) + UNI[uni[2]];
  const mixed = /^(\d+)\s+(\d+)\/(\d+)$/.exec(t);
  if (mixed) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
  const frac = /^(\d+)\/(\d+)$/.exec(t);
  if (frac) return Number(frac[1]) / Number(frac[2]);
  return Number(t.replace(',', '.'));
}

const NICE = [[0, ''], [1 / 8, '1/8'], [1 / 4, '1/4'], [1 / 3, '1/3'], [1 / 2, '1/2'], [2 / 3, '2/3'], [3 / 4, '3/4'], [1, '']];

/** A cooking amount: 1.5 -> "1 1/2", 0.25 -> "1/4", 2.4 -> "2.4". */
export function fmtAmount(n) {
  if (!(n > 0)) return '0';
  const whole = Math.floor(n);
  const frac = n - whole;
  for (const [v, label] of NICE) {
    if (Math.abs(frac - v) < 0.02) {
      const w = v === 1 ? whole + 1 : whole;
      return label ? (w ? `${w} ${label}` : label) : String(w);
    }
  }
  return String(Math.round(n * 100) / 100);
}

// Unit words that change with the amount (abbreviations like tbsp, oz, lb, g never do).
const PLURAL = {
  cup: 'cups', tablespoon: 'tablespoons', teaspoon: 'teaspoons', pound: 'pounds', ounce: 'ounces', clove: 'cloves', can: 'cans',
  tin: 'tins', jar: 'jars', package: 'packages', packet: 'packets', slice: 'slices', stick: 'sticks', sprig: 'sprigs', stalk: 'stalks',
  piece: 'pieces', bag: 'bags', bottle: 'bottles', box: 'boxes', quart: 'quarts', pint: 'pints', fillet: 'fillets', breast: 'breasts',
  thigh: 'thighs', head: 'heads', bunch: 'bunches', pinch: 'pinches', dash: 'dashes', handful: 'handfuls', liter: 'liters',
  litre: 'litres', gram: 'grams', kilogram: 'kilograms', cube: 'cubes', leaf: 'leaves', sheet: 'sheets', link: 'links',
};
const SINGULAR = Object.fromEntries(Object.entries(PLURAL).map(([s, p]) => [p, s]));

/** The unit word right after an amount, made to agree with the new amount. */
function agree(rest, amount) {
  return rest.replace(/^(\s*(?:\([^)]*\)\s*)?)([A-Za-z]+)\b/, (all, pre, word) => {
    const w = word.toLowerCase();
    const to = amount > 1 ? PLURAL[w] : SINGULAR[w];
    if (!to) return all;
    return pre + (word[0] === word[0].toUpperCase() ? to[0].toUpperCase() + to.slice(1) : to);
  });
}

/**
 * Text with its leading amount scaled: "2 cups (300 g) rice" x2 -> "4 cups (600 g) rice".
 * Returns null when it has no leading amount.
 */
function scaleLead(text, factor) {
  const m = LEAD.exec(text);
  if (!m) return null;
  const a = value(m[2]) * factor;
  const b = m[4] !== undefined ? value(m[4]) * factor : undefined;
  if (!Number.isFinite(a) || (b !== undefined && !Number.isFinite(b))) return null;
  let rest = text.slice(m[0].length);
  // A size in brackets right after the amount is each one's size: it stays.
  const sizeFirst = /^\s*\(/.test(rest);
  if (!sizeFirst) rest = rest.replace(IN_BRACKETS, (all, n, unit) => `(${fmtAmount(value(n) * factor)}${unit})`);
  rest = agree(rest, b ?? a);
  const range = b === undefined ? '' : /\s/.test(fmtAmount(a) + fmtAmount(b)) ? ` to ${fmtAmount(b)}` : `-${fmtAmount(b)}`;
  return `${m[1]}${fmtAmount(a)}${range}${rest}`;
}

/** An ingredient line scaled by factor (see the top of this file). */
export function scaleLine(line, factor) {
  const text = String(line ?? '');
  if (!factor || factor === 1) return text;
  const scaled = scaleLead(text, factor);
  if (scaled !== null) return scaled;
  return /\d|[¼½¾⅓⅔⅛⅜⅝⅞]/.test(text) ? `${text} (×${fmtAmount(factor)})` : text;
}

/** A grocery quantity ("2 cups", "1 (14 oz) can") scaled; undefined stays undefined. */
export function scaleQuantity(quantity, factor) {
  if (!quantity || !factor || factor === 1) return quantity;
  return scaleLead(quantity, factor) ?? `${quantity} (×${fmtAmount(factor)})`;
}

/** How much a plan entry scales its recipe: its servings over the recipe's, or 1 when either is unknown. */
export function planFactor(planServings, recipeServings) {
  const p = Number(planServings);
  const r = Number(recipeServings);
  if (!(p > 0) || !(r > 0) || p === r) return 1;
  return Math.round((p / r) * 1000) / 1000;
}

/** "×2 (8 servings)" for answers and pages. */
export const scaleLabel = (factor, servings) => `×${fmtAmount(factor)}${servings ? ` (${servings} servings)` : ''}`;
