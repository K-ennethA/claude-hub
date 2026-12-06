// /kitchen: plan the week's meals, build the grocery list from it, keep recipes and log what you cooked,
// see store deals, answer requests, and share the plan and list with a private link (and see and
// undo what was changed through it).
import { esc, copyField, COPY_SCRIPT } from '../html.js';
import { localDate } from '../core/tools.js';
import { recipeView, cookView } from '../domains/food/lib.js';
import { MEALS } from '../domains/kitchen/lib.js';
import { kitchenReads, mealPlanReport, groceryState, groceryLists, groceryBudget, dealsReport, requestsReport, RECIPE_PAGE } from '../domains/kitchen/index.js';
import { useSoon, amountText, money } from '../domains/kitchen/pantry.js';
import { defaultStart, menuLine, menuMeals } from '../domains/kitchen/menus.js';
import { fmtAmount } from '../domains/kitchen/scale.js';
import { conflicts, conflictText, recipeTexts, prefsLine } from '../domains/food/preferences.js';
import { call, text, num, ratingSelect, hidden, fmtDay, meta, act, sectionHead, emptyState, saleTag, dateBlock, hue } from './shell.js';
import { byAisle } from './aisles.js';
import { createGrant, revokeGrants } from '../core/grants.js';
import { undoChange } from '../core/changes.js';
import { grantsWithHistory, historyHtml } from './shares.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const shortDay = (day) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));

function weekStart(url, ctx) {
  const from = url.searchParams.get('from');
  return from && DATE_RE.test(from) ? from : localDate(ctx);
}

const mealSelect = (selected = 'dinner') =>
  `<select class="small" name="meal" aria-label="Meal">${MEALS.map((m) => `<option value="${m}"${m === selected ? ' selected' : ''}>${cap(m)}</option>`).join('')}</select>`;

/** Recipe deal text "chicken thigh (Store: $1.99 lb, Item in the ad)" -> a sale tag naming the ingredient. */
function recipeSaleTag(s) {
  const m = /^(.+?) \((.+)\)$/.exec(String(s ?? ''));
  if (!m) return saleTag(s);
  const i = m[2].indexOf(', ');
  return saleTag(`${i > 0 ? m[2].slice(0, i) : m[2]} (${m[1]})`);
}

/** Swap ideas Claude left on the plan (kitchen_suggest_swaps): the owner takes or dismisses each. */
function swapsBlock(swaps, back) {
  if (!swaps?.length) return '';
  const row = (w) => `<li><div class="what"><b>${esc(fmtDay(w.date))}${w.meal ? ` · ${esc(w.meal)}` : ''}</b><div>${esc(w.text)}</div>${w.deal ? `<div class="meta">${esc(w.deal)}</div>` : ''}</div>
<div class="acts">${act('swap_resolve', { id: w.id, status: 'done', back }, 'Done', { label: `Mark done: ${w.text}` })}${act('swap_resolve', { id: w.id, status: 'dismissed', back }, 'Dismiss', { cls: 'ghost', label: `Dismiss: ${w.text}` })}</div></li>`;
  return `<h3 style="margin-top:1.25rem" id="swaps">You could swap</h3>
<p class="sec-sub">Ideas from Claude, often from this week's deals. Your plan stays as it is unless you change it.</p>
<ul class="rows">${swaps.map(row).join('')}</ul>`;
}

/** Reusable menus under the week: save the week shown as one, or put one on the plan (with a confirm). */
function menusBlock(plan, back, count) {
  const menus = plan.menuRecords || [];
  const row = (m) => {
    const start = defaultStart(m, plan.since);
    const n = m.meals?.length || 0;
    return `<li><div class="what"><b>${esc(m.name)}</b><div class="meta">${esc(menuLine(m).slice(m.name.length + 2))}</div>
<details class="more"><summary>Put on the plan<span class="sr">: ${esc(m.name)}</span></summary>
<ul class="sub">${menuMeals(m).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
<form class="inline" method="post" onsubmit="return confirm(${esc(JSON.stringify(`Add the ${n} meals of ${m.name} to the plan? Days that already have that meal planned are skipped.`))})">${hidden({ action: 'menu_apply', id: m.id, back })}
<label class="sr" for="ms-${esc(m.id)}">First day</label><input id="ms-${esc(m.id)}" type="date" name="start" value="${esc(start)}" class="small" required>
<button class="primary">Add ${plural(n, 'meal')} to the plan</button></form>
<p class="muted">Your plan changes only when you press the button. Meals already planned stay; clashes are listed after.</p>
${act('menu_delete', { id: m.id, back }, 'Delete menu', { cls: 'ghost', label: `Delete the menu ${m.name}`, confirm: `Delete the menu ${m.name}? The plan stays as it is.` })}
</details></div></li>`;
  };
  return `<h3 style="margin-top:1.25rem" id="menus">Menus</h3>
<p class="sec-sub">A week you make often, saved to plan again in one step.</p>
${menus.length ? `<ul class="rows">${menus.map(row).join('')}</ul>` : ''}
${count ? `<form class="addbar" method="post">${hidden({ action: 'menu_save', since: plan.since, until: plan.until, back })}
<input name="name" maxlength="80" required placeholder="Save this week as, e.g. Our usual week" aria-label="Menu name for this week"><button>Save menu</button></form>` : ''}`;
}

