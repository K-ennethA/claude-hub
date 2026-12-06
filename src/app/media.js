// /media: add shows and movies, keep up with what you're watching, rate what you watched.
// /media/intake: tick popular movies and shows you've seen or want to watch, to seed the library in one go.
import { esc } from '../html.js';
import { call, text, int, num, ratingSelect, hidden, fmtDay, meta, act, sectionHead, emptyState } from './shell.js';
import { fieldKey, chips, rating, pickRow, haveNote, intakePage, summary } from './intake.js';
import { POPULAR_MEDIA } from '../domains/media/popular.js';
import { addTitles, loadLibrary, titleIndex, matchTitle, SEEN_BEFORE_HUB } from '../domains/media/index.js';
import { normalizeName } from '../domains/media/util.js';

const PLATFORMS = ['Netflix', 'Max', 'Disney+', 'Hulu', 'Prime Video', 'Apple TV+', 'Peacock', 'Paramount+', 'YouTube', 'Theater'];
const kindTag = (t) => `<span class="tag">${t.kind === 'tv' ? 'Show' : 'Movie'}</span>`;

function addForm(open) {
  return `<section class="card" id="add"><details class="more"${open ? ' open' : ''}><summary>Add a show or movie</summary>
<form method="post" class="grid">
  ${hidden({ action: 'add' })}
  <div class="wide"><label for="m-title">Title</label><input id="m-title" name="title" required maxlength="200" placeholder="e.g. Severance" autocomplete="off"></div>
  <div><label>Type</label><div class="choice"><label><input type="radio" name="kind" value="tv" required> Show</label><label><input type="radio" name="kind" value="movie"> Movie</label></div></div>
  <div><label for="m-status">List</label><select id="m-status" name="status">
    <option value="watchlist">Want to watch</option><option value="watching">Watching</option><option value="finished">Watched</option></select></div>
  <div><label for="m-rating">Rating (if watched)</label>${ratingSelect('rating', undefined, 'No rating').replace('<select class="small"', '<select id="m-rating"')}</div>
  <div><label for="m-platform">Where</label><input id="m-platform" name="platform" list="platforms" maxlength="40" placeholder="Netflix"></div>
  <div class="wide"><button class="primary">Add</button></div>
</form>
<datalist id="platforms">${PLATFORMS.map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
<p class="muted">Tip: ask Claude to <q>fill in the year and genres for my new shows</q> so recommendations know what they are.</p>
</details>
<p><a class="btn" href="/media/intake">Quick add from popular movies &amp; shows</a> <a class="btn" href="/media/import">Import from Letterboxd</a></p></section>`;
}

// ---------------------------------------------------------------- /media/intake

const titleKey = (p) => fieldKey(`${p.kind} ${normalizeName(p.name)}`);
const LIBRARY_FIELDS = ['name', 'kind', 'year', 'status', 'rating', 'finished_date', 'date_estimated', 'tags', 'progress'];

function haveText(t) {
  if (t.status === 'watchlist') return 'On your watchlist';
  if (t.status === 'watching') return t.kind === 'tv' && t.progress?.season ? `Watching (season ${t.progress.season})` : 'Watching';
  if (t.status === 'paused') return 'Paused';
  if (t.status === 'dropped') return 'Dropped';
  if (t.finished_date) return `${t.kind === 'tv' ? 'Finished' : 'Seen'} ${t.date_estimated ? 'around ' : ''}${fmtDay(t.finished_date)}`;
  return (t.tags || []).includes(SEEN_BEFORE_HUB) ? 'Seen before the hub' : 'Seen';
}

function intakeRow(p, have) {
  const k = titleKey(p);
  const seen = p.kind === 'tv'
    ? [['watching', 'Watching'], ['recent', 'Finished recently'], ['earlier', 'Finished a while ago']]
    : [['recent', 'Seen recently'], ['earlier', 'Seen a while ago']];
  let controls = '';
  if (!have) controls = chips(`s.${k}`, [['', 'Skip'], ...seen, ['want', 'Want to watch']], '', p.name) + rating(k, undefined, p.name);
  // On the watchlist already: it can be marked seen, but not taken off the list here.
  else if (have.status === 'watchlist') controls = chips(`s.${k}`, [['want', 'On my list'], ...seen], 'want', p.name) + rating(k, undefined, p.name);
  else controls = rating(k, have.rating, p.name);
  const sub = meta(p.kind === 'tv' ? 'Show' : 'Movie', p.year, p.kind === 'tv' ? p.seasons && `${p.seasons} season${p.seasons === 1 ? '' : 's'}` : p.runtime_min && `${p.runtime_min} min`);
  return pickRow({ name: p.name, sub, have: have && haveNote(haveText(have)), controls });
}

