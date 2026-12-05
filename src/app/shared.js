// /s/<token>: the page someone sees when the owner shares the meal plan and grocery list.
// It shows this week's meals and the list, and lets them send requests ("can we do tacos
// Friday?"). An edit link can also tick off and add grocery items. Nothing else in the hub is
// reachable from here.
import { esc } from '../html.js';
import { ToolError, localDate } from '../core/tools.js';
import { toolContext } from '../core/context.js';
import { addRequest, requestsFrom, kitchenReads, mealPlanReport, groceryState, groceryLists } from '../domains/kitchen/index.js';
import { openShare } from './shares.js';
import { sharedShell, call, text, hidden, fmtDay, meta, saleTag, emptyState, dateBlock } from './shell.js';
import { byAisle } from './aisles.js';
import { redirect } from '../setup.js';

const TITLE = 'Meal plan & groceries';
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function gone() {
  return sharedShell(TITLE, `<section class="card"><h1>This link no longer works</h1>
<p class="lede">It may have been turned off. Ask whoever sent it for a new one.</p></section>`, 404);
}

/** Tonight's meal, big, at the top: the thing most people open the page for. */
function tonight(plan, today, recipes) {
  const day = plan.days.find((d) => d.date === today);
  if (!day) return '';
  const m = day.meals.find((x) => x.meal === 'dinner') || day.meals[day.meals.length - 1];
  const r = m?.recipe_id && recipes[m.recipe_id];
  return `<section class="card hero" aria-label="Tonight"><p class="eyebrow">Tonight</p>
<p class="big">${m ? esc(m.name) : 'Nothing planned yet'}</p>
${r?.time_min ? `<p class="muted" style="margin:.1rem 0 0">About ${esc(r.time_min)} minutes</p>` : ''}${m ? '' : '<p class="muted" style="margin:.1rem 0 0">Got an idea? Send it below.</p>'}</section>`;
}

function planSection(plan, today, recipes) {
  const days = plan.days.map((d) => {
    const isToday = d.date === today;
    const meals = d.meals.map((m) => {
      const r = m.recipe_id && recipes[m.recipe_id];
      return `<li style="display:block"><span class="tag">${esc(m.meal)}</span><span class="nm">${esc(m.name)}</span>${r?.time_min ? ` <span class="meta">${esc(r.time_min)} min</span>` : ''}
${r?.ingredients?.length ? `<details class="more"><summary>Ingredients<span class="sr"> for ${esc(m.name)}</span></summary><ul class="sub">${r.ingredients.map((i) => `<li>${esc(i)}</li>`).join('')}</ul></details>` : ''}</li>`;
    });
    return `<li${isToday ? ' class="today"' : ''}>${dateBlock(d.date)}<div><h3 class="sr">${fmtDay(d.date)}${isToday ? ', today' : ''}</h3>${isToday ? '<span class="now" aria-hidden="true">Today</span>' : ''}
${meals.length ? `<ul class="meals">${meals.join('')}</ul>` : '<span class="nothing">Nothing planned</span>'}</div></li>`;
  });
  return `<section class="card" id="plan"><div class="sec-head"><h2>This week</h2></div><ul class="week">${days.join('')}</ul></section>`;
}

function grocerySection(g, canEdit) {
  const label = (item) => `<span><b>${esc(item.name)}</b>${item.quantity ? `<span class="qty">${esc(item.quantity)}</span>` : ''}${(item.on_sale || []).length ? `<br>${item.on_sale.map(saleTag).join('')}` : ''}</span>`;
  const row = (item, done) =>
    canEdit
      ? `<li class="${done ? 'done' : ''}"><form method="post" class="what">${hidden({ action: done ? 'uncheck' : 'check', id: item.id })}
<button class="check" aria-label="${done ? 'Put back' : 'Got it'}: ${esc(item.name)}"><span class="box"></span>${label(item)}</button></form></li>`
      : `<li class="${done ? 'done' : ''}"><div class="what">${label(item)}</div></li>`;
  const toBuy = g.to_buy || [];
  const inCart = g.in_cart || [];
  return `<section class="card" id="groceries">
<div class="sec-head"><h2>Shopping list <span class="count">${toBuy.length} to buy</span></h2></div>
<p class="sec-sub">${canEdit ? 'Tap an item when it\'s in your cart. Tap it again to put it back.' : 'Grouped by where things are in the store.'}</p>
${canEdit ? `<form class="addbar" method="post" style="margin-bottom:.75rem">${hidden({ action: 'add' })}
<input name="item" placeholder="Add something, e.g. eggs" maxlength="120" required aria-label="Item to buy"><button class="primary">Add</button></form>` : ''}
${toBuy.length
    ? byAisle(toBuy).map((grp) => `<div class="group"><h3 class="group-h"><span>${esc(grp.aisle)}</span><span>${grp.items.length}</span></h3><ul class="rows">${grp.items.map((i) => row(i, false)).join('')}</ul></div>`).join('')
    : emptyState('All done', '<p>Nothing on the list right now.</p>')}
${inCart.length ? `<div class="group" style="margin-top:1.25rem"><h3 class="group-h">In the cart</h3><ul class="rows">${inCart.map((i) => row(i, true)).join('')}</ul></div>` : ''}
</section>`;
}

