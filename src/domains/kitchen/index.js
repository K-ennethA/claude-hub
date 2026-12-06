// Kitchen: planning what to cook at home and what to buy. Recipes and the cook log live in the
// food domain (food_save_recipe, food_log_cooked); this domain plans them onto days, builds a
// grocery list from the plan, and keeps pantry staples off that list.
//
// Records (domain 'kitchen'):
//   plan     { date, meal: breakfast|lunch|dinner|snack, name, recipe_id?, servings?, notes? }
//   grocery  { name, key, quantity?, checked?, for[] (recipe names it is needed for), added_by? (a share link's name), price? (the owner's),
//            stocked? (already put in the pantry when bought) }
//   pantry   { name, key, qty?, unit?, expires?, opened?, out? } a staple when it has no qty; see pantry.js
//   budget   { weekly } one record (kb_budget): the weekly grocery budget the list's estimate is held against
//   deal     { date (first day), valid_until, store, item, deal, price?, unit?, keys[] } from a store's weekly ad
//   sale     { store, date, valid_until, count, deals[{item, deal, price?, unit?, until?}], index{key: [i]} }
//            one per store, written with its deals: the current deals read in one row per store
//   request  { date, text, from (a share link's name), link_id, status: open|done|dismissed, reply? }
//   swap     { date (the day it is for), meal?, text, deal?, status: open|done|dismissed } a swap idea
//            for the plan from Claude (often the weekly deals run): shown with the plan, never applied
//   menu     { name, days, start_weekday, meals[{d, meal, name, recipe_id?, servings?}] } a reusable
//            menu ("our usual week"), saved from the plan and put back on it (menus.js)
// A plan entry's servings against its recipe's scale the ingredients shown and bought (scale.js);
// the household's diet and allergies (food/preferences.js) flag recipes on the plan.
// A plan entry of a saved recipe is also linked to it (`of`, src/core/links.js), across domains:
// deleting the recipe removes the link, and the kitchen-plan-recipe backfill links older plans.
//
// Reads: the pantry, grocery list and sale records are small catalogs and are read whole; plans
// and requests are logs, read by date window, status or link with a limit. The pages
// (src/app/kitchen.js, shared.js) use the same report functions as the tools, sharing one set of
// reads (kitchenReads) so nothing is loaded twice.
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { newId, mergeRecord } from '../../core/store.js';
import { rankMatches } from '../food/lib.js';
import { parseIngredient, ingredientKey, pantryCovers, addQuantity, MEALS, weekday } from './lib.js';
import {
  parsePrice, parseDealLine, dealsFor, dealLabel, currentDeals, recipeKeys, recipeOnSale, sameIngredient, dealKeys, dealMatcher,
  saleRecord, matcherFromSales, storeKey, meatKind,
} from './deals.js';
import { recap } from './recap.js';
import {
  BUDGET_ID, SOON_SHOWN, stockKeys, findPantry, useSoon, useSoonLines, pantryLine, pantryItem, usedFrom, boughtAmount, amountText,
  listEstimate, estimateText, budgetText, money,
} from './pantry.js';
import { planFactor, scaleLine, scaleQuantity, scaleLabel } from './scale.js';
import { menusCatalog, findMenu, sameMenu, menuFromPlans, menuLine, menuMeals, defaultStart, applyMenu } from './menus.js';
import { PREFS_ID, PREFS_TYPE, PREF_FIELDS, prefsOf, getPrefs, recipesWithPrefs, conflicts, conflictText, isHard, recipeTexts } from '../food/preferences.js';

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

// ---------------------------------------------------------------- shared reads

/** Recipe fields for matching names, deals and shared ingredients. */
export const RECIPE_MATCH = ['name', 'rating', 'keys'];
/** Recipe fields a planned meal shows. */
const RECIPE_PLAN = ['name', 'time_min', 'servings', 'rating', 'ingredients', 'keys', 'nutrition'];
/** Recipe fields the kitchen page shows (everything but the rating history). */
export const RECIPE_PAGE = [
  'name', 'cuisine', 'time_min', 'servings', 'rating', 'avg_rating', 'would_make_again', 'times_cooked', 'last_cooked', 'tags',
  'source_url', 'notes', 'last_tweaks', 'ingredients', 'steps', 'keys', 'nutrition',
];

/**
 * Reads shared by the kitchen tools and pages, each run at most once. `catalog: true` (the page)
 * loads the whole recipe catalog with `recipeFields` and answers recipesById from it; tools
 * fetch only the recipes they need. The household's preferences (`prefs`) come with whichever
 * recipe read runs first, in the same query; a share link's guest never gets them.
 */
export function kitchenReads(ctx, { recipeFields = RECIPE_MATCH, catalog = false } = {}) {
  const today = localDate(ctx);
  const memo = new Map();
  const once = (k, f) => {
    if (!memo.has(k)) memo.set(k, f());
    return memo.get(k);
  };
  const owner = !ctx.grant;
  let prefs; // a promise, from whichever read brought the preferences first
  const catalogRead = () => once('recipes', () => recipesWithPrefs(ctx.store, { fields: recipeFields }));
  const reads = {
    today,
    deals: () => once('deals', () => currentDeals(ctx, today)),
    pantry: () => once('pantry', () => ctx.store.list(D, { type: 'pantry', all: true })),
    // What is in stock keeps items off the list; something used up (out) does not.
    staples: async () => stockKeys(await reads.pantry()),
    groceries: () => once('groceries', () => ctx.store.list(D, { type: 'grocery', all: true })),
    budget: () => once('budget', () => ctx.store.get(D, BUDGET_ID)),
    recipes: async () => (await catalogRead()).recipes,
    recipesById: async (ids, fields) => {
      if (catalog) {
        const set = new Set(ids);
        return (await reads.recipes()).filter((r) => set.has(r.id));
      }
      if (!owner || prefs) return ctx.store.getMany('food', ids, { fields });
      const got = ctx.store.getMany('food', [...ids, PREFS_ID], { fields: fields && [...fields, ...PREF_FIELDS] });
      prefs = got.then((rs) => prefsOf(rs.find((r) => r.type === PREFS_TYPE)));
      return (await got).filter((r) => r.id !== PREFS_ID);
    },
    /** The household's diet, allergies and dislikes, or null. */
    prefs: () => {
      if (!owner) return Promise.resolve(null);
      prefs ||= catalog || memo.has('recipes') ? catalogRead().then((c) => c.prefs) : getPrefs(ctx.store);
      return prefs;
    },
  };
  return reads;
}

/** "Shrimp Pad Thai: allergy: peanuts" for recipes that go against the preferences. */
function prefFlags(recipes, prefs) {
  if (!prefs) return [];
  return recipes.map((r) => [r, conflicts(prefs, recipeTexts(r))]).filter(([, c]) => c).map(([r, c]) => ({ r, c, line: `${r.name}: ${conflictText(c)}` }));
}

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

const byMeal = (a, b) => MEALS.indexOf(a.meal) - MEALS.indexOf(b.meal) || String(a.created_at).localeCompare(String(b.created_at));

