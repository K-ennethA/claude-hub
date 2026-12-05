// Kitchen: planning what to cook at home and what to buy. Recipes and the cook log live in the
// food domain (food_save_recipe, food_log_cooked); this domain plans them onto days, builds a
// grocery list from the plan, and keeps pantry staples off that list.
//
// Records (domain 'kitchen'):
//   plan     { date, meal: breakfast|lunch|dinner|snack, name, recipe_id?, servings?, notes? }
//   grocery  { name, key, quantity?, checked?, for[] (recipe names it is needed for) }
//   pantry   { name, key }
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { newId } from '../../core/store.js';
import { rankMatches } from '../food/lib.js';
import { parseIngredient, ingredientKey, pantryCovers, addQuantity, MEALS, weekday } from './lib.js';

const D = 'kitchen';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MEAL_ALIASES = { supper: 'dinner', brunch: 'lunch', dessert: 'snack' };

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));
const asList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : String(v).split(/\n|,(?![^(]*\))/)).map((x) => String(x).trim()).filter(Boolean);

function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}

/** YYYY-MM-DD, today, tomorrow, yesterday, or a weekday name (the next one, today included). */
export function planDate(v, ctx, field = 'date') {
  const today = localDate(ctx);
  if (v === undefined || v === null || v === '') return today;
  const s = String(v).trim().toLowerCase().replace(/^(this|next)\s+/, '');
  if (DATE_RE.test(s)) return s;
  if (s === 'today' || s === 'tonight') return today;
  if (s === 'tomorrow') return addDays(today, 1);
  if (s === 'yesterday') return addDays(today, -1);
  const i = DAY_NAMES.findIndex((d) => d === s || d.slice(0, 3) === s);
  if (i >= 0) {
    const now = new Date(`${today}T12:00:00Z`).getUTCDay();
    return addDays(today, (i - now + 7) % 7);
  }
  throw new ToolError(`${field} must be YYYY-MM-DD, "today", "tomorrow" or a weekday name, got "${v}"`);
}

function range(args, ctx) {
  const since = args.since ? planDate(args.since, ctx, 'since') : localDate(ctx);
  const until = args.until ? planDate(args.until, ctx, 'until') : addDays(since, 6);
  if (until < since) throw new ToolError(`until (${until}) is before since (${since})`);
  if ((Date.parse(until) - Date.parse(since)) / 86400000 > 62) throw new ToolError('Plan at most about two months at a time.');
  return { since, until };
}

const recipesOf = (ctx) => ctx.store.list('food', { type: 'recipe' });

function findRecipe(recipes, text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const byId = recipes.find((r) => r.id === t);
  if (byId) return byId;
  const m = rankMatches(recipes, t);
  if (!m.length || m[0].level < 2) return null;
  if (m.length > 1 && m[1].level === m[0].level && m[0].level < 3) return null; // ambiguous: keep as text
  return m[0].rec;
}

function planView(p) {
  return clean({ id: p.id, date: p.date, meal: p.meal, name: p.name, recipe_id: p.recipe_id, servings: p.servings, notes: p.notes });
}

/** Days from since to until with what is planned on each. */
export async function weekPlan(ctx, since, until) {
  const plans = await ctx.store.list(D, { type: 'plan', since, until });
  const days = [];
  for (let d = since; d <= until; d = addDays(d, 1)) {
    const meals = plans
      .filter((p) => p.date === d)
      .sort((a, b) => MEALS.indexOf(a.meal) - MEALS.indexOf(b.meal) || a.created_at.localeCompare(b.created_at))
      .map(planView);
    days.push({ date: d, weekday: weekday(d), meals });
  }
  return { since, until, days, plans };
}

// ---------------------------------------------------------------- kitchen_plan_meals

