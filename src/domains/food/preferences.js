// Diet, allergies and dislikes: one small record for the household, used wherever food is
// suggested or planned (docs/DATA-MODEL.md, phase 8).
//
//   preferences  id 'preferences' in the food domain: { diet[], allergies[], dislikes[] }
//
// Allergies and the diet are hard rules: a recipe whose name or ingredients contain one is left
// out of suggestions and flagged on the plan. Dislikes are soft: suggestions lean away from them.
// Words are matched by what an ingredient is ("dairy" finds butter and parmesan but not peanut
// butter or coconut milk), on whole words, ignoring case, accents and plurals. Anything that is
// not a known group ("cilantro", "mushrooms", "kiwi") is matched as its own word. A note in
// brackets says who it is for ("shellfish (Sam)") and is not matched.
//
// The record is owner-only: never shown on share pages. Reads cost nothing extra where a tool
// already loads recipes: the record is read in the same query (`withPrefs`, a list of both types,
// or its id added to a getMany).
import { fold } from '../../core/search.js';

export const PREFS_ID = 'preferences';
export const PREFS_TYPE = 'preferences';
export const PREF_FIELDS = ['diet', 'allergies', 'dislikes'];

// Ingredient words of each group, and phrases that contain one but are not it.
const MEAT = [
  'beef', 'pork', 'chicken', 'turkey', 'lamb', 'mutton', 'veal', 'duck', 'goose', 'goat', 'venison', 'bison', 'rabbit',
  'bacon', 'ham', 'sausage', 'chorizo', 'salami', 'pepperoni', 'prosciutto', 'pancetta', 'brisket', 'steak', 'rib', 'ribeye',
  'sirloin', 'tenderloin', 'meatball', 'meat', 'mince', 'carnitas', 'birria', 'barbacoa', 'pastrami', 'jerky', 'hot dog', 'hamburger',
  'gelatin', 'lard', 'bone broth', 'oxtail', 'liver', 'chicharron', 'pozole', 'pho', 'carne asada', 'al pastor',
];
const FISH = [
  'fish', 'salmon', 'tuna', 'cod', 'tilapia', 'halibut', 'trout', 'sardine', 'anchovy', 'anchovies', 'mackerel', 'mahi',
  'bass', 'snapper', 'catfish', 'haddock', 'swordfish', 'bonito', 'dashi', 'eel', 'unagi', 'sushi', 'sashimi', 'poke',
  'caesar', 'worcestershire', 'lox',
];
const SHELLFISH = [
  'shrimp', 'prawn', 'crab', 'lobster', 'scallop', 'clam', 'mussel', 'oyster', 'crawfish', 'crayfish', 'langoustine',
  'shellfish', 'seafood', 'calamari', 'squid', 'octopus',
];
const GROUPS = {
  peanut: { words: ['peanut', 'groundnut', 'satay'] },
  'tree nut': {
    words: ['almond', 'cashew', 'walnut', 'pecan', 'pistachio', 'hazelnut', 'macadamia', 'pine nut', 'brazil nut', 'praline', 'marzipan', 'nutella', 'pesto', 'nut'],
    except: ['nutmeg', 'coconut', 'butternut', 'water chestnut', 'nutritional yeast', 'peanut', 'doughnut', 'donut'],
  },
  shellfish: { words: SHELLFISH },
  fish: { words: FISH, except: ['fish sauce free'] },
  dairy: {
    words: ['milk', 'butter', 'cheese', 'cream', 'yogurt', 'yoghurt', 'ghee', 'parmesan', 'mozzarella', 'cheddar', 'feta', 'ricotta', 'mascarpone', 'paneer', 'buttermilk', 'whey', 'queso', 'cotija', 'brie', 'gouda', 'provolone', 'gruyere', 'burrata', 'halloumi', 'tzatziki', 'raita', 'alfredo', 'lassi', 'kefir', 'custard', 'creme fraiche', 'half and half'],
    except: ['peanut butter', 'almond butter', 'cashew butter', 'nut butter', 'apple butter', 'cocoa butter', 'shea butter', 'sunflower butter', 'coconut milk', 'coconut cream', 'almond milk', 'oat milk', 'soy milk', 'rice milk', 'cashew milk', 'cream of tartar', 'vegan', 'dairy free', 'non dairy', 'butternut', 'butter bean', 'butter lettuce', 'ice cream bean'],
  },
  egg: { words: ['egg', 'mayonnaise', 'mayo', 'meringue', 'aioli', 'frittata', 'omelet', 'omelette', 'quiche', 'carbonara'], except: ['eggplant', 'egg free', 'vegan mayo'] },
  gluten: {
    words: ['flour', 'bread', 'pasta', 'spaghetti', 'noodle', 'wheat', 'barley', 'rye', 'couscous', 'bulgur', 'farro', 'semolina', 'seitan', 'panko', 'breadcrumb', 'crouton', 'tortilla', 'pita', 'naan', 'bun', 'bagel', 'cracker', 'soy sauce', 'beer', 'dough', 'penne', 'macaroni', 'linguine', 'fettuccine', 'lasagna', 'gnocchi', 'orzo', 'ramen', 'udon', 'pizza', 'pie crust', 'biscuit', 'croissant', 'brioche', 'tempura', 'dumpling', 'wonton', 'roux', 'malt'],
    except: ['rice flour', 'almond flour', 'coconut flour', 'corn flour', 'cornflour', 'chickpea flour', 'tapioca flour', 'corn tortilla', 'rice noodle', 'glass noodle', 'rice paper', 'gluten free', 'buckwheat', 'tamari', 'rice bread'],
  },
  soy: { words: ['soy', 'soya', 'tofu', 'edamame', 'miso', 'tempeh', 'tamari'] },
  sesame: { words: ['sesame', 'tahini', 'hummus', 'halva', 'furikake'] },
  meat: { words: MEAT, except: ['vegetable broth', 'veggie', 'plant based', 'impossible', 'beyond meat', 'vegan', 'vegetarian', 'mushroom steak', 'cauliflower steak', 'jackfruit'] },
  pork: { words: ['pork', 'bacon', 'ham', 'chorizo', 'salami', 'pepperoni', 'prosciutto', 'pancetta', 'lard', 'carnitas', 'chicharron', 'al pastor', 'hot dog', 'sausage', 'gelatin'], except: ['turkey bacon', 'chicken sausage', 'turkey sausage', 'beef sausage'] },
  alcohol: { words: ['wine', 'beer', 'rum', 'vodka', 'whiskey', 'bourbon', 'sake', 'mirin', 'brandy', 'tequila', 'liqueur', 'sherry', 'marsala', 'cognac'], except: ['wine vinegar', 'rice vinegar'] },
  honey: { words: ['honey'] },
};