/** Days from since to until (at most about two months) with what is planned on each. */
export async function weekPlan(ctx, since, until) {
  const plans = await ctx.store.list(D, { type: 'plan', since, until, limit: 500 });
  const days = [];
  for (let d = since; d <= until; d = addDays(d, 1)) {
    days.push({ date: d, weekday: weekday(d), meals: plans.filter((p) => p.date === d).sort(byMeal).map(planView) });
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
    'remove takes plan entry ids (from kitchen_meal_plan). Returns what was planned and removed, and the days they were on, with preferences_flags for recipes against the household\'s allergies, diet or dislikes. ' +
    'menu (alone): save some days of the plan as a reusable menu ("save this week as our usual week": {save, since?, until?}), put one on the plan ({apply, start?}: only when the owner asks; meals whose slot is taken are skipped and listed as clashes), or {delete}. kitchen_meal_plan lists menus.',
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
    menu: {
      type: 'object',
      properties: {
        save: { type: 'string', description: 'Name to save the plan\'s days under (the same name replaces it)' },
        since: { type: 'string', description: 'With save: first day. Default today' },
        until: { type: 'string', description: 'With save: last day. Default 6 days after since' },
        apply: { type: 'string', description: 'Menu name to put on the plan' },
        start: { type: 'string', description: 'With apply: its first day. Default the next day on the menu\'s first weekday' },
        delete: { type: 'string', description: 'Menu name to delete' },
      },
      description: 'Reusable menus',
    },
  },
  handler: async (args, ctx) => {
    if (args.menu !== undefined) {
      if (args.add?.length || asList(args.remove).length) throw new ToolError('Pass menu alone, without add or remove.');
      return menuAction(args.menu, ctx);
    }
    const add = args.add || [];
    const remove = asList(args.remove);
    if (!add.length && !remove.length) throw new ToolError('Pass add (meals to plan) or remove (plan entry ids).');
    if (add.length > 60) throw new ToolError('Plan at most 60 meals at a time.');
    const reads = kitchenReads(ctx);
    const recipes = add.length ? await reads.recipes() : [];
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
    const link = toSave.filter((p) => p.recipe_id).map((p) => ({ from: [D, p.id], rel: 'of', to: ['food', p.recipe_id] }));
    const planned = (await ctx.store.commit({ put: { [D]: toSave }, link })).put[D].map(planView);
    let removed = [];
    if (remove.length) {
      const found = (await ctx.store.getMany(D, remove)).filter((p) => p.type === 'plan');
      await ctx.store.removeMany(D, found.map((p) => p.id));
      removed = found.map(planView);
    }
    if (!planned.length && !removed.length) throw new ToolError(`No plan entries with id ${remove.join(', ')}. kitchen_meal_plan lists ids.`);
    // The days that changed, as they are now.
    const dates = [...new Set([...planned, ...removed].map((p) => p.date))].sort();
    const onDays = await ctx.store.list(D, { type: 'plan', where: { date: { in: dates } }, limit: 500 });
    const days = dates.map((d) => ({ date: d, weekday: weekday(d), meals: onDays.filter((p) => p.date === d).sort(byMeal).map(planView) }));
    const plannedIds = new Set(planned.map((p) => p.recipe_id).filter(Boolean));
    const flags = add.length ? prefFlags(recipes.filter((r) => plannedIds.has(r.id)), await reads.prefs()) : [];
    return clean({
      planned,
      removed,
      not_saved_recipes: unmatched.length ? unmatched : undefined,
      preferences_flags: flags.map((f) => f.line),
      note: [
        unmatched.length && 'These are planned as text, not linked to a saved recipe, so they add nothing to the grocery list. Save the recipe with food_save_recipe if they want its ingredients listed.',
        flags.some((f) => isHard(f.c)) && 'Some planned recipes go against the household\'s allergies or diet: tell the owner (they were planned as asked).',
      ].filter(Boolean).join(' ') || undefined,
      days,
    });
  },
});

