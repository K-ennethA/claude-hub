// Media domain: TV shows and movies. Watchlist, watch log with episode progress and ratings,
// search, history, stats, and a taste profile for recommendations.
//
// Records (domain 'media'):
//   title  { name, kind: movie|tv, year?, genres[], tags[], creators[], cast[], platform?, status,
//            rating? (0-10), progress? {season, episode?, season_done?}, seasons?, runtime_min?,
//            priority? high|normal|low, added_from?, notes?, added_date, started_date?, finished_date? }
//   watch  { date, title_id, title_name, kind, season?, episode?, episodes?, finished_season?,
//            finished?, rating?, rewatch?, with_whom?, notes? }
// A title's last-watched date and watch count are computed from its watch records.
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { search } from '../../core/search.js';
import { newId } from '../../core/store.js';
import {
  resolveTitle, nameScore, canonGenre, toList, genreMatches, platformKey, parseDay, addDays, daysBetween,
  checkRating, checkYear, prune, progressKey, progressLabel, nextUp, normalizeName,
} from './util.js';

const D = 'media';
const STATUSES = ['watchlist', 'watching', 'finished', 'dropped', 'paused'];
const PRIORITIES = ['high', 'normal', 'low'];

// ---------------------------------------------------------------- loading and views

async function loadTitles(ctx) {
  return ctx.store.list(D, { type: 'title' });
}

async function loadAll(ctx) {
  const [titles, watches] = await Promise.all([loadTitles(ctx), ctx.store.list(D, { type: 'watch' })]);
  const info = new Map(); // title_id -> { last, count, dates[] }
  for (const w of watches) {
    let i = info.get(w.title_id);
    if (!i) info.set(w.title_id, (i = { last: undefined, count: 0, dates: [] }));
    i.count++;
    i.dates.push(w.date);
    if (!i.last || w.date > i.last) i.last = w.date;
  }
  return { titles, watches, info };
}

function view(t, info) {
  const i = info instanceof Map ? info.get(t.id) : info;
  return prune({
    id: t.id,
    name: t.name,
    kind: t.kind,
    year: t.year,
    status: t.status,
    rating: t.rating,
    genres: t.genres,
    platform: t.platform,
    progress: t.kind === 'tv' ? progressLabel(t.progress) : undefined,
    next: nextUp(t),
    seasons: t.seasons,
    runtime_min: t.runtime_min,
    priority: t.priority && t.priority !== 'normal' ? t.priority : undefined,
    added_from: t.added_from,
    tags: t.tags,
    notes: t.notes,
    last_watched: i?.last,
    watch_count: i?.count || undefined,
  });
}

const shortRef = (t) => prune({ id: t.id, name: t.name, kind: t.kind, year: t.year, rating: t.rating, genres: t.genres });

function watchView(w) {
  return prune({
    id: w.id,
    date: w.date,
    title: w.title_name,
    title_id: w.title_id,
    kind: w.kind,
    season: w.season,
    episode: w.episode,
    episodes: w.episodes,
    finished_season: w.finished_season || undefined,
    finished: w.finished || undefined,
    rating: w.rating,
    rewatch: w.rewatch || undefined,
    with_whom: w.with_whom,
    notes: w.notes,
  });
}

// ---------------------------------------------------------------- shared input schema

const str = (description) => ({ type: 'string', description });
const list = (description) => ({ type: ['array', 'string'], items: { type: 'string' }, description });

const META_INPUT = {
  kind: { type: 'string', enum: ['movie', 'tv'], description: 'movie or tv (series, miniseries, docuseries). Required for a new title.' },
  year: { type: 'integer', description: 'Release year (first-season year for tv). Fill in from your own knowledge if the owner does not say it.' },
  genres: list('Genres, lowercase, e.g. ["thriller","sci-fi"]. Fill in from your own knowledge if the owner does not say them.'),
  tags: list('Free tags, e.g. ["cozy","mind-bending","date night"].'),
  creators: list('Directors/showrunners (optional, from your knowledge).'),
  cast: list('Main cast (optional).'),
  platform: str('Where they watch it, e.g. "Netflix", "Apple TV+", "theater".'),
  runtime_min: { type: 'integer', description: 'Movie runtime, or typical episode length for tv, in minutes (from your knowledge). Used for "short" filters and hours stats.' },
  seasons: { type: 'integer', description: 'tv: number of seasons released so far, if known.' },
  added_from: str('Where the idea came from, e.g. "recommended by Sam", "trailer".'),
  priority: { type: 'string', enum: PRIORITIES, description: 'Watchlist priority ("really want to see it" -> high).' },
  notes: str('Free notes.'),
};

function metaChanges(args) {
  const c = {};
  if (args.kind) c.kind = args.kind;
  if (args.year !== undefined) c.year = checkYear(args.year);
  if (args.genres !== undefined) c.genres = toList(args.genres, canonGenre);
  if (args.tags !== undefined) c.tags = toList(args.tags, (x) => String(x).trim().toLowerCase());
  if (args.creators !== undefined) c.creators = toList(args.creators);
  if (args.cast !== undefined) c.cast = toList(args.cast);
  if (args.platform !== undefined) c.platform = args.platform?.trim() || null;
  if (args.runtime_min !== undefined) c.runtime_min = args.runtime_min;
  if (args.seasons !== undefined) c.seasons = args.seasons;
  if (args.added_from !== undefined) c.added_from = args.added_from;
  if (args.priority !== undefined) c.priority = args.priority;
  if (args.notes !== undefined) c.notes = args.notes;
  return c;
}