// What the owner may say, as groups.
const ALLERGY_ALIASES = {
  peanut: ['peanut'], peanuts: ['peanut'], groundnut: ['peanut'],
  nut: ['peanut', 'tree nut'], nuts: ['peanut', 'tree nut'], 'tree nut': ['tree nut'], 'tree nuts': ['tree nut'],
  shellfish: ['shellfish'], crustacean: ['shellfish'], seafood: ['shellfish', 'fish'], fish: ['fish'],
  dairy: ['dairy'], milk: ['dairy'], lactose: ['dairy'], egg: ['egg'], eggs: ['egg'],
  gluten: ['gluten'], wheat: ['gluten'], celiac: ['gluten'], coeliac: ['gluten'],
  soy: ['soy'], soya: ['soy'], sesame: ['sesame'], pork: ['pork'], alcohol: ['alcohol'],
};
// Diets that rule things out. Others (keto, low carb, paleo...) are kept and shown, not matched.
export const DIETS = {
  vegetarian: ['meat', 'fish', 'shellfish'],
  vegan: ['meat', 'fish', 'shellfish', 'dairy', 'egg', 'honey'],
  pescatarian: ['meat'],
  'gluten free': ['gluten'],
  'dairy free': ['dairy'],
  'nut free': ['peanut', 'tree nut'],
  'egg free': ['egg'],
  halal: ['pork', 'alcohol'],
  kosher: ['pork', 'shellfish'],
  'no pork': ['pork'],
  'no alcohol': ['alcohol'],
};
const DIET_ALIASES = { veggie: 'vegetarian', 'plant based': 'vegan', pescetarian: 'pescatarian', gf: 'gluten free', celiac: 'gluten free', 'lactose free': 'dairy free', 'no meat': 'vegetarian' };

const norm = (s) => fold(s).replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

/** The word or phrase as a regexp on whole words, plurals allowed ("egg" finds "eggs", "anchovy" "anchovies"). */
const wordRe = (w) => new RegExp(`(?:^| )${w.replace(/y$/, '(?:y|ie)')}(?:s|es)?(?= |$)`);
const compiled = new Map();
function matcher(group) {
  if (!compiled.has(group)) {
    const g = GROUPS[group];
    compiled.set(group, g ? { res: g.words.map((w) => wordRe(norm(w))), except: (g.except || []).map((w) => wordRe(norm(w))) } : { res: [wordRe(norm(group))], except: [] });
  }
  return compiled.get(group);
}

/** Does this text (an ingredient, a dish or recipe name) contain something of the group? */
export function hasGroup(text, group) {
  let t = ` ${norm(text)} `.replace(/\s+/g, ' ').trim();
  if (!t) return false;
  const m = matcher(group);
  for (const re of m.except) t = t.replace(new RegExp(re.source, 'g'), ' ').replace(/\s+/g, ' ').trim();
  return m.res.some((re) => re.test(t));
}

/** "Peanuts", "tree nuts (Sam)" -> the groups to check, each named as the owner said it (dislikes too: "seafood", "olives"). */
function allergyGroups(list) {
  return (list || []).flatMap((a) => {
    const k = norm(a);
    if (!k) return [];
    const groups = ALLERGY_ALIASES[k] || ALLERGY_ALIASES[k.replace(/ allergy$/, '')] || (GROUPS[k] ? [k] : [k.replace(/s$/, '')]);
    return groups.map((g) => ({ group: g, said: String(a).trim() }));
  });
}