/** kitchen_plan_meals {menu}: save, apply or delete a reusable menu (menus.js). */
async function menuAction(input, ctx) {
  const m = input && typeof input === 'object' ? input : {};
  const what = ['save', 'apply', 'delete'].filter((k) => String(m[k] ?? '').trim());
  if (what.length !== 1) throw new ToolError('menu needs one of save (a name), apply (a menu name) or delete (a menu name).');
  const menus = await menusCatalog(ctx);
  const names = () => (menus.length ? `Menus: ${menus.map((x) => x.name).join(', ')}.` : 'No menus are saved yet.');
  if (m.save) {
    const { since, until } = range(m, ctx);
    const plans = await ctx.store.list(D, { type: 'plan', since, until, limit: 500 });
    if (!plans.length) throw new ToolError(`Nothing is planned from ${since} to ${until}, so there is nothing to save as a menu.`);
    const existing = sameMenu(menus, m.save);
    const rec = menuFromPlans(m.save, since, until, plans, existing);
    await ctx.store.put(D, rec);
    return clean({ saved: menuLine(rec), replaced: existing ? true : undefined, message: `Saved "${rec.name}" (${since} to ${until}). Put it on the plan later with menu {apply: "${rec.name}"}.` });
  }
  const menu = findMenu(menus, m.apply || m.delete);
  if (!menu) throw new ToolError(`No menu named "${m.apply || m.delete}". ${names()}`);
  if (m.delete) {
    await ctx.store.remove(D, menu.id);
    return { deleted: menu.name, message: `Deleted the menu "${menu.name}"; the plan is unchanged.` };
  }
  const today = localDate(ctx);
  const start = m.start ? planDate(m.start, ctx, 'menu.start') : defaultStart(menu, today);
  const until = addDays(start, Math.max(1, menu.days) - 1);
  const reads = kitchenReads(ctx);
  const ids = [...new Set((menu.meals || []).map((x) => x.recipe_id).filter(Boolean))];
  const [planned, recipes] = await Promise.all([
    ctx.store.list(D, { type: 'plan', since: start, until, fields: ['date', 'meal', 'name', 'recipe_id'], limit: 500 }),
    ids.length ? reads.recipesById(ids, ['name', 'keys']) : [],
  ]);
  const r = applyMenu(menu, start, planned, new Set(recipes.filter((x) => x.type === 'recipe').map((x) => x.id)));
  const link = r.toSave.filter((p) => p.recipe_id).map((p) => ({ from: [D, p.id], rel: 'of', to: ['food', p.recipe_id] }));
  if (r.toSave.length) await ctx.store.commit({ put: { [D]: r.toSave }, link });
  const used = new Set(r.toSave.map((p) => p.recipe_id).filter(Boolean));
  const flags = prefFlags(recipes.filter((x) => used.has(x.id)), await reads.prefs());
  return clean({
    menu: menu.name,
    since: start,
    until,
    added: r.added,
    clashes: r.clashes,
    already_planned: r.already || undefined,
    as_text: r.as_text.length ? r.as_text : undefined,
    preferences_flags: flags.map((f) => f.line),
    message: `${r.added.length} meal${r.added.length === 1 ? '' : 's'} added${r.clashes.length ? `; ${r.clashes.length} skipped because something is already planned then (clashes: remove those entries and apply again to use the menu's)` : ''}${r.already ? `; ${r.already} already on the plan` : ''}.${weekday(start) !== menu.start_weekday ? ` The menu starts on a ${menu.start_weekday}, so from a ${weekday(start)} its weekdays shift.` : ''}`,
  });
}

// ---------------------------------------------------------------- kitchen_meal_plan

/** Open requests from people the plan is shared with, newest first. */
const openRequests = (ctx) => ctx.store.list(D, { type: 'request', where: { status: 'open' }, limit: 30 });

/** Open swap ideas for the days since..until, by day. */
const openSwaps = (ctx, since, until) =>
  ctx.store.list(D, { type: 'swap', where: { status: 'open', date: { gte: since, lte: until } }, order: { by: 'date', desc: false }, limit: 30 });

/** "sw_1 Thu 2026-12-11 dinner: Chicken pozole rojo (thighs $2.99/lb at Superior)". */
const swapLine = (w) => `${w.id} ${weekday(w.date).slice(0, 3)} ${w.date}${w.meal ? ` ${w.meal}` : ''}: ${w.text}${w.deal ? ` (${w.deal})` : ''}`;

/** The meal plan for since..until, as kitchen_meal_plan returns it. Used by the pages too. */
export async function mealPlanReport(ctx, { since, until }, reads = kitchenReads(ctx)) {
  const owner = !ctx.grant;
  const [{ days, plans }, requests, swaps, pantry, menus] = await Promise.all([
    weekPlan(ctx, since, until), openRequests(ctx), openSwaps(ctx, since, until), reads.pantry(), owner ? menusCatalog(ctx) : [],
  ]);
  const ids = [...new Set(plans.map((p) => p.recipe_id).filter(Boolean))];
  const recipes = {};
  let shared;
  let planned = [];
  let flags = [];
  let mixed = false;
  if (ids.length) {
    let deals, staples;
    [planned, deals, staples] = await Promise.all([reads.recipesById(ids, RECIPE_PLAN), reads.deals(), reads.staples()]);
    const byId = new Map(planned.map((r) => [r.id, r]));
    // A planned meal with more or fewer servings than its recipe scales its ingredients.
    for (const d of days) {
      for (const m of d.meals) {
        const f = m.recipe_id && byId.has(m.recipe_id) ? planFactor(m.servings, byId.get(m.recipe_id).servings) : 1;
        if (f !== 1) m.scale = f;
      }
    }
    for (const r of planned) {
      const onSale = recipeOnSale(r, deals, staples);
      const entries = days.flatMap((d) => d.meals).filter((m) => m.recipe_id === r.id);
      const factors = [...new Set(entries.map((m) => m.scale ?? 1))];
      const f = factors.length === 1 ? factors[0] : 1;
      if (factors.length > 1) mixed = true;
      recipes[r.id] = clean({
        name: r.name, time_min: r.time_min, servings: r.servings, rating: r.rating,
        scaled: f !== 1 ? scaleLabel(f, entries[0].servings) : undefined,
        ingredients: f !== 1 ? r.ingredients?.map((l) => scaleLine(l, f)) : r.ingredients,
        kcal_per_serving: owner && r.nutrition?.per_serving && !r.nutrition.servings_unknown ? r.nutrition.per_serving.calories : undefined,
        on_sale: onSale.map((s) => `${s.ingredient} (${s.deal}, ${s.item})`),
      });
    }
    shared = sharedAcross(planned, staples);
    flags = prefFlags(planned, await reads.prefs());
    for (const { r, c } of flags) recipes[r.id].flag = conflictText(c);
  }
  // Pantry items near their use-by day, with the planned meals that use them (pantry.js).
  const soon = useSoon(pantry, reads.today);
  const byRecipe = new Map(planned.map((r) => [r.id, r]));
  const meals = plans.filter((p) => byRecipe.has(p.recipe_id)).sort((a, b) => a.date.localeCompare(b.date)).map((p) => ({ recipe: byRecipe.get(p.recipe_id), date: p.date }));
  return clean({
    since,
    until,
    days,
    open_dinners: days.filter((d) => !d.meals.some((m) => m.meal === 'dinner')).map((d) => `${d.weekday} ${d.date}`),
    recipes,
    shared_ingredients: shared,
    open_requests: requests.map(requestView),
    swap_ideas: swaps.map(swapLine),
    use_soon: useSoonLines(soon.slice(0, SOON_SHOWN), meals, reads.today),
    use_soon_total: soon.length > SOON_SHOWN ? soon.length : undefined,
    menus: menus.map(menuLine),
    menuRecords: menus, // for the page (not in the tool's answer)
    swaps, // for the page (not in the tool's answer)
    note: [
      requests.length && 'open_requests come from people the owner shared the plan with: mention them, and resolve them with kitchen_requests once handled.',
      swaps.length && 'swap_ideas are suggestions only: change the plan only if the owner asks.',
      soon.length && 'use_soon: pantry items near their use-by day; suggest meals for the ones not in the plan.',
      mixed && 'A recipe planned with different servings shows its own ingredients; scale is per meal (servings over the recipe\'s).',
      flags.some((x) => isHard(x.c)) && 'A recipe flagged with an allergy or the diet goes against the household\'s preferences: point it out and offer a swap.',
      Object.values(recipes).some((r) => r.kcal_per_serving) && 'kcal_per_serving is estimated from the ingredients.',
    ].filter(Boolean).join(' ') || undefined,
  });
}

const mealPlan = defineTool({
  name: 'kitchen_meal_plan',
  description:
    'The owner\'s meal plan: what is planned for each day ("what\'s for dinner this week?", "what am I cooking tonight?"), with each planned recipe\'s time and ingredients, which days are still open, and pantry items to use soon (use_soon). ' +
    'Default: today and the next 6 days. since/until accept YYYY-MM-DD, "today", "tomorrow" or weekday names. ' +
    'A meal planned for more or fewer servings than its recipe has `scale`, and the recipe\'s ingredients are shown scaled. Recipes carry kcal_per_serving (estimated) and a flag when they go against the household\'s preferences. ' +
    'Also lists saved menus; menu: a name shows that menu\'s meals instead.',
  input: {
    since: { type: 'string', description: 'First day. Default today.' },
    until: { type: 'string', description: 'Last day. Default 6 days after since.' },
    menu: { type: 'string', description: 'A saved menu to show' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    if (args.menu !== undefined) {
      const menus = await menusCatalog(ctx);
      const m = findMenu(menus, args.menu);
      if (!m) throw new ToolError(`No menu named "${args.menu}". ${menus.length ? `Menus: ${menus.map((x) => x.name).join(', ')}.` : 'None are saved yet.'}`);
      return { menu: m.name, days: m.days, meals: menuMeals(m), note: 'Put it on the plan with kitchen_plan_meals {menu: {apply}} only when the owner asks.' };
    }
    const { swaps, menuRecords, ...report } = await mealPlanReport(ctx, range(args, ctx));
    return report;
  },
});

// ---------------------------------------------------------------- kitchen_groceries

function groceryView(g, deals) {
  return clean({
    id: g.id, name: g.name, quantity: g.quantity, checked: g.checked || undefined, for: g.for, added_by: g.added_by, price: g.price,
    on_sale: g.checked || !deals ? undefined : dealsFor(g.key, deals).slice(0, 2).map((d) => `${dealLabel(d)} (${d.item})`),
  });
}

function findItem(items, text) {
  const t = String(text ?? '').trim();
  const key = ingredientKey(t);
  return items.find((g) => g.id === t) || items.find((g) => g.key === key) || items.find((g) => key && g.key.includes(key));
}

/** The grocery list, pantry and current deals, read once. */
export async function groceryState(ctx, reads = kitchenReads(ctx)) {
  const [items, pantry, deals] = await Promise.all([reads.groceries(), reads.pantry(), reads.deals()]);
  return { items: [...items], pantryRecs: [...pantry], deals };
}

const byName = (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());

/** The list as the pages show it: every item with its id, who it is for and its deals. */
export function groceryLists({ items, pantryRecs, deals }) {
  return {
    to_buy: items.filter((g) => !g.checked).sort(byName).map((g) => groceryView(g, deals)),
    in_cart: items.filter((g) => g.checked).sort(byName).map((g) => groceryView(g)),
    pantry: [...pantryRecs].sort(byName).map((p) => clean({ id: p.id, name: p.name, qty: p.qty, unit: p.unit, expires: p.expires, opened: p.opened, out: p.out })),
  };
}

/**
 * The list's estimated cost and the weekly budget, for the owner (never on a share link):
 * { estimate (listEstimate), weekly?, text, budget? }. The pages show each item's cost from `estimate.costs`.
 */
export function groceryBudget({ items, deals }, budgetRec) {
  const estimate = listEstimate(items, deals);
  return { estimate, weekly: budgetRec?.weekly, text: estimateText(estimate), budget: budgetText(budgetRec?.weekly, estimate) };
}

/** The list as kitchen_groceries returns it: short rows, with the best current deal as `sale`. */
function groceryAnswer({ items, pantryRecs, deals }, today, budgetRec) {
  const row = (g) => {
    const [d] = dealsFor(g.key, deals);
    return clean({ id: g.id, name: g.name, qty: g.quantity, price: g.price, sale: d ? dealLabel(d) : undefined });
  };
  const b = groceryBudget({ items, deals }, budgetRec);
  return {
    to_buy: items.filter((g) => !g.checked).sort(byName).map(row),
    in_cart: items.filter((g) => g.checked).sort(byName).map((g) => g.name),
    estimate: b.text,
    budget: b.budget,
    pantry: [...pantryRecs].sort(byName).map((p) => pantryLine(p, today)),
  };
}

const WRITE_ARGS = ['add', 'from_plan', 'check', 'uncheck', 'remove', 'clear_checked', 'pantry_add', 'pantry_remove', 'pantry_use', 'price', 'budget'];
// Only the owner changes these; a share link (ctx.grant) may only add, check and uncheck.
const OWNER_ARGS = ['pantry_add', 'pantry_remove', 'pantry_use', 'stock', 'price', 'budget'];

/** A list argument whose items may be objects: an array as given, or a comma-separated string. */
const asItems = (v) => (Array.isArray(v) ? v.filter((x) => x && (typeof x === 'object' || String(x).trim())).map((x) => (typeof x === 'object' ? x : String(x).trim())) : asList(v));
const dollars = (v) => Number(String(v).trim().replace(/^\$/, ''));

const groceries = defineTool({
  name: 'kitchen_groceries',
  description:
    'The owner\'s grocery list and pantry staples. With no arguments, returns the list. ' +
    'from_plan: true adds the ingredients of every saved recipe on the meal plan (default today + 6 days, or since/until), grouping the same ingredient and skipping pantry staples and things already on the list; amounts are scaled to the servings planned. ' +
    'add: items to buy ("milk", "2 lb chicken thighs"). check / uncheck: items picked up (names or ids). remove: take items off. clear_checked: true removes picked-up items after shopping. ' +
    'pantry_add: what is in the kitchen, left off lists built from the plan: staples ("salt") or stock with an amount and use-by day ("12 eggs", {name, qty, unit, expires, opened}); adding one again updates or restocks it (qty 0: used up). pantry_remove takes it out of the pantry. ' +
    'pantry_use: "we\'re out of eggs" ("eggs": used up, goes on the list) or "3 eggs" (used some; at 0 it is out). Checking off an item that was out restocks it; stock: true with check or clear_checked puts every picked-up item in the pantry. ' +
    'price: {"milk": 3.49} what an item costs (null clears); budget: dollars a week (0 removes). ' +
    'With no arguments it returns the list: to_buy ({id, name, qty, price, sale: the best current store deal}), in_cart (names), estimate (from your prices and deal prices where units allow; it says how many items have no price), budget, and pantry (amount left, use-by, out); kitchen_deals shows the deals\' ad text. ' +
    'With changes it returns what changed and the list\'s counts (call again with no arguments to show the list). check/uncheck/remove take names or ids.',
  input: {
    add: { type: ['array', 'string'], items: { type: 'string' }, description: 'Items to buy, with amounts if known' },
    from_plan: { type: 'boolean', description: 'Add ingredients from the planned recipes' },
    since: { type: 'string', description: 'With from_plan: first day of the plan to shop for. Default today.' },
    until: { type: 'string', description: 'With from_plan: last day. Default 6 days after since.' },
    check: { type: ['array', 'string'], items: { type: 'string' }, description: 'Items picked up' },
    uncheck: { type: ['array', 'string'], items: { type: 'string' } },
    remove: { type: ['array', 'string'], items: { type: 'string' }, description: 'Items to take off the list' },
    clear_checked: { type: 'boolean', description: 'Remove every picked-up item' },
    pantry_add: { type: ['array', 'string'], items: { type: ['string', 'object'] }, description: 'Staples or stock: "salt", "12 eggs", or { name, qty?, unit?, expires? (YYYY-MM-DD, a weekday, "in 5 days"), opened? }' },
    pantry_remove: { type: ['array', 'string'], items: { type: 'string' } },
    pantry_use: { type: ['array', 'string'], items: { type: ['string', 'object'] }, description: 'Used up ("eggs") or used some ("3 eggs", { name, qty, unit? })' },
    stock: { type: 'boolean', description: 'With check or clear_checked: put the picked-up items in the pantry' },
    price: { type: 'object', description: 'Item name -> what it costs in dollars, e.g. {"milk": 3.49}; null clears' },
    budget: { type: 'number', minimum: 0, description: 'Weekly grocery budget in dollars; 0 removes it' },
  },
  handler: async (args, ctx) => {
    const changes = {};
    const reads = kitchenReads(ctx);
    const today = reads.today;
    const owner = !ctx.grant;
    if (!owner && OWNER_ARGS.some((k) => args[k] !== undefined)) throw new ToolError('A share link can only add, check and uncheck items.');
    const [state, budgetRec] = await Promise.all([groceryState(ctx, reads), reads.budget()]);
    // Changes are made in memory and written at the end in two batched queries, so a long
    // list (a week of recipes) stays inside D1's per-request query limit. The answer is built
    // from the same in-memory state, so nothing is read twice.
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

    const replacePantry = (old, next) => {
      state.pantryRecs[state.pantryRecs.indexOf(old)] = stage(next);
      return next;
    };
    const zeroed = []; // set to 0 left: used up, with pantry_use below
    for (const [i, x] of asItems(args.pantry_add).entries()) {
      const it = pantryItem(x, parseIngredient, today, `pantry_add[${i}]`);
      if (!it.key) continue;
      const p = (x?.id && state.pantryRecs.find((r) => r.id === x.id)) || state.pantryRecs.find((r) => r.key === it.key);
      if (it.qty === 0) {
        if (p) zeroed.push({ id: p.id, name: p.name });
        continue;
      }
      if (!p) {
        const rec = stage(clean({ id: newId('pn_'), type: 'pantry', name: it.name, key: it.key, qty: it.qty, unit: it.unit, expires: it.expires, opened: it.opened }));
        state.pantryRecs.push(rec);
        (changes.pantry_added ||= []).push(pantryLine(rec, today));
        continue;
      }
      // Already there: new amounts and days replace the old; one that was out is restocked (its old days dropped).
      const next = { out: null };
      if (it.qty !== undefined) Object.assign(next, { qty: it.qty, unit: it.unit ?? null });
      else if (p.out) next.qty = null;
      if (it.expires !== undefined) next.expires = it.expires;
      else if (p.out) next.expires = null;
      if (it.opened !== undefined) next.opened = it.opened;
      else if (p.out) next.opened = null;
      if (!p.out && Object.keys(next).length === 1) continue; // a staple named again: nothing to change
      (changes.pantry_updated ||= []).push(pantryLine(replacePantry(p, mergeRecord(p, next)), today));
    }
    for (const name of asList(args.pantry_remove)) {
      const key = ingredientKey(name);
      const p = state.pantryRecs.find((x) => x.id === name || x.key === key);
      if (!p) continue;
      drop(p.id);
      state.pantryRecs = state.pantryRecs.filter((x) => x !== p);
      (changes.pantry_removed ||= []).push(p.name);
    }
    const staples = () => stockKeys(state.pantryRecs);

    const replaceItem = (old, next) => {
      state.items[state.items.indexOf(old)] = stage(next);
    };
    const upsert = (parsed, forRecipe) => {
      const existing = state.items.find((g) => g.key === parsed.key);
      if (existing) {
        if (forRecipe && (existing.for || []).includes(forRecipe)) return 'skipped';
        // Needed again, so it goes back on the list even if it was already picked up.
        const next = { quantity: addQuantity(existing.quantity, parsed.quantity) || null, checked: null, stocked: null };
        if (forRecipe) next.for = [...(existing.for || []), forRecipe];
        replaceItem(existing, mergeRecord(existing, next));
        return 'merged';
      }
      state.items.push(stage(clean({ id: newId('gr_'), type: 'grocery', name: parsed.name, key: parsed.key, quantity: parsed.quantity, for: forRecipe ? [forRecipe] : undefined, added_by: ctx.actor })));
      return 'added';
    };

    if (args.from_plan) {
      const { since, until } = range(args, ctx);
      const week = await weekPlan(ctx, since, until);
      const plans = week.plans.sort((a, b) => a.date.localeCompare(b.date) || String(a.created_at).localeCompare(String(b.created_at)));
      const ids = [...new Set(plans.map((p) => p.recipe_id).filter(Boolean))];
      const recipes = new Map((await reads.recipesById(ids, ['name', 'ingredients', 'servings'])).map((r) => [r.id, r]));
      const fromPlan = { since, until, added: [], skipped_pantry: [], without_ingredients: [], scaled: [] };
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
        // Bought for the most servings it is planned for (scale.js); amounts that aren't numbers stay as text.
        const mine = plans.filter((q) => q.recipe_id === r.id);
        const f = Math.max(...mine.map((q) => planFactor(q.servings, r.servings)));
        if (f !== 1) fromPlan.scaled.push(`${r.name} ${scaleLabel(f, Math.max(...mine.map((q) => q.servings || 0)) || undefined)}`);
        for (const line of r.ingredients) {
          const raw = parseIngredient(line);
          const parsed = f === 1 ? raw : { ...raw, quantity: scaleQuantity(raw.quantity, f) };
          if (!parsed.key) continue;
          if (pantryCovers(staples(), parsed.key)) {
            if (!fromPlan.skipped_pantry.includes(parsed.name)) fromPlan.skipped_pantry.push(parsed.name);
            continue;
          }
          const what = upsert(parsed, r.name);
          if (what !== 'skipped') fromPlan.added.push(parsed.quantity ? `${parsed.quantity} ${parsed.name}` : parsed.name);
        }
      }
      fromPlan.repeated_recipes = [...new Set(plans.filter((p, i) => p.recipe_id && plans.findIndex((q) => q.recipe_id === p.recipe_id) !== i).map((p) => p.name))];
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

    // Used some or used up: what is left, or out and back on the list.
    for (const [i, x] of [...asItems(args.pantry_use), ...zeroed].entries()) {
      const it = pantryItem(x, parseIngredient, today, `pantry_use[${i}]`);
      if (!it.key) continue;
      const p = findPantry(state.pantryRecs, typeof x === 'object' ? x.id ?? x.name : x, it.key);
      if (it.qty !== undefined && it.qty > 0) {
        if (!p) {
          (changes.not_in_pantry ||= []).push(it.name);
          continue;
        }
        if (p.qty === undefined) {
          (changes.pantry_used ||= []).push(`${p.name}: no amount kept, still in stock`);
          continue;
        }
        const { left, mismatch } = usedFrom(p, it);
        if (mismatch) {
          (changes.pantry_used ||= []).push(`${p.name}: has ${amountText(p.qty, p.unit)}, used ${amountText(it.qty, it.unit)}; unchanged, give what is left with pantry_add`);
          continue;
        }
        if (left > 0) {
          (changes.pantry_used ||= []).push(pantryLine(replacePantry(p, mergeRecord(p, { qty: left })), today));
          continue;
        }
      }
      if (p) replacePantry(p, mergeRecord(p, { out: true, qty: null, expires: null, opened: null }));
      upsert({ name: p?.name ?? it.name, key: p?.key ?? it.key });
      (changes.out_now_on_list ||= []).push(p ? p.name : it.name);
    }

    if (args.price !== undefined) {
      if (!args.price || typeof args.price !== 'object' || Array.isArray(args.price)) throw new ToolError('price is an object of item -> dollars, e.g. {"milk": 3.49}.');
      for (const [name, v] of Object.entries(args.price)) {
        const g = findItem(state.items, name);
        if (!g) {
          (changes.not_found ||= []).push(name);
          continue;
        }
        const price = v === null || v === '' ? null : Math.round(dollars(v) * 100) / 100;
        if (price !== null && !(price >= 0)) throw new ToolError(`price of ${name} must be dollars, e.g. 3.49 (null clears it)`);
        replaceItem(g, mergeRecord(g, { price }));
        (changes.priced ||= []).push(price === null ? `${g.name}: cleared` : `${g.name}: ${money(price)}`);
      }
    }

    // Bought: an item the pantry has as out is restocked (the owner only: a share link changes the
    // list alone). stock: true also puts the other picked-up items in the pantry.
    // An item already put in the pantry is marked `stocked`, so it is never counted twice.
    const toPantry = (g) => {
      if (!owner || g.stocked) return;
      const mark = () => replaceItem(g, mergeRecord(g, { stocked: true }));
      const p = findPantry(state.pantryRecs, '', g.key);
      const amount = boughtAmount(g);
      if (p?.out) {
        replacePantry(p, mergeRecord(p, { out: null, qty: amount.qty ?? null, unit: amount.unit ?? null }));
        (changes.restocked ||= []).push(p.name);
        mark();
      } else if (args.stock && p) {
        if (p.qty !== undefined && amount.qty !== undefined && (p.unit || '') === (amount.unit || '')) {
          replacePantry(p, mergeRecord(p, { qty: Math.round((p.qty + amount.qty) * 100) / 100 }));
          (changes.restocked ||= []).push(p.name);
        }
        mark();
      } else if (args.stock) {
        state.pantryRecs.push(stage(clean({ id: newId('pn_'), type: 'pantry', name: g.name, key: g.key, qty: amount.qty, unit: amount.unit })));
        (changes.stocked ||= []).push(g.name);
        mark();
      }
    };

    const setChecked = (names, checked, label) => {
      for (const name of asList(names)) {
        const g = findItem(state.items, name);
        if (!g) {
          (changes.not_found ||= []).push(name);
          continue;
        }
        const next = mergeRecord(g, { checked: checked || null });
        replaceItem(g, next);
        (changes[label] ||= []).push(g.name);
        if (checked) toPantry(next);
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
        toPantry(g);
        drop(g.id);
        (changes.cleared ||= []).push(g.name);
      }
      state.items = state.items.filter((x) => !x.checked);
    }

    let weekly = budgetRec?.weekly;
    if (args.budget !== undefined) {
      const b = Math.round(dollars(args.budget) * 100) / 100;
      if (!(b >= 0)) throw new ToolError('budget is dollars a week, e.g. 150 (0 removes it).');
      if (b > 0) stage({ id: BUDGET_ID, type: 'budget', weekly: b });
      else if (budgetRec) drop(BUDGET_ID);
      weekly = b || undefined;
      changes.budget_set = b ? `${money(b)} a week` : 'removed';
    }

    await ctx.store.putMany(D, [...writes.values()]);
    await ctx.store.removeMany(D, [...removes]);
    const list = groceryAnswer(state, today, weekly ? { weekly } : null);
    if (!WRITE_ARGS.some((k) => args[k] !== undefined)) return clean(list);
    // A change answers with what changed and the list's size, not the whole list again.
    const priced = args.price !== undefined || args.budget !== undefined;
    return clean({
      ...changes,
      list: { to_buy: list.to_buy.length, on_sale: list.to_buy.filter((g) => g.sale).length, in_cart: list.in_cart.length },
      estimate: priced ? list.estimate : undefined,
      budget: priced ? list.budget : undefined,
    });
  },
});

// ---------------------------------------------------------------- deals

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
    const reads = kitchenReads(ctx);
    const today = reads.today;

    // This store's earlier deals: replaced, or (replace: false) kept while they still run.
    const old = await ctx.store.list(D, { type: 'deal', where: { store: { eqi: store } }, all: true });
    const keep = args.replace === false ? old.filter((d) => !d.valid_until || d.valid_until >= today) : [];
    const gone = old.filter((d) => !keep.includes(d));
    const replaced = await ctx.store.removeMany(D, gone.map((d) => d.id));
    const fresh = lines.map(({ item, deal }) => clean({
      id: newId('dl_'), type: 'deal', date: from, valid_until: until, store, item: item.slice(0, 160), deal: deal.slice(0, 120),
      ...parsePrice(deal), keys: dealKeys(item.slice(0, 160)),
    }));
    // The deals and the store's sale index in one batch.
    const sale = saleRecord(store, [...fresh, ...keep]);
    await ctx.store.putMany(D, [...fresh, sale]);

    const [recipes, staples] = await Promise.all([reads.recipes(), reads.staples()]);
    const deals = matcherFromSales([sale], today);
    const onSale = recipes
      .map((r) => ({ name: r.name, on_sale: recipeOnSale(r, deals, staples) }))
      .filter((r) => r.on_sale.length)
      .sort((a, b) => b.on_sale.length - a.on_sale.length)
      .slice(0, 10)
      .map((r) => ({ name: r.name, on_sale: r.on_sale.map((s) => `${s.ingredient} (${s.deal})`) }));
    return clean({ store, saved: lines.length, replaced, valid_from: from, valid_until: until, recipes_on_sale: onSale });
  },
});