function planSection(plan, back, today, recipesById) {
  const from = plan.since;
  const count = plan.days.reduce((n, d) => n + d.meals.length, 0);
  const days = plan.days.map((d) => {
    const isToday = d.date === today;
    const meals = d.meals.map((m) => {
      const r = m.recipe_id && recipesById.get(m.recipe_id);
      const flag = m.recipe_id && plan.recipes?.[m.recipe_id]?.flag;
      const facts = [r?.time_min && `${r.time_min} min`, m.servings && `${m.servings} servings`, m.scale && `×${fmtAmount(m.scale)} the recipe`].filter(Boolean);
      return `<li><div class="what"><span class="tag">${esc(m.meal)}</span>${r ? `<a href="#r-${esc(r.id)}" class="nm">${esc(m.name)}</a>` : `<span class="nm">${esc(m.name)}</span>`}${facts.length ? ` <span class="meta">${esc(facts.join(' · '))}</span>` : ''}${flag ? `<br><span class="warn-note">${esc(cap(flag))}</span>` : ''}</div>
${act('plan_remove', { id: m.id, back }, '✕', { cls: 'ghost x', label: `Remove ${m.name} from ${fmtDay(d.date)}` })}</li>`;
    });
    return `<li${isToday ? ' class="today"' : ''}>${dateBlock(d.date)}<div>
<h3 class="sr">${fmtDay(d.date)}${isToday ? ', today' : ''}</h3>${isToday ? '<span class="now" aria-hidden="true">Today</span>' : ''}
${meals.length ? `<ul class="meals">${meals.join('')}</ul>` : '<span class="nothing">Nothing planned</span>'}
<details class="more"><summary>Add<span class="sr"> a meal on ${fmtDay(d.date)}</span></summary>
<form class="inline" method="post">${hidden({ action: 'plan_add', date: d.date, back })}${mealSelect()}
  <input name="recipe" list="recipe-names" placeholder="Recipe or meal" maxlength="120" required aria-label="Recipe or meal for ${esc(fmtDay(d.date))}" style="flex:1 1 9rem">
  <button>Add</button></form></details>
</div></li>`;
  });
  const weeknav = `<nav class="weeknav" aria-label="Weeks"><a href="/kitchen?from=${addDays(from, -7)}#plan" aria-label="Earlier week">← Earlier</a>${from !== today ? '<a href="/kitchen#plan">This week</a>' : ''}<a href="/kitchen?from=${addDays(from, 7)}#plan" aria-label="Later week">Later →</a></nav>`;
  return `<section class="card" id="plan">
${sectionHead(from === today ? 'This week' : 'Meal plan', { side: weeknav })}
<p class="sec-sub">${esc(shortDay(plan.since))} to ${esc(shortDay(plan.until))} · ${plural(count, 'meal')} planned. Or ask Claude: <q>plan dinners for this week from my favourites</q>.</p>
<ul class="week">${days.join('')}</ul>
${swapsBlock(plan.swaps, back)}
${count ? `<form method="post" style="margin-top:.75rem">${hidden({ action: 'grocery_from_plan', since: plan.since, until: plan.until, back })}<button class="primary block">Add this week's ingredients to the grocery list</button></form>` : ''}
${menusBlock(plan, back, count)}
</section>`;
}

/** What an item costs: the owner's price, or "about" the estimate from its deal. */
function costText(item, costs) {
  const c = costs?.get(item.id);
  if (!c) return '';
  return c.from === 'yours' ? money(c.cost) : `about ${money(c.cost)}`;
}

function groceryRow(item, done, back, costs) {
  const sub = [
    item.for?.length && `for ${item.for.join(', ')}`,
    item.added_by && `added by ${item.added_by}`,
  ];
  const cost = costText(item, costs);
  return `<li class="${done ? 'done' : ''}">
<form method="post" class="what">${hidden({ action: done ? 'grocery_uncheck' : 'grocery_check', id: item.id, back })}
<button class="check" aria-label="${done ? 'Put back' : 'Picked up'}: ${esc(item.name)}"><span class="box"></span><span><b>${esc(item.name)}</b>${item.quantity ? `<span class="qty">${esc(item.quantity)}</span>` : ''}${cost ? `<span class="qty">${esc(cost)}</span>` : ''}${sub.some(Boolean) ? `<br><span class="meta">${meta(...sub)}</span>` : ''}${(item.on_sale || []).length ? `<br>${item.on_sale.map(saleTag).join('')}` : ''}</span></button></form>
${act('grocery_remove', { id: item.id, back }, '✕', { cls: 'ghost x', label: `Remove ${item.name}` })}</li>`;
}

/** The list's estimate against the weekly budget, saying how much of the list has no price. */
function budgetLine(b) {
  const e = b.estimate;
  if (!e.items || (!e.priced && !b.weekly)) return '';
  const unpriced = e.items - e.priced;
  const left = b.weekly ? Math.round((b.weekly - e.total) * 100) / 100 : undefined;
  const pct = b.weekly ? Math.min(100, Math.round((e.total / b.weekly) * 100)) : undefined;
  const parts = [
    `Estimate <b>${esc(money(e.total))}</b>${unpriced ? ` for ${e.priced} of ${plural(e.items, 'item')}` : ''}`,
    b.weekly && `budget ${esc(money(b.weekly))} a week, ${left >= 0 ? `${esc(money(left))} left` : `<b>${esc(money(-left))} over</b>`}`,
  ].filter(Boolean);
  return `<div class="budget" style="margin-bottom:.75rem"><p style="margin:0">${parts.join(' · ')}</p>
${pct !== undefined ? `<div class="progress"><div class="bar" aria-hidden="true"><span style="width:${pct}%"></span></div><span class="pct" aria-hidden="true">${pct}%</span></div>` : ''}
${unpriced ? `<p class="muted" style="margin:.25rem 0 0">${plural(unpriced, 'item has', 'items have')} no price yet, so the total will be higher. Prices come from this week's deals where the amounts allow, or from you.</p>` : ''}</div>`;
}

/** Folded away: the weekly budget, and a price for one item. */
function pricesForm(toBuy, b, back) {
  return `<details class="more" style="margin-top:.75rem"><summary>Prices and budget</summary>
<form class="inline" method="post">${hidden({ action: 'grocery_price', back })}
  <input name="item" list="grocery-names" placeholder="Item" maxlength="120" required aria-label="Item to price" style="flex:1 1 9rem">
  <input name="price" type="number" min="0" step="0.01" inputmode="decimal" placeholder="$" required aria-label="Price in dollars" class="small" style="max-width:6rem">
  <button>Set price</button></form>
<datalist id="grocery-names">${toBuy.map((i) => `<option value="${esc(i.name)}">`).join('')}</datalist>
<form class="inline" method="post" style="margin-top:.5rem">${hidden({ action: 'budget_set', back })}
  <label for="budget-weekly">Weekly budget</label>
  <input id="budget-weekly" name="weekly" type="number" min="0" step="1" inputmode="decimal" value="${esc(b.weekly ?? '')}" placeholder="$" class="small" style="max-width:7rem">
  <button>Save</button></form>
<p class="muted">Leave the budget empty or 0 to remove it.</p></details>`;
}

function grocerySection(g, back, b) {
  const toBuy = g.to_buy || [];
  const inCart = g.in_cart || [];
  const onSale = toBuy.filter((i) => i.on_sale?.length).length;
  const costs = b.estimate.costs;
  return `<section class="card" id="groceries">
${sectionHead('Grocery list', { count: `${toBuy.length} to buy` })}
<p class="sec-sub">Grouped by store section.${onSale ? ` ${plural(onSale, 'item')} on sale.` : ''} Tap an item when it's in the cart.</p>
${budgetLine(b)}
<form class="addbar" method="post" style="margin-bottom:.75rem">${hidden({ action: 'grocery_add', back })}
  <input name="item" placeholder="Add an item, e.g. 2 lb chicken thighs" maxlength="120" required aria-label="Item to buy"><button class="primary">Add</button></form>
${toBuy.length
    ? byAisle(toBuy).map((grp) => `<div class="group"><h3 class="group-h"><span>${esc(grp.aisle)}</span><span>${grp.items.length}</span></h3><ul class="rows">${grp.items.map((i) => groceryRow(i, false, back, costs)).join('')}</ul></div>`).join('')
    : emptyState('Nothing to buy', '<p>Add items above, or plan some meals and add their ingredients.</p>')}
${inCart.length ? `<div class="group" style="margin-top:1.25rem"><h3 class="group-h">Picked up</h3><ul class="rows">${inCart.map((i) => groceryRow(i, true, back, costs)).join('')}</ul>
<div class="acts">${act('grocery_clear', { back }, `Clear ${plural(inCart.length, 'picked-up item')}`)}${act('grocery_clear', { back, stock: '1' }, 'Clear and add to the pantry', { cls: 'ghost' })}</div></div>` : ''}
${pricesForm(toBuy, b, back)}
</section>`;
}

function recipeCard(r, today, back, prefs) {
  const full = recipeView(r, { full: true });
  const clash = prefs && conflicts(prefs, recipeTexts(r));
  const facts = [
    full.time_min && `${full.time_min} min`,
    full.rating !== undefined && `${full.rating}/10`,
    full.times_cooked ? `cooked ${full.times_cooked}×` : 'not cooked yet',
    full.last_cooked && `last ${fmtDay(full.last_cooked)}`,
    (full.cuisine || []).join(', '),
  ].filter(Boolean);
  const source = /^https?:\/\//i.test(full.source_url || '') ? `<p class="muted"><a href="${esc(full.source_url)}" rel="noopener noreferrer" target="_blank">Original recipe</a></p>` : '';
  return `<li class="tile" id="r-${esc(r.id)}"><details><summary><span class="mono" style="background:${hue(r.name)}" aria-hidden="true">${esc((r.name.trim()[0] || '?').toUpperCase())}</span>
<span class="what"><b>${esc(r.name)}</b><span class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join('')}</span>${full.ingredients?.length ? '' : '<span class="warn-note">No ingredients saved</span>'}${clash ? `<span class="warn-note">${esc(cap(conflictText(clash)))}</span>` : ''}</span></summary>
${full.ingredients?.length ? `<h3>Ingredients</h3><ul class="sub">${full.ingredients.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '<p class="muted">No ingredients saved, so it adds nothing to the grocery list. Ask Claude to fill them in, or paste them when you add the recipe again.</p>'}
${full.per_serving ? `<p class="muted">${esc(cap(full.per_serving))}${full.nutrition_missing?.length ? `. Not counted: ${esc(full.nutrition_missing.join(', '))}` : ''}.</p>` : ''}
${full.steps?.length ? `<h3 style="margin-top:.75rem">Steps</h3><ol class="sub">${full.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
${full.notes ? `<p class="muted">${esc(full.notes)}</p>` : ''}
${full.last_tweaks ? `<p class="muted">Last time: ${esc(full.last_tweaks)}</p>` : ''}${source}
<form class="inline" method="post" style="margin-top:.75rem">${hidden({ action: 'cooked', recipe: r.id, back })}<input type="date" name="date" value="${today}" aria-label="Date cooked" class="small">${ratingSelect('rating', undefined, 'Rate', `Rate ${r.name}`)}<button>Cooked it</button></form>
<form class="inline" method="post" style="margin-top:.5rem">${hidden({ action: 'plan_add', recipe: r.id, back })}<input type="date" name="date" value="${today}" aria-label="Plan for" class="small">${mealSelect()}<button>Plan it</button></form>
${recipeEdit(r, full, back)}
</details></li>`;
}

/** Edit and delete for one recipe, folded away under the card. */
function recipeEdit(r, full, back) {
  const id = (f) => `e-${f}-${esc(r.id)}`;
  const cooked = full.times_cooked || 0;
  const warning = cooked ? ` and its ${plural(cooked, 'cook log')}` : '';
  return `<details class="more" style="margin-top:.75rem"><summary>Edit or delete<span class="sr"> ${esc(r.name)}</span></summary>
<form method="post" class="grid">${hidden({ action: 'recipe_edit', id: r.id, back })}
  <div class="wide"><label for="${id('name')}">Name</label><input id="${id('name')}" name="name" value="${esc(r.name)}" required maxlength="120"></div>
  <div class="wide"><label for="${id('ing')}">Ingredients, one per line with amounts</label><textarea id="${id('ing')}" name="ingredients">${esc((full.ingredients || []).join('\n'))}</textarea></div>
  <div class="wide"><label for="${id('steps')}">Steps, one per line</label><textarea id="${id('steps')}" name="steps">${esc((full.steps || []).join('\n'))}</textarea></div>
  <div><label for="${id('time')}">Total minutes</label><input id="${id('time')}" name="time_min" type="number" min="1" max="2000" inputmode="numeric" value="${esc(full.time_min ?? '')}"></div>
  <div><label for="${id('serv')}">Servings</label><input id="${id('serv')}" name="servings" type="number" min="1" max="100" inputmode="numeric" value="${esc(full.servings ?? '')}"></div>
  <div><label for="${id('cuisine')}">Cuisine</label><input id="${id('cuisine')}" name="cuisine" maxlength="60" value="${esc((full.cuisine || []).join(', '))}"></div>
  <div><label for="${id('tags')}">Tags</label><input id="${id('tags')}" name="tags" maxlength="120" value="${esc((full.tags || []).join(', '))}"></div>
  <div class="wide"><label for="${id('notes')}">Notes</label><textarea id="${id('notes')}" name="notes">${esc(full.notes || '')}</textarea></div>
  <div class="wide"><button class="primary">Save changes</button></div>
</form>
${act('recipe_remove', { id: r.id, back }, 'Delete recipe', { cls: 'ghost', label: `Delete ${r.name}`, confirm: `Delete ${r.name}${warning}? This cannot be undone.` })}
</details>`;
}

/** Comma-separated text as a list ("" -> [] so a cleared field clears). */
const listOf = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

function recipesSection(recipes, cooks, today, back, prefs) {
  const sorted = [...recipes].sort((a, b) => (b.times_cooked || 0) - (a.times_cooked || 0) || (b.rating ?? -1) - (a.rating ?? -1) || a.name.localeCompare(b.name));
  const line = prefs && prefsLine(prefs);
  return `<section class="card" id="recipes">
${sectionHead('Recipes', { count: recipes.length })}
<p class="sec-sub">Most cooked first. Open one for ingredients, steps, nutrition per serving, and to plan or log it.</p>
${line ? `<p class="muted">${esc(line)} Recipes that clash are flagged. To change these, tell Claude, e.g. <q>add sesame to our allergies</q>.</p>` : ''}
${sorted.length ? `<ul class="tiles">${sorted.map((r) => recipeCard(r, today, back, prefs)).join('')}</ul>` : emptyState('No recipes yet', '<p>Add one below, or paste a recipe link into Claude and say <q>save this recipe</q>.</p>')}
<details class="more" style="margin-top:.75rem"><summary>Add a recipe</summary>
<form method="post" class="grid">${hidden({ action: 'recipe_add', back })}
  <div class="wide"><label for="r-name">Name</label><input id="r-name" name="name" required maxlength="120"></div>
  <div class="wide"><label for="r-ing">Ingredients, one per line with amounts</label><textarea id="r-ing" name="ingredients" placeholder="2 cups basmati rice&#10;1 lb chicken thighs&#10;1 onion, diced"></textarea></div>
  <div class="wide"><label for="r-steps">Steps, one per line (optional)</label><textarea id="r-steps" name="steps"></textarea></div>
  <div><label for="r-time">Total minutes</label><input id="r-time" name="time_min" type="number" min="1" max="2000" inputmode="numeric"></div>
  <div><label for="r-serv">Servings</label><input id="r-serv" name="servings" type="number" min="1" max="100" inputmode="numeric"></div>
  <div><label for="r-cuisine">Cuisine</label><input id="r-cuisine" name="cuisine" maxlength="60" placeholder="indian"></div>
  <div><label for="r-tags">Tags</label><input id="r-tags" name="tags" maxlength="120" placeholder="weeknight, meal prep"></div>
  <div class="wide"><button class="primary">Save recipe</button></div>
</form></details>
${cooks.length ? `<h3 style="margin-top:1.25rem">Recently cooked</h3><ul class="rows">${cooks.map((c) => `<li><div class="what"><b>${esc(c.recipe_name)}</b><div class="meta">${meta(fmtDay(c.date), c.rating !== undefined && `${c.rating}/10`, c.tweaks)}</div></div></li>`).join('')}</ul>` : ''}
</section>`;
}

function dealsSection(d) {
  if (!d.stores?.length) {
    return `<section class="card" id="deals">${sectionHead('Deals')}
${emptyState('No store deals saved', '<p>Weekly ads need a browser, so ask Claude in the desktop app (or in Chrome): <q>check this week\'s deals at my stores and save them</q>. Items on sale then show on the grocery list and in cooking ideas.</p>')}</section>`;
  }
  const recipes = d.recipes_on_sale || [];
  const total = d.stores.reduce((n, s) => n + s.deals, 0);
  return `<section class="card" id="deals">
${sectionHead('Deals', { count: total })}
<ul class="rows">${d.stores.map((s) => `<li><div class="what"><b>${esc(s.store)}</b> <span class="meta">${plural(s.deals, 'deal')}</span></div><span class="meta">until ${fmtDay(s.valid_until)}</span></li>`).join('')}</ul>
${d.potential_deals?.length ? `<h3 style="margin-top:1rem">Potential deals</h3>
<p class="sec-sub">The cheapest meat and seafood per pound this week, whether or not a recipe uses it: worth planning a meal around.</p>
<ul class="rows">${d.potential_deals.map((x) => { const i = x.indexOf(': '); return `<li><div class="what"><b>${esc(x.slice(0, i))}</b></div><span class="meta">${esc(x.slice(i + 2))}</span></li>`; }).join('')}</ul>
${d.meat_priced_each?.length ? `<p class="muted">Priced per item, so not compared by weight: ${d.meat_priced_each.map(esc).join(' · ')}</p>` : ''}` : ''}
<h3 style="margin-top:1rem">Cook with what's on sale</h3>
${recipes.length
    ? `<ul class="rows">${recipes.map((r) => `<li><div class="what"><b>${esc(r.name)}</b><br>${(r.on_sale || []).map(recipeSaleTag).join('')}</div></li>`).join('')}</ul>`
    : emptyState("None of your recipes' ingredients are on sale", '')}
${d.shared_ingredients?.length ? `<p class="muted" style="margin-top:.75rem">Shared between them: ${d.shared_ingredients.map(esc).join(' · ')}</p>` : ''}
<p class="muted" style="margin-top:.5rem">Deals are matched by what each item is, but check the ad before you buy.</p>
</section>`;
}

function requestsSection(r, back) {
  const open = r.open || [];
  const done = r.recently_resolved || [];
  if (!open.length && !done.length) return '';
  const status = { done: 'Done', dismissed: 'Dismissed' };
  const openRow = (q) => `<li><div class="what"><b>${esc(q.text)}</b><div class="meta">${meta(q.from, fmtDay(q.date))}</div>
<form method="post" style="margin-top:.5rem">${hidden({ action: 'request_resolve', id: q.id, back })}
<input name="reply" maxlength="500" placeholder="Reply (optional)" aria-label="Reply to ${esc(q.from)}">
<div class="acts" style="margin-top:.4rem"><button name="status" value="done" class="primary">Done</button><button name="status" value="dismissed">Dismiss</button></div></form></div></li>`;
  const doneRow = (q) => `<li><div class="what">${esc(q.text)}<div class="meta">${meta(q.from, status[q.status], q.reply && `replied: ${q.reply}`)}</div></div></li>`;
  return `<section class="card${open.length ? ' callout' : ''}" id="requests">
${sectionHead('Requests', { count: `${open.length} open` })}
${open.length ? `<p class="sec-sub">From people you shared the plan with.</p><ul class="rows">${open.map(openRow).join('')}</ul>` : emptyState('No open requests', '')}
${done.length ? `<details class="more" style="margin-top:.5rem"><summary>Recently answered (${done.length})</summary><ul class="rows">${done.map(doneRow).join('')}</ul></details>` : ''}
</section>`;
}

function sharingSection({ grants: links, history }, back) {
  const row = (l) => `<li><div class="what"><b>${esc(l.name)}</b><div class="meta">${meta(
    l.can_edit ? 'can tick off and add items' : 'view and requests only',
    l.last_used ? `last opened ${fmtDay(l.last_used.slice(0, 10))}` : 'not opened yet'
  )}</div>${historyHtml(history.get(`grant:${l.id}`), back)}</div>
<div class="acts">${act('share_revoke', { id: l.id, back }, 'Revoke', { label: `Revoke the link for ${l.name}`, confirm: `Revoke the link for ${l.name}? It stops working right away.` })}</div></li>`;
  return `<section class="card" id="sharing">
${sectionHead('Sharing', { count: links.length })}
<p class="sec-sub">A private link shows this week's meals and the grocery list, and lets them send you requests. Nothing else in your hub is visible through it. Anyone with the link can open it, so send it privately and revoke it when it's no longer needed. Links to a watchlist, reading list, list or trip are on the settings page.</p>
${links.length ? `<ul class="rows">${links.map(row).join('')}</ul>` : ''}
<details class="more"${links.length ? '' : ' open'}><summary>Make a link</summary>
<form method="post" class="grid">${hidden({ action: 'share_create', back })}
<div><label for="sh-name">Who it's for</label><input id="sh-name" name="name" maxlength="40" required placeholder="Mom"></div>
<div class="choice"><label><input type="checkbox" name="can_edit" value="1" checked> Can tick off and add items</label></div>
<div class="wide"><button class="primary">Make a link</button></div></form></details>
</section>`;
}

/** "use by Thu, Dec 3" / "expired Mon, Nov 30" / "use by today", from the tools' wording. */
function expiryLabel(p, today) {
  if (!p.expires) return '';
  if (p.expires === today) return 'use by today';
  return `${p.expires < today ? 'expired' : 'use by'} ${fmtDay(p.expires)}`;
}

/** One stocked item: what is left and its use-by day, "Used up", and a fold to change them. */
function pantryRow(p, today, back) {
  const left = p.qty !== undefined ? `${amountText(p.qty, p.unit)} left` : '';
  const f = (k) => `p-${k}-${esc(p.id)}`;
  return `<li><div class="what"><b>${esc(p.name)}</b>${left ? `<span class="qty">${esc(left)}</span>` : ''}
<div class="meta">${meta(expiryLabel(p, today), p.opened && `opened ${fmtDay(p.opened)}`)}</div>
<details class="more"><summary>Change<span class="sr"> ${esc(p.name)}</span></summary>
<form class="inline" method="post">${hidden({ action: 'pantry_set', id: p.id, name: p.name, unit: p.unit ?? '', back })}
  <label for="${f('qty')}">Left${p.unit ? ` (${esc(p.unit)})` : ''}</label><input id="${f('qty')}" name="qty" type="number" min="0" step="any" inputmode="decimal" value="${esc(p.qty ?? '')}" class="small" style="max-width:6rem">
  <label for="${f('exp')}">Use by</label><input id="${f('exp')}" name="expires" type="date" value="${esc(p.expires ?? '')}" class="small">
  <button>Save</button></form></details></div>
<div class="acts">${act('pantry_use', { name: p.name, back }, 'Used up', { label: `${p.name} is used up: put it on the grocery list` })}${act('pantry_remove', { id: p.id, back }, '✕', { cls: 'ghost x', label: `Remove ${p.name} from the pantry` })}</div></li>`;
}

function pantrySection(pantry, today, back) {
  const soon = useSoon(pantry, today);
  const soonIds = new Set(soon.map((p) => p.id));
  const out = pantry.filter((p) => p.out);
  const stocked = pantry.filter((p) => !p.out && !soonIds.has(p.id) && (p.qty !== undefined || p.expires));
  const staples = pantry.filter((p) => !p.out && p.qty === undefined && !p.expires);
  return `<section class="card" id="pantry">
${sectionHead('Pantry', { count: pantry.length })}
<p class="sec-sub">What's in the kitchen. It's left off grocery lists built from the meal plan; when something is used up, it goes on the list.</p>
${soon.length ? `<h3 id="use-soon">Use soon</h3><p class="sec-sub">Near or past the use-by day: worth planning a meal around.</p><ul class="rows">${soon.map((p) => pantryRow(p, today, back)).join('')}</ul>` : ''}
${stocked.length ? `<h3 style="margin-top:1rem">In stock</h3><ul class="rows">${stocked.map((p) => pantryRow(p, today, back)).join('')}</ul>` : ''}
${out.length ? `<h3 style="margin-top:1rem">Used up</h3><p class="sec-sub">On the grocery list. Ticking one off there puts it back in stock.</p>
<ul class="chips">${out.map((p) => `<li>${esc(p.name)}${act('pantry_remove', { id: p.id, back }, '✕', { cls: 'ghost x', label: `Remove ${p.name} from the pantry` })}</li>`).join('')}</ul>` : ''}
${staples.length ? `<h3 style="margin-top:1rem">Staples</h3><p class="sec-sub">Things you always have.</p>
<ul class="chips">${staples.map((p) => `<li>${esc(p.name)}${act('pantry_remove', { id: p.id, back }, '✕', { cls: 'ghost x', label: `Remove ${p.name}` })}</li>`).join('')}</ul>
<form class="addbar" method="post" style="margin-bottom:.75rem">${hidden({ action: 'pantry_use', back })}
<input name="name" list="staple-names" placeholder="Ran out of something?" maxlength="120" required aria-label="Staple you ran out of"><button>Out</button></form>
<datalist id="staple-names">${staples.map((p) => `<option value="${esc(p.name)}">`).join('')}</datalist>` : ''}
<form class="addbar" method="post">${hidden({ action: 'pantry_add', back })}
<input name="items" placeholder="salt, olive oil, 12 eggs, 2 lb chicken" maxlength="300" required aria-label="Pantry items, separated by commas">
<input name="expires" type="date" aria-label="Use by (optional)" class="small" style="max-width:10rem"><button>Add</button></form>
<p class="muted">Amounts and a use-by day are optional; without them an item is a staple.</p>
</section>`;
}

/** One line under the title: tonight's dinner and what needs doing. */
function summary(plan, today, groceries, openCount) {
  const day = plan.days.find((d) => d.date === today);
  const tonight = day && (day.meals.find((m) => m.meal === 'dinner') || day.meals[day.meals.length - 1]);
  const parts = [];
  if (day) parts.push(tonight ? `Tonight: <b>${esc(tonight.name)}</b>` : 'Nothing planned for tonight');
  parts.push(`<a href="#groceries">${(groceries.to_buy || []).length} to buy</a>`);
  const soon = useSoon(groceries.pantry || [], today).length;
  if (soon) parts.push(`<a href="#use-soon">${soon} to use soon</a>`);
  if (openCount) parts.push(`<a href="#requests">${plural(openCount, 'request')}</a>`);
  return `<p class="lede">${parts.join(' · ')}</p>`;
}

export default {
  title: 'Kitchen',
  async render(ctx, url) {
    const today = localDate(ctx);
    const from = weekStart(url, ctx);
    const back = from !== today ? `?from=${from}` : '';
    // The same reports the kitchen tools answer with, sharing one set of reads: recipes, deals,
    // the pantry and the grocery list are each loaded once.
    const reads = kitchenReads(ctx, { recipeFields: RECIPE_PAGE, catalog: true });
    const [plan, state, budgetRec, recipes, cooks, deals, requests, links, prefs] = await Promise.all([
      mealPlanReport(ctx, { since: from, until: addDays(from, 6) }, reads),
      groceryState(ctx, reads),
      reads.budget(),
      reads.recipes(),
      ctx.store.list('food', { type: 'cook', since: addDays(today, -30), limit: 10 }),
      dealsReport(ctx, { limit: 8 }, reads),
      requestsReport(ctx),
      grantsWithHistory(ctx, { scope: 'kitchen' }),
      reads.prefs(),
    ]);
    const groceries = groceryLists(state);
    const budget = groceryBudget(state, budgetRec); // owner only: never on a share link
    const recipesById = new Map(recipes.map((r) => [r.id, r]));
    const openCount = requests.open?.length || 0;
    const hasRequests = openCount || requests.recently_resolved?.length;
    return `<h1>Kitchen</h1>
${summary(plan, today, groceries, openCount)}
<nav class="jump" aria-label="Sections">${openCount ? `<a class="hot" href="#requests">Requests (${openCount})</a>` : ''}<a href="#plan">Week</a><a href="#groceries">Groceries</a><a href="#deals">Deals</a><a href="#recipes">Recipes</a><a href="#pantry">Pantry</a><a href="#sharing">Sharing</a>${!openCount && hasRequests ? '<a href="#requests">Requests</a>' : ''}</nav>
<datalist id="recipe-names">${recipes.map((r) => `<option value="${esc(r.name)}">`).join('')}</datalist>
${openCount ? requestsSection(requests, back) : ''}
${planSection(plan, back, today, recipesById)}
${grocerySection(groceries, back, budget)}
${dealsSection(deals)}
${recipesSection(recipes, cooks.map((c) => cookView(c, recipesById.get(c.recipe_id))), today, back, prefs)}
${pantrySection(groceries.pantry || [], today, back)}
${sharingSection(links, back)}
${openCount ? '' : requestsSection(requests, back)}
${COPY_SCRIPT}`;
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
    async menu_save(form, ctx) {
      await call(ctx, 'kitchen_plan_meals', { menu: { save: text(form, 'name'), since: text(form, 'since'), until: text(form, 'until') } });
      return 'menus';
    },
    async menu_apply(form, ctx) {
      const r = await call(ctx, 'kitchen_plan_meals', { menu: { apply: text(form, 'id'), start: text(form, 'start') } });
      const list = (title, xs) => (xs?.length ? `<p><b>${esc(title)}</b></p><ul class="sub">${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
      return {
        flash: `<b>${esc(r.menu)}</b>: ${esc(r.message)}${list('Added', r.added)}${list('Not added: something is already planned', r.clashes)}${list('Check these', r.preferences_flags)}`,
      };
    },
    async menu_delete(form, ctx) {
      await call(ctx, 'kitchen_plan_meals', { menu: { delete: text(form, 'id') } });
      return 'menus';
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
      await call(ctx, 'kitchen_groceries', { clear_checked: true, stock: form.get('stock') === '1' || undefined });
      return 'groceries';
    },
    async grocery_price(form, ctx) {
      await call(ctx, 'kitchen_groceries', { price: { [text(form, 'item') ?? '']: num(form, 'price') ?? null } });
      return 'groceries';
    },
    async budget_set(form, ctx) {
      await call(ctx, 'kitchen_groceries', { budget: num(form, 'weekly') ?? 0 });
      return 'groceries';
    },
    async pantry_add(form, ctx) {
      const expires = text(form, 'expires');
      const items = text(form, 'items');
      await call(ctx, 'kitchen_groceries', { pantry_add: expires ? listOf(items).map((name) => ({ name, expires })) : items });
      return 'pantry';
    },
    async pantry_set(form, ctx) {
      const expires = text(form, 'expires');
      const qty = num(form, 'qty');
      await call(ctx, 'kitchen_groceries', { pantry_add: [{ id: text(form, 'id'), name: text(form, 'name'), qty, unit: qty !== undefined ? text(form, 'unit') || undefined : undefined, expires: expires || null }] });
      return 'pantry';
    },
    async pantry_use(form, ctx) {
      await call(ctx, 'kitchen_groceries', { pantry_use: [text(form, 'name') ?? ''] });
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
    async recipe_edit(form, ctx) {
      const lines = (k) => text(form, k).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const id = text(form, 'id');
      const current = await ctx.store.get('food', id);
      if (!current || current.type !== 'recipe') return { flash: 'That recipe no longer exists.' };
      const name = text(form, 'name');
      await call(ctx, 'food_update', {
        id,
        new_name: name && name !== current.name ? name : undefined,
        ingredients: lines('ingredients'),
        steps: lines('steps'),
        time_min: num(form, 'time_min'),
        servings: num(form, 'servings'),
        cuisine: listOf(text(form, 'cuisine')),
        tags: listOf(text(form, 'tags')),
        notes: text(form, 'notes'),
      });
      return 'recipes';
    },
    async recipe_remove(form, ctx) {
      await call(ctx, 'food_remove', { id: text(form, 'id'), cascade: true });
      return 'recipes';
    },
    async swap_resolve(form, ctx) {
      await call(ctx, 'kitchen_suggest_swaps', { resolve: [{ id: text(form, 'id'), status: text(form, 'status') === 'dismissed' ? 'dismissed' : 'done' }] });
      return 'plan';
    },
    async request_resolve(form, ctx) {
      await call(ctx, 'kitchen_requests', { resolve: [{ id: text(form, 'id'), status: text(form, 'status') || 'done', reply: text(form, 'reply') }] });
      return 'requests';
    },
    async share_create(form, ctx, url) {
      const { grant: link, token } = await createGrant(ctx, { name: text(form, 'name'), scope: 'kitchen', canEdit: form.get('can_edit') === '1' });
      return {
        flash: `<b>Link for ${esc(link.name)}</b>${copyField('share-url', `${url.origin}/s/${token}`)}<span class="muted">Copy it now: it is shown only once. Send it by text or email, and revoke it under Sharing any time.</span>`,
      };
    },
    async share_revoke(form, ctx) {
      await revokeGrants(ctx, [text(form, 'id') ?? '']);
      return 'sharing';
    },
    async change_undo(form, ctx) {
      await undoChange(ctx.store.forCall('undo'), text(form, 'id'));
      return 'sharing';
    },
    async cooked(form, ctx) {
      await call(ctx, 'food_log_cooked', { recipe: text(form, 'recipe'), date: text(form, 'date'), rating: num(form, 'rating') });
      return 'recipes';
    },
  },
};
