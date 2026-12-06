// /places: everywhere you go that isn't a restaurant: want to go, been (with ratings), add a
// place and log a visit. /places/intake: tap well-known destinations you've been to or want to
// see, plus your own, and save once. Restaurants are in food (/food/intake).
import { esc } from '../html.js';
import { localDate } from '../core/tools.js';
import { call, text, num, ratingSelect, hidden, fmtDay, meta, act, sectionHead, emptyState } from './shell.js';
import { fieldKey, chips, rating, pickRow, haveNote, intakePage, summary } from './intake.js';
import { POPULAR_PLACES } from '../domains/places/popular.js';
import { CATEGORIES, BEEN_BEFORE_HUB, addPlaces, loadPlaces, matchPlace } from '../domains/places/index.js';
import { mapLinksHtml } from './map.js';
import { rankHref } from './rank.js';

const LABELS = { national_park: 'National park', theme_park: 'Theme park', cafe: 'Café or tea', bar: 'Bar or brewery', zoo: 'Zoo or aquarium', trail: 'Hike or trail', city: 'City or town', lodging: 'Hotel or campsite', venue: 'Venue (concert, game, show)' };
export const categoryLabel = (c) => LABELS[c] || (c ? c.charAt(0).toUpperCase() + c.slice(1).replace(/_/g, ' ') : '');
const lower = (c) => (c === 'other' ? '' : String(c ?? '').replace(/_/g, ' '));
const PLURAL = { beach: 'beaches', city: 'cities', zoo: 'zoos', lodging: 'stays', nature: 'nature spots', cafe: 'cafés', other: 'other places' };
const plural = (c, n) => (n === 1 ? lower(c) || 'other place' : PLURAL[c] || `${lower(c)}s`);

function categorySelect(name, id, selected = '', blank = 'Kind of place') {
  const opts = [`<option value="">${esc(blank)}</option>`, ...CATEGORIES.map((c) => `<option value="${c}"${c === selected ? ' selected' : ''}>${esc(categoryLabel(c))}</option>`)];
  return `<select${id ? ` id="${esc(id)}"` : ''} name="${esc(name)}" class="small" aria-label="${esc(blank)}">${opts.join('')}</select>`;
}

const restaurantsNote = '<p class="muted">Restaurants and food spots live in food, so their dishes and recommendations stay together: <a href="/food/intake">quick add restaurants</a>.</p>';

function addForms(open, today) {
  return `<section class="card" id="add"><details class="more"${open ? ' open' : ''}><summary>Add a place</summary>
<form method="post" class="grid">
  ${hidden({ action: 'add' })}
  <div class="wide"><label for="p-name">Name</label><input id="p-name" name="name" required maxlength="200" placeholder="e.g. Zion National Park" autocomplete="off"></div>
  <div><label for="p-cat">Kind</label>${categorySelect('category', 'p-cat')}</div>
  <div><label for="p-city">City or area</label><input id="p-city" name="city" maxlength="80"></div>
  <div><label for="p-region">State or country</label><input id="p-region" name="region" maxlength="80"></div>
  <div><label for="p-status">List</label><select id="p-status" name="status"><option value="want_to_go">Want to go</option><option value="been">Been</option></select></div>
  <div><label for="p-rating">Rating (if been)</label>${ratingSelect('rating', undefined, 'No rating').replace('<select class="small"', '<select id="p-rating"')}</div>
  <div class="wide"><button class="primary">Add</button></div>
</form></details>
<details class="more"><summary>Log a visit</summary>
<form method="post" class="grid">
  ${hidden({ action: 'visit' })}
  <div class="wide"><label for="v-place">Where</label><input id="v-place" name="place" list="place-names" required maxlength="200" autocomplete="off"></div>
  <div><label for="v-date">Day</label><input id="v-date" name="date" type="date" value="${esc(today)}" max="${esc(today)}"></div>
  <div><label for="v-rating">Rating</label>${ratingSelect('rating', undefined, 'No rating').replace('<select class="small"', '<select id="v-rating"')}</div>
  <div><label for="v-with">With</label><input id="v-with" name="with" maxlength="120" placeholder="Sam, Alex"></div>
  <div><label for="v-cat">Kind (if new)</label>${categorySelect('category', 'v-cat')}</div>
  <div class="wide"><button class="primary">Log visit</button></div>
</form></details>
<p><a class="btn" href="/places/intake">Quick add from popular destinations</a></p>
${restaurantsNote}</section>`;
}

// Map links search for the name and where it is (places_search rows carry no address).
const links = (p) => mapLinksHtml({ name: p.name, city: p.where });