/** Keep only deals passing `pred` in a matcher. */
function filterMatcher(m, pred) {
  const deals = m.deals.filter(pred);
  const keep = new Set(deals);
  const byKey = new Map();
  for (const [k, list] of m.byKey) {
    const l = list.filter((d) => keep.has(d));
    if (l.length) byKey.set(k, l);
  }
  return { deals, byKey, stores: dealMatcher(deals).stores };
}

/**
 * Standout meat and seafood on their own merit, not only for saved recipes (meat is usually the
 * dearest part of a meal, so a cheap cut can be worth changing a meal for): per-lb deals, cheapest
 * first, and the ones priced per item, which have no weight to compare.
 */
export function meatDeals(deals, limit = 8) {
  const meat = deals.deals.filter((d) => d.price && meatKind(d.item));
  const money = (n) => `$${n.toFixed(2)}`;
  const perLb = meat.filter((d) => d.unit === 'lb').sort((a, b) => a.price - b.price || a.item.localeCompare(b.item));
  const each = meat.filter((d) => d.unit !== 'lb').sort((a, b) => a.price - b.price);
  return {
    perLb: perLb.slice(0, limit).map((d) => ({ ...d, label: `${d.item}: ${money(d.price)}/lb at ${d.store}, until ${d.valid_until}` })),
    each: each.slice(0, 5).map((d) => ({ ...d, label: `${d.item}: ${d.deal} at ${d.store}` })),
  };
}

