// Store sections for the grocery list, guessed from an item's name. Display only: nothing is
// stored, so a wrong guess just puts an item under another heading.
//
// Sections are in the order most stores are walked. The longest matching phrase wins
// ("peanut butter" is pantry, "butter" is dairy). On a tie, the more specific section wins
// (see PRIORITY): "frozen berries" is frozen, "chicken broth" is pantry.

export const AISLES = [
  ['Produce', 'apple avocado banana basil berry blueberry strawberry raspberry broccoli cabbage carrot cauliflower celery cilantro cucumber garlic ginger grape herb jalapeno kale lemon lettuce lime mango mint mushroom onion orange parsley pear potato romaine scallion shallot spinach squash tomato zucchini green-onion sweet-potato bell-pepper lettuce corn-on-the-cob fruit vegetable-medley salad peach plum cherry melon watermelon pineapple asparagus beet radish leek arugula'],
  ['Bakery & bread', 'bread bun bagel baguette roll tortilla pita naan croissant muffin sourdough english-muffin'],
  ['Meat & seafood', 'beef chicken pork turkey lamb bacon sausage ham steak salmon tuna-steak shrimp fish cod tilapia fillet thigh breast ground-beef ground-turkey chorizo meatball'],
  ['Dairy & eggs', 'milk butter cheese cheddar mozzarella parmesan yogurt cream sour-cream egg half-and-half cream-cheese cottage-cheese'],
  ['Frozen', 'frozen ice-cream ice'],
  ['Pantry', 'rice pasta spaghetti noodle flour sugar oat oatmeal cereal bean lentil chickpea broth stock can canned tomato-sauce tomato-paste diced-tomato crushed-tomato baking-powder baking-soda yeast honey syrup peanut-butter jam jelly coconut-milk quinoa breadcrumb cracker vanilla dried cornstarch chocolate-chip'],
  ['Spices & sauces', 'salt black-pepper pepper cumin paprika oregano cinnamon chili-powder garlic-powder onion-powder spice seasoning soy-sauce sauce oil olive-oil vinegar ketchup mustard mayo mayonnaise salsa sriracha dressing'],
  ['Snacks', 'chip cookie snack popcorn pretzel nut almond granola'],
  ['Drinks', 'water sparkling-water juice soda coffee tea beer wine kombucha'],
  ['Household', 'paper-towel towel toilet-paper tissue soap dish-soap detergent sponge trash-bag foil plastic-wrap napkin battery shampoo toothpaste'],
].map(([name, words]) => [name, words.split(/\s+/).map((w) => w.replace(/-/g, ' '))]);

// Which section wins when two match equally well.
const PRIORITY = ['Household', 'Frozen', 'Pantry', 'Spices & sauces', 'Drinks', 'Snacks', 'Meat & seafood', 'Dairy & eggs', 'Bakery & bread', 'Produce'];

export const OTHER = 'Other';
const CANNED = /\b(?:cans?|tins?|jars?)\b/i;

const singular = (w) => (w.length > 3 && !/ss$/.test(w) ? w.replace(/(?:ies)$/, 'y').replace(/(?:oes|ches|shes)$/, (m) => m.slice(0, -2)).replace(/s$/, '') : w);
const words = (s) => String(s ?? '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean).map(singular);

/** The store section for a grocery item. */
export function aisleOf(name, quantity) {
  if (CANNED.test(String(quantity ?? ''))) return 'Pantry';
  const have = ` ${words(name).join(' ')} `;
  let best = OTHER;
  let bestLen = 0;
  for (const [aisle, keys] of AISLES) {
    for (const k of keys) {
      const phrase = words(k).join(' ');
      const len = phrase.split(' ').length;
      if (!have.includes(` ${phrase} `)) continue;
      if (len > bestLen || (len === bestLen && PRIORITY.indexOf(aisle) < PRIORITY.indexOf(best))) {
        best = aisle;
        bestLen = len;
      }
    }
  }
  return best;
}

/** Items grouped by store section, in store order: [{ aisle, items }]. Keeps each group's item order. */
export function byAisle(items) {
  const groups = new Map([...AISLES.map(([a]) => [a, []]), [OTHER, []]]);
  for (const item of items) groups.get(aisleOf(item.name, item.quantity)).push(item);
  return [...groups].filter(([, list]) => list.length).map(([aisle, list]) => ({ aisle, items: list }));
}
