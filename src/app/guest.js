// Guest pages for a watchlist, a reading list, one list and one trip (the kitchen's is in
// shared.js, which routes /s/<token> here and applies the checks every scope shares).
//
// Each page reads only its scope, with only the fields it shows: names, kinds, years, authors
// and a list's own notes; never ratings, people, history or anything else of the owner's. An edit
// link gets the natural changes for its scope, made through the same tools Claude uses:
//   watchlist  add a title (recommended by them); mark one watched
//   reading    add a book (recommended by them)
//   list       add a title, book, restaurant, place to go or recipe to it
//   trip       suggest a restaurant or a place to go for it
// An add that names something the owner already has only puts it on the list or trip: the add
// tools leave an existing record's own fields alone when called through a share link (ctx.grant).
// Each action checks that what it changes is in the scope; a list or trip comes from the grant.
import { esc } from '../html.js';
import { LISTS } from '../core/lists.js';
import { SCOPES, grantPowers } from '../core/grants.js';
import { sharedShell, call, hidden, emptyState, fmtDay } from './shell.js';

/** A message for the guest, safe to show (unlike tools' errors, which can name other records). */
export class GuestError extends Error {}

/** A form value, trimmed and cut to `max` characters, or undefined when empty. */
export function capped(form, name, max) {
  const s = String(form.get(name) ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
  return s || undefined;
}

const SHOWN = 200; // items shown on a page; a list longer than that says so

/** The page around a scope's content: greeting, error, and what the link allows. */
function guestPage(title, ico, grant, body, error, status = 200) {
  const s = SCOPES[grant.scope];
  return sharedShell(title, `${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<h1>Hi ${esc(grant.name)}</h1>
${body}
<p class="muted">Shared with ${esc(grant.name)}: you can ${esc(grantPowers(grant))}. This page shows only this ${esc(s.label)}.</p>`, status, ico);
}

const more = (n) => (n >= SHOWN ? `<p class="muted">Showing the first ${SHOWN}.</p>` : '');
const year = (r) => (r.year ? ` <span class="meta">${esc(r.year)}</span>` : '');

// ---------------------------------------------------------------- watchlist

const watchlist = {
  async render(ctx, grant, _target, error, status) {
    const titles = await ctx.store.list('media', { type: 'title', where: { status: 'watchlist' }, fields: ['name', 'kind', 'year', 'platform'], order: { by: 'created' }, limit: SHOWN });
    const row = (t) => `<li><div class="what"><b>${esc(t.name)}</b>${year(t)}<div class="meta">${t.kind === 'tv' ? 'Show' : 'Movie'}${t.platform ? ` · ${esc(t.platform)}` : ''}</div></div>
${grant.can_edit ? `<form class="inline" method="post">${hidden({ action: 'seen', id: t.id })}<button aria-label="Watched ${esc(t.name)}">Watched it</button></form>` : ''}</li>`;
    return guestPage('Watchlist', 'tv', grant, `<section class="card" id="list"><div class="sec-head"><h2>To watch <span class="count">${titles.length}</span></h2></div>
${grant.can_edit ? `<form class="addbar" method="post" style="margin-bottom:.75rem">${hidden({ action: 'add' })}
<input name="title" placeholder="Add a movie or show" maxlength="200" required aria-label="Title">
<select class="small" name="kind" aria-label="Movie or show"><option value="movie">Movie</option><option value="tv">Show</option></select><button class="primary">Add</button></form>` : ''}
${titles.length ? `<ul class="rows">${titles.map(row).join('')}</ul>${more(titles.length)}` : emptyState('Nothing on the watchlist', '')}</section>`, error, status);
  },
  actions: {
    add: {
      async run(form, ctx, grant) {
        const title = capped(form, 'title', 200);
        if (!title) throw new GuestError('Type a title.');
        await call(ctx, 'media_add_title', { title, kind: form.get('kind') === 'tv' ? 'tv' : 'movie', recommended_by: grant.name });
        return 'list';
      },
    },
    seen: {
      async run(form, ctx) {
        const [t] = await ctx.store.getMany('media', [capped(form, 'id', 60) ?? ''], { fields: ['status'] });
        if (!t || t.type !== 'title' || t.status !== 'watchlist') throw new GuestError('That is no longer on the watchlist.');
        await call(ctx, 'media_update_title', { title: t.id, status: 'finished' });
        return 'list';
      },
    },
  },
};

// ---------------------------------------------------------------- reading list

const reading = {
  async render(ctx, grant, _target, error, status) {
    const books = await ctx.store.list('books', { type: 'book', where: { status: 'to_read' }, fields: ['title', 'author'], order: { by: 'created' }, limit: SHOWN });
    const row = (b) => `<li><div class="what"><b>${esc(b.title)}</b>${b.author ? `<div class="meta">${esc(b.author)}</div>` : ''}</div></li>`;
    return guestPage('Reading list', 'book', grant, `<section class="card" id="list"><div class="sec-head"><h2>To read <span class="count">${books.length}</span></h2></div>
${grant.can_edit ? `<form class="addbar" method="post" style="margin-bottom:.75rem">${hidden({ action: 'add' })}
<input name="title" placeholder="Add a book" maxlength="200" required aria-label="Book title">
<input name="author" placeholder="Author (optional)" maxlength="120" aria-label="Author"><button class="primary">Add</button></form>` : ''}
${books.length ? `<ul class="rows">${books.map(row).join('')}</ul>${more(books.length)}` : emptyState('Nothing on the reading list', '')}</section>`, error, status);
  },
  actions: {
    add: {
      async run(form, ctx, grant) {
        const title = capped(form, 'title', 200);
        if (!title) throw new GuestError('Type a book title.');
        await call(ctx, 'books_add', { title, author: capped(form, 'author', 120), recommended_by: grant.name });
        return 'list';
      },
    },
  },
};

// ---------------------------------------------------------------- one list

const KIND_LABEL = { title: (r) => (r.kind === 'tv' ? 'Show' : 'Movie'), book: () => 'Book', place: () => 'Place', recipe: () => 'Recipe', dish: () => 'Dish' };
const ADD_KINDS = { movie: 'Movie', tv: 'Show', book: 'Book', place: 'Restaurant', spot: 'Place to go', recipe: 'Recipe' };

/** Adds a restaurant (food) or a place to go (places) to a list or trip, recommended by the guest. */
const addPlace = (ctx, grant, kind, name, to) =>
  call(ctx, kind === 'spot' ? 'places_add' : 'food_add_place', { name, list: to, recommended_by: grant.name });
const kindOf = (r) => (r.type === 'title' ? (r.kind === 'tv' ? 'tv' : 'movie') : r.type);

/** A list or trip record from the grant's target, or null (deleted, or not that kind). */
const targetOf = (types) => async (ctx, grant) => {
  const g = grant.target ? await ctx.store.get(LISTS, grant.target) : null;
  return g && types.includes(g.type) ? g : null;
};

const list = {
  target: targetOf(['list']),
  async render(ctx, grant, g, error, status) {
    const items = await ctx.store.related(LISTS, g.id, { dir: 'in', rel: 'in_list', order: 'position', fields: ['name', 'title', 'kind', 'year', 'author'], limit: SHOWN });
    const counts = {};
    for (const r of items) counts[kindOf(r)] = (counts[kindOf(r)] || 0) + 1;
    const usual = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'movie';
    const row = (r, i) => `<li><div class="what"><b>${i + 1}. ${esc(r.name || r.title)}</b>${year(r)}<div class="meta">${esc((KIND_LABEL[r.type] || (() => r.type))(r))}${r.author ? ` · ${esc(r.author)}` : ''}${r.link?.note ? ` · ${esc(r.link.note)}` : ''}</div></div></li>`;
    return guestPage(g.name, 'list', grant, `<section class="card" id="list"><div class="sec-head"><h2>${esc(g.name)} <span class="count">${items.length}</span></h2></div>
${g.description ? `<p class="sec-sub">${esc(g.description)}</p>` : ''}
${grant.can_edit ? `<form class="addbar" method="post" style="margin-bottom:.75rem">${hidden({ action: 'add' })}
<input name="name" placeholder="Add something" maxlength="200" required aria-label="Name">
<select class="small" name="kind" aria-label="What it is">${Object.entries(ADD_KINDS).map(([k, l]) => `<option value="${k}"${k === usual ? ' selected' : ''}>${l}</option>`).join('')}</select><button class="primary">Add</button></form>` : ''}
${items.length ? `<ul class="rows">${items.map(row).join('')}</ul>${more(items.length)}` : emptyState('Nothing on it yet', '')}</section>`, error, status);
  },
  actions: {
    add: {
      async run(form, ctx, grant, g) {
        const name = capped(form, 'name', 200);
        if (!name) throw new GuestError('Type what to add.');
        const kind = Object.hasOwn(ADD_KINDS, form.get('kind') || '') ? form.get('kind') : 'movie';
        const to = [g.id];
        if (kind === 'movie' || kind === 'tv') await call(ctx, 'media_add_title', { title: name, kind, list: to, recommended_by: grant.name });
        else if (kind === 'book') await call(ctx, 'books_add', { title: name, list: to, recommended_by: grant.name });
        else if (kind === 'place' || kind === 'spot') await addPlace(ctx, grant, kind, name, to);
        else await call(ctx, 'food_save_recipe', { name, list: to });
        return 'list';
      },
    },
  },
};

// ---------------------------------------------------------------- one trip or occasion

const EVENTS = { visit: (r) => `Ate at ${r.place_name || 'a restaurant'}`, cook: (r) => `Cooked ${r.recipe_name || 'at home'}`, watch: (r) => `Watched ${r.title_name || 'something'}`, workout: (r) => `${r.kind ? `${r.kind.charAt(0).toUpperCase()}${r.kind.slice(1)}` : 'A'} workout` };

const trip = {
  target: targetOf(['trip', 'occasion']),
  async render(ctx, grant, g, error, status) {
    const on = await ctx.store.related(LISTS, g.id, { dir: 'in', rel: 'part_of', fields: ['name', 'title', 'title_name', 'place_name', 'recipe_name', 'kind', 'author'], limit: SHOWN });
    const events = on.filter((r) => EVENTS[r.type]).sort((a, b) => String(a.date || a.created_at).localeCompare(String(b.date || b.created_at)));
    const things = on.filter((r) => !EVENTS[r.type]);
    const days = new Map();
    for (const r of events) {
      const d = String(r.date || r.created_at).slice(0, 10);
      days.set(d, [...(days.get(d) || []), EVENTS[r.type](r)]);
    }
    const dates = g.date ? `${fmtDay(g.date)}${g.end_date && g.end_date !== g.date ? ` to ${fmtDay(g.end_date)}` : ''}` : '';
    const thing = (r) => `<li><div class="what"><b>${esc(r.name || r.title)}</b><div class="meta">${esc((KIND_LABEL[r.type] || (() => r.type))(r))}${r.author ? ` · ${esc(r.author)}` : ''}</div></div></li>`;
    return guestPage(g.name, 'list', grant, `<section class="card"><h2>${esc(g.name)}</h2><p class="sec-sub">${[dates, g.place && esc(g.place)].filter(Boolean).join(' · ')}</p>
${days.size ? `<ul class="rows">${[...days].map(([d, lines]) => `<li><div class="what"><b>${fmtDay(d)}</b><div>${lines.map(esc).join('<br>')}</div></div></li>`).join('')}</ul>` : '<p class="muted">Nothing logged on it yet.</p>'}</section>
<section class="card" id="list"><div class="sec-head"><h2>For the ${esc(g.type)} <span class="count">${things.length}</span></h2></div>
${grant.can_edit ? `<form class="addbar" method="post" style="margin-bottom:.75rem">${hidden({ action: 'add' })}
<input name="name" placeholder="Suggest a place" maxlength="200" required aria-label="Place">
<select class="small" name="kind" aria-label="What it is"><option value="place">To eat</option><option value="spot">To go</option></select><button class="primary">Suggest</button></form>` : ''}
${things.length ? `<ul class="rows">${things.map(thing).join('')}</ul>` : emptyState('No places or plans on it yet', '')}${more(on.length)}</section>`, error, status);
  },
  actions: {
    add: {
      async run(form, ctx, grant, g) {
        const name = capped(form, 'name', 200);
        if (!name) throw new GuestError('Type the name of a place.');
        await addPlace(ctx, grant, form.get('kind') === 'spot' ? 'spot' : 'place', name, [g.id]);
        return 'list';
      },
    },
  },
};

export const GUEST_PAGES = { watchlist, reading, list, trip };
