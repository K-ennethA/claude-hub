// Today (/): the owner's home page. What today looks like across the hub, each part linking to its
// page, then what's new and what the hub can do (with phrases to say to Claude), so features are
// found here instead of in Claude's context. Signed out, / stays the plain "hub is running" page.
//
// Reads (19 queries and about 320 rows on three years of history): today's fitness summary, today's
// meal plan (with open requests), how many groceries are left to buy and the pantry, three shows and three books in progress, and
// trips and occasions. Everything goes through the same tools and reports Claude and the other
// pages use. See docs/UI.md.
import { esc } from '../html.js';
import { localDate } from '../core/tools.js';
import { loadGroups, DATED } from '../core/lists.js';
import { remindText } from '../domains/hub/lists.js';
import { kitchenReads, mealPlanReport } from '../domains/kitchen/index.js';
import { useSoon } from '../domains/kitchen/pantry.js';
import { call, int, text, act, sectionHead, emptyState, fmtDay, meta, hue } from './shell.js';

const SHOWN = 3;
const AHEAD_DAYS = 60;

/**
 * What's new, newest first: what changed for the owner and a phrase to try. Shown as the latest
 * three. Add a line here with each release that adds something the owner would use.
 */
export const WHATS_NEW = [
  ['0.8.4', 'Reminders on trips and occasions', 'remind me two weeks before Bryan\'s wedding on Dec 20', 'They show under Coming up here, and the daily hub-reminders task sends them.'],
  ['0.8.3', 'Add people before you log with them', 'add my sister Ana, she\'s vegetarian', 'Then "had dinner with Ana" links to her.'],
  ['0.8.2', 'Your own foods, from shorter names', 'had a bagel', 'Uses the numbers of the bagel you usually log, not a generic estimate.'],
];

/**
 * What the hub can do, by area: phrases to say to Claude and the pages for it. Kept here rather
 * than in the server instructions, which are sent on every connection.
 */
export const CAN_DO = [
  ['Food and training', ['had a burrito bowl and an iced latte for lunch', 'bench 3x8 at 185, then a 20 min run', 'chart my calories this month against my goal'], []],
  ['Shows and movies', ['finished Severance season 2, 9/10', 'what should I watch tonight, something short?'], [['/media', 'Shows & movies'], ['/media/intake', 'Quick add'], ['/media/import', 'Import']]],
  ['Books', ['on page 120 of Piranesi', 'what should I read next?'], [['/books', 'Books'], ['/books/intake', 'Quick add'], ['/books/import', 'Import']]],
  ['Restaurants and places', ['Tacos El Gordo, the al pastor was a 9', 'where should we eat? we\'re craving noodles', 'went hiking at Griffith Park'], [['/places', 'Places'], ['/food', 'Restaurants'], ['/places/rank', 'Rank'], ['/places/map', 'Map']]],
  ['Kitchen', ['plan dinners this week around what\'s on sale', 'we\'re out of eggs', 'check this week\'s deals'], [['/kitchen', 'Kitchen']]],
  ['People, lists and reminders', ['what did I do with Sam this year?', 'start a list of date-night places', 'remind me to renew my passport on March 1'], []],
  ['Looking back', ['how was my week?', 'my year in review'], []],
  ['Sharing', ['share the grocery list with Mom', 'what did Alex change?'], [['/setup#sharing', 'Share links']]],
];

/** "Good morning" / "Good afternoon" / "Good evening", by the owner's clock. */
export function greeting(ctx) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: ctx.timeZone, hour: 'numeric', hourCycle: 'h23' }).format(ctx.now()));
  return h >= 4 && h < 12 ? 'Good morning' : h >= 12 && h < 17 ? 'Good afternoon' : 'Good evening';
}

const longDay = (day) => new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const round = (n) => Math.round(Number(n) || 0);