/** Changes that fill gaps in an existing title without clobbering what's there (lists are merged). */
function fillChanges(existing, incoming) {
  const c = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      const merged = [...(existing[k] || [])];
      for (const x of v) if (!merged.includes(x)) merged.push(x);
      if (merged.length !== (existing[k] || []).length) c[k] = merged;
    } else if (k === 'notes' && existing.notes && existing.notes !== v) {
      if (!existing.notes.includes(v)) c.notes = `${existing.notes}\n${v}`;
    } else if (k === 'platform' || k === 'priority' || k === 'seasons' || k === 'runtime_min') {
      if (existing[k] !== v) c[k] = v; // newer info wins
    } else if (existing[k] === undefined) {
      c[k] = v;
    }
  }
  return c;
}

function requireKind(name, kind) {
  if (!kind) throw new ToolError(`"${name}" is not in the library yet: pass kind ("movie" or "tv") to add it, plus year and genres from your own knowledge.`);
  return kind;
}

function newTitleRecord(name, kind, meta, extra) {
  return {
    id: newId('t_'),
    type: 'title',
    name: String(name).trim().replace(/\s*\(\d{4}\)$/, ''),
    kind,
    genres: [],
    tags: [],
    ...meta,
    ...extra,
  };
}

// ---------------------------------------------------------------- media_add_title

const addTitle = defineTool({
  name: 'media_add_title',
  description:
    'Add a movie or TV show to the owner\'s library: their watchlist ("add The Bear to my watchlist", "Sam recommended Shogun"), ' +
    'or something they already watched/are watching (pass status). Deduplicates: if the title already exists (matched by name, ' +
    'ignoring case/punctuation/"the", plus year/kind when given) it is updated instead, genres/tags are merged, and an existing ' +
    'watching/finished title is NOT moved back to the watchlist (the result says so, e.g. "already finished, rated 9"). ' +
    'Always pass kind, year and genres, filling them in from your own knowledge. To log an actual viewing use media_log_watch. ' +
    'Returns { action: created|updated|unchanged, title, note? }. Throws with candidate ids if the name is ambiguous.',
  input: {
    title: str('Title name (or an existing title id).'),
    ...META_INPUT,
    status: { type: 'string', enum: STATUSES, description: 'Default "watchlist" for new titles.' },
    rating: { type: 'number', description: '0-10, only if they already watched it.' },
    new_title: { type: 'boolean', description: 'Force a separate new title even if a similar name exists (e.g. a remake). Use after an ambiguity error.' },
  },
  required: ['title'],
  handler: async (args, ctx) => {
    const titles = await loadTitles(ctx);
    const existing = resolveTitle(titles, args.title, { mode: 'upsert', kind: args.kind, year: args.year, newTitle: args.new_title });
    const meta = metaChanges(args);
    const rating = checkRating(args.rating);
    const today = localDate(ctx);

    if (!existing) {
      const kind = requireKind(args.title, args.kind);
      const status = args.status || 'watchlist';
      const rec = newTitleRecord(args.title, kind, meta, prune({
        status,
        rating,
        added_date: today,
        started_date: status === 'watching' ? today : undefined,
      }));
      const saved = await ctx.store.put(D, rec);
      return { action: 'created', title: view(saved) };
    }

    const changes = fillChanges(existing, meta);
    let note;
    if (args.status && args.status !== existing.status) {
      if (args.status === 'watchlist' && ['watching', 'finished'].includes(existing.status)) {
        note = `Already ${existing.status}${existing.rating !== undefined ? `, rated ${existing.rating}` : ''}; status kept. Use media_update_title to change it (e.g. for a rewatch).`;
      } else {
        changes.status = args.status;
        if (args.status === 'finished' && !existing.finished_date) changes.finished_date = today;
        if (args.status === 'watching' && !existing.started_date) changes.started_date = today;
      }
    } else if (args.status === existing.status) {
      note = existing.status === 'watchlist' ? 'Already on the watchlist.' : `Already in the library as ${existing.status}.`;
    }
    if (rating !== undefined && rating !== existing.rating) changes.rating = rating;
    if (!Object.keys(changes).length) return prune({ action: 'unchanged', title: view(existing), note });
    const saved = await ctx.store.patch(D, existing.id, changes);
    return prune({ action: 'updated', title: view(saved), changed: Object.keys(changes), note });
  },
});

// ---------------------------------------------------------------- media_log_watch