/** Current deals matched to recipes and the grocery list, as kitchen_deals returns it. Used by the page too. */
export async function dealsReport(ctx, args = {}, reads = kitchenReads(ctx)) {
  const limit = args.limit ?? 15;
  let deals = await reads.deals();
  if (args.store) deals = filterMatcher(deals, (d) => storeKey(d.store).includes(storeKey(args.store)));
  if (!deals.deals.length) {
    return { stores: [], note: args.store ? `No current deals saved for ${args.store}.` : 'No current deals saved. Read a store\'s weekly ad (in a browser) and save it with kitchen_save_deals.' };
  }
  const [recipes, staples, items, prefs] = await Promise.all([reads.recipes(), reads.staples(), reads.groceries(), reads.prefs()]);
  // The household's allergies and diet leave recipes and meat deals out (preferences.js).
  const fits = (texts) => !isHard(conflicts(prefs, texts));
  const ranked = recipes
    .map((r) => ({ r, on_sale: recipeOnSale(r, deals, staples) }))
    .filter((x) => x.on_sale.length && fits(recipeTexts(x.r)))
    .sort((a, b) => b.on_sale.length - a.on_sale.length || (b.r.rating ?? 0) - (a.r.rating ?? 0));
  const recipesOnSale = ranked
    .slice(0, limit)
    .map((x) => clean({ name: x.r.name, rating: x.r.rating, on_sale: x.on_sale.map((s) => `${s.ingredient} (${s.deal}, ${s.item})`) }));
  const view = (d) => clean({ store: d.store, item: d.item, deal: d.deal, valid_until: d.valid_until });
  let matching;
  if (args.query) matching = dealsFor(ingredientKey(args.query) || args.query, deals).slice(0, limit).map(view);
  else if (args.store) matching = deals.deals.slice(0, limit).map(view);
  const groceriesOnSale = [];
  for (const g of items.filter((x) => !x.checked).sort(byName)) {
    const [d] = dealsFor(g.key, deals);
    if (d) groceriesOnSale.push(`${g.name}: ${dealLabel(d)} (${d.item})`);
  }
  const meat = meatDeals(prefs ? filterMatcher(deals, (d) => fits([d.item])) : deals);
  return clean({
    stores: deals.stores,
    potential_deals: meat.perLb.map((d) => d.label),
    meat_priced_each: meat.each.length ? meat.each.map((d) => d.label) : undefined,
    query_deals: matching,
    recipes_on_sale: recipesOnSale,
    recipes_on_sale_total: ranked.length > recipesOnSale.length ? ranked.length : undefined,
    shared_ingredients: sharedAcross(ranked.slice(0, 6).map((x) => x.r), staples),
    groceries_on_sale: groceriesOnSale.slice(0, limit),
    groceries_on_sale_total: groceriesOnSale.length > limit ? groceriesOnSale.length : undefined,
  });
}

