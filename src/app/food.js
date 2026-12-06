// /food/intake: tap the restaurant chains you've been to (how good, what you get) or want to try,
// plus your own local spots, and save once. Writes the records food_add_place and food_rate_dish
// would, so Claude's food tools (search, favorites, food_recommend) see them right away.
import { esc } from '../html.js';
import { text, num, ratingSelect, meta, sectionHead, emptyState } from './shell.js';
import { rankingView, TIERS } from '../core/ranking.js';
import { RESTAURANTS } from '../domains/food/ranking.js';
import { mapLinksHtml } from './map.js';
import { rankHref } from './rank.js';
import { fieldKey, chips, rating, pickRow, haveNote, intakePage, summary } from './intake.js';
import { POPULAR_RESTAURANTS } from '../domains/food/popular.js';
import { addRestaurants, loadRestaurants, matchRestaurant, BEEN_BEFORE_HUB } from '../domains/food/intake.js';

const key = (p) => fieldKey(p.name);
const OWN_ROWS = 4;
const LIBRARY_FIELDS = ['name', 'area', 'city', 'address', 'status', 'rating', 'visit_count', 'last_visited', 'tags'];
const PRICE = ['', '$', '$$', '$$$', '$$$$'];
const BEEN = [['recent', 'Been recently'], ['earlier', 'A while ago']];

function haveText(p) {
  if (p.status === 'want_to_try') return 'On your want-to-try list';
  if (p.status === 'avoid') return 'Marked as not again';
  if (p.status === 'closed') return 'Marked closed';
  if (p.visit_count) return `Been ${p.visit_count} time${p.visit_count === 1 ? '' : 's'}${p.area ? ` (${p.area})` : ''}`;
  return (p.tags || []).includes(BEEN_BEFORE_HUB) ? 'Been before the hub' : 'Been';
}

const dishInput = (k, name) => `<input class="small" name="d.${esc(k)}" maxlength="80" placeholder="Usual order (optional)" aria-label="What you get at ${esc(name)}" style="flex:1 1 11rem;width:auto">`;

function intakeRow(p, have) {
  const k = key(p);
  let controls;
  if (!have) controls = chips(`s.${k}`, [['', 'Skip'], ...BEEN, ['want', 'Want to try']], '', p.name) + rating(k, undefined, p.name) + dishInput(k, p.name);
  else if (have.status === 'want_to_try') controls = chips(`s.${k}`, [['want', 'On my list'], ...BEEN], 'want', p.name) + rating(k, undefined, p.name) + dishInput(k, p.name);
  else controls = rating(k, have.rating, p.name) + dishInput(k, p.name);
  return pickRow({ name: p.name, sub: meta(p.cuisine.slice(0, 2).join(', '), PRICE[p.price]), have: have && haveNote(haveText(have)), controls });
}

function ownRows() {
  const rows = [];
  for (let i = 1; i <= OWN_ROWS; i++) {
    rows.push(`<li class="pick"><div class="grid" style="width:100%">
  <div class="wide"><label for="n-${i}">Restaurant ${i}</label><input id="n-${i}" name="n.${i}" maxlength="200" autocomplete="off" placeholder="${i === 1 ? 'e.g. your favourite taco spot' : ''}"></div>
  <div><label for="a-${i}">Area</label><input id="a-${i}" name="a.${i}" maxlength="80" placeholder="Neighborhood or city"></div>
  <div><label for="c-${i}">Cuisine</label><input id="c-${i}" name="c.${i}" maxlength="80" placeholder="e.g. thai"></div>
  <div><label for="s-${i}">Been?</label><select id="s-${i}" name="s.${i}"><option value="recent">Been recently</option><option value="earlier">A while ago</option><option value="want">Want to try</option></select></div>
  <div><label for="r-${i}">Rating</label>${ratingSelect(`r.${i}`, undefined, 'No rating').replace('<select class="small"', `<select id="r-${i}"`)}</div>
  <div class="wide"><label for="d-${i}">Usual order</label><input id="d-${i}" name="d.${i}" maxlength="80" placeholder="Optional"></div>
</div></li>`);
  }
  return `<section class="card" id="own">${sectionHead('Your own spots')}<p class="sec-sub">Local places can't be listed here, so add a few of your favourites (or places you want to try).</p><ul class="rows">${rows.join('')}</ul></section>\n`;
}

/** A form row as an item for addRestaurants, or null when nothing was picked. */
function asItem(base, s, r, dish) {
  if (s === 'recent' || s === 'earlier') return { ...base, status: 'visited', when: s, rating: r, dish };
  if (s === 'want') return { ...base, status: 'want_to_try' };
  return r !== undefined || dish ? { ...base, rating: r, dish } : null;
}