const logWatch = defineTool({
  name: 'media_log_watch',
  description:
    'Log that the owner watched something: a movie, an episode, several episodes, or a whole season ' +
    '("I just finished Severance season 2, 9 out of 10" -> title "Severance", season 2, finished_season true, rating 9). ' +
    '`title` is a name or id; fuzzy/partial names work, and a new title is created if it is not in the library (pass kind, year, ' +
    'genres and runtime_min from your own knowledge). Updates the title: a movie becomes finished; a show becomes watching with ' +
    'progress moved forward (never backward); finished: true marks the whole series finished; rating (0-10) becomes the ' +
    "title's rating. Rewatches are detected automatically for already-finished titles. date defaults to today in the owner's " +
    'time zone ("last night" -> "yesterday"). Returns { logged, title (status, progress, next episode), status_change?, created_title? }.',
  input: {
    title: str('Title name or id.'),
    kind: META_INPUT.kind,
    year: META_INPUT.year,
    season: { type: 'integer', description: 'tv: season number.' },
    episode: { type: 'integer', description: 'tv: episode number (the last one watched in this sitting).' },
    episodes: { type: 'integer', description: 'tv: how many episodes this log covers ("binged 4 episodes" -> 4; a whole 8-episode season -> 8). Default 1 when episode is given. Used for hours stats.' },
    finished_season: { type: 'boolean', description: 'tv: they finished `season`.' },
    finished: { type: 'boolean', description: 'Movie: default true (false = only watched part of it). tv: true only when they finished the whole series.' },
    rating: { type: 'number', description: '0-10 (convert "4 stars" to 8). Sets the title rating too.' },
    date: str('YYYY-MM-DD, "today", "yesterday". Default today (owner time zone).'),
    rewatch: { type: 'boolean', description: 'Override automatic rewatch detection.' },
    with_whom: str('Who they watched with, e.g. "Alex".'),
    notes: str('Thoughts on this viewing.'),
    platform: META_INPUT.platform,
    genres: META_INPUT.genres,
    runtime_min: META_INPUT.runtime_min,
    seasons: META_INPUT.seasons,
    new_title: addTitle.inputSchema.properties.new_title,
  },
  required: ['title'],
  handler: async (args, ctx) => {
    const titles = await loadTitles(ctx);
    const date = parseDay(args.date, ctx);
    const rating = checkRating(args.rating);
    const tvHints = args.season !== undefined || args.episode !== undefined || args.finished_season || args.episodes !== undefined;
    let title = resolveTitle(titles, args.title, { mode: 'upsert', kind: args.kind, year: args.year, newTitle: args.new_title });
    const meta = metaChanges({ year: args.year, platform: args.platform, genres: args.genres, runtime_min: args.runtime_min, seasons: args.seasons });

    let created = false;
    if (!title) {
      const kind = requireKind(args.title, args.kind || (tvHints ? 'tv' : undefined));
      title = await ctx.store.put(D, newTitleRecord(args.title, kind, meta, { status: 'watchlist', added_date: date }));
      created = true;
    } else if (tvHints && title.kind === 'movie') {
      throw new ToolError(`"${title.name}" is stored as a movie, so season/episode don't apply. If it is a show, fix it with media_update_title (kind: "tv") first, or pass the right title.`);
    }

    const prevStatus = created ? undefined : title.status;
    const changes = created ? {} : fillChanges(title, meta);
    const watch = { id: newId('w_'), type: 'watch', date, title_id: title.id, title_name: title.name, kind: title.kind };
    let hint;

    if (title.kind === 'movie') {
      const finished = args.finished ?? true;
      const rewatch = args.rewatch ?? prevStatus === 'finished';
      if (finished) {
        changes.status = 'finished';
        if (!rewatch || !title.finished_date) changes.finished_date = date;
      } else if (prevStatus !== 'finished') {
        changes.status = 'watching';
      }
      Object.assign(watch, { finished: finished || undefined, rewatch: rewatch || undefined });
    } else {
      const old = title.progress;
      let season = args.season;
      if (season === undefined && (args.episode !== undefined || args.finished_season)) season = old?.season || 1;
      const point = season ? prune({ season, episode: args.finished_season ? undefined : args.episode, season_done: args.finished_season || undefined }) : undefined;
      const forward = point && progressKey(point) > progressKey(old);
      const rewatch = args.rewatch ?? (prevStatus === 'finished' && !forward);
      if (point && !rewatch && progressKey(point) >= progressKey(old)) changes.progress = point;
      if (args.finished) {
        changes.status = 'finished';
        if (!title.finished_date || !rewatch) changes.finished_date = date;
      } else if (!rewatch) {
        changes.status = 'watching';
      }
      const episodes = args.episodes ?? (args.episode !== undefined ? 1 : undefined);
      Object.assign(watch, prune({ season, episode: args.episode, episodes, finished_season: args.finished_season || undefined, finished: args.finished || undefined, rewatch: rewatch || undefined }));
      if (args.finished_season && !args.finished && (title.seasons || args.seasons) && season >= (args.seasons || title.seasons)) {
        hint = `That was the last known season. If the series has ended and they're done, set finished: true (or media_update_title status "finished").`;
      }
    }

    if (!title.started_date) changes.started_date = date;
    if (rating !== undefined) {
      watch.rating = rating;
      changes.rating = rating;
    }
    Object.assign(watch, prune({ with_whom: args.with_whom, notes: args.notes }));
    if (changes.status === prevStatus) delete changes.status;

    const saved = await ctx.store.put(D, watch);
    const updated = Object.keys(changes).length ? await ctx.store.patch(D, title.id, changes) : title;
    const newStatus = updated.status;
    return prune({
      logged: watchView(saved),
      title: view(updated),
      created_title: created || undefined,
      status_change: prevStatus !== newStatus ? `${prevStatus ?? 'new'} -> ${newStatus}` : undefined,
      previous_rating: rating !== undefined && title.rating !== undefined && title.rating !== rating ? title.rating : undefined,
      hint,
    });
  },
});

// ---------------------------------------------------------------- media_rate

const rate = defineTool({
  name: 'media_rate',
  description:
    'Set the owner\'s 0-10 rating for a title already in the library ("give The Bear a 9", "Dune was a 7"). Convert star ratings ' +
    '(4/5 stars -> 8). Name can be partial/fuzzy or an id; if ambiguous the error lists candidates. Does not log a viewing; if ' +
    'they just watched it, use media_log_watch with rating instead. Returns the title with previous_rating.',
  input: {
    title: str('Title name or id.'),
    rating: { type: 'number', description: '0-10' },
    notes: str('Optional short review, appended to the title notes.'),
  },
  required: ['title', 'rating'],
  handler: async (args, ctx) => {
    const title = resolveTitle(await loadTitles(ctx), args.title);
    const rating = checkRating(args.rating);
    const changes = { rating, rated_date: localDate(ctx) };
    if (args.notes) changes.notes = title.notes ? `${title.notes}\n${args.notes}` : args.notes;
    const saved = await ctx.store.patch(D, title.id, changes);
    const out = { title: view(saved), previous_rating: title.rating };
    if (title.status === 'watchlist') out.note = 'This title is still on the watchlist; if they watched it, log it with media_log_watch.';
    return prune(out);
  },
});

// ---------------------------------------------------------------- media_update_title