const dealsTool = defineTool({
  name: 'kitchen_deals',
  description:
    'This week\'s saved store deals, matched to the owner\'s recipes and grocery list ("what\'s on sale?", "what should we cook with this week\'s deals?", "where is chicken cheapest?"). ' +
    'Returns which stores have deals and until when, potential_deals (the cheapest meat and seafood per lb, worth planning a meal around; meat_priced_each has no weight to compare), saved recipes ranked by how many ingredients are on sale, grocery items on sale (best deal each), and, with query or store, the matching deals. Lists show the first `limit`, with a *_total when there are more. ' +
    'Matching is by what each item is, but check the deal text before calling something a match. Deals are saved with kitchen_save_deals. When suggesting meals, also say which ingredients they share with each other so one shop covers several meals.',
  input: {
    query: { type: 'string', description: 'An ingredient or item to look up, e.g. "chicken thighs"' },
    store: { type: 'string', description: 'Only this store' },
    limit: { type: 'integer', minimum: 1, maximum: 60, description: 'Max deals, recipes and grocery items listed. Default 15' },
  },
  readOnly: true,
  handler: async (args, ctx) => dealsReport(ctx, args),
});

// ---------------------------------------------------------------- swap ideas

const suggestSwaps = defineTool({
  name: 'kitchen_suggest_swaps',
  description:
    'Leave swap ideas on the meal plan for the owner to decide, never applied: a cheaper or better choice for a planned meal ("Mon tortas: use the birria instead of carne asada, flap meat is $12.99/lb") ' +
    'or a meal for an open day built around a deal ("chicken pozole rojo, thighs $2.99/lb"). They show with the plan (kitchen_meal_plan swap_ideas, the kitchen page). ' +
    'suggest: [{ day, meal?, text, deal? }] replaces the open ideas (replace: false adds to them). resolve: [{ id, status: done|dismissed }]. Change the plan itself only when the owner asks.',
  input: {
    suggest: {
      type: 'array',
      items: { type: 'object', properties: { day: { type: 'string' }, meal: { type: 'string' }, text: { type: 'string' }, deal: { type: 'string' } }, required: ['day', 'text'] },
      description: 'day: YYYY-MM-DD, "today" or a weekday name; text: the idea; deal: the price behind it, e.g. "Superior: $2.99 lb, until 12-08"',
    },
    replace: { type: 'boolean', description: 'Remove the open ideas first. Default true.' },
    resolve: {
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['done', 'dismissed'] } }, required: ['id'] },
      description: 'Ideas taken (done) or turned down (dismissed)',
    },
  },
  handler: async (args, ctx) => {
    const ideas = (args.suggest || []).map((x, i) => {
      const text = String(x?.text ?? '').trim().slice(0, 300);
      if (!text) throw new ToolError(`suggest[${i}]: text is empty`);
      const meal = x.meal ? MEAL_ALIASES[String(x.meal).toLowerCase()] || String(x.meal).toLowerCase() : undefined;
      if (meal && !MEALS.includes(meal)) throw new ToolError(`suggest[${i}].meal must be one of ${MEALS.join(', ')}`);
      return clean({ id: newId('sw_'), type: 'swap', date: planDate(x.day, ctx, `suggest[${i}].day`), meal, text, deal: x.deal ? String(x.deal).trim().slice(0, 160) : undefined, status: 'open' });
    });
    if (ideas.length > 20) throw new ToolError('At most 20 swap ideas at a time.');
    const asked = args.resolve || [];
    if (!ideas.length && !asked.length) throw new ToolError('Pass suggest (swap ideas) or resolve (ids from kitchen_meal_plan swap_ideas).');
    const today = localDate(ctx);
    let removed = 0;
    if (ideas.length && args.replace !== false) {
      const open = await ctx.store.list(D, { type: 'swap', where: { status: 'open' }, fields: [], limit: 200 });
      await ctx.store.removeMany(D, open.map((w) => w.id));
      removed = open.length;
    }
    const found = new Map((await ctx.store.getMany(D, asked.map((r) => String(r?.id ?? '')))).map((r) => [r.id, r]));
    const resolved = asked.map((r, i) => {
      const rec = found.get(String(r?.id ?? ''));
      if (!rec || rec.type !== 'swap') throw new ToolError(`resolve[${i}]: no swap idea with id ${r?.id}`);
      return mergeRecord(rec, { status: r.status === 'dismissed' ? 'dismissed' : 'done' });
    });
    await ctx.store.commit({ put: { [D]: [...ideas, ...resolved] } });
    const [open, prefs] = await Promise.all([openSwaps(ctx, today, addDays(today, 62)), ideas.length ? getPrefs(ctx.store) : null]);
    // An idea that names something the household is allergic to (or off their diet) is flagged.
    const against = ideas.map((w) => [w, conflicts(prefs, [w.text])]).filter(([, c]) => isHard(c)).map(([w, c]) => `${w.id}: ${conflictText(c)}`);
    return clean({
      saved: ideas.length || undefined,
      replaced: removed || undefined,
      resolved: resolved.length || undefined,
      swap_ideas: open.map(swapLine),
      preferences_flags: against.length ? against : undefined,
      message: ideas.length ? `Left ${ideas.length} swap idea${ideas.length === 1 ? '' : 's'} on the plan; the plan itself is unchanged.` : undefined,
    });
  },
});

