// /kitchen: plan the week's meals, build the grocery list from it, keep recipes and log what you cooked.
import { esc } from '../html.js';
import { localDate } from '../core/tools.js';
import { recipeView, cookView } from '../domains/food/lib.js';
import { MEALS } from '../domains/kitchen/lib.js';
import { call, text, num, ratingSelect, hidden, fmtDay, meta } from './shell.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function weekStart(url, ctx) {
  const from = url.searchParams.get('from');
  return from && DATE_RE.test(from) ? from : localDate(ctx);
}

function act(action, fields, button, { cls = '', confirm, label } = {}) {
  return `<form class="inline" method="post"${confirm ? ` onsubmit="return confirm('${esc(confirm)}')"` : ''}>${hidden({ action, ...fields })}<button class="${cls}"${label ? ` aria-label="${esc(label)}"` : ''}>${button}</button></form>`;
}

const mealSelect = (selected = 'dinner') =>
  `<select class="small" name="meal" aria-label="Meal">${MEALS.map((m) => `<option value="${m}"${m === selected ? ' selected' : ''}>${cap(m)}</option>`).join('')}</select>`;

function planSection(plan, back, today, recipesById) {
  const from = plan.since;
  const days = plan.days.map((d) => {
    const rows = d.meals.map((m) => {
      const r = m.recipe_id && recipesById.get(m.recipe_id);
      return `<li><div class="what"><span class="tag">${esc(m.meal)}</span>${r ? `<a href="#r-${esc(r.id)}">${esc(m.name)}</a>` : esc(m.name)}${r?.time_min ? ` <span class="meta">${esc(r.time_min)} min</span>` : ''}</div>
<div class="acts">${act('plan_remove', { id: m.id, back }, '✕', { cls: 'ghost', label: `Remove ${m.name}` })}</div></li>`;
    });
    return `<div class="day${d.date === today ? ' today' : ''}">
<h3>${fmtDay(d.date)}${d.date === today ? ' <span class="meta">today</span>' : ''}</h3>
${rows.length ? `<ul class="rows">${rows.join('')}</ul>` : ''}
<form class="inline" method="post">${hidden({ action: 'plan_add', date: d.date, back })}${mealSelect()}
  <input name="recipe" list="recipe-names" placeholder="Recipe or meal" maxlength="120" required aria-label="Recipe or meal for ${esc(fmtDay(d.date))}" style="flex:1;min-width:9rem">
  <button>Add</button></form>
</div>`;
  });
  const planned = plan.days.some((d) => d.meals.length);
  return `<section class="card" id="plan">
<div class="weeknav"><h2 style="margin:0">Meal plan</h2>
<span class="acts"><a href="/kitchen?from=${addDays(from, -7)}#plan">← Earlier</a>${from !== today ? `<a href="/kitchen#plan">This week</a>` : ''}<a href="/kitchen?from=${addDays(from, 7)}#plan">Later →</a></span></div>
<p class="muted">${fmtDay(plan.since)} to ${fmtDay(plan.until)}. Or ask Claude: "plan dinners for this week from my favourites".</p>
<div class="days">${days.join('')}</div>
${planned ? `<form method="post" style="margin-top:.9rem">${hidden({ action: 'grocery_from_plan', since: plan.since, until: plan.until, back })}<button class="primary">Add these meals' ingredients to the grocery list</button></form>` : ''}
</section>`;
}

function grocerySection(g, back) {
  const row = (item, done) => `<li class="${done ? 'done' : ''}">
<form method="post" class="what">${hidden({ action: done ? 'grocery_uncheck' : 'grocery_check', id: item.id, back })}
<button class="check" aria-label="${done ? 'Put back' : 'Picked up'}: ${esc(item.name)}"><span class="box"></span><span><b>${esc(item.name)}</b>${item.quantity ? ` <span class="meta">${esc(item.quantity)}</span>` : ''}${item.for?.length ? `<br><span class="meta">for ${esc(item.for.join(', '))}</span>` : ''}</span></button></form>
<div class="acts">${act('grocery_remove', { id: item.id, back }, '✕', { cls: 'ghost', label: `Remove ${item.name}` })}</div></li>`;
  const toBuy = g.to_buy || [];
  const inCart = g.in_cart || [];
  return `<section class="card" id="groceries">
<h2>Grocery list <span class="count">${toBuy.length} to buy</span></h2>
<form class="inline" method="post" style="width:100%;margin-bottom:.5rem">${hidden({ action: 'grocery_add', back })}
  <input name="item" placeholder="Add an item, e.g. 2 lb chicken thighs" maxlength="120" required aria-label="Item to buy" style="flex:1;min-width:10rem"><button>Add</button></form>
${toBuy.length ? `<ul class="rows">${toBuy.map((i) => row(i, false)).join('')}</ul>` : '<p class="empty">Nothing to buy. Add items above, or add a week of planned meals.</p>'}
${inCart.length ? `<h3 style="margin-top:1rem">Picked up</h3><ul class="rows">${inCart.map((i) => row(i, true)).join('')}</ul>
${act('grocery_clear', { back }, 'Clear picked-up items')}` : ''}
</section>`;
}

function recipeCard(r, today, back) {
  const full = recipeView(r, { full: true });
  return `<li id="r-${esc(r.id)}"><details style="width:100%"><summary><div class="what"><b>${esc(r.name)}</b><div class="meta">${meta(
    full.rating !== undefined && `${full.rating}/10`, full.times_cooked ? `cooked ${full.times_cooked}×` : 'not cooked yet', full.time_min && `${full.time_min} min`,
    full.last_cooked && `last ${fmtDay(full.last_cooked)}`, (full.cuisine || []).join(', ')
  )}</div></div></summary>
${full.ingredients?.length ? `<h3>Ingredients</h3><ul class="sub">${full.ingredients.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '<p class="empty">No ingredients saved, so it adds nothing to the grocery list. Ask Claude to fill them in, or paste them when you add the recipe again.</p>'}
${full.steps?.length ? `<h3 style="margin-top:.75rem">Steps</h3><ol class="sub">${full.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
${full.notes ? `<p class="muted">${esc(full.notes)}</p>` : ''}
${full.last_tweaks ? `<p class="muted">Last time: ${esc(full.last_tweaks)}</p>` : ''}
<div class="acts" style="margin-top:.75rem">
  <form class="inline" method="post">${hidden({ action: 'cooked', recipe: r.id, back })}<input type="date" name="date" value="${today}" aria-label="Date cooked" style="width:auto">${ratingSelect('rating', undefined, 'Rate')}<button>Cooked it</button></form>
  <form class="inline" method="post">${hidden({ action: 'plan_add', recipe: r.id, back })}<input type="date" name="date" value="${today}" aria-label="Plan for" style="width:auto">${mealSelect()}<button>Plan it</button></form>
</div></details></li>`;
}

function recipesSection(recipes, cooks, today, back) {
  const sorted = [...recipes].sort((a, b) => (b.times_cooked || 0) - (a.times_cooked || 0) || (b.rating ?? -1) - (a.rating ?? -1) || a.name.localeCompare(b.name));
  return `<section class="card" id="recipes">
<h2>Recipes <span class="count">${recipes.length}</span></h2>
${sorted.length ? `<ul class="rows">${sorted.map((r) => recipeCard(r, today, back)).join('')}</ul>` : '<p class="empty">No recipes yet. Add one below, or paste a recipe link into Claude and say "save this recipe".</p>'}
<details style="margin-top:.75rem"><summary><span class="pill">+ Add a recipe</span></summary>
<form method="post" class="grid" style="margin-top:.5rem">${hidden({ action: 'recipe_add', back })}
  <div class="wide"><label for="r-name">Name</label><input id="r-name" name="name" required maxlength="120"></div>
  <div class="wide"><label for="r-ing">Ingredients, one per line with amounts</label><textarea id="r-ing" name="ingredients" placeholder="2 cups basmati rice&#10;1 lb chicken thighs&#10;1 onion, diced"></textarea></div>
  <div class="wide"><label for="r-steps">Steps, one per line (optional)</label><textarea id="r-steps" name="steps"></textarea></div>
  <div><label for="r-time">Total minutes</label><input id="r-time" name="time_min" type="number" min="1" max="2000" inputmode="numeric"></div>
  <div><label for="r-serv">Servings</label><input id="r-serv" name="servings" type="number" min="1" max="100" inputmode="numeric"></div>
  <div><label for="r-cuisine">Cuisine</label><input id="r-cuisine" name="cuisine" maxlength="60" placeholder="indian"></div>
  <div><label for="r-tags">Tags</label><input id="r-tags" name="tags" maxlength="120" placeholder="weeknight, meal prep"></div>
  <div><button class="primary">Save recipe</button></div>
</form></details>
${cooks.length ? `<h3 style="margin-top:1.25rem">Recently cooked</h3><ul class="rows">${cooks.map((c) => `<li><div class="what"><b>${esc(c.recipe_name)}</b><div class="meta">${meta(fmtDay(c.date), c.rating !== undefined && `${c.rating}/10`, c.tweaks)}</div></div></li>`).join('')}</ul>` : ''}
</section>`;
}

function pantrySection(pantry, back) {
  return `<section class="card" id="pantry">
<h2>Pantry staples <span class="count">${pantry.length}</span></h2>
<p class="muted">Things you always have. They're left off grocery lists built from the meal plan.</p>
${pantry.length ? `<ul class="chips">${pantry.map((p) => `<li>${esc(p.name)}${act('pantry_remove', { id: p.id, back }, '✕', { cls: 'ghost', label: `Remove ${p.name}` })}</li>`).join('')}</ul>` : ''}
<form class="inline" method="post" style="width:100%">${hidden({ action: 'pantry_add', back })}
<input name="items" placeholder="salt, olive oil, rice, garlic" maxlength="300" required aria-label="Pantry staples, separated by commas" style="flex:1;min-width:10rem"><button>Add</button></form>
</section>`;
}

export default {
  title: 'Kitchen',
  async render(ctx, url) {
    const today = localDate(ctx);
    const from = weekStart(url, ctx);
    const back = from !== today ? `?from=${from}` : '';
    const [plan, groceries, recipes, cooks] = await Promise.all([
      call(ctx, 'kitchen_meal_plan', { since: from }),
      call(ctx, 'kitchen_groceries', {}),
      ctx.store.list('food', { type: 'recipe' }),
      ctx.store.list('food', { type: 'cook', since: addDays(today, -30), limit: 10 }),
    ]);
    const recipesById = new Map(recipes.map((r) => [r.id, r]));
    return `<h1>Kitchen</h1>
<nav class="jump"><a href="#plan">Meal plan</a><a href="#groceries">Groceries</a><a href="#recipes">Recipes</a><a href="#pantry">Pantry</a></nav>
<datalist id="recipe-names">${recipes.map((r) => `<option value="${esc(r.name)}">`).join('')}</datalist>
${planSection(plan, back, today, recipesById)}
${grocerySection(groceries, back)}
${recipesSection(recipes, cooks.map(cookView), today, back)}
${pantrySection((groceries.pantry || []).map((name) => ({ name, id: name })), back)}`;
  },
  actions: {
    async plan_add(form, ctx) {
      await call(ctx, 'kitchen_plan_meals', { add: [{ date: text(form, 'date'), meal: text(form, 'meal') || 'dinner', recipe: text(form, 'recipe') }] });
      return 'plan';
    },
    async plan_remove(form, ctx) {
      await call(ctx, 'kitchen_plan_meals', { remove: [text(form, 'id')] });
      return 'plan';
    },
    async grocery_from_plan(form, ctx) {
      await call(ctx, 'kitchen_groceries', { from_plan: true, since: text(form, 'since'), until: text(form, 'until') });
      return 'groceries';
    },
    async grocery_add(form, ctx) {
      await call(ctx, 'kitchen_groceries', { add: [text(form, 'item')] });
      return 'groceries';
    },
    async grocery_check(form, ctx) {
      await call(ctx, 'kitchen_groceries', { check: [text(form, 'id')] });
      return 'groceries';
    },
    async grocery_uncheck(form, ctx) {
      await call(ctx, 'kitchen_groceries', { uncheck: [text(form, 'id')] });
      return 'groceries';
    },
    async grocery_remove(form, ctx) {
      await call(ctx, 'kitchen_groceries', { remove: [text(form, 'id')] });
      return 'groceries';
    },
    async grocery_clear(form, ctx) {
      await call(ctx, 'kitchen_groceries', { clear_checked: true });
      return 'groceries';
    },
    async pantry_add(form, ctx) {
      await call(ctx, 'kitchen_groceries', { pantry_add: text(form, 'items') });
      return 'pantry';
    },
    async pantry_remove(form, ctx) {
      await call(ctx, 'kitchen_groceries', { pantry_remove: [text(form, 'id')] });
      return 'pantry';
    },
    async recipe_add(form, ctx) {
      await call(ctx, 'food_save_recipe', {
        name: text(form, 'name'), ingredients: text(form, 'ingredients'), steps: text(form, 'steps'), time_min: num(form, 'time_min'),
        servings: num(form, 'servings'), cuisine: text(form, 'cuisine'), tags: text(form, 'tags'),
      });
      return 'recipes';
    },
    async cooked(form, ctx) {
      await call(ctx, 'food_log_cooked', { recipe: text(form, 'recipe'), date: text(form, 'date'), rating: num(form, 'rating') });
      return 'recipes';
    },
  },
};