export const intake = {
  title: 'Quick add shows & movies',
  nav: '/media',
  async render(ctx) {
    const index = titleIndex(await loadLibrary(ctx, LIBRARY_FIELDS));
    const groups = POPULAR_MEDIA.map((g) => {
      const have = g.titles.map((p) => matchTitle(index, p.name, p));
      return { id: g.id, name: g.name, rows: g.titles.map((p, i) => intakeRow(p, have[i])), have: have.filter(Boolean).length };
    });
    return intakePage({
      heading: 'Quick add shows & movies',
      lede: 'Open a genre and tap what you\'ve seen or want to watch, then save once. <b>Recently</b> counts as finished today (marked as an estimate); <b>a while ago</b> keeps the date empty. Neither logs a viewing in your history. A rating on its own counts as seen.',
      back: { href: '/media', label: 'Back to Shows & movies' },
      groups,
      saveLabel: 'Save shows & movies',
    });
  },
  actions: {
    async save(form, ctx) {
      const items = [];
      for (const g of POPULAR_MEDIA) {
        for (const p of g.titles) {
          const k = titleKey(p);
          const s = text(form, `s.${k}`);
          const base = { ...p, rating: num(form, `r.${k}`) };
          if (s === 'recent' || s === 'earlier') items.push({ ...base, status: 'finished', when: s });
          else if (s === 'watching' && p.kind === 'tv') items.push({ ...base, status: 'watching' });
          else if (s === 'want') items.push({ ...base, status: 'watchlist' });
          else if (base.rating !== undefined) items.push(base);
        }
      }
      const r = await addTitles(ctx, items);
      return { flash: summary([[r.seen, 'seen'], [r.watching, 'watching'], [r.watchlist, 'to watch']], r.rated, 'Nothing new to save: pick Seen or Want to watch on a title first.') };
    },
  },
};

function watchingRow(t, edit = '') {
  const next = /^S(\d+)E(\d+)$/.exec(t.next || '') || (!t.progress ? [null, '1', '1'] : null);
  const label = next ? `S${next[1]}E${next[2]}` : '';
  const info = `<div class="what">${kindTag(t)}<b>${esc(t.name)}</b><div class="meta">${meta(
    t.progress && `at ${t.progress}`, t.next && !/^S\d+E\d+$/.test(t.next) ? t.next : '', t.platform,
    t.last_watched && `last ${fmtDay(t.last_watched)}`
  )}</div>${label ? `<div style="margin-top:.2rem">Next: <b>${esc(label)}</b></div>` : ''}</div>`;
  if (t.kind !== 'tv') return `<li>${info}<div class="acts">${act('finish', { id: t.id }, 'Watched it', { cls: 'primary' })}</div>${edit}</li>`;
  // One tap marks the next episode; any other episode is one step further.
  return `<li>${info}<div class="acts">
${label ? `<form class="inline" method="post">${hidden({ action: 'episode', id: t.id, season: next[1], episode: next[2] })}<button class="primary">Watched ${esc(label)}</button></form>` : ''}
${act('finish', { id: t.id }, 'Finished show', { cls: 'ghost', label: `Finished ${t.name}` })}</div>
<details class="more" style="width:100%"${label ? '' : ' open'}><summary>${label ? 'A different episode' : 'Log an episode'}</summary>
<form class="inline" method="post">${hidden({ action: 'episode', id: t.id })}
  <label class="sr" for="s-${esc(t.id)}">Season</label><span class="meta" aria-hidden="true">S</span><input class="num" id="s-${esc(t.id)}" name="season" type="number" min="1" max="99" value="${next ? next[1] : 1}" inputmode="numeric">
  <label class="sr" for="e-${esc(t.id)}">Episode</label><span class="meta" aria-hidden="true">E</span><input class="num" id="e-${esc(t.id)}" name="episode" type="number" min="1" max="999" value="${next ? next[2] : 1}" inputmode="numeric">
  <button>Watched</button></form></details>${edit}</li>`;
}

function watchlistRow(t, edit = '') {
  const start = t.kind === 'tv'
    ? act('start', { id: t.id }, 'Start watching', { label: `Start watching ${t.name}` })
    : `<form class="inline" method="post">${hidden({ action: 'finish', id: t.id })}${ratingSelect('rating', undefined, 'Rate', `Rate ${t.name}`)}<button aria-label="Watched ${esc(t.name)}">Watched</button></form>`;
  return `<li><div class="what">${kindTag(t)}<b>${esc(t.name)}</b><div class="meta">${meta(
    t.year, (t.genres || []).slice(0, 3).join(', '), t.platform, t.runtime_min && `${t.runtime_min} min`
  )}</div></div><div class="acts">${start}${act('remove', { id: t.id }, 'Remove', { cls: 'ghost', label: `Remove ${t.name}`, confirm: `Remove ${t.name} from your library?` })}</div>${edit}</li>`;
}