// ---------------------------------------------------------------- requests

/** A request from someone the owner shared the plan with. Used by the shared page. */
export async function addRequest(ctx, text, link) {
  const t = String(text ?? '').trim().slice(0, 500);
  if (!t) throw new ToolError('Write what you would like changed.');
  const open = await ctx.store.count(D, { type: 'request', where: { status: 'open', link_id: link.id } });
  if (open >= 30) throw new ToolError('There are already 30 open requests from this link. Wait for some to be answered.');
  return ctx.store.put(D, { id: newId('rq_'), type: 'request', date: localDate(ctx), text: t, from: link.name, link_id: link.id, status: 'open' });
}

/** Requests sent through one share link, newest first. */
export async function requestsFrom(ctx, linkId) {
  return (await ctx.store.list(D, { type: 'request', where: { link_id: linkId }, limit: 10 })).map(requestView);
}

/** Open requests and the last few resolved, as kitchen_requests returns them. Used by the page too. */
export async function requestsReport(ctx) {
  const [open, resolved] = await Promise.all([
    openRequests(ctx),
    ctx.store.list(D, { type: 'request', where: { status: { in: ['done', 'dismissed'] } }, limit: 5 }),
  ]);
  return clean({ open: open.map(requestView), recently_resolved: resolved.map(requestView) });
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
    const asked = args.resolve || [];
    const found = new Map((await ctx.store.getMany(D, asked.map((r) => String(r?.id ?? '')))).map((r) => [r.id, r]));
    const next = asked.map((r, i) => {
      const rec = found.get(String(r?.id ?? ''));
      if (!rec || rec.type !== 'request') throw new ToolError(`resolve[${i}]: no request with id ${r?.id}`);
      const status = r.status || 'done';
      if (!['done', 'dismissed', 'open'].includes(status)) throw new ToolError(`resolve[${i}].status must be done, dismissed or open`);
      const reply = r.reply === undefined ? undefined : String(r.reply).trim().slice(0, 500) || null;
      return mergeRecord(rec, clean({ status, reply }));
    });
    const resolved = (await ctx.store.putMany(D, next)).map(requestView);
    return clean({ resolved, ...(await requestsReport(ctx)) });
  },
});