function requestSection(requests) {
  const status = { open: 'Waiting for an answer', done: 'Done', dismissed: 'Not this time' };
  return `<section class="card" id="requests">
<div class="sec-head"><h2>Ask for a change</h2></div>
<p class="sec-sub">A meal you'd like, something to swap, or something we're out of.</p>
<form method="post">${hidden({ action: 'request' })}
<label for="rq" class="sr">Your message</label>
<textarea id="rq" name="text" maxlength="500" required placeholder="Could we do tacos on Friday instead?"></textarea>
<button class="primary block" style="margin-top:.5rem">Send</button></form>
${requests.length ? `<h3 style="margin-top:1.25rem">What you've asked</h3><ul class="rows">${requests.map((r) => `<li><div class="what">${esc(r.text)}<div class="meta">${meta(fmtDay(r.date), status[r.status] || r.status)}</div>${r.reply ? `<div class="reply">${esc(r.reply)}</div>` : ''}</div></li>`).join('')}</ul>` : ''}
</section>`;
}

async function render(ctx, link, error, status = 200) {
  const today = localDate(ctx);
  const reads = kitchenReads(ctx);
  const [plan, groceries, requests] = await Promise.all([
    mealPlanReport(ctx, { since: today, until: addDays(today, 6) }, reads),
    groceryState(ctx, reads).then(groceryLists),
    requestsFrom(ctx, link.id),
  ]);
  const recipes = plan.recipes || {};
  const body = `${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<h1>Hi ${esc(link.name)}</h1>
<p class="lede">Here's what's cooking this week and what we need from the store.</p>
${tonight(plan, today, recipes)}
<nav class="jump" aria-label="Sections"><a href="#plan">This week</a><a href="#groceries">Shopping list</a><a href="#requests">Ask for a change</a></nav>
${planSection(plan, today, recipes)}
${grocerySection(groceries, link.can_edit)}
${requestSection(requests)}
<p class="muted">Shared with ${esc(link.name)}. ${link.can_edit ? 'You can tick things off and add to the list.' : 'You can see the plan and the list, and send requests.'} This page shows only the meal plan and the list.</p>`;
  return sharedShell(TITLE, body, status);
}

const ACTIONS = {
  async check(form, ctx) {
    await call(ctx, 'kitchen_groceries', { check: [text(form, 'id')] });
    return 'groceries';
  },
  async uncheck(form, ctx) {
    await call(ctx, 'kitchen_groceries', { uncheck: [text(form, 'id')] });
    return 'groceries';
  },
  async add(form, ctx) {
    await call(ctx, 'kitchen_groceries', { add: [text(form, 'item')] });
    return 'groceries';
  },
};

/** Handles /s/<token>. */
export async function handleShared(request, env, url, token) {
  const ctx = await toolContext(env, 'share');
  const link = await openShare(ctx, token);
  if (!link) return gone();
  ctx.actor = link.name;
  if (request.method === 'GET') return render(ctx, link);
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  if (request.headers.get('Origin') !== url.origin) return new Response('Forbidden', { status: 403 });
  const form = await request.formData();
  const name = String(form.get('action') || '');
  try {
    let anchor;
    if (name === 'request') {
      await addRequest(ctx, text(form, 'text'), link);
      anchor = 'requests';
    } else if (ACTIONS[name]) {
      if (!link.can_edit) return new Response('This link can only view.', { status: 403 });
      anchor = await ACTIONS[name](form, ctx);
    } else {
      return new Response('Unknown action', { status: 400 });
    }
    return redirect(`${url.pathname}#${anchor}`);
  } catch (err) {
    if (err instanceof ToolError) return render(ctx, link, err.message, 400);
    throw err;
  }
}
