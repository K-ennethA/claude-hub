// /s/<token>: the page someone sees through a share link (a grant, src/core/grants.js). Each
// scope has its own page that shows only that scope: the kitchen here (this week's meals, the
// grocery list and requests such as "can we do tacos Friday?"), and the watchlist, reading
// list, one list or one trip in guest.js. Nothing else in the hub is reachable from here.
//
// Security, for every scope:
// - The token is checked against the stored hashes in constant time (openGrant). Revoking
//   deletes the grant, so its link fails on the very next request.
// - Reads are of the grant's scope only, and pages show only the fields that scope needs (names,
//   not ratings, people or notes from elsewhere). A list or trip comes from the grant, never
//   from the form.
// - Writes are POSTs from this page itself (the Origin header must be the hub's, as on the
//   owner's pages). Only an edit link may change things (a view link on the kitchen may still
//   send requests), and each action checks that what it changes belongs to the scope. Bodies over
//   4 KB are refused, text is capped, and a link may make 60 changes an hour. Tools' error
//   messages are not shown (they can name records outside the scope): guests see fixed ones.
// - Guest writes go through the hub's own tools, logged in `changes` as `grant:<id>`, so the
//   owner sees and can undo what was changed through each link (hub_changes, the pages).
// - Pages are sent with X-Frame-Options: DENY (no framing, so no clickjacking), no-store, and
//   Referrer-Policy: same-origin (the token in the address never leaves in a Referer).
import { esc } from '../html.js';
import { ToolError, localDate } from '../core/tools.js';
import { toolContext } from '../core/context.js';
import { Store } from '../core/store.js';
import { openGrant, grantActor, guestMayWrite } from '../core/grants.js';
import { addRequest, requestsFrom, kitchenReads, mealPlanReport, groceryState, groceryLists } from '../domains/kitchen/index.js';
import { sharedShell, call, text, hidden, fmtDay, meta, saleTag, emptyState, dateBlock } from './shell.js';
import { byAisle } from './aisles.js';
import { redirect } from '../setup.js';
import { GuestError, GUEST_PAGES, capped } from './guest.js';

const MAX_BODY = 4096;

const TITLE = 'Meal plan & groceries';
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function gone() {
  return sharedShell('Shared with you', `<section class="card"><h1>This link no longer works</h1>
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

async function render(ctx, link, _target, error, status = 200) {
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

// Each action: run(form, ctx, grant, target) -> the section to go back to. `anyone`: allowed on a view link too.
const kitchen = {
  render,
  actions: {
    check: { run: async (form, ctx) => (await call(ctx, 'kitchen_groceries', { check: [capped(form, 'id', 60) ?? ''] }), 'groceries') },
    uncheck: { run: async (form, ctx) => (await call(ctx, 'kitchen_groceries', { uncheck: [capped(form, 'id', 60) ?? ''] }), 'groceries') },
    add: {
      async run(form, ctx) {
        const item = capped(form, 'item', 120);
        if (!item) throw new GuestError('Type what to add.');
        await call(ctx, 'kitchen_groceries', { add: [item] });
        return 'groceries';
      },
    },
    request: {
      anyone: true,
      async run(form, ctx, grant) {
        try {
          await addRequest(ctx, text(form, 'text'), grant);
        } catch (err) {
          // The kitchen's own messages about requests (empty, too many open) are safe to show.
          throw err instanceof ToolError ? new GuestError(err.message) : err;
        }
        return 'requests';
      },
    },
  },
};

const PAGES = { kitchen, ...GUEST_PAGES };

/** Handles /s/<token>. */
export async function handleShared(request, env, url, token) {
  const base = await toolContext(env, 'share');
  const grant = await openGrant(base, token);
  const page = grant && PAGES[grant.scope];
  if (!page) return gone();
  // Everything this page writes is logged as this link's (grant:<id>); added_by names the person.
  const ctx = { ...base, store: new Store(env.DB, { device: 'share', actor: grantActor(grant) }), actor: grant.name, grant };
  const target = page.target ? await page.target(ctx, grant) : undefined;
  if (page.target && !target) return gone();
  if (request.method === 'GET') return page.render(ctx, grant, target);
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  if (request.headers.get('Origin') !== url.origin) return new Response('Forbidden', { status: 403 });
  if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY) return new Response('Too much', { status: 413 });
  const raw = await request.text();
  if (raw.length > MAX_BODY) return new Response('Too much', { status: 413 });
  const form = new URLSearchParams(raw);
  const action = Object.hasOwn(page.actions, form.get('action') || '') ? page.actions[form.get('action')] : null;
  if (!action) return new Response('Unknown action', { status: 400 });
  if (!grant.can_edit && !action.anyone) return new Response('This link can only view.', { status: 403 });
  if (!(await guestMayWrite(ctx, grant))) return page.render(ctx, grant, target, 'That is a lot of changes for one hour. Try again a bit later.', 429);
  try {
    return redirect(`${url.pathname}#${await action.run(form, ctx, grant, target)}`);
  } catch (err) {
    if (err instanceof GuestError) return page.render(ctx, grant, target, err.message, 400);
    if (err instanceof ToolError) return page.render(ctx, grant, target, 'That did not work. Check what you typed and try again.', 400);
    throw err;
  }
}