// ---------------------------------------------------------------- backfills

/** Match keys on deals saved before deals had them. */
const dealKeysBackfill = {
  name: 'kitchen-deal-keys',
  async step({ store }) {
    const recs = await store.list(D, { type: 'deal', where: { keys: { exists: false } }, limit: 200 });
    await store.putMany(D, recs.map(({ device, created_at, updated_at, ...r }) => ({ ...r, keys: dealKeys(r.item) })));
    return recs.length < 200 ? { done: true } : {};
  },
};

/** Match keys again on every deal, 200 per step in id order, when the matching rule changes (v2: by what the item is). */
const dealKeysAgainBackfill = {
  name: 'kitchen-deal-keys-2',
  async step({ store }, cursor) {
    const PAGE = 200;
    const recs = await store.list(D, { type: 'deal', where: cursor ? { id: { gt: cursor } } : {}, order: { by: 'id', desc: false }, limit: PAGE });
    const changed = recs.filter((r) => JSON.stringify(r.keys) !== JSON.stringify(dealKeys(r.item)));
    if (changed.length) await store.putMany(D, changed.map(({ device, created_at, updated_at, ...r }) => ({ ...r, keys: dealKeys(r.item) })));
    return recs.length < PAGE ? { done: true } : { cursor: recs.at(-1).id };
  },
};

/** One sale record per store from its saved deals, one store per step. Rebuilding is idempotent. */
const saleIndexBackfill = {
  name: 'kitchen-sale-index',
  async step({ store }, cursor) {
    const stores = [...new Set((await store.group(D, { type: 'deal', by: 'store' })).map((g) => storeKey(g.key)).filter(Boolean))].sort();
    const i = cursor?.i ?? 0;
    if (i >= stores.length) return { done: true };
    const deals = await store.list(D, { type: 'deal', where: { store: { eqi: stores[i] } }, all: true });
    if (deals.length) await store.putMany(D, [saleRecord(deals[0].store, deals)]);
    return i + 1 >= stores.length ? { done: true } : { cursor: { i: i + 1 } };
  },
};

/**
 * Links plan entries made before links existed to their recipe (`of`), 200 per step in id order.
 * Recipes deleted since are skipped (a link needs both ends). Links are upserts: safe to repeat.
 */
const planRecipeBackfill = {
  name: 'kitchen-plan-recipe',
  async step({ store }, cursor) {
    const PAGE = 200;
    const where = { recipe_id: { exists: true }, ...(cursor ? { id: { gt: cursor } } : {}) };
    const plans = await store.list(D, { type: 'plan', where, order: { by: 'id', desc: false }, fields: ['recipe_id'], limit: PAGE });
    if (!plans.length) return { done: true };
    const recipes = new Set((await store.getMany('food', plans.map((p) => p.recipe_id), { fields: [] })).filter((r) => r.type === 'recipe').map((r) => r.id));
    await store.link(plans.filter((p) => recipes.has(p.recipe_id)).map((p) => ({ from: [D, p.id], rel: 'of', to: ['food', p.recipe_id] })));
    return plans.length < PAGE ? { done: true } : { cursor: plans.at(-1).id };
  },
};

export default {
  name: 'kitchen',
  description:
    'Cooking at home: a meal plan (kitchen_plan_meals, kitchen_meal_plan), a grocery list from it that skips pantry staples (kitchen_groceries), store deals and swap ideas (kitchen_save_deals, kitchen_deals, kitchen_suggest_swaps), and requests from people the plan is shared with (kitchen_requests). Recipes live in food.',
  tools: [planMeals, mealPlan, groceries, saveDeals, dealsTool, suggestSwaps, requestsTool],
  // Matching rule v2: new keys on every deal, then every store's sale index rebuilt from them.
  backfills: [dealKeysBackfill, saleIndexBackfill, planRecipeBackfill, dealKeysAgainBackfill, { ...saleIndexBackfill, name: 'kitchen-sale-index-2' }],
  recap, // a month or year in review (recap.js)
};
