// /places/map: every restaurant and place, grouped by city (else area, state or country), each with
// links that open it in Apple Maps or Google Maps. "What's on my list in Portland?" at a glance.
//
// Why links and not an embedded map: a map drawn in the page loads tiles for the owner's places
// from a map service (and Apple's and Google's need a key), so opening the page would tell that
// service where the owner goes. Links send nothing until the owner taps one, and then only that
// place, from the owner's own browser (src/core/maps.js). No request leaves the server.
import { esc } from '../html.js';
import { meta, sectionHead, emptyState } from './shell.js';
import { mapLinks, mapGroup } from '../core/maps.js';
import { loadPlaces } from '../domains/places/index.js';
import { loadRestaurants } from '../domains/food/intake.js';

/** "Maps · Google Maps" links for a place (name and address, or its coordinates). Empty without a name. */
export function mapLinksHtml(p) {
  const l = mapLinks(p);
  if (!l) return '';
  const a = (href, label, where) => `<a href="${esc(href)}" target="_blank" rel="noreferrer noopener" aria-label="Open ${esc(p.name)} in ${where}">${label}</a>`;
  return `<span class="maplinks">${a(l.apple, 'Open in Maps', 'Apple Maps')} · ${a(l.google, 'Google Maps', 'Google Maps')}</span>`;
}

const FOOD_FIELDS = ['name', 'area', 'city', 'address', 'lat', 'lng', 'status', 'rating', 'cuisine'];
const PLACE_FIELDS = ['name', 'category', 'area', 'city', 'region', 'country', 'address', 'lat', 'lng', 'status', 'rating'];
const WANT = new Set(['want_to_try', 'want_to_go']);
const SHOW = { want: 'Want to go', been: 'Been', '': 'Everything' };
const OPEN_GROUPS = 3;

function row(p) {
  const kind = p.domain === 'food' ? (p.cuisine?.[0] ? `${p.cuisine[0]} restaurant` : 'restaurant') : String(p.category || '').replace(/_/g, ' ').replace(/^other$/, '');
  const status = WANT.has(p.status) ? (p.domain === 'food' ? 'want to try' : 'want to go') : p.status === 'avoid' ? 'not again' : p.status === 'closed' ? 'closed' : undefined;
  return `<li><div class="what"><b>${esc(p.name)}</b><div class="meta">${meta(kind, p.area && p.area !== p.group ? p.area : undefined, status, p.rating !== undefined && `${p.rating}/10`)}</div>${mapLinksHtml(p)}</div></li>`;
}

export default {
  title: 'Map',
  nav: '/places',
  async render(ctx, url) {
    const show = Object.hasOwn(SHOW, url.searchParams.get('show') || '') ? url.searchParams.get('show') || '' : '';
    const [food, places] = await Promise.all([loadRestaurants(ctx, FOOD_FIELDS), loadPlaces(ctx, PLACE_FIELDS)]);
    const all = [...food.map((p) => ({ ...p, domain: 'food' })), ...places.map((p) => ({ ...p, domain: 'places' }))]
      .filter((p) => (show === 'want' ? WANT.has(p.status) : show === 'been' ? !WANT.has(p.status) : true))
      .map((p) => ({ ...p, group: mapGroup(p) }));
    const groups = new Map();
    for (const p of all) groups.set(p.group, [...(groups.get(p.group) || []), p]);
    const sorted = [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    const chips = Object.entries(SHOW).map(([k, label]) => `<a href="/places/map${k ? `?show=${k}` : ''}"${k === show ? ' class="hot" aria-current="true"' : ''}>${esc(label)}</a>`).join('');
    const sections = sorted.map(([name, ps], i) => {
      ps.sort((a, b) => Number(WANT.has(b.status)) - Number(WANT.has(a.status)) || (b.rating ?? -1) - (a.rating ?? -1) || a.name.localeCompare(b.name));
      const want = ps.filter((p) => WANT.has(p.status)).length;
      return `<section class="card"><details class="fold"${i < OPEN_GROUPS ? ' open' : ''}><summary><span class="h2">${esc(name)}</span><span class="meta">${meta(`${ps.length} place${ps.length === 1 ? '' : 's'}`, want && show !== 'want' && `${want} to go`)}</span></summary>
<ul class="rows">${ps.map(row).join('')}</ul></details></section>`;
    });
    return `<h1>Map</h1>
<p class="lede">Your restaurants and places by city. A link opens one in Apple Maps or Google Maps; nothing is sent to a map service until you tap it.</p>
<nav class="jump" aria-label="Show">${chips}<a href="/food">Restaurants</a><a href="/places">Places</a></nav>
${sections.length ? sections.join('\n') : emptyState('Nothing here yet', '<p>Add places on <a href="/places">Places</a> or restaurants on <a href="/food/intake">quick add</a>, or tell Claude about a visit.</p>')}
${sectionHead('Addresses')}<p class="muted">A link searches for the name and address, or the area when there is no address. Ask Claude to fill in addresses or coordinates (<q>add the address of Kin Khao</q>) for exact pins.</p>`;
  },
  actions: {},
};