const planMeals = defineTool({
  name: 'kitchen_plan_meals',
  description:
    'Put meals on the owner\'s meal plan ("plan tacos for Tuesday", "make a dinner plan for this week") or take them off. ' +
    'Each item in add: { date (YYYY-MM-DD, "today", "tomorrow" or a weekday name), meal (default dinner), recipe (a saved recipe name or id, or free text like "leftovers" or "eat out"), servings?, notes? }. ' +
    'Names are matched to saved recipes (food_save_recipe) so their ingredients reach the grocery list. To fill a week, look at food_recommend {mode:"cook"} and kitchen_meal_plan first, and vary cuisines. ' +
    'remove takes plan entry ids (from kitchen_meal_plan). Returns what was planned and the updated days.',
  input: {
    add: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          date: { type: 'string' },
          meal: { type: 'string', enum: MEALS },
          recipe: { type: 'string' },
          servings: { type: 'number' },
          notes: { type: 'string' },
        },
        required: ['recipe'],
      },
      description: 'Meals to plan',
    },
    remove: { type: ['array', 'string'], items: { type: 'string' }, description: 'Plan entry ids to remove' },
  },
  handler: async (args, ctx) => {
    const add = args.add || [];
    const remove = asList(args.remove);
    if (!add.length && !remove.length) throw new ToolError('Pass add (meals to plan) or remove (plan entry ids).');
    const recipes = add.length ? await recipesOf(ctx) : [];
    const planned = [];
    const unmatched = [];
    for (const [i, item] of add.entries()) {
      if (!item || typeof item !== 'object' || !String(item.recipe ?? '').trim()) throw new ToolError(`add[${i}] needs recipe (a recipe name or a short description like "leftovers")`);
      const date = planDate(item.date, ctx, `add[${i}].date`);
      const meal = MEAL_ALIASES[String(item.meal || '').toLowerCase()] || String(item.meal || 'dinner').toLowerCase();
      if (!MEALS.includes(meal)) throw new ToolError(`add[${i}].meal must be one of ${MEALS.join(', ')}`);
      const rec = findRecipe(recipes, item.recipe);
      if (!rec) unmatched.push(String(item.recipe).trim());
      const saved = await ctx.store.put(D, clean({
        id: newId('pl_'), type: 'plan', date, meal, name: rec ? rec.name : String(item.recipe).trim(), recipe_id: rec?.id,
        servings: Number.isFinite(item.servings) ? item.servings : undefined, notes: item.notes,
      }));
      planned.push(planView(saved));
    }
    const removed = [];
    for (const id of remove) {
      const p = await ctx.store.get(D, id);
      if (p && p.type === 'plan' && (await ctx.store.remove(D, id))) removed.push(planView(p));
    }
    if (!planned.length && !removed.length) throw new ToolError(`No plan entries with id ${remove.join(', ')}. kitchen_meal_plan lists ids.`);
    const dates = [...planned, ...removed].map((p) => p.date).sort();
    const { days } = await weekPlan(ctx, dates[0], dates[dates.length - 1]);
    return clean({
      planned,
      removed,
      not_saved_recipes: unmatched.length ? unmatched : undefined,
      note: unmatched.length ? 'These are planned as text, not linked to a saved recipe, so they add nothing to the grocery list. Save the recipe with food_save_recipe if they want its ingredients listed.' : undefined,
      days,
    });
  },
});

// ---------------------------------------------------------------- kitchen_meal_plan