/** A ring of calories eaten against the goal: drawn in SVG, with the numbers in text beside it. */
function caloriesCard(day) {
  const eaten = round(day.totals?.calories);
  const goal = round(day.goals?.calories);
  const over = goal && eaten > goal;
  const share = goal ? Math.min(eaten / goal, 1) : 0;
  const C = 2 * Math.PI * 42;
  const ring = goal
    ? `<svg class="ring${over ? ' over' : ''}" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><circle cx="50" cy="50" r="42"/><circle class="fill" cx="50" cy="50" r="42" stroke-dasharray="${(share * C).toFixed(1)} ${C.toFixed(1)}"/></svg>`
    : '';
  const left = goal ? (over ? `${eaten - goal} over` : `${goal - eaten} left`) : 'No calorie goal set';
  const protein = day.goals?.protein_g ? `${round(day.totals?.protein_g)} of ${round(day.goals.protein_g)} g protein` : day.totals?.protein_g ? `${round(day.totals.protein_g)} g protein` : '';
  const workouts = (day.workouts || []).map((w) => [w.kind, w.duration_min && `${w.duration_min} min`].filter(Boolean).join(' ')).join(', ');
  const meals = Object.keys(day.meals || {}).length;
  return `<section class="card today-cal" aria-labelledby="cal-h">
<div class="ring-wrap">${ring}<div class="ring-num"><b>${eaten}</b><span>kcal</span></div></div>
<div class="cal-text"><h2 id="cal-h">${goal ? `${eaten} of ${goal} kcal` : `${eaten} kcal`}</h2>
<p class="${over ? 'over-text' : 'meta'}">${esc(left)}</p>
${protein ? `<p class="meta">${esc(protein)}</p>` : ''}
<p class="meta">${meals ? esc(plural(meals, 'meal')) : 'Nothing logged yet'}${workouts ? ` · ${esc(workouts)}` : ''}</p></div>
</section>`;
}

/** Tonight's dinner and what the kitchen needs, as a row of links into /kitchen. */
function kitchenCard(plan, toBuy, soon, today) {
  const meals = plan.days?.find((d) => d.date === today)?.meals || [];
  const tonight = meals.find((m) => m.meal === 'dinner') || meals.at(-1);
  const recipe = tonight?.recipe_id && plan.recipes?.[tonight.recipe_id];
  const requests = plan.open_requests?.length || 0;
  const chips = [
    [`/kitchen#groceries`, toBuy ? `${toBuy} to buy` : 'Grocery list'],
    soon ? ['/kitchen#use-soon', `${soon} to use soon`] : null,
    requests ? ['/kitchen#requests', plural(requests, 'request')] : null,
  ].filter(Boolean);
  return `<section class="card" aria-labelledby="tonight-h">
${sectionHead('Tonight', { side: '<a class="see" href="/kitchen#plan">Week</a>', id: 'tonight-h' })}
${tonight ? `<p class="big-line"><span class="mono" style="background:${hue(tonight.name)}" aria-hidden="true">${esc(String(tonight.name).trim().charAt(0).toUpperCase())}</span><span><b>${esc(tonight.name)}</b><span class="meta">${meta(tonight.meal !== 'dinner' && tonight.meal, recipe?.time_min && `${recipe.time_min} min`)}</span></span></p>` : emptyState('Nothing planned for tonight', '<p><a href="/kitchen#plan">Plan a meal</a>, or ask Claude <q>plan dinners this week around what\'s on sale</q></p>')}
<nav class="pills" aria-label="Kitchen">${chips.map(([href, label]) => `<a href="${href}">${esc(label)}</a>`).join('')}</nav>
</section>`;
}

/** Shows in progress, each with one button for its next episode. */
function watchingCard(list) {
  const shows = list.watching || [];
  const rows = shows.map((t) => {
    const m = /^S(\d+)E(\d+)$/.exec(t.next || '');
    const button = m
      ? act('watched', { id: t.id, season: m[1], episode: m[2] }, `Watched ${esc(t.next)}`, { label: `Watched ${t.name} ${t.next}` })
      : '';
    return `<li><div class="what"><b>${esc(t.name)}</b><div class="meta">${meta(t.next && `Next: ${t.next}`, t.platform)}</div></div>${button ? `<div class="acts">${button}</div>` : ''}</li>`;
  });
  const total = list.counts?.watching || 0;
  return `<section class="card" id="watching" aria-labelledby="watch-h">
${sectionHead('Continue watching', { count: total || undefined, side: '<a class="see" href="/media#watching">All</a>', id: 'watch-h' })}
${rows.length ? `<ul class="rows compact">${rows.join('')}</ul>` : emptyState('Nothing in progress', '<p>Ask Claude <q>what should I watch tonight?</q></p>')}
</section>`;
}

/** Books in progress with their progress bars. */
function readingCard(list) {
  const books = list.reading || [];
  const rows = books.map((b) => {
    const pct = Number.isFinite(b.percent) ? Math.max(0, Math.min(100, b.percent)) : null;
    return `<li><div class="what"><b>${esc(b.title)}</b><div class="meta">${meta(b.author)}</div>
${pct !== null ? `<div class="progress"><div class="bar" role="presentation"><span style="width:${pct}%"></span></div><span class="pct">${pct}%</span></div>` : b.progress ? `<div class="meta">${esc(b.progress)}</div>` : ''}</div></li>`;
  });
  const total = list.counts?.reading || 0;
  return `<section class="card" aria-labelledby="read-h">
${sectionHead('Reading', { count: total || undefined, side: '<a class="see" href="/books">All</a>', id: 'read-h' })}
${rows.length ? `<ul class="rows">${rows.join('')}</ul>` : emptyState('No book in progress', '<p>Tell Claude <q>started Piranesi</q>, or <a href="/books">add one</a>.</p>')}
</section>`;
}