export function dietName(d) {
  const k = norm(d).replace(/-/g, ' ');
  return DIET_ALIASES[k] || k;
}

/**
 * What in these texts goes against the preferences: { allergy: ['peanuts'], diet: ['vegetarian'],
 * dislike: ['cilantro'] } (only the kinds with a hit), or null. `texts`: a recipe's name and
 * ingredient keys, or a dish name.
 */
export function conflicts(prefs, texts) {
  if (!prefs) return null;
  const list = (texts || []).filter(Boolean);
  if (!list.length) return null;
  const hit = (group) => list.some((t) => hasGroup(t, group));
  const out = {};
  const add = (kind, said) => {
    const l = (out[kind] ||= []);
    if (!l.includes(said)) l.push(said);
  };
  for (const { group, said } of allergyGroups(prefs.allergies)) if (hit(group)) add('allergy', said);
  for (const d of prefs.diet || []) if (DIETS[dietName(d)]?.some(hit)) add('diet', String(d).trim());
  for (const { group, said } of allergyGroups(prefs.dislikes)) if (hit(group)) add('dislike', said);
  return Object.keys(out).length ? out : null;
}

/** The texts of a recipe that preferences are checked against: its name and ingredient keys. */
export const recipeTexts = (r) => [r.name, ...(r.keys || []), ...(!r.keys?.length && r.ingredients ? r.ingredients : [])];

/** Is it ruled out (an allergy or the diet)? */
export const isHard = (c) => Boolean(c && (c.allergy || c.diet));

/** "allergy: peanuts; not vegetarian; dislike: cilantro", for a flag on a recipe. */
export function conflictText(c) {
  if (!c) return undefined;
  return [c.allergy && `allergy: ${c.allergy.join(', ')}`, c.diet && `not ${c.diet.join(', ')}`, c.dislike && `dislike: ${c.dislike.join(', ')}`].filter(Boolean).join('; ');
}

const hasAny = (p) => Boolean(p && PREF_FIELDS.some((k) => p[k]?.length));

/** The record's lists only, or null when nothing is set. */
export function prefsOf(rec) {
  if (!hasAny(rec)) return null;
  return Object.fromEntries(PREF_FIELDS.filter((k) => rec[k]?.length).map((k) => [k, rec[k]]));
}

/** One line for answers: "Diet: vegetarian. Allergies: peanuts. Dislikes: cilantro." */
export function prefsLine(p) {
  if (!hasAny(p)) return undefined;
  return [p.diet?.length && `Diet: ${p.diet.join(', ')}.`, p.allergies?.length && `Allergies: ${p.allergies.join(', ')}.`, p.dislikes?.length && `Dislikes: ${p.dislikes.join(', ')}.`].filter(Boolean).join(' ');
}

/** The preferences record, or null. One query; prefer reading it with the recipes (see top). */
export async function getPrefs(store) {
  return prefsOf(await store.get('food', PREFS_ID));
}

/** Recipes and the preferences in one query: a list of both types. */
export async function recipesWithPrefs(store, { fields, where } = {}) {
  const all = await store.list('food', { type: ['recipe', PREFS_TYPE], where, fields: fields ? [...fields, ...PREF_FIELDS] : undefined, all: true });
  const prefsRec = all.find((r) => r.type === PREFS_TYPE);
  const recipes = all.filter((r) => r.type === 'recipe');
  return { recipes, prefs: prefsOf(prefsRec) };
}

const LIST_LIMIT = 20;
const cleanList = (v) => [...new Map((Array.isArray(v) ? v : String(v ?? '').split(/[,;\n]/)).map((x) => String(x).trim().slice(0, 60)).filter(Boolean).map((x) => [norm(x), x])).values()];

/**
 * The record after a change: `input` is { diet?, allergies?, dislikes?, mode: add|remove|replace }
 * (default add). Lists are names; a diet is stored by its usual name ("veggie" is vegetarian).
 */
export function changePrefs(current, input) {
  const mode = input.mode || 'add';
  if (!['add', 'remove', 'replace'].includes(mode)) throw new Error('mode must be add, remove or replace');
  const next = { diet: [...(current?.diet || [])], allergies: [...(current?.allergies || [])], dislikes: [...(current?.dislikes || [])] };
  for (const k of PREF_FIELDS) {
    if (input[k] === undefined) continue;
    let given = cleanList(input[k]);
    if (k === 'diet') given = given.map(dietName);
    const keyOf = (x) => (k === 'diet' ? dietName(x) : norm(x).replace(/s$/, ''));
    if (mode === 'replace') next[k] = given;
    else if (mode === 'add') for (const g of given) { if (!next[k].some((x) => keyOf(x) === keyOf(g))) next[k].push(g); }
    else next[k] = next[k].filter((x) => !given.some((g) => keyOf(g) === keyOf(x)));
    next[k] = next[k].slice(0, LIST_LIMIT);
  }
  return next;
}
