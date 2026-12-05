// Kitchen: planning what to cook at home and what to buy. Recipes and the cook log live in the
// food domain (food_save_recipe, food_log_cooked); this domain plans them onto days, builds a
// grocery list from the plan, and keeps pantry staples off that list.
//
// Records (domain 'kitchen'):
//   plan     { date, meal: breakfast|lunch|dinner|snack, name, recipe_id?, servings?, notes? }
//   grocery  { name, key, quantity?, checked?, for[] (recipe names it is needed for), added_by? (a share link's name) }
//   pantry   { name, key }
//   deal     { date (first day), valid_until, store, item, deal, price?, unit?, words } from a store's weekly ad
//   request  { date, text, from (a share link's name), link_id, status: open|done|dismissed, reply? }
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { newId, mergeRecord } from '../../core/store.js';
import { rankMatches } from '../food/lib.js';
import { parseIngredient, ingredientKey, pantryCovers, addQuantity, MEALS, weekday } from './lib.js';
import { dealWords, parsePrice, parseDealLine, dealsFor, dealLabel, currentDeals, recipeKeys, recipeOnSale, sharedIngredients, sameIngredient } from './deals.js';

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
const pantryKeys = async (ctx) => (await ctx.store.list(D, { type: 'pantry' })).map((p) => p.key);

/** Ingredients that appear in two or more of these recipes: "onion: Tortas, Sopes". */
function sharedAcross(recipes, staples) {
  const uses = [];
  for (const r of recipes) {
    for (const key of recipeKeys(r, staples)) {
      const u = uses.find((x) => sameIngredient(x.key, key));
      if (u) u.recipes.includes(r.name) || u.recipes.push(r.name);
      else uses.push({ key, recipes: [r.name] });
    }
  }
  const out = uses.filter((u) => u.recipes.length > 1).map((u) => `${u.key}: ${u.recipes.join(', ')}`);
  return out.length ? out : undefined;
}

function requestView(r) {
  return clean({ id: r.id, date: r.date, from: r.from, text: r.text, status: r.status, reply: r.reply });
}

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
    if (add.length > 60) throw new ToolError('Plan at most 60 meals at a time.');
    const unmatched = [];
    const toSave = [];
    for (const [i, item] of add.entries()) {
      if (!item || typeof item !== 'object' || !String(item.recipe ?? '').trim()) throw new ToolError(`add[${i}] needs recipe (a recipe name or a short description like "leftovers")`);
      const date = planDate(item.date, ctx, `add[${i}].date`);
      const meal = MEAL_ALIASES[String(item.meal || '').toLowerCase()] || String(item.meal || 'dinner').toLowerCase();
      if (!MEALS.includes(meal)) throw new ToolError(`add[${i}].meal must be one of ${MEALS.join(', ')}`);
      const rec = findRecipe(recipes, item.recipe);
      if (!rec) unmatched.push(String(item.recipe).trim());
      toSave.push(clean({
        id: newId('pl_'), type: 'plan', date, meal, name: rec ? rec.name : String(item.recipe).trim(), recipe_id: rec?.id,
        servings: Number.isFinite(item.servings) ? item.servings : undefined, notes: item.notes,
      }));
    }
    const planned = (await ctx.store.putMany(D, toSave)).map(planView);
    let removed = [];
    if (remove.length) {
      const ids = new Set(remove);
      const found = (await ctx.store.list(D, { type: 'plan' })).filter((p) => ids.has(p.id));
      await ctx.store.removeMany(D, found.map((p) => p.id));
      removed = found.map(planView);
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
    let shared;
    if (ids.size) {
      const [all, deals, staples] = await Promise.all([recipesOf(ctx), currentDeals(ctx, localDate(ctx)), pantryKeys(ctx)]);
      const planned = all.filter((r) => ids.has(r.id));
      for (const r of planned) {
        const onSale = recipeOnSale(r, deals, staples);
        recipes[r.id] = clean({
          name: r.name, time_min: r.time_min, servings: r.servings, rating: r.rating, ingredients: r.ingredients,
          on_sale: onSale.map((s) => `${s.ingredient} (${s.deal}, ${s.item})`),
        });
      }
      shared = sharedAcross(planned, staples);
    }
    const requests = (await ctx.store.list(D, { type: 'request' })).filter((r) => r.status === 'open').map(requestView);
    return clean({
      since,
      until,
      days,
      open_dinners: days.filter((d) => !d.meals.some((m) => m.meal === 'dinner')).map((d) => `${d.weekday} ${d.date}`),
      recipes,
      shared_ingredients: shared,
      open_requests: requests,
      note: requests.length ? 'open_requests come from people the owner shared the plan with: mention them, and resolve them with kitchen_requests once handled.' : undefined,
    });
  },
});