/** Trips and occasions in the next AHEAD_DAYS days, or going on now, with their reminders. */
export function comingUp(groups, today) {
  const until = new Date(Date.parse(`${today}T00:00:00Z`) + AHEAD_DAYS * 86400000).toISOString().slice(0, 10);
  return groups
    .filter((g) => g.date && (g.end_date || g.date) >= today && g.date <= until)
    .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

function whenText(g, today) {
  if (g.date <= today) return g.end_date && g.end_date > today ? `Now, until ${fmtDay(g.end_date)}` : 'Today';
  const n = daysBetween(today, g.date);
  return n === 1 ? 'Tomorrow' : `In ${n} days, ${fmtDay(g.date)}`;
}

function comingUpCard(items, today) {
  if (!items.length) return '';
  const rows = items.slice(0, 5).map((g) => {
    const reminds = g.remind?.length ? `reminder ${remindText(g.remind)}` : '';
    return `<li><div class="what"><b>${esc(g.name)}</b><div class="meta">${whenText(g, today)}${g.place ? ` · ${esc(g.place)}` : ''}${reminds ? ` · ${esc(reminds)}` : ''}</div></div></li>`;
  });
  return `<section class="card" aria-labelledby="soon-h">
${sectionHead('Coming up', { count: items.length, id: 'soon-h' })}
<ul class="rows">${rows.join('')}</ul>
</section>`;
}

function newCard() {
  return `<section class="card news" aria-labelledby="new-h">
${sectionHead('New in your hub', { id: 'new-h' })}
<ul class="rows">${WHATS_NEW.slice(0, 3).map(([version, what, say, more]) => `<li><div class="what"><b>${esc(what)}</b><div class="meta">Say <q>${esc(say)}</q>. ${esc(more)} <span class="ver">v${esc(version)}</span></div></div></li>`).join('')}</ul>
</section>`;
}

/** Open on a new hub, folded once there is something to show above it. */
function canDoCard(open) {
  const areas = CAN_DO.map(([area, says, pages]) => `<li><h3>${esc(area)}</h3>
<ul class="says">${says.map((s) => `<li><q>${esc(s)}</q></li>`).join('')}</ul>
${pages.length ? `<p class="links">${pages.map(([href, label]) => `<a href="${href}">${esc(label)}</a>`).join('')}</p>` : ''}</li>`);
  return `<details class="card fold can-do"${open ? ' open' : ''} id="can-do"><summary><span class="h2">What your hub can do</span></summary>
<p class="sec-sub">Say these to Claude in any Claude app, in your own words. The pages are for adding and browsing by hand.</p>
<ul class="areas">${areas.join('')}</ul>
</details>`;
}

export default {
  title: 'Today',
  async render(ctx) {
    const today = localDate(ctx);
    const reads = kitchenReads(ctx);
    const [day, plan, byChecked, pantry, watching, reading, groups] = await Promise.all([
      call(ctx, 'fitness_day_summary', {}),
      mealPlanReport(ctx, { since: today, until: today }, reads),
      ctx.store.group('kitchen', { type: 'grocery', by: 'checked' }), // counted in SQL: the list is not shown here
      reads.pantry(),
      call(ctx, 'media_watchlist', { status: 'watching', limit: SHOWN }),
      call(ctx, 'books_list', { status: 'reading', limit: SHOWN }),
      loadGroups(ctx.store, DATED),
    ]);
    const toBuy = byChecked.filter((g) => !g.key).reduce((n, g) => n + g.count, 0);
    const soon = useSoon(pantry, today).length;
    const upcoming = comingUp(groups, today);
    // A hub with nothing going on yet opens "what your hub can do".
    const quiet = !Object.keys(day.meals || {}).length && !(watching.watching || []).length && !(reading.reading || []).length && !(plan.days || []).some((d) => d.meals?.length);
    return `<header class="today-head"><p class="eyebrow">${esc(longDay(today))}</p><h1>${esc(greeting(ctx))}</h1></header>
<div class="today-grid">
${caloriesCard(day)}
${kitchenCard(plan, toBuy, soon, today)}
${watchingCard(watching)}
${readingCard(reading)}
${comingUpCard(upcoming, today)}
</div>
${newCard()}
${canDoCard(quiet)}`;
  },
  actions: {
    async watched(form, ctx) {
      await call(ctx, 'media_log_watch', { title: text(form, 'id'), season: int(form, 'season'), episode: int(form, 'episode') });
      return 'watching';
    },
  },
};
