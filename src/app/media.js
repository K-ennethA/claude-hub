// /media: add shows and movies, keep up with what you're watching, rate what you watched.
import { esc } from '../html.js';
import { call, text, int, num, ratingSelect, hidden, fmtDay, meta } from './shell.js';

const PLATFORMS = ['Netflix', 'Max', 'Disney+', 'Hulu', 'Prime Video', 'Apple TV+', 'Peacock', 'Paramount+', 'YouTube', 'Theater'];

const act = (action, fields, button, { cls = '', confirm } = {}) =>
  `<form class="inline" method="post"${confirm ? ` onsubmit="return confirm('${esc(confirm)}')"` : ''}>${hidden({ action, ...fields })}<button class="${cls}">${button}</button></form>`;

function addForm() {
  return `<section class="card" id="add">
<h2>Add a show or movie</h2>
<form method="post" class="grid">
  ${hidden({ action: 'add' })}
  <div class="wide"><label for="m-title">Title</label><input id="m-title" name="title" required maxlength="200" placeholder="e.g. Severance" autocomplete="off"></div>
  <div><label>Type</label><div class="choice"><label><input type="radio" name="kind" value="tv" required> Show</label><label><input type="radio" name="kind" value="movie"> Movie</label></div></div>
  <div><label for="m-status">List</label><select id="m-status" name="status">
    <option value="watchlist">Want to watch</option><option value="watching">Watching</option><option value="finished">Watched</option></select></div>
  <div><label for="m-rating">Rating (if watched)</label>${ratingSelect('rating', undefined, 'No rating').replace('<select', '<select id="m-rating"')}</div>
  <div><label for="m-platform">Where</label><input id="m-platform" name="platform" list="platforms" maxlength="40" placeholder="Netflix"></div>
  <div><button class="primary">Add</button></div>
</form>
<datalist id="platforms">${PLATFORMS.map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
<p class="muted">Tip: ask Claude to "fill in the year and genres for my new shows" so recommendations know what they are.</p>
</section>`;
}

function watchingRow(t) {
  const next = /^S(\d+)E(\d+)$/.exec(t.next || '');
  const tvForm = t.kind === 'tv'
    ? `<form class="inline" method="post">${hidden({ action: 'episode', id: t.id })}
        <span class="meta">S</span><input class="num" name="season" type="number" min="1" max="99" value="${next ? next[1] : 1}" aria-label="Season">
        <span class="meta">E</span><input class="num" name="episode" type="number" min="1" max="999" value="${next ? next[2] : 1}" aria-label="Episode">
        <button>Watched episode</button></form>
       ${act('finish', { id: t.id }, 'Finished show', { cls: 'ghost' })}`
    : act('finish', { id: t.id }, 'Watched it');
  return `<li><div class="what"><b>${esc(t.name)}</b><div class="meta">${meta(
    t.kind === 'tv' ? 'Show' : 'Movie', t.progress && `at ${t.progress}`, t.next && !next ? t.next : '', t.platform,
    t.last_watched && `last ${fmtDay(t.last_watched)}`
  )}</div></div><div class="acts">${tvForm}</div></li>`;
}

function watchlistRow(t) {
  const start = t.kind === 'tv'
    ? act('start', { id: t.id }, 'Start watching')
    : `<form class="inline" method="post">${hidden({ action: 'finish', id: t.id })}${ratingSelect('rating', undefined, 'Rate')}<button>Watched</button></form>`;
  return `<li><div class="what"><b>${esc(t.name)}</b><div class="meta">${meta(
    t.kind === 'tv' ? 'Show' : 'Movie', t.year, (t.genres || []).slice(0, 3).join(', '), t.platform, t.runtime_min && `${t.runtime_min} min`
  )}</div></div><div class="acts">${start}${act('remove', { id: t.id }, 'Remove', { cls: 'ghost', confirm: `Remove ${t.name} from your library?` })}</div></li>`;
}

function watchRow(w, titles) {
  const t = titles.get(w.title_id);
  const ep = w.kind === 'tv' && w.season ? `S${w.season}${w.episode ? `E${w.episode}` : ''}${w.finished_season ? ' (season done)' : ''}` : '';
  return `<li><div class="what"><b>${esc(w.title)}</b><div class="meta">${meta(fmtDay(w.date), ep, w.finished && w.kind === 'tv' ? 'finished' : '', w.with_whom && `with ${w.with_whom}`)}</div></div>
<div class="acts"><form class="inline" method="post">${hidden({ action: 'rate', id: w.title_id })}${ratingSelect('rating', t?.rating ?? w.rating, 'Rate')}<button>Save</button></form></div></li>`;
}

export default {
  title: 'Shows & movies',
  async render(ctx) {
    const [lists, recent] = await Promise.all([call(ctx, 'media_watchlist', { limit: 100 }), call(ctx, 'media_history', { limit: 15 })]);
    const titles = new Map([...(lists.watching || []), ...(lists.paused || []), ...(lists.watchlist || [])].map((t) => [t.id, t]));
    const watching = [...(lists.watching || []), ...(lists.paused || [])];
    const section = (id, title, count, rows, empty) => `<section class="card" id="${id}">
<h2>${title} <span class="count">${count}</span></h2>
${rows.length ? `<ul class="rows">${rows.join('')}</ul>` : `<p class="empty">${empty}</p>`}</section>`;
    return `<h1>Shows &amp; movies</h1>
<nav class="jump"><a href="#add">Add</a><a href="#watching">Watching</a><a href="#watchlist">Want to watch</a><a href="#recent">Recently watched</a></nav>
${addForm()}
${section('watching', 'Watching', watching.length, watching.map(watchingRow), 'Nothing in progress. Start something from your list below.')}
${section('watchlist', 'Want to watch', lists.counts?.watchlist ?? 0, (lists.watchlist || []).map(watchlistRow), 'Your list is empty. Add something above, or ask Claude for ideas.')}
${section('recent', 'Recently watched', recent.summary?.watches ?? 0, (recent.watches || []).map((w) => watchRow(w, titles)), 'Nothing watched in the last 30 days.')}`;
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
  },
};