// ---------------------------------------------------------------- kitchen_groceries

function groceryView(g, deals = []) {
  return clean({
    id: g.id, name: g.name, quantity: g.quantity, checked: g.checked || undefined, for: g.for, added_by: g.added_by,
    on_sale: g.checked ? undefined : dealsFor(g.key, deals).slice(0, 2).map((d) => `${dealLabel(d)} (${d.item})`),
  });
}

function findItem(items, text) {
  const t = String(text ?? '').trim();
  const key = ingredientKey(t);
  return items.find((g) => g.id === t) || items.find((g) => g.key === key) || items.find((g) => key && g.key.includes(key));
}

export async function groceryState(ctx) {
  const [items, pantry, deals] = await Promise.all([ctx.store.list(D, { type: 'grocery' }), ctx.store.list(D, { type: 'pantry' }), currentDeals(ctx, localDate(ctx))]);
  const byName = (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  return {
    items,
    to_buy: items.filter((g) => !g.checked).sort(byName).map((g) => groceryView(g, deals)),
    in_cart: items.filter((g) => g.checked).sort(byName).map((g) => groceryView(g)),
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
    // Changes are made in memory and written at the end in two batched queries, so a long
    // list (a week of recipes) stays inside D1's per-request query limit.
    const writes = new Map();
    const removes = new Set();
    const stage = (rec) => {
      writes.set(rec.id, rec);
      removes.delete(rec.id);
      return rec;
    };
    const drop = (id) => {
      writes.delete(id);
      removes.add(id);
    };

    for (const name of asList(args.pantry_add)) {
      const key = ingredientKey(name);
      if (!key || state.pantryRecs.some((p) => p.key === key)) continue;
      state.pantryRecs.push(stage({ id: newId('pn_'), type: 'pantry', name: name.trim(), key }));
      (changes.pantry_added ||= []).push(name.trim());
    }
    for (const name of asList(args.pantry_remove)) {
      const key = ingredientKey(name);
      const p = state.pantryRecs.find((x) => x.id === name || x.key === key);
      if (!p) continue;
      drop(p.id);
      state.pantryRecs = state.pantryRecs.filter((x) => x !== p);
      (changes.pantry_removed ||= []).push(p.name);
    }
    const staples = () => state.pantryRecs.map((p) => p.key);

    const replaceItem = (old, next) => {
      state.items[state.items.indexOf(old)] = stage(next);
    };
    const upsert = (parsed, forRecipe) => {
      const existing = state.items.find((g) => g.key === parsed.key);
      if (existing) {
        if (forRecipe && (existing.for || []).includes(forRecipe)) return 'skipped';
        // Needed again, so it goes back on the list even if it was already picked up.
        const next = { quantity: addQuantity(existing.quantity, parsed.quantity) || null, checked: null };
        if (forRecipe) next.for = [...(existing.for || []), forRecipe];
        replaceItem(existing, mergeRecord(existing, next));
        return 'merged';
      }
      state.items.push(stage(clean({ id: newId('gr_'), type: 'grocery', name: parsed.name, key: parsed.key, quantity: parsed.quantity, for: forRecipe ? [forRecipe] : undefined, added_by: ctx.actor })));
      return 'added';
    };

    if (args.from_plan) {
      const { since, until } = range(args, ctx);
      const [week, allRecipes] = await Promise.all([weekPlan(ctx, since, until), recipesOf(ctx)]);
      const plans = week.plans.sort((a, b) => a.date.localeCompare(b.date) || a.created_at.localeCompare(b.created_at));
      const recipes = new Map(allRecipes.map((r) => [r.id, r]));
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
          const what = upsert(parsed, r.name);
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
      upsert(parsed);
      (changes.added ||= []).push(line);
    }

    const setChecked = (names, checked, label) => {
      for (const name of asList(names)) {
        const g = findItem(state.items, name);
        if (!g) {
          (changes.not_found ||= []).push(name);
          continue;
        }
        replaceItem(g, mergeRecord(g, { checked: checked || null }));
        (changes[label] ||= []).push(g.name);
      }
    };
    setChecked(args.check, true, 'checked');
    setChecked(args.uncheck, false, 'unchecked');

    for (const name of asList(args.remove)) {
      const g = findItem(state.items, name);
      if (!g) {
        (changes.not_found ||= []).push(name);
        continue;
      }
      drop(g.id);
      state.items = state.items.filter((x) => x !== g);
      (changes.removed ||= []).push(g.name);
    }
    if (args.clear_checked) {
      for (const g of state.items.filter((x) => x.checked)) {
        drop(g.id);
        (changes.cleared ||= []).push(g.name);
      }
    }

    await ctx.store.putMany(D, [...writes.values()]);
    await ctx.store.removeMany(D, [...removes]);
    state = await groceryState(ctx);
    return clean({ ...changes, to_buy: state.to_buy, in_cart: state.in_cart, pantry: state.pantry.map((p) => p.name) });
  },
});