function wantRow(p) {
  return `<li><div class="what"><b>${esc(p.name)}</b><div class="meta">${meta(lower(p.category), p.where)}</div>${links(p)}</div>
<div class="acts"><form class="inline" method="post">${hidden({ action: 'visit', place: p.id })}${ratingSelect('rating', undefined, 'Rate', `Rate ${p.name}`)}<button aria-label="Went to ${esc(p.name)} today">Went today</button></form>
${act('remove', { id: p.id }, 'Remove', { cls: 'ghost', label: `Remove ${p.name}`, confirm: `Remove ${p.name} from your places?` })}</div></li>`;
}

function beenRow(p) {
  const last = p.last && `${p.estimated ? 'around ' : 'last '}${fmtDay(p.last)}`;
  return `<li><div class="what"><b>${esc(p.name)}</b><div class="meta">${meta(lower(p.category), p.where, p.visits && `${p.visits} visit${p.visits === 1 ? '' : 's'}`, last)}</div>${links(p)}</div>
<div class="acts"><form class="inline" method="post">${hidden({ action: 'rate', id: p.id })}${ratingSelect('rating', p.rating, 'Rate', `Rate ${p.name}`)}<button>Save</button></form>
${act('visit', { place: p.id }, 'Went today', { label: `Went to ${p.name} today` })}
<a class="btn" href="${esc(rankHref('places', p.id))}" aria-label="Rank ${esc(p.name)}">Rank</a></div></li>`;
}

// ---------------------------------------------------------------- /places/intake

const placeKey = (p) => fieldKey(p.name);
const OWN_ROWS = 3;
const LIBRARY_FIELDS = ['name', 'category', 'area', 'city', 'region', 'country', 'status', 'rating', 'visit_count', 'last_visited', 'date_estimated', 'tags'];

function haveText(p) {
  if (p.status === 'want_to_go') return 'On your want-to-go list';
  if (p.status === 'avoid') return 'Marked as not again';
  if (p.visit_count) return `Been ${p.visit_count} time${p.visit_count === 1 ? '' : 's'}, last ${fmtDay(p.last_visited)}`;
  if (p.last_visited) return `Been, around ${fmtDay(p.last_visited)}`;
  return (p.tags || []).includes(BEEN_BEFORE_HUB) ? 'Been before the hub' : 'Been';
}

const BEEN = [['recent', 'Been recently'], ['earlier', 'A while ago']];

function intakeRow(p, have) {
  const k = placeKey(p);
  let controls = '';
  if (!have) controls = chips(`s.${k}`, [['', 'Skip'], ...BEEN, ['want', 'Want to go']], '', p.name) + rating(k, undefined, p.name);
  else if (have.status === 'want_to_go') controls = chips(`s.${k}`, [['want', 'On my list'], ...BEEN], 'want', p.name) + rating(k, undefined, p.name);
  else controls = rating(k, have.rating, p.name);
  return pickRow({ name: p.name, sub: meta(p.category === 'national_park' ? '' : categoryLabel(p.category), [p.city, p.region || p.country].filter(Boolean).join(', ')), have: have && haveNote(haveText(have)), controls });
}

function ownRows() {
  const rows = [];
  for (let i = 1; i <= OWN_ROWS; i++) {
    rows.push(`<li class="pick"><div class="grid" style="width:100%">
  <div class="wide"><label for="n-${i}">Place ${i}</label><input id="n-${i}" name="n.${i}" maxlength="200" autocomplete="off" placeholder="${i === 1 ? 'e.g. a park, trail or beach near you' : ''}"></div>
  <div><label for="c-${i}">Kind</label>${categorySelect(`c.${i}`, `c-${i}`)}</div>
  <div><label for="w-${i}">City or area</label><input id="w-${i}" name="w.${i}" maxlength="80"></div>
  <div><label for="s-${i}">Been?</label><select id="s-${i}" name="s.${i}"><option value="recent">Been recently</option><option value="earlier">A while ago</option><option value="want">Want to go</option></select></div>
  <div><label for="r-${i}">Rating</label>${ratingSelect(`r.${i}`, undefined, 'No rating').replace('<select class="small"', `<select id="r-${i}"`)}</div>
</div></li>`);
  }
  return `<section class="card" id="own">${sectionHead('Your own places')}<p class="sec-sub">Parks, trails, beaches, cafés or anywhere else that isn't on the lists below.</p><ul class="rows">${rows.join('')}</ul></section>\n`;
}

const asItem = (base, s, r) => {
  if (s === 'recent' || s === 'earlier') return { ...base, status: 'been', when: s, rating: r };
  if (s === 'want') return { ...base, status: 'want_to_go' };
  return r !== undefined ? { ...base, rating: r } : null;
};