const updateTitle = defineTool({
  name: 'media_update_title',
  description:
    'Change a title in the library: status (watchlist, watching, finished, dropped "I gave up on it", paused "taking a break"), ' +
    'rating, platform, genres/tags (replace the whole list), notes (replace), priority, progress (season/episode, e.g. "I\'m on ' +
    'season 3 episode 2 of X"), rename, or fix kind/year. Name can be partial/fuzzy or an id. Set rating or platform to null to ' +
    'clear it. Returns the updated title and which fields changed.',
  input: {
    title: str('Title name or id.'),
    name: str('Rename to this.'),
    ...META_INPUT,
    status: { type: 'string', enum: STATUSES },
    rating: { type: ['number', 'null'], description: '0-10, or null to clear.' },
    platform: { type: ['string', 'null'], description: META_INPUT.platform.description },
    season: { type: 'integer', description: 'tv: set progress to this season (with episode).' },
    episode: { type: 'integer', description: 'tv: last episode watched in `season`.' },
    season_done: { type: 'boolean', description: 'tv: `season` is fully watched.' },
  },
  required: ['title'],
  handler: async (args, ctx) => {
    const title = resolveTitle(await loadTitles(ctx), args.title);
    const changes = metaChanges(args);
    const today = localDate(ctx);
    if (args.name) changes.name = args.name.trim();
    if (args.rating !== undefined) changes.rating = args.rating === null ? null : checkRating(args.rating);
    if (args.status && args.status !== title.status) {
      changes.status = args.status;
      if (args.status === 'finished' && !title.finished_date) changes.finished_date = today;
      if (args.status === 'watching' && !title.started_date) changes.started_date = today;
    }
    if (args.season !== undefined || args.episode !== undefined || args.season_done !== undefined) {
      if ((changes.kind || title.kind) !== 'tv') throw new ToolError(`"${title.name}" is a movie; progress only applies to tv (set kind "tv" if that's wrong).`);
      const season = args.season ?? title.progress?.season ?? 1;
      changes.progress = prune({ season, episode: args.season_done ? undefined : args.episode, season_done: args.season_done || undefined });
      if (!args.status && title.status === 'watchlist') changes.status = 'watching';
      if (!title.started_date) changes.started_date = today;
    }
    if (!Object.keys(changes).length) throw new ToolError('Nothing to update: pass at least one field to change (status, rating, platform, genres, notes, season/episode...).');
    const saved = await ctx.store.patch(D, title.id, changes);
    return { title: view(saved), changed: Object.keys(changes).filter((k) => !k.endsWith('_date')) };
  },
});

// ---------------------------------------------------------------- media_remove

const remove = defineTool({
  name: 'media_remove',
  description:
    'Delete a title (and all its watch logs) from the library, or delete a single watch log by watch_id. Use for mistakes, ' +
    'duplicates, or "take X off my watchlist". If they stopped watching a show, prefer media_update_title with status "dropped" ' +
    'so the taste history keeps it. Pass exactly one of title or watch_id.',
  input: {
    title: str('Title name or id to delete with its history.'),
    watch_id: str('Id of one watch log (from media_history or media_log_watch) to delete.'),
  },
  handler: async (args, ctx) => {
    if (!!args.title === !!args.watch_id) throw new ToolError('Pass exactly one of title or watch_id.');
    if (args.watch_id) {
      const w = await ctx.store.get(D, args.watch_id);
      if (!w || w.type !== 'watch') throw new ToolError(`No watch log with id ${args.watch_id}. media_history lists ids.`);
      await ctx.store.remove(D, w.id);
      return { removed: 'watch', watch: watchView(w) };
    }
    const title = resolveTitle(await loadTitles(ctx), args.title);
    const watches = (await ctx.store.list(D, { type: 'watch' })).filter((w) => w.title_id === title.id);
    for (const w of watches) await ctx.store.remove(D, w.id);
    await ctx.store.remove(D, title.id);
    return { removed: 'title', title: shortRef(title), watch_logs_removed: watches.length };
  },
});

// ---------------------------------------------------------------- filters shared by search/watchlist/recommend

function passesFilters(t, f, { lenientUnknown = false } = {}) {
  if (f.kind && t.kind !== f.kind) return false;
  if (f.status && ![].concat(f.status).includes(t.status)) return false;
  if (f.genre && !genreMatches(t.genres, f.genre)) return false;
  if (f.platform) {
    if (!t.platform) {
      if (!lenientUnknown) return false;
    } else if (!platformKey(t.platform).includes(platformKey(f.platform))) return false;
  }
  if (f.tag && !(t.tags || []).some((x) => x.includes(String(f.tag).toLowerCase()))) return false;
  if (f.min_rating !== undefined && !(t.rating >= f.min_rating)) return false;
  if (f.max_runtime_min !== undefined) {
    if (t.runtime_min === undefined) {
      if (!lenientUnknown) return false;
    } else if (t.runtime_min > f.max_runtime_min) return false;
  }
  return true;
}

const FILTER_INPUT = {
  kind: { type: 'string', enum: ['movie', 'tv'] },
  genre: str('Genre, e.g. "thriller", "comedy" (also matches "dark comedy"), "sci-fi".'),
  platform: str('e.g. "Netflix".'),
};

// ---------------------------------------------------------------- media_search

