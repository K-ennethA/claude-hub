// /s/<token>: the page someone sees when the owner shares the meal plan and grocery list.
// It shows this week's meals and the list, and lets them send requests ("can we do tacos
// Friday?"). An edit link can also tick off and add grocery items. Nothing else in the hub is
// reachable from here.
import { esc } from '../html.js';
import { ToolError, localDate } from '../core/tools.js';
import { toolContext } from '../core/context.js';
import { addRequest, requestsFrom } from '../domains/kitchen/index.js';
import { openShare } from './shares.js';
import { sharedShell, call, text, hidden, fmtDay, meta } from './shell.js';
import { redirect } from '../setup.js';

const TITLE = 'Meal plan & groceries';

function gone() {
  return sharedShell(TITLE, '<section class="card"><h2>This link no longer works</h2><p class="muted">Ask whoever sent it for a new one.</p></section>', 404);
}

function planSection(plan, recipes) {
  const days = plan.days.map((d) => {
    const meals = d.meals.map((m) => {
      const r = m.recipe_id && recipes[m.recipe_id];
      return `<li><div class="what"><span class="tag">${esc(m.meal)}</span>${esc(m.name)}${r?.time_min ? ` <span class="meta">${esc(r.time_min)} min</span>` : ''}
${r?.ingredients?.length ? `<details><summary class="meta">Ingredients</summary><ul class="sub">${r.ingredients.map((i) => `<li>${esc(i)}</li>`).join('')}</ul></details>` : ''}</div></li>`;
    });
    return `<div class="day"><h3>${fmtDay(d.date)}</h3>${meals.length ? `<ul class="rows">${meals.join('')}</ul>` : '<p class="empty">Nothing planned</p>'}</div>`;
  });
  return `<section class="card" id="plan"><h2>This week</h2><div class="days">${days.join('')}</div></section>`;
}

function grocerySection(g, canEdit) {
  const label = (item) => `<span><b>${esc(item.name)}</b>${item.quantity ? ` <span class="meta">${esc(item.quantity)}</span>` : ''}
${item.on_sale?.length ? `<br>${item.on_sale.map((s) => `<span class="sale">${esc(s)}</span>`).join('')}` : ''}</span>`;
  const row = (item, done) =>
    canEdit
      ? `<li class="${done ? 'done' : ''}"><form method="post" class="what">${hidden({ action: done ? 'uncheck' : 'check', id: item.id })}
<button class="check" aria-label="${done ? 'Put back' : 'Picked up'}: ${esc(item.name)}"><span class="box"></span>${label(item)}</button></form></li>`
      : `<li class="${done ? 'done' : ''}"><div class="what">${label(item)}</div></li>`;
  const toBuy = g.to_buy || [];
  const inCart = g.in_cart || [];
  return `<section class="card" id="groceries">
<h2>Grocery list <span class="count">${toBuy.length} to buy</span></h2>
${canEdit ? `<form class="inline" method="post" style="width:100%;margin-bottom:.5rem">${hidden({ action: 'add' })}
<input name="item" placeholder="Add an item, e.g. eggs" maxlength="120" required aria-label="Item to buy" style="flex:1;min-width:10rem"><button>Add</button></form>` : ''}
${toBuy.length ? `<ul class="rows">${toBuy.map((i) => row(i, false)).join('')}</ul>` : '<p class="empty">Nothing on the list right now.</p>'}
${inCart.length ? `<h3 style="margin-top:1rem">Picked up</h3><ul class="rows">${inCart.map((i) => row(i, true)).join('')}</ul>` : ''}
</section>`;
}

function requestSection(requests) {
  const status = { open: 'Waiting', done: 'Done', dismissed: 'Not this time' };
  return `<section class="card" id="requests">
<h2>Ask for a change</h2>
<form method="post" class="grid">${hidden({ action: 'request' })}
<div class="wide"><label for="rq">A meal you'd like, something to swap, or something we're out of</label>
<textarea id="rq" name="text" maxlength="500" required placeholder="Could we do tacos on Friday instead?"></textarea></div>
<div><button class="primary">Send</button></div></form>
${requests.length ? `<h3 style="margin-top:1rem">Your requests</h3><ul class="rows">${requests.map((r) => `<li><div class="what">${esc(r.text)}<div class="meta">${meta(fmtDay(r.date), status[r.status] || r.status)}</div>${r.reply ? `<div class="reply">${esc(r.reply)}</div>` : ''}</div></li>`).join('')}</ul>` : ''}
</section>`;
}

async function render(ctx, link, error, status = 200) {
  const [plan, groceries, requests] = await Promise.all([
    call(ctx, 'kitchen_meal_plan', { since: localDate(ctx) }),
    call(ctx, 'kitchen_groceries', {}),
    requestsFrom(ctx, link.id),
  ]);
  const body = `${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<p class="muted">Shared with ${esc(link.name)}. ${link.can_edit ? 'You can tick things off and add to the list.' : 'You can see the plan and the list, and send requests.'}</p>
${planSection(plan, plan.recipes || {})}
${grocerySection(groceries, link.can_edit)}
${requestSection(requests)}`;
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
