// Ingredient parsing and matching for the kitchen domain. Deliberately simple: it groups the
// same ingredient across recipes ("2 onions" + "1 onion, diced") but never converts units.

const FRACTIONS = '¼½¾⅓⅔⅛⅜⅝⅞';
const UNITS = [
  'cups?', 'c', 'tablespoons?', 'tbsps?', 'tbs', 'tbsp', 'teaspoons?', 'tsps?', 'grams?', 'g', 'kilograms?', 'kgs?',
  'ounces?', 'oz', 'pounds?', 'lbs?', 'milliliters?', 'millilitres?', 'ml', 'liters?', 'litres?', 'l', 'cloves?',
  'cans?', 'tins?', 'jars?', 'packages?', 'pkgs?', 'packets?', 'bunch(?:es)?', 'heads?', 'pinch(?:es)?', 'dash(?:es)?',
  'handfuls?', 'slices?', 'sticks?', 'sprigs?', 'stalks?', 'pieces?', 'bags?', 'bottles?', 'boxes?', 'quarts?', 'qt',
  'pints?', 'pt', 'fillets?', 'breasts?', 'thighs?', 'dozen',
].join('|');
const AMOUNT = `(?:\\d+(?:[.,/]\\d+)?|[${FRACTIONS}]|an?(?=\\s))`;
const LEAD = new RegExp(
  `^\\s*((?:${AMOUNT}\\s*(?:(?:-|to)\\s*${AMOUNT})?\\s*)+)?(?:\\(([^)]*)\\)\\s*)?(?:((?:${UNITS})\\.?)\\s+)?(?:\\(([^)]*)\\)\\s*)?(?:of\\s+)?(.*)$`,
  'i'
);
// Words that describe preparation or size, not what to buy.
const PREP = new Set([
  'chopped', 'diced', 'minced', 'sliced', 'grated', 'shredded', 'crushed', 'fresh', 'freshly', 'finely', 'roughly',
  'thinly', 'large', 'small', 'medium', 'ripe', 'peeled', 'cubed', 'halved', 'quartered', 'beaten', 'softened',
  'melted', 'packed', 'heaping', 'level', 'about', 'approximately', 'optional', 'divided', 'ground',
]);

function singular(word) {
  if (word.length <= 3 || /ss$|us$|is$/.test(word)) return word;
  if (/ies$/.test(word)) return word.slice(0, -3) + 'y';
  if (/(?:oes|ches|shes|xes|sses)$/.test(word)) return word.slice(0, -2);
  if (/s$/.test(word)) return word.slice(0, -1);
  return word;
}

/** The part of an ingredient name used to group and match: "Yellow Onions, diced" -> "yellow onion". */
export function ingredientKey(name) {
  const words = String(name ?? '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/\([^)]*\)/g, ' ')
    .split(/,|;| - | for | to taste| plus /)[0]
    .replace(/[^a-z0-9\s'-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !PREP.has(w));
  if (!words.length) return '';
  words[words.length - 1] = singular(words[words.length - 1]);
  return words.join(' ');
}

/**
 * Split an ingredient line into what to buy and how much.
 * "2 cups (300 g) basmati rice, rinsed" -> { name: "basmati rice", quantity: "2 cups (300 g)", key: "basmati rice" }
 */
export function parseIngredient(line) {
  const text = String(line ?? '').replace(/\s+/g, ' ').trim();
  const m = LEAD.exec(text);
  let quantity = '';
  let name = text;
  if (m && m[5] && (m[1] || m[3])) {
    quantity = [m[1]?.trim(), m[2] ? `(${m[2]})` : '', m[3]?.trim(), m[4] ? `(${m[4]})` : ''].filter(Boolean).join(' ');
    name = m[5].trim();
  }
  if (/^an?$/i.test(quantity)) quantity = '1';
  const key = ingredientKey(name);
  // Show what to buy, not how to prepare it ("onion, diced" -> "onion").
  const short = name.split(/,| - /)[0].trim();
  return { name: short || name, quantity: quantity || undefined, key };
}

/** True when a pantry staple covers this ingredient: "olive oil" covers "extra virgin olive oil". */
export function pantryCovers(staples, key) {
  if (!key) return false;
  return staples.some((s) => s === key || key.endsWith(' ' + s));
}

/** Join two quantities for the same item: "2 cups" + "1 cup" -> "2 cups + 1 cup". */
export function addQuantity(a, b) {
  if (!a) return b;
  if (!b) return a;
  return `${a} + ${b}`;
}

export const MEALS = ['breakfast', 'lunch', 'dinner', 'snack'];
export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function weekday(day) {
  return WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()];
}

/** The keys of a recipe's ingredient lines, each once: what deal matching and shared-ingredient checks use. */
export function ingredientKeys(lines) {
  const keys = [];
  for (const line of lines || []) {
    const { key } = parseIngredient(line);
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}