// ---------------------------------------------------------------- deals

const storeKey = (s) => String(s ?? '').trim().toLowerCase();

const saveDeals = defineTool({
  name: 'kitchen_save_deals',
  description:
    'Save one store\'s weekly-ad deals so meal plans, grocery lists and cooking suggestions can use them. ' +
    'deals: lines like "Fresh Lean Ground Beef | $3.99 lb" or { item, deal }. Read them from the store\'s weekly ad page (it needs a browser: the ads are interactive flyers), food and household staples only. ' +
    'By default this replaces the store\'s earlier deals. valid_until defaults to 6 days after valid_from (today). Returns how many were saved and which saved recipes now have ingredients on sale.',
  input: {
    store: { type: 'string', description: 'Store name, e.g. "Albertsons"' },
    deals: { type: 'array', items: { type: ['string', 'object'] }, description: 'Deal lines "Item | price text", or { item, deal }' },
    valid_from: { type: 'string', description: 'First day of the ad, YYYY-MM-DD. Default today.' },
    valid_until: { type: 'string', description: 'Last day of the ad, YYYY-MM-DD. Default 6 days after valid_from.' },
    replace: { type: 'boolean', description: 'Remove this store\'s earlier deals first. Default true.' },
  },
  handler: async (args, ctx) => {
    const store = String(args.store ?? '').trim().slice(0, 60);
    if (!store) throw new ToolError('store is required, e.g. "Albertsons".');
    const lines = (args.deals || []).map(parseDealLine).filter((d) => d.item);
    if (!lines.length) throw new ToolError('deals is empty: pass lines like "Ground beef | $3.99 lb".');
    if (lines.length > 500) throw new ToolError('At most 500 deals per store.');
    const from = planDate(args.valid_from, ctx, 'valid_from');
    const until = args.valid_until ? planDate(args.valid_until, ctx, 'valid_until') : addDays(from, 6);
    if (until < from) throw new ToolError(`valid_until (${until}) is before valid_from (${from})`);

    let replaced = 0;
    if (args.replace !== false) {
      const old = (await ctx.store.list(D, { type: 'deal' })).filter((d) => storeKey(d.store) === storeKey(store));
      replaced = await ctx.store.removeMany(D, old.map((d) => d.id));
    }
    await ctx.store.putMany(D, lines.map(({ item, deal }) => clean({
      id: newId('dl_'), type: 'deal', date: from, valid_until: until, store, item: item.slice(0, 160), deal: deal.slice(0, 120),
      ...parsePrice(deal), words: dealWords(item),
    })));
    const today = localDate(ctx);
    const deals = await currentDeals(ctx, today);
    const [recipes, staples] = await Promise.all([recipesOf(ctx), pantryKeys(ctx)]);
    const onSale = recipes
      .map((r) => ({ name: r.name, on_sale: recipeOnSale(r, deals.filter((d) => storeKey(d.store) === storeKey(store)), staples) }))
      .filter((r) => r.on_sale.length)
      .sort((a, b) => b.on_sale.length - a.on_sale.length)
      .slice(0, 10)
      .map((r) => ({ name: r.name, on_sale: r.on_sale.map((s) => `${s.ingredient} (${s.deal})`) }));
    return clean({ store, saved: lines.length, replaced, valid_from: from, valid_until: until, recipes_on_sale: onSale });
  },
});