const searchTool = defineTool({
  name: 'media_search',
  description:
    'Search the owner\'s movie/TV library: free text (matches title names, even misheard or partial, plus genres, tags, ' +
    'creators, cast, notes) and filters (kind, status, genre, platform, tag, min_rating), and/or titles watched within a date ' +
    'range. Use for "have I seen X?", "what sci-fi have I rated 8+?", "what did Sam recommend?". Returns titles with rating, ' +
    'status, progress, last_watched and watch_count. Default limit 25.',
  input: {
    query: str('Free text.'),
    ...FILTER_INPUT,
    status: { type: 'string', enum: STATUSES },
    tag: str('Tag to filter by.'),
    min_rating: { type: 'number', description: '0-10' },
    watched_since: str('Only titles with a watch on/after this day (YYYY-MM-DD).'),
    watched_until: str('Only titles with a watch on/before this day (YYYY-MM-DD).'),
    sort: { type: 'string', enum: ['relevance', 'recent', 'rating', 'name', 'added'], description: 'Default relevance with a query, else recent (last watched / added).' },
    limit: { type: 'integer', description: 'Default 25.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const { titles, info } = await loadAll(ctx);
    const since = args.watched_since ? parseDay(args.watched_since, ctx, 'watched_since') : undefined;
    const until = args.watched_until ? parseDay(args.watched_until, ctx, 'watched_until') : undefined;
    let pool = titles.filter((t) => passesFilters(t, { ...args, min_rating: args.min_rating }));
    if (since || until) {
      pool = pool.filter((t) => (info.get(t.id)?.dates || []).some((d) => (!since || d >= since) && (!until || d <= until)));
    }

    const scores = new Map();
    const query = args.query?.trim();
    if (query) {
      const text = search(pool, { query, fields: ['name', 'genres', 'tags', 'creators', 'cast', 'notes', 'platform', 'added_from'], limit: 100000 });
      for (const r of text) scores.set(r.id, r._score * 0.9);
      for (const t of pool) {
        const s = nameScore(query, t.name);
        if (s >= 0.5 && s > (scores.get(t.id) ?? 0)) scores.set(t.id, s);
      }
      pool = pool.filter((t) => scores.has(t.id));
    }

    const sort = args.sort || (query ? 'relevance' : 'recent');
    const recency = (t) => info.get(t.id)?.last || t.added_date || t.created_at || '';
    const cmp = {
      relevance: (a, b) => scores.get(b.id) - scores.get(a.id) || recency(b).localeCompare(recency(a)),
      recent: (a, b) => recency(b).localeCompare(recency(a)),
      rating: (a, b) => (b.rating ?? -1) - (a.rating ?? -1) || recency(b).localeCompare(recency(a)),
      name: (a, b) => normalizeName(a.name).localeCompare(normalizeName(b.name)),
      added: (a, b) => (b.added_date || b.created_at).localeCompare(a.added_date || a.created_at),
    }[sort];
    pool.sort(cmp);
    const limit = args.limit ?? 25;
    return {
      total: pool.length,
      results: pool.slice(0, limit).map((t) => (query ? { ...view(t, info), match: +scores.get(t.id).toFixed(2) } : view(t, info))),
    };
  },
});

// ---------------------------------------------------------------- media_watchlist

const watchlist = defineTool({
  name: 'media_watchlist',
  description:
    'What the owner is currently watching and what is on their watchlist. "What was I watching?" / "where did I leave off ' +
    'in X?" -> the watching section: in-progress shows with progress (e.g. "S2E5"), next episode and last_watched, most ' +
    'recent first. "What\'s on my list?" -> the watchlist section. Filters: kind, genre, platform. Sort the watchlist by ' +
    'priority (default), added, name, year or runtime. Returns { watching, paused, watchlist, counts }.',
  input: {
    status: { type: 'string', enum: ['all', 'watching', 'watchlist', 'paused'], description: 'Which section(s). Default all.' },
    ...FILTER_INPUT,
    sort: { type: 'string', enum: ['priority', 'added', 'name', 'year', 'runtime'], description: 'Watchlist order. Default priority, then newest added.' },
    limit: { type: 'integer', description: 'Per section. Default 25.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const { titles, info } = await loadAll(ctx);
    const want = args.status && args.status !== 'all' ? [args.status] : ['watching', 'paused', 'watchlist'];
    const limit = args.limit ?? 25;
    const added = (t) => t.added_date || t.created_at || '';
    const prio = (t) => ({ high: 0, normal: 1, low: 2 })[t.priority || 'normal'];
    const byRecent = (a, b) => (info.get(b.id)?.last || b.started_date || added(b)).localeCompare(info.get(a.id)?.last || a.started_date || added(a));
    const wlSort = {
      priority: (a, b) => prio(a) - prio(b) || added(b).localeCompare(added(a)),
      added: (a, b) => added(b).localeCompare(added(a)),
      name: (a, b) => normalizeName(a.name).localeCompare(normalizeName(b.name)),
      year: (a, b) => (b.year ?? 0) - (a.year ?? 0),
      runtime: (a, b) => (a.runtime_min ?? 1e9) - (b.runtime_min ?? 1e9),
    }[args.sort || 'priority'];

    const out = {};
    const counts = {};
    for (const status of want) {
      const items = titles.filter((t) => t.status === status && passesFilters(t, { kind: args.kind, genre: args.genre, platform: args.platform }));
      items.sort(status === 'watchlist' ? wlSort : byRecent);
      counts[status] = items.length;
      out[status] = items.slice(0, limit).map((t) => {
        const v = view(t, info);
        if (status !== 'watchlist' && v.last_watched) v.days_since_watched = daysBetween(v.last_watched, localDate(ctx));
        return v;
      });
    }
    return { ...out, counts };
  },
});

// ---------------------------------------------------------------- media_history

const history = defineTool({
  name: 'media_history',
  description:
    'What the owner watched in a period, newest first: "what did I watch this week/last month?", "when did I last watch X?". ' +
    'since/until are days in the owner\'s time zone (YYYY-MM-DD, "today", "yesterday", "N days ago"); default the last 30 days, ' +
    'or all time when `title` is given. Filters: kind, title, with_whom. Returns { since, until, summary {watches, movies, ' +
    'episodes, titles}, watches[] } (each watch has an id usable with media_remove). Default limit 50.',
  input: {
    since: str('First day (inclusive).'),
    until: str('Last day (inclusive). Default today.'),
    kind: FILTER_INPUT.kind,
    title: str('Only this title (name or id).'),
    with_whom: str('Only watches with this person.'),
    limit: { type: 'integer', description: 'Default 50.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const titles = await loadTitles(ctx);
    const names = new Map(titles.map((t) => [t.id, t.name])); // current names, in case a title was renamed
    let titleId;
    if (args.title) titleId = resolveTitle(titles, args.title).id;
    const until = parseDay(args.until, ctx, 'until');
    const since = args.since ? parseDay(args.since, ctx, 'since') : titleId ? undefined : addDays(localDate(ctx), -29);
    if (since && since > until) throw new ToolError(`since (${since}) is after until (${until}).`);
    let watches = await ctx.store.list(D, { type: 'watch', since, until });
    if (titleId) watches = watches.filter((w) => w.title_id === titleId);
    if (args.kind) watches = watches.filter((w) => w.kind === args.kind);
    if (args.with_whom) {
      const who = args.with_whom.toLowerCase();
      watches = watches.filter((w) => (w.with_whom || '').toLowerCase().includes(who));
    }
    const summary = {
      watches: watches.length,
      movies: watches.filter((w) => w.kind === 'movie').length,
      episodes: watches.filter((w) => w.kind === 'tv').reduce((n, w) => n + (w.episodes ?? 1), 0),
      titles: new Set(watches.map((w) => w.title_id)).size,
    };
    return prune({ since, until, summary, watches: watches.slice(0, args.limit ?? 50).map((w) => watchView({ ...w, title_name: names.get(w.title_id) ?? w.title_name })), truncated: watches.length > (args.limit ?? 50) || undefined });
  },
});

// ---------------------------------------------------------------- media_stats

function streaks(days, today) {
  const set = new Set(days);
  const sorted = [...set].sort();
  let longest = 0;
  let longestEnd;
  let run = 0;
  let prev;
  for (const d of sorted) {
    run = prev && addDays(prev, 1) === d ? run + 1 : 1;
    if (run > longest) {
      longest = run;
      longestEnd = d;
    }
    prev = d;
  }
  let current = 0;
  let d = set.has(today) ? today : addDays(today, -1);
  while (set.has(d)) {
    current++;
    d = addDays(d, -1);
  }
  return prune({ current_days: current, longest_days: longest, longest_ended: longestEnd });
}

const stats = defineTool({
  name: 'media_stats',
  description:
    'Numbers about the owner\'s viewing: titles by kind and status, average rating, top rated, genres (count and average ' +
    'rating), platforms, and for the period (default all time; since/until as YYYY-MM-DD): watches, movies, episodes, ' +
    'estimated hours (from runtime_min where known), watches per month, and viewing streaks (consecutive days with a watch).',
  input: {
    since: str('First day (inclusive).'),
    until: str('Last day (inclusive).'),
    kind: FILTER_INPUT.kind,
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const { titles: all, watches: allWatches } = await loadAll(ctx);
    const today = localDate(ctx);
    const since = args.since ? parseDay(args.since, ctx, 'since') : undefined;
    const until = args.until ? parseDay(args.until, ctx, 'until') : undefined;
    const titles = args.kind ? all.filter((t) => t.kind === args.kind) : all;
    const byId = new Map(all.map((t) => [t.id, t]));
    const watches = allWatches.filter((w) => (!args.kind || w.kind === args.kind) && (!since || w.date >= since) && (!until || w.date <= until));

    const count = (arr, key) => arr.reduce((m, x) => ((m[key(x)] = (m[key(x)] || 0) + 1), m), {});
    const rated = titles.filter((t) => typeof t.rating === 'number');
    const avg = (xs) => (xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) : undefined);

    const genres = new Map();
    for (const t of titles) {
      for (const g of t.genres || []) {
        const e = genres.get(g) || { genre: g, titles: 0, ratings: [] };
        e.titles++;
        if (typeof t.rating === 'number') e.ratings.push(t.rating);
        genres.set(g, e);
      }
    }
    const topGenres = [...genres.values()]
      .sort((a, b) => b.titles - a.titles)
      .slice(0, 10)
      .map((e) => prune({ genre: e.genre, titles: e.titles, avg_rating: avg(e.ratings) }));

    let minutes = 0;
    let unknown = 0;
    for (const w of watches) {
      const t = byId.get(w.title_id);
      const n = w.kind === 'movie' ? 1 : w.episodes ?? (w.episode !== undefined ? 1 : undefined);
      if (t?.runtime_min && n) minutes += t.runtime_min * n;
      else unknown++;
    }
    const months = count(watches, (w) => w.date.slice(0, 7));

    return prune({
      period: prune({ since, until }),
      library: { titles: titles.length, by_kind: count(titles, (t) => t.kind), by_status: count(titles, (t) => t.status) },
      ratings: prune({
        rated: rated.length,
        average: avg(rated.map((t) => t.rating)),
        top_rated: [...rated].sort((a, b) => b.rating - a.rating).slice(0, 10).map(shortRef),
        lowest_rated: rated.length > 10 ? [...rated].sort((a, b) => a.rating - b.rating).slice(0, 5).map(shortRef) : undefined,
      }),
      genres: topGenres,
      platforms: count(titles.filter((t) => t.platform), (t) => t.platform),
      watching: {
        watches: watches.length,
        movies: watches.filter((w) => w.kind === 'movie').length,
        episodes: watches.filter((w) => w.kind === 'tv').reduce((n, w) => n + (w.episodes ?? 1), 0),
        titles: new Set(watches.map((w) => w.title_id)).size,
        rewatches: watches.filter((w) => w.rewatch).length,
        hours_estimate: Math.round(minutes / 6) / 10,
        watches_without_runtime: unknown,
        by_month: Object.fromEntries(Object.entries(months).sort().slice(-12)),
        streaks: streaks(watches.map((w) => w.date), until && until < today ? until : today),
      },
    });
  },
});

// ---------------------------------------------------------------- media_recommend

const MOODS = [
  [/(light|fun|funny|laugh|cozy|comfort|chill|easy|silly|feel.?good|happy|relax)/, ['comedy', 'animation', 'family', 'romantic comedy', 'sitcom']],
  [/(intense|thrill|edge|tense|adrenaline|exciting|action)/, ['thriller', 'action', 'crime', 'horror']],
  [/(scary|spooky|creepy|horror)/, ['horror', 'thriller']],
  [/(sad|cry|emotional|moving|heavy|deep)/, ['drama']],
  [/(think|smart|mind|cerebral|weird|twist|puzzle)/, ['sci-fi', 'mystery', 'thriller', 'documentary']],
  [/(romance|romantic|date)/, ['romance', 'romantic comedy']],
  [/(learn|true|real|educational)/, ['documentary', 'true crime', 'history']],
  [/(epic|adventure|escap|fantasy|big)/, ['fantasy', 'adventure', 'sci-fi']],
];

function moodGenres(mood) {
  if (!mood) return [];
  const m = mood.toLowerCase();
  const out = new Set();
  for (const [re, gs] of MOODS) if (re.test(m)) gs.forEach((g) => out.add(g));
  return [...out];
}

/** Genre affinity from ratings: each rated title adds (rating - 5.5) / 4.5 (10 -> +1, 1 -> -1). */
function tasteProfile(titles) {
  const g = new Map();
  for (const t of titles) {
    let w;
    if (typeof t.rating === 'number') w = (t.rating - 5.5) / 4.5;
    else if (t.status === 'finished') w = 0.2;
    else if (t.status === 'dropped') w = -0.5;
    else continue;
    for (const genre of t.genres || []) {
      const e = g.get(genre) || { genre, score: 0, titles: 0, ratings: [] };
      e.score += w;
      e.titles++;
      if (typeof t.rating === 'number') e.ratings.push(t.rating);
      g.set(genre, e);
    }
  }
  const max = Math.max(1, ...[...g.values()].map((e) => Math.abs(e.score)));
  const affinity = new Map([...g.values()].map((e) => [e.genre, e.score / max]));
  const top = [...g.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((e) => prune({ genre: e.genre, affinity: +(e.score / max).toFixed(2), titles: e.titles, avg_rating: e.ratings.length ? +(e.ratings.reduce((a, b) => a + b, 0) / e.ratings.length).toFixed(1) : undefined }));
  return { affinity, top };
}

const recommend = defineTool({
  name: 'media_recommend',
  description:
    'Get what you need to recommend something to watch ("what should I watch tonight?", "something light under 2 hours", ' +
    '"a show to watch with Alex"). Returns the owner\'s taste profile (top genres weighted by their ratings, loved titles >= 8, ' +
    'disliked <= 4, dropped), ranked watchlist candidates that fit the filters (with reasons), shows in progress to continue, ' +
    'optional rewatch candidates, recently watched titles, every title already in the library (do not suggest those as new), ' +
    'and `guidance`. You make the picks: follow the guidance. Give at most 3 (a safe bet from their list, a good fit for the mood, ' +
    'optionally something new, marked as new), one line each tied to their own ratings or history. Filters: kind, genre, platform, max_runtime_min (movie length or ' +
    'episode length; titles with unknown runtime/platform are kept and flagged); mood and with_whom boost matching titles.',
  input: {
    mood: str('Free text, e.g. "light and funny", "mind-bending", "something to cry to".'),
    ...FILTER_INPUT,
    max_runtime_min: { type: 'integer', description: '"under 2 hours" -> 120; for tv this is episode length.' },
    with_whom: str('Watching with someone, e.g. "Alex" or "kids".'),
    include_rewatch: { type: 'boolean', description: 'Also return highly rated titles not watched in 6+ months.' },
    limit: { type: 'integer', description: 'Max watchlist candidates. Default 15.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const { titles, watches, info } = await loadAll(ctx);
    const today = localDate(ctx);
    const { affinity, top } = tasteProfile(titles);
    const filters = { kind: args.kind, genre: args.genre, platform: args.platform, max_runtime_min: args.max_runtime_min };
    const fits = (t) => passesFilters(t, filters, { lenientUnknown: true });
    const flags = (t) => prune({
      runtime_unknown: args.max_runtime_min !== undefined && t.runtime_min === undefined ? true : undefined,
      platform_unknown: args.platform && !t.platform ? true : undefined,
    });
    const mood = moodGenres(args.mood);
    const moodWords = (args.mood || '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3);
    const who = args.with_whom?.toLowerCase().trim();

    const loved = titles.filter((t) => t.rating >= 8).sort((a, b) => b.rating - a.rating);
    const lovedCreators = new Map();
    for (const t of loved) for (const c of t.creators || []) if (!lovedCreators.has(c.toLowerCase())) lovedCreators.set(c.toLowerCase(), t);

    const scored = titles
      .filter((t) => t.status === 'watchlist' && fits(t))
      .map((t) => {
        const reasons = [];
        let score = 0;
        const gs = t.genres || [];
        if (gs.length) {
          const aff = gs.map((g) => affinity.get(g) ?? 0);
          const best = Math.max(...aff);
          score += 2 * best + aff.reduce((a, b) => a + b, 0) / aff.length;
          const liked = gs.filter((g) => (affinity.get(g) ?? 0) >= 0.4);
          if (liked.length) reasons.push(`genres they rate highly: ${liked.join(', ')}`);
          const disliked = gs.filter((g) => (affinity.get(g) ?? 0) <= -0.4);
          if (disliked.length) reasons.push(`genres they tend to dislike: ${disliked.join(', ')}`);
        }
        if (mood.length && gs.some((g) => mood.some((m) => g.includes(m)))) {
          score += 1.5;
          reasons.push(`fits the mood (${args.mood})`);
        } else if (moodWords.length && (t.tags || []).some((tag) => moodWords.some((w) => tag.includes(w)))) {
          score += 1.5;
          reasons.push(`tagged ${t.tags.join(', ')}`);
        }
        if (t.priority === 'high') {
          score += 1.5;
          reasons.push('high priority on their watchlist');
        } else if (t.priority === 'low') score -= 1;
        if (t.added_from) {
          score += 0.5;
          reasons.push(t.added_from);
        }
        if (who && [t.added_from, t.notes, ...(t.tags || [])].some((x) => x && x.toLowerCase().includes(who))) {
          score += 1.5;
          reasons.push(`mentions ${args.with_whom}`);
        }
        const creator = (t.creators || []).find((c) => lovedCreators.has(c.toLowerCase()));
        if (creator) {
          const src = lovedCreators.get(creator.toLowerCase());
          score += 1;
          reasons.push(`from ${creator} (${src.name}, rated ${src.rating})`);
        }
        return { ...view(t, info), score: +score.toFixed(2), reasons, ...flags(t) };
      })
      .sort((a, b) => b.score - a.score);

    const lastOf = (t) => info.get(t.id)?.last;
    const continueWatching = titles
      .filter((t) => (t.status === 'watching' || t.status === 'paused') && passesFilters(t, { kind: args.kind, platform: args.platform }, { lenientUnknown: true }))
      .sort((a, b) => (lastOf(b) || '').localeCompare(lastOf(a) || ''))
      .slice(0, 8)
      .map((t) => prune({ ...view(t, info), days_since_watched: lastOf(t) ? daysBetween(lastOf(t), today) : undefined }));

    const recentCut = addDays(today, -30);
    const recentIds = [];
    for (const w of watches) if (w.date >= recentCut && !recentIds.includes(w.title_id)) recentIds.push(w.title_id);
    const byId = new Map(titles.map((t) => [t.id, t]));
    const recent = recentIds.slice(0, 15).map((id) => byId.get(id)).filter(Boolean).map((t) => prune({ name: t.name, kind: t.kind, rating: t.rating, last_watched: lastOf(t) }));

    let rewatch;
    if (args.include_rewatch) {
      const cut = addDays(today, -180);
      rewatch = titles
        .filter((t) => t.status === 'finished' && t.rating >= 8 && fits(t) && (!lastOf(t) || lastOf(t) < cut))
        .sort((a, b) => b.rating - a.rating)
        .slice(0, 6)
        .map((t) => ({ ...view(t, info), ...flags(t) }));
    }

    let withWhom;
    if (who) {
      withWhom = watches
        .filter((w) => (w.with_whom || '').toLowerCase().includes(who))
        .slice(0, 10)
        .map((w) => prune({ name: byId.get(w.title_id)?.name ?? w.title_name, date: w.date, rating: byId.get(w.title_id)?.rating }));
    }

    const taste = {
      top_genres: top,
      loved: loved.slice(0, 15).map(shortRef),
      disliked: titles.filter((t) => t.rating <= 4).sort((a, b) => a.rating - b.rating).slice(0, 10).map(shortRef),
      dropped: titles.filter((t) => t.status === 'dropped').slice(0, 10).map((t) => prune({ ...shortRef(t), progress: progressLabel(t.progress) })),
      rated_count: titles.filter((t) => typeof t.rating === 'number').length,
    };

    const library = titles
      .slice()
      .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))
      .slice(0, 300)
      .map((t) => (t.year ? `${t.name} (${t.year})` : t.name));

    const thin = taste.rated_count < 5;
    const guidance = [
      'Pick 3-5 things to watch and give one line each on why, tied to their ratings or the request.',
      'Mix: the best-fitting watchlist_candidates (score is a rough guide; read the reasons), continue_watching if it fits the mood, and 1-2 new titles from your own knowledge that resemble taste.loved and taste.top_genres.',
      'Never suggest anything in already_in_library as new, nor something like taste.disliked or taste.dropped; avoid repeating recently_watched.',
      args.max_runtime_min || args.platform ? 'Respect the runtime/platform request: for flagged unknowns, use your own knowledge and skip ones that don\'t fit.' : '',
      who ? `They are watching with ${args.with_whom}: consider with_whom_history and pick something both would enjoy.` : '',
      thin ? 'Their rating history is thin, so lean on the request and well-regarded titles, and ask a quick follow-up if useful.' : '',
      'Offer to add any new pick to the watchlist with media_add_title.',
    ].filter(Boolean).join(' ');

    return prune({
      request: prune({ mood: args.mood, mood_genres: mood, kind: args.kind, genre: args.genre, platform: args.platform, max_runtime_min: args.max_runtime_min, with_whom: args.with_whom }),
      taste,
      watchlist_candidates: scored.slice(0, args.limit ?? 15),
      watchlist_total_matching: scored.length,
      continue_watching: continueWatching,
      rewatch_candidates: rewatch,
      with_whom_history: withWhom,
      recently_watched: recent,
      already_in_library: library,
      guidance,
    });
  },
});

export default {
  name: 'media',
  description:
    'TV shows and movies: watchlist, watch log with episode progress and 0-10 ratings, search, history, stats, and taste-based recommendations (media_recommend).',
  tools: [addTitle, logWatch, rate, updateTitle, remove, searchTool, watchlist, history, stats, recommend],
};
