// /media: add shows and movies, keep up with what you're watching, rate what you watched.
import { esc } from '../html.js';
import { call, text, int, num, ratingSelect, hidden, fmtDay, meta, act, sectionHead, emptyState } from './shell.js';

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
</details></section>`;
}

function watchingRow(t) {
  const next = /^S(\d+)E(\d+)$/.exec(t.next || '') || (!t.progress ? [null, '1', '1'] : null);
  const label = next ? `S${next[1]}E${next[2]}` : '';
  const info = `<div class="what">${kindTag(t)}<b>${esc(t.name)}</b><div class="meta">${meta(
    t.progress && `at ${t.progress}`, t.next && !/^S\d+E\d+$/.test(t.next) ? t.next : '', t.platform,
    t.last_watched && `last ${fmtDay(t.last_watched)}`
  )}</div>${label ? `<div style="margin-top:.2rem">Next: <b>${esc(label)}</b></div>` : ''}</div>`;
  if (t.kind !== 'tv') return `<li>${info}<div class="acts">${act('finish', { id: t.id }, 'Watched it', { cls: 'primary' })}</div></li>`;
  // One tap marks the next episode; any other episode is one step further.
  return `<li>${info}<div class="acts">
${label ? `<form class="inline" method="post">${hidden({ action: 'episode', id: t.id, season: next[1], episode: next[2] })}<button class="primary">Watched ${esc(label)}</button></form>` : ''}
${act('finish', { id: t.id }, 'Finished show', { cls: 'ghost', label: `Finished ${t.name}` })}</div>
<details class="more" style="width:100%"${label ? '' : ' open'}><summary>${label ? 'A different episode' : 'Log an episode'}</summary>
<form class="inline" method="post">${hidden({ action: 'episode', id: t.id })}
  <label class="sr" for="s-${esc(t.id)}">Season</label><span class="meta" aria-hidden="true">S</span><input class="num" id="s-${esc(t.id)}" name="season" type="number" min="1" max="99" value="${next ? next[1] : 1}" inputmode="numeric">
  <label class="sr" for="e-${esc(t.id)}">Episode</label><span class="meta" aria-hidden="true">E</span><input class="num" id="e-${esc(t.id)}" name="episode" type="number" min="1" max="999" value="${next ? next[2] : 1}" inputmode="numeric">
  <button>Watched</button></form></details></li>`;
}

function watchlistRow(t) {
  const start = t.kind === 'tv'
    ? act('start', { id: t.id }, 'Start watching', { label: `Start watching ${t.name}` })
    : `<form class="inline" method="post">${hidden({ action: 'finish', id: t.id })}${ratingSelect('rating', undefined, 'Rate', `Rate ${t.name}`)}<button aria-label="Watched ${esc(t.name)}">Watched</button></form>`;
  return `<li><div class="what">${kindTag(t)}<b>${esc(t.name)}</b><div class="meta">${meta(
    t.year, (t.genres || []).slice(0, 3).join(', '), t.platform, t.runtime_min && `${t.runtime_min} min`
  )}</div></div><div class="acts">${start}${act('remove', { id: t.id }, 'Remove', { cls: 'ghost', label: `Remove ${t.name}`, confirm: `Remove ${t.name} from your library?` })}</div></li>`;
}

function watchRow(w, titles) {
  const t = titles.get(w.title_id);
  const ep = w.kind === 'tv' && w.season ? `S${w.season}${w.episode ? `E${w.episode}` : ''}${w.finished_season ? ' (season done)' : ''}` : '';
  return `<li><div class="what"><div class="meta">${fmtDay(w.date)}</div><b>${esc(w.title)}</b><div class="meta">${meta(ep, w.finished && w.kind === 'tv' ? 'finished' : '', w.with_whom && `with ${w.with_whom}`)}</div></div>
<div class="acts"><form class="inline" method="post">${hidden({ action: 'rate', id: w.title_id })}${ratingSelect('rating', t?.rating ?? w.rating, 'Rate', `Rate ${w.title}`)}<button>Save</button></form></div></li>`;
}

export default {
  title: 'Shows & movies',
  async render(ctx) {
    const [lists, recent] = await Promise.all([call(ctx, 'media_watchlist', { limit: 100 }), call(ctx, 'media_history', { limit: 15 })]);
    const titles = new Map([...(lists.watching || []), ...(lists.paused || []), ...(lists.watchlist || [])].map((t) => [t.id, t]));
    const watching = [...(lists.watching || []), ...(lists.paused || [])];
    const listCount = lists.counts?.watchlist ?? 0;
    const section = (id, title, count, sub, rows, empty) => `<section class="card" id="${id}">
${sectionHead(title, { count })}${sub ? `<p class="sec-sub">${sub}</p>` : ''}
${rows.length ? `<ul class="rows">${rows.join('')}</ul>` : empty}</section>`;
    return `<h1>Shows &amp; movies</h1>
<p class="lede">${watching.length} in progress · ${listCount} on your list</p>
<nav class="jump" aria-label="Sections"><a href="#watching">Watching</a><a href="#watchlist">Want to watch</a><a href="#recent">Recently watched</a><a href="#add">Add</a></nav>
${addForm(!watching.length && !listCount)}
${section('watching', 'Watching', watching.length, '', watching.map(watchingRow), emptyState('Nothing in progress', '<p>Start something from your list below.</p>'))}
${section('watchlist', 'Want to watch', listCount, '', (lists.watchlist || []).map(watchlistRow), emptyState('Your list is empty', '<p>Add something above, or ask Claude <q>what should I watch tonight?</q></p>'))}
${section('recent', 'Recently watched', recent.summary?.watches ?? 0, 'The last 30 days.', (recent.watches || []).map((w) => watchRow(w, titles)), emptyState('Nothing watched in the last 30 days', ''))}`;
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