const dealsTool = defineTool({
  name: 'kitchen_deals',
  description:
    'This week\'s saved store deals, matched to the owner\'s recipes and grocery list ("what\'s on sale?", "what should we cook with this week\'s deals?", "where is chicken cheapest?"). ' +
    'Returns which stores have deals and until when, saved recipes ranked by how many ingredients are on sale, grocery items on sale, and, with query or store, the matching deals. ' +
    'Matching is by words, so check the deal text before calling something a match. Deals are saved with kitchen_save_deals. When suggesting meals, also say which ingredients they share with each other so one shop covers several meals.',
  input: {
    query: { type: 'string', description: 'An ingredient or item to look up, e.g. "chicken thighs"' },
    store: { type: 'string', description: 'Only this store' },
    limit: { type: 'integer', minimum: 1, maximum: 60, description: 'Max deals and recipes listed. Default 15' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const today = localDate(ctx);
    const limit = args.limit ?? 15;
    let deals = await currentDeals(ctx, today);
    if (args.store) deals = deals.filter((d) => storeKey(d.store).includes(storeKey(args.store)));
    const stores = [];
    for (const d of deals) {
      const s = stores.find((x) => storeKey(x.store) === storeKey(d.store));
      if (s) s.deals++;
      else stores.push({ store: d.store, deals: 1, valid_until: d.valid_until });
    }
    if (!deals.length) {
      return { stores: [], note: args.store ? `No current deals saved for ${args.store}.` : 'No current deals saved. Read a store\'s weekly ad (in a browser) and save it with kitchen_save_deals.' };
    }
    const [recipes, staples, state] = await Promise.all([recipesOf(ctx), pantryKeys(ctx), groceryState(ctx)]);
    const recipesOnSale = recipes
      .map((r) => ({ r, on_sale: recipeOnSale(r, deals, staples) }))
      .filter((x) => x.on_sale.length)
      .sort((a, b) => b.on_sale.length - a.on_sale.length || (b.r.rating ?? 0) - (a.r.rating ?? 0))
      .slice(0, limit)
      .map((x) => clean({ name: x.r.name, rating: x.r.rating, on_sale: x.on_sale.map((s) => `${s.ingredient} (${s.deal}, ${s.item})`) }));
    const view = (d) => clean({ store: d.store, item: d.item, deal: d.deal, valid_until: d.valid_until });
    let matching;
    if (args.query) matching = dealsFor(ingredientKey(args.query) || args.query, deals).slice(0, limit).map(view);
    else if (args.store) matching = deals.slice(0, limit).map(view);
    return clean({
      stores,
      query_deals: matching,
      recipes_on_sale: recipesOnSale,
      shared_ingredients: sharedAcross(recipesOnSale.map((x) => recipes.find((r) => r.name === x.name)).slice(0, 6), staples),
      groceries_on_sale: state.to_buy.filter((g) => g.on_sale).map((g) => ({ name: g.name, on_sale: g.on_sale })),
    });
  },
});

// ---------------------------------------------------------------- requests

/** A request from someone the owner shared the plan with. Used by the shared page. */
export async function addRequest(ctx, text, link) {
  const t = String(text ?? '').trim().slice(0, 500);
  if (!t) throw new ToolError('Write what you would like changed.');
  const open = (await ctx.store.list(D, { type: 'request' })).filter((r) => r.status === 'open' && r.link_id === link.id);
  if (open.length >= 30) throw new ToolError('There are already 30 open requests from this link. Wait for some to be answered.');
  return ctx.store.put(D, { id: newId('rq_'), type: 'request', date: localDate(ctx), text: t, from: link.name, link_id: link.id, status: 'open' });
}

/** Requests sent through one share link, newest first. */
export async function requestsFrom(ctx, linkId) {
  return (await ctx.store.list(D, { type: 'request' })).filter((r) => r.link_id === linkId).slice(0, 10).map(requestView);
}

const requestsTool = defineTool({
  name: 'kitchen_requests',
  description:
    'Requests from people the owner shared the meal plan and grocery list with ("can we do tacos Friday?", "we\'re out of eggs"). ' +
    'With no arguments, returns open requests and the last few resolved. resolve: [{ id, status: done|dismissed (default done), reply? }] closes them; the reply is shown on the shared page. ' +
    'Do what a request asks (kitchen_plan_meals, kitchen_groceries) only when the owner says so.',
  input: {
    resolve: {
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['done', 'dismissed', 'open'] }, reply: { type: 'string' } }, required: ['id'] },
      description: 'Requests to close or reopen',
    },
  },
  handler: async (args, ctx) => {
    const resolved = [];
    for (const [i, r] of (args.resolve || []).entries()) {
      const rec = await ctx.store.get(D, String(r?.id ?? ''));
      if (!rec || rec.type !== 'request') throw new ToolError(`resolve[${i}]: no request with id ${r?.id}`);
      const status = r.status || 'done';
      if (!['done', 'dismissed', 'open'].includes(status)) throw new ToolError(`resolve[${i}].status must be done, dismissed or open`);
      const reply = r.reply === undefined ? undefined : String(r.reply).trim().slice(0, 500) || null;
      resolved.push(requestView(await ctx.store.patch(D, rec.id, clean({ status, reply }))));
    }
    const all = await ctx.store.list(D, { type: 'request' });
    return clean({
      resolved: resolved.length ? resolved : undefined,
      open: all.filter((r) => r.status === 'open').map(requestView),
      recently_resolved: all.filter((r) => r.status !== 'open').slice(0, 5).map(requestView),
    });
  },
});

export default {
  name: 'kitchen',
  description:
    'Cooking at home: a meal plan (kitchen_plan_meals, kitchen_meal_plan), a grocery list from it that skips pantry staples (kitchen_groceries), store deals matched to recipes (kitchen_save_deals, kitchen_deals), and requests from people the plan is shared with (kitchen_requests). Recipes live in food.',
  tools: [planMeals, mealPlan, groceries, saveDeals, dealsTool, requestsTool],
};