export const intake = {
  title: 'Quick add restaurants',
  nav: '/places',
  async render(ctx) {
    const mine = await loadRestaurants(ctx, LIBRARY_FIELDS);
    const groups = POPULAR_RESTAURANTS.map((g) => {
      const have = g.places.map((p) => matchRestaurant(mine, p.name));
      return { id: g.id, name: g.name, rows: g.places.map((p, i) => intakeRow(p, have[i])), have: have.filter(Boolean).length };
    });
    return intakePage({
      heading: 'Quick add restaurants',
      lede: 'Add your own spots, open a kind of food and tap the chains you\'ve been to (with a rating and what you usually get) or want to try, then save once. <b>A while ago</b> marks a place as been before the hub. Neither choice logs a meal; tell Claude about real visits as they happen.',
      back: { href: '/places', label: 'Back to Places' },
      groups,
      top: ownRows(),
      saveLabel: 'Save restaurants',
    });
  },
  actions: {
    async save(form, ctx) {
      const items = [];
      for (let i = 1; i <= OWN_ROWS; i++) {
        const name = text(form, `n.${i}`);
        if (name) items.push(asItem({ name, area: text(form, `a.${i}`), cuisine: text(form, `c.${i}`) }, text(form, `s.${i}`), num(form, `r.${i}`), text(form, `d.${i}`)));
      }
      for (const g of POPULAR_RESTAURANTS) {
        for (const p of g.places) {
          const k = key(p);
          const item = asItem(p, text(form, `s.${k}`), num(form, `r.${k}`), text(form, `d.${k}`));
          if (item) items.push(item);
        }
      }
      const r = await addRestaurants(ctx, items.filter(Boolean));
      return {
        flash: summary([[r.visited, 'been'], [r.want_to_try, 'to try'], [r.dishes, r.dishes === 1 ? 'usual order' : 'usual orders']], r.rated, 'Nothing new to save: pick Been or Want to try on a restaurant first.'),
      };
    },
  },
};

// ---------------------------------------------------------------- /food

// /food: the restaurants: the ranking (places ranked by comparison, with the ones rated by hand
// between them by rating), places been to but not rated yet, and the want-to-try list. Each has
// links to open it in a map app; "Rank" opens /places/rank.
const RANK_FIELDS = ['cuisine', 'address', 'lat', 'lng'];
const TIER_HEAD = { liked: 'Liked', fine: 'Fine', disliked: "Didn't like" };
const SHOWN = 100; // rows per tier on the page; the rest are counted

function rankedRow(p) {
  return `<li><div class="what"><b>#${p.position} ${esc(p.name)}</b> <span class="meta">${esc(p.score)}${p.compared ? '' : ' · rated'}</span>
<div class="meta">${meta(p.area || p.city, p.cuisine?.[0], p.status === 'closed' && 'closed', p.status === 'avoid' && 'not again')}</div>${mapLinksHtml(p)}</div>
<div class="acts"><a class="btn" href="${esc(rankHref('food', p.id))}" aria-label="Rank ${esc(p.name)}">Rank</a></div></li>`;
}

function plainRow(p, button) {
  return `<li><div class="what"><b>${esc(p.name)}</b><div class="meta">${meta(p.area || p.city, p.cuisine?.[0])}</div>${mapLinksHtml(p)}</div>
<div class="acts"><a class="btn" href="${esc(rankHref('food', p.id))}" aria-label="${esc(button)}: ${esc(p.name)}">${esc(button)}</a></div></li>`;
}

export default {
  title: 'Restaurants',
  nav: '/places',
  async render(ctx) {
    const [view, all] = await Promise.all([
      rankingView(ctx.store, RESTAURANTS, RANK_FIELDS),
      loadRestaurants(ctx, ['name', 'area', 'city', 'status', 'wishlist_added', ...RANK_FIELDS]),
    ]);
    const want = all.filter((p) => p.status === 'want_to_try').sort((a, b) => String(b.wishlist_added || '').localeCompare(String(a.wishlist_added || '')) || a.name.localeCompare(b.name));
    const ranked = TIERS.reduce((n, t) => n + view[t].filter((p) => p.compared).length, 0);
    const scored = TIERS.reduce((n, t) => n + view[t].length, 0);
    const tiers = TIERS.filter((t) => view[t].length).map((t, i) => {
      const rows = view[t].slice(0, SHOWN).map(rankedRow).join('');
      const more = view[t].length > SHOWN ? `<p class="muted">And ${view[t].length - SHOWN} more.</p>` : '';
      return `<details class="fold"${i === 0 ? ' open' : ''}><summary><span class="h2">${TIER_HEAD[t]}</span><span class="count">${view[t].length}</span></summary><ol class="rows">${rows}</ol>${more}</details>`;
    });
    return `<h1>Restaurants</h1>
<p class="lede">${scored} rated · ${ranked} ranked by comparison · ${want.length} want to try</p>
<nav class="jump" aria-label="Sections"><a href="#ranking">Ranking</a><a href="#unrated">Not rated</a><a href="#want">Want to try</a><a href="/places/map">Map</a><a href="/food/intake">Quick add</a></nav>
<section class="card" id="ranking">${sectionHead('Your ranking', { count: scored })}
<p class="sec-sub">After a visit, tap Rank: say how it was, then a few taps of "which was better?" put it in order, and its score follows from where it lands. Places you only rated sit between them by their rating.</p>
${tiers.length ? tiers.join('\n') : emptyState('Nothing rated yet', '<p>Rank a place below, or tell Claude <q>dinner at Kin Khao was great, let\'s rank it</q>.</p>')}</section>
<section class="card" id="unrated">${sectionHead('Been, not rated yet', { count: view.unscored.length })}
${view.unscored.length ? `<ul class="rows">${view.unscored.slice(0, SHOWN).map((p) => plainRow(p, 'Rank')).join('')}</ul>` : '<p class="muted">Every place you have been to has a rating.</p>'}</section>
<section class="card" id="want">${sectionHead('Want to try', { count: want.length })}
${want.length ? `<ul class="rows">${want.slice(0, SHOWN).map((p) => plainRow(p, 'Been? Rank it')).join('')}</ul>` : emptyState('Your list is empty', '<p>Tell Claude <q>I want to try that ramen place downtown</q>.</p>')}</section>`;
  },
  actions: {},
};