function watchRow(w, titles, edit = '') {
  const t = titles.get(w.title_id);
  const ep = w.ep || ''; // "S2E5", "S2E3-5", "S2 done"
  return `<li><div class="what"><div class="meta">${fmtDay(w.date)}</div><b>${esc(w.title)}</b><div class="meta">${meta(ep, w.finished && w.kind === 'tv' ? 'finished' : '', w.with_whom && `with ${w.with_whom}`)}</div></div>
<div class="acts"><form class="inline" method="post">${hidden({ action: 'rate', id: w.title_id })}${ratingSelect('rating', t?.rating ?? w.rating, 'Rate', `Rate ${w.title}`)}<button>Save</button></form></div>${edit}</li>`;
}

// The fields the edit form shows (and the watch count for the delete warning), read once for every title on the page.
const EDIT_FIELDS = ['name', 'kind', 'year', 'status', 'rating', 'genres', 'platform', 'notes', 'watch_count'];
const STATUS_LABELS = [['watchlist', 'Want to watch'], ['watching', 'Watching'], ['paused', 'Paused'], ['finished', 'Watched'], ['dropped', 'Stopped (gave up)']];
const SECTION_OF = { watchlist: 'watchlist', watching: 'watching', paused: 'watching', finished: 'recent', dropped: 'recent' };
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Edit and delete for one title, folded away under its row. `t` is the stored title. */
function titleEdit(t) {
  const id = (f) => `me-${f}-${esc(t.id)}`;
  const watches = t.watch_count ? ` and its ${plural(t.watch_count, 'watch log')}` : '';
  const kind = (v, l) => `<label><input type="radio" name="kind" value="${v}"${t.kind === v ? ' checked' : ''} required> ${l}</label>`;
  return `<details class="more" style="width:100%"><summary>Edit or delete<span class="sr"> ${esc(t.name)}</span></summary>
<form method="post" class="grid">${hidden({ action: 'edit', id: t.id })}
  <div class="wide"><label for="${id('name')}">Name</label><input id="${id('name')}" name="name" value="${esc(t.name)}" required maxlength="200"></div>
  <div><label>Type</label><div class="choice">${kind('tv', 'Show')}${kind('movie', 'Movie')}</div></div>
  <div><label for="${id('year')}">Year</label><input id="${id('year')}" name="year" type="number" min="1870" max="2100" inputmode="numeric" value="${esc(t.year ?? '')}"></div>
  <div><label for="${id('status')}">List</label><select id="${id('status')}" name="status">${STATUS_LABELS.map(([v, l]) => `<option value="${v}"${t.status === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
  <div><label for="${id('rating')}">Rating</label>${ratingSelect('rating', t.rating, 'No rating', 'Rating').replace('<select ', `<select id="${id('rating')}" `)}</div>
  <div><label for="${id('platform')}">Where</label><input id="${id('platform')}" name="platform" list="platforms" maxlength="40" value="${esc(t.platform ?? '')}"></div>
  <div class="wide"><label for="${id('genres')}">Genres, separated by commas</label><input id="${id('genres')}" name="genres" value="${esc((t.genres || []).join(', '))}" maxlength="200"></div>
  <div class="wide"><label for="${id('notes')}">Notes</label><textarea id="${id('notes')}" name="notes">${esc(t.notes ?? '')}</textarea></div>
  <div class="wide"><button class="primary">Save changes</button></div>
</form>
${act('delete', { id: t.id, from: t.status }, 'Delete', { cls: 'ghost', label: `Delete ${t.name}`, confirm: `Delete ${t.name}${watches}? You can get ${watches ? 'them' : 'it'} back by asking Claude to "undo that".` })}
</details>`;
}

/** Comma-separated text as a list ("" -> [], so a cleared field clears). */
const listOf = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
/** Form text with Windows line ends made plain, "" when empty. */
const plain = (form, name) => (text(form, name) ?? '').replace(/\r\n?/g, '\n');
const sameList = (a = [], b = []) => a.join('\n') === b.join('\n');

export default {
  title: 'Shows & movies',
  async render(ctx) {
    const [lists, recent] = await Promise.all([call(ctx, 'media_watchlist', { limit: 100 }), call(ctx, 'media_history', { limit: 15 })]);
    const titles = new Map([...(lists.watching || []), ...(lists.paused || []), ...(lists.watchlist || [])].map((t) => [t.id, t]));
    const watching = [...(lists.watching || []), ...(lists.paused || [])];
    const listCount = lists.counts?.watchlist ?? 0;
    // One edit form per title: on its Watching or Want to watch row, else on its latest recent watch.
    // The forms need notes, genres and the watch count, which the list rows leave out: one read for all of them.
    const ids = [...new Set([...titles.keys(), ...(recent.watches || []).map((w) => w.title_id)])];
    const stored = new Map((await ctx.store.getMany('media', ids, { fields: EDIT_FIELDS })).map((t) => [t.id, t]));
    const editing = new Set();
    const edit = (id) => {
      if (editing.has(id) || !stored.has(id)) return '';
      editing.add(id);
      return titleEdit(stored.get(id));
    };
    const section =(id, title, count, sub, rows, empty) => `<section class="card" id="${id}">
${sectionHead(title, { count })}${sub ? `<p class="sec-sub">${sub}</p>` : ''}
${rows.length ? `<ul class="rows">${rows.join('')}</ul>` : empty}</section>`;
    return `<h1>Shows &amp; movies</h1>
<p class="lede">${watching.length} in progress · ${listCount} on your list</p>
<nav class="jump" aria-label="Sections"><a href="#watching">Watching</a><a href="#watchlist">Want to watch</a><a href="#recent">Recently watched</a><a href="#add">Add</a></nav>
${addForm(!watching.length && !listCount)}
${section('watching', 'Watching', watching.length, '', watching.map((t) => watchingRow(t, edit(t.id))), emptyState('Nothing in progress', '<p>Start something from your list below.</p>'))}
${section('watchlist', 'Want to watch', listCount, '', (lists.watchlist || []).map((t) => watchlistRow(t, edit(t.id))), emptyState('Your list is empty', '<p>Add something above, or ask Claude <q>what should I watch tonight?</q></p>'))}
${section('recent', 'Recently watched', recent.summary?.watches ?? 0, 'The last 30 days.', (recent.watches || []).map((w) => watchRow(w, titles, edit(w.title_id))), emptyState('Nothing watched in the last 30 days', ''))}`;
  },
  actions: {
    async add(form, ctx) {
      const status = text(form, 'status') || 'watchlist';
      const args = { title: text(form, 'title'), kind: text(form, 'kind'), platform: text(form, 'platform'), rating: num(form, 'rating') };
      if (status === 'finished') {
        // Log a viewing too, so it shows in history and stats.
        await call(ctx, 'media_log_watch', { ...args, finished: true });
        return 'recent';
      }
      await call(ctx, 'media_add_title', { ...args, status, rating: undefined });
      return status === 'watching' ? 'watching' : 'watchlist';
    },
    async episode(form, ctx) {
      await call(ctx, 'media_log_watch', { title: text(form, 'id'), season: int(form, 'season'), episode: int(form, 'episode') });
      return 'watching';
    },
    async finish(form, ctx) {
      await call(ctx, 'media_log_watch', { title: text(form, 'id'), finished: true, rating: num(form, 'rating') });
      return 'recent';
    },
    async start(form, ctx) {
      await call(ctx, 'media_update_title', { title: text(form, 'id'), status: 'watching' });
      return 'watching';
    },
    async remove(form, ctx) {
      await call(ctx, 'media_remove', { title: text(form, 'id') });
      return 'watchlist';
    },
    async rate(form, ctx) {
      const rating = num(form, 'rating');
      if (rating === undefined) return 'recent';
      await call(ctx, 'media_rate', { title: text(form, 'id'), rating });
      return 'recent';
    },
    // The edit form sends every field; only the ones that differ from what is saved go to media_update_title.
    async edit(form, ctx) {
      const id = text(form, 'id');
      const t = id && (await ctx.store.get('media', id));
      if (!t || t.type !== 'title') return { flash: 'That show or movie is no longer in your library.' };
      const args = {};
      const name = text(form, 'name');
      if (name && name !== t.name) args.name = name;
      const kind = text(form, 'kind');
      if (kind && kind !== t.kind) args.kind = kind;
      const year = int(form, 'year'); // media_update_title cannot clear a year, so an emptied field keeps it
      if (year !== undefined && year !== t.year) args.year = year;
      const status = text(form, 'status');
      if (status && status !== t.status) args.status = status;
      const rating = num(form, 'rating') ?? null;
      if (rating !== (t.rating ?? null)) args.rating = rating;
      const genres = listOf(text(form, 'genres'));
      if (!sameList(genres, t.genres)) args.genres = genres;
      const platform = text(form, 'platform') ?? null;
      if (platform !== (t.platform ?? null)) args.platform = platform;
      const notes = plain(form, 'notes');
      if (notes !== (t.notes ?? '')) args.notes = notes;
      if (Object.keys(args).length) await call(ctx, 'media_update_title', { title: t.id, ...args }, { keepEmpty: true });
      return SECTION_OF[args.status || t.status] || 'recent';
    },
    async delete(form, ctx) {
      await call(ctx, 'media_remove', { title: text(form, 'id') });
      return SECTION_OF[text(form, 'from')] || 'recent';
    },
  },
};