export const intake = {
  title: 'Quick add places',
  nav: '/places',
  async render(ctx) {
    const mine = await loadPlaces(ctx, LIBRARY_FIELDS);
    const groups = POPULAR_PLACES.map((g) => {
      const have = g.places.map((p) => matchPlace(mine, p.name, p));
      return { id: g.id, name: g.name, rows: g.places.map((p, i) => intakeRow(p, have[i])), have: have.filter(Boolean).length };
    });
    return intakePage({
      heading: 'Quick add places',
      lede: 'Add your own places, open a list and tap where you\'ve been or want to go, then save once. <b>Recently</b> marks your last visit as about today (an estimate); <b>a while ago</b> leaves the date empty. Neither logs a visit. A rating on its own counts as been. Restaurants go in <a href="/food/intake">food</a>.',
      back: { href: '/places', label: 'Back to Places' },
      groups,
      top: ownRows(),
      saveLabel: 'Save places',
    });
  },
  actions: {
    async save(form, ctx) {
      const items = [];
      for (let i = 1; i <= OWN_ROWS; i++) {
        const name = text(form, `n.${i}`);
        if (name) items.push(asItem({ name, category: text(form, `c.${i}`), city: text(form, `w.${i}`) }, text(form, `s.${i}`), num(form, `r.${i}`)));
      }
      for (const g of POPULAR_PLACES) {
        for (const p of g.places) {
          const k = placeKey(p);
          const item = asItem(p, text(form, `s.${k}`), num(form, `r.${k}`));
          if (item) items.push(item);
        }
      }
      const r = await addPlaces(ctx, items.filter(Boolean));
      return { flash: summary([[r.been, 'been'], [r.want_to_go, 'to go']], r.rated, 'Nothing new to save: pick Been or Want to go on a place first.') };
    },
  },
};

// ---------------------------------------------------------------- /places

export default {
  title: 'Places',
  async render(ctx) {
    const [been, want] = await Promise.all([
      call(ctx, 'places_search', { status: 'been', limit: 60 }),
      call(ctx, 'places_search', { status: 'want_to_go', limit: 100 }),
    ]);
    const names = [...(been.places || []), ...(want.places || [])].map((p) => `<option value="${esc(p.name)}">`).join('');
    const kinds = Object.entries(been.by_category || {}).slice(0, 4).map(([c, n]) => `${n} ${plural(c, n)}`);
    const section = (id, title, count, rows, empty) => `<section class="card" id="${id}">
${sectionHead(title, { count })}
${rows.length ? `<ul class="rows">${rows.join('')}</ul>` : empty}</section>`;
    return `<h1>Places</h1>
<p class="lede">${been.count} been · ${want.count} want to go${kinds.length ? ` · ${esc(kinds.join(', '))}` : ''}</p>
<nav class="jump" aria-label="Sections"><a href="#want">Want to go</a><a href="#been">Been</a><a href="#add">Add</a><a href="/food">Restaurants</a><a href="/places/map">Map</a></nav>
${addForms(!been.count && !want.count, localDate(ctx))}
<datalist id="place-names">${names}</datalist>
${section('want', 'Want to go', want.count, (want.places || []).map(wantRow), emptyState('Your list is empty', '<p>Add a place above, or <a href="/places/intake">pick from popular destinations</a>.</p>'))}
${section('been', 'Been', been.count, (been.places || []).map(beenRow), emptyState('Nowhere yet', '<p>Log a visit above, or tell Claude <q>we hiked Torrey Pines today, a 9</q>.</p>'))}`;
  },
  actions: {
    async add(form, ctx) {
      const status = text(form, 'status') || 'want_to_go';
      await call(ctx, 'places_add', {
        name: text(form, 'name'), category: text(form, 'category'), city: text(form, 'city'), region: text(form, 'region'),
        status, rating: status === 'been' ? num(form, 'rating') : undefined,
      });
      return status === 'been' ? 'been' : 'want';
    },
    async visit(form, ctx) {
      await call(ctx, 'places_log_visit', { place: text(form, 'place'), date: text(form, 'date'), rating: num(form, 'rating'), with: text(form, 'with'), category: text(form, 'category') });
      return 'been';
    },
    async rate(form, ctx) {
      const r = num(form, 'rating');
      if (r !== undefined) await call(ctx, 'places_add', { name: text(form, 'id'), rating: r });
      return 'been';
    },
    async remove(form, ctx) {
      await call(ctx, 'places_add', { name: text(form, 'id'), remove: true });
      return 'want';
    },
  },
};