const mealPlan = defineTool({
  name: 'kitchen_meal_plan',
  description:
    'The owner\'s meal plan: what is planned for each day ("what\'s for dinner this week?", "what am I cooking tonight?"), with each planned recipe\'s time and ingredients, and which days are still open. ' +
    'Default: today and the next 6 days. since/until accept YYYY-MM-DD, "today", "tomorrow" or weekday names.',
  input: {
    since: { type: 'string', description: 'First day. Default today.' },
    until: { type: 'string', description: 'Last day. Default 6 days after since.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const { since, until } = range(args, ctx);
    const { days, plans } = await weekPlan(ctx, since, until);
    const ids = new Set(plans.map((p) => p.recipe_id).filter(Boolean));
    const recipes = {};
    if (ids.size) {
      for (const r of await recipesOf(ctx)) {
        if (ids.has(r.id)) recipes[r.id] = clean({ name: r.name, time_min: r.time_min, servings: r.servings, rating: r.rating, ingredients: r.ingredients });
      }
    }
    return clean({
      since,
      until,
      days,
      open_dinners: days.filter((d) => !d.meals.some((m) => m.meal === 'dinner')).map((d) => `${d.weekday} ${d.date}`),
      recipes,
    });
  },
});

// ---------------------------------------------------------------- kitchen_groceries

function groceryView(g) {
  return clean({ id: g.id, name: g.name, quantity: g.quantity, checked: g.checked || undefined, for: g.for });
}

function findItem(items, text) {
  const t = String(text ?? '').trim();
  const key = ingredientKey(t);
  return items.find((g) => g.id === t) || items.find((g) => g.key === key) || items.find((g) => key && g.key.includes(key));
}

export async function groceryState(ctx) {
  const [items, pantry] = await Promise.all([ctx.store.list(D, { type: 'grocery' }), ctx.store.list(D, { type: 'pantry' })]);
  const byName = (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  return {
    items,
    to_buy: items.filter((g) => !g.checked).sort(byName).map(groceryView),
    in_cart: items.filter((g) => g.checked).sort(byName).map(groceryView),
    pantry: pantry.sort(byName).map((p) => ({ id: p.id, name: p.name })),
    pantryRecs: pantry,
  };
}

const groceries = defineTool({
  name: 'kitchen_groceries',
  description:
    'The owner\'s grocery list and pantry staples. With no arguments, returns the list. ' +
    'from_plan: true adds the ingredients of every saved recipe on the meal plan (default today + 6 days, or since/until), grouping the same ingredient and skipping pantry staples and things already on the list. ' +
    'add: items to buy ("milk", "2 lb chicken thighs"). check / uncheck: items picked up (names or ids). remove: take items off. clear_checked: true removes picked-up items after shopping. ' +
    'pantry_add / pantry_remove: staples they always have (salt, olive oil, rice), which are left off lists built from the plan. Returns { to_buy, in_cart, pantry } plus what changed.',
  input: {
    add: { type: ['array', 'string'], items: { type: 'string' }, description: 'Items to buy, with amounts if known' },
    from_plan: { type: 'boolean', description: 'Add ingredients from the planned recipes' },
    since: { type: 'string', description: 'With from_plan: first day of the plan to shop for. Default today.' },
    until: { type: 'string', description: 'With from_plan: last day. Default 6 days after since.' },
    check: { type: ['array', 'string'], items: { type: 'string' }, description: 'Items picked up' },
    uncheck: { type: ['array', 'string'], items: { type: 'string' } },
    remove: { type: ['array', 'string'], items: { type: 'string' }, description: 'Items to take off the list' },
    clear_checked: { type: 'boolean', description: 'Remove every picked-up item' },
    pantry_add: { type: ['array', 'string'], items: { type: 'string' }, description: 'Staples they always have' },
    pantry_remove: { type: ['array', 'string'], items: { type: 'string' } },
  },
  handler: async (args, ctx) => {
    const changes = {};
    let state = await groceryState(ctx);

    for (const name of asList(args.pantry_add)) {
      const key = ingredientKey(name);
      if (!key || state.pantryRecs.some((p) => p.key === key)) continue;
      state.pantryRecs.push(await ctx.store.put(D, { id: newId('pn_'), type: 'pantry', name: name.trim(), key }));
      (changes.pantry_added ||= []).push(name.trim());
    }
    for (const name of asList(args.pantry_remove)) {
      const key = ingredientKey(name);
      const p = state.pantryRecs.find((x) => x.id === name || x.key === key);
      if (p && (await ctx.store.remove(D, p.id))) (changes.pantry_removed ||= []).push(p.name);
    }
    const staples = () => state.pantryRecs.map((p) => p.key);

    const upsert = async (parsed, forRecipe) => {
      const existing = state.items.find((g) => g.key === parsed.key);
      if (existing) {
        if (forRecipe && (existing.for || []).includes(forRecipe)) return 'skipped';
        // Needed again, so it goes back on the list even if it was already picked up.
        const next = { quantity: addQuantity(existing.quantity, parsed.quantity) || null, checked: null };
        if (forRecipe) next.for = [...(existing.for || []), forRecipe];
        const saved = await ctx.store.patch(D, existing.id, next);
        state.items[state.items.indexOf(existing)] = saved;
        return 'merged';
      }
      const saved = await ctx.store.put(D, clean({ id: newId('gr_'), type: 'grocery', name: parsed.name, key: parsed.key, quantity: parsed.quantity, for: forRecipe ? [forRecipe] : undefined }));
      state.items.push(saved);
      return 'added';
    };

    if (args.from_plan) {
      const { since, until } = range(args, ctx);
      const plans = (await weekPlan(ctx, since, until)).plans.sort((a, b) => a.date.localeCompare(b.date) || a.created_at.localeCompare(b.created_at));
      const recipes = new Map((await recipesOf(ctx)).map((r) => [r.id, r]));
      const fromPlan = { since, until, added: [], skipped_pantry: [], without_ingredients: [] };
      const seen = new Set();
      for (const p of plans) {
        const r = p.recipe_id && recipes.get(p.recipe_id);
        if (!r) continue;
        if (seen.has(r.id)) continue; // the same recipe twice in a week: buy for it once, and say so
        seen.add(r.id);
        if (!r.ingredients?.length) {
          fromPlan.without_ingredients.push(r.name);
          continue;
        }
        for (const line of r.ingredients) {
          const parsed = parseIngredient(line);
          if (!parsed.key) continue;
          if (pantryCovers(staples(), parsed.key)) {
            fromPlan.skipped_pantry.push(parsed.name);
            continue;
          }
          const what = await upsert(parsed, r.name);
          if (what !== 'skipped') fromPlan.added.push(parsed.quantity ? `${parsed.quantity} ${parsed.name}` : parsed.name);
        }
      }
      fromPlan.repeated_recipes = plans.filter((p, i) => p.recipe_id && plans.findIndex((q) => q.recipe_id === p.recipe_id) !== i).map((p) => p.name);
      fromPlan.free_text_meals = plans.filter((p) => !p.recipe_id).map((p) => p.name);
      changes.from_plan = clean(fromPlan);
      if (!plans.length) changes.from_plan.note = 'Nothing is planned in that period. Plan meals with kitchen_plan_meals first.';
    }

    for (const line of asList(args.add)) {
      const parsed = parseIngredient(line);
      if (!parsed.key) continue;
      await upsert(parsed);
      (changes.added ||= []).push(line);
    }

    const setChecked = async (names, checked, label) => {
      for (const name of asList(names)) {
        const g = findItem(state.items, name);
        if (!g) {
          (changes.not_found ||= []).push(name);
          continue;
        }
        const saved = await ctx.store.patch(D, g.id, { checked: checked || null });
        state.items[state.items.indexOf(g)] = saved;
        (changes[label] ||= []).push(g.name);
      }
    };
    await setChecked(args.check, true, 'checked');
    await setChecked(args.uncheck, false, 'unchecked');

    for (const name of asList(args.remove)) {
      const g = findItem(state.items, name);
      if (!g) {
        (changes.not_found ||= []).push(name);
        continue;
      }
      await ctx.store.remove(D, g.id);
      state.items = state.items.filter((x) => x !== g);
      (changes.removed ||= []).push(g.name);
    }
    if (args.clear_checked) {
      for (const g of state.items.filter((x) => x.checked)) {
        await ctx.store.remove(D, g.id);
        (changes.cleared ||= []).push(g.name);
      }
    }

    state = await groceryState(ctx);
    return clean({ ...changes, to_buy: state.to_buy, in_cart: state.in_cart, pantry: state.pantry.map((p) => p.name) });
  },
});

export default {
  name: 'kitchen',
  description:
    'Meal planning and groceries for cooking at home: plan meals onto days (kitchen_plan_meals), see the week (kitchen_meal_plan), and a grocery list built from the planned recipes that leaves out pantry staples (kitchen_groceries). Recipes and "I cooked X" live in food (food_save_recipe, food_log_cooked).',
  tools: [planMeals, mealPlan, groceries],
};
