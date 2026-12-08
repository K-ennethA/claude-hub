// Media domain: TV shows and movies. Watchlist, watch log with episode progress and ratings,
// search, history, stats, and a taste profile for recommendations.
//
// Records (domain 'media'):
//   title  { name, kind: movie|tv, year?, genres[], tags[], creators[], cast[], platform?, status,
//            rating? (0-10), progress? {season, episode?, season_done?}, seasons?, runtime_min?,
//            priority? high|normal|low, added_from?, notes?, added_date, started_date?, finished_date?, date_estimated?,
//            owned? [formats the owner owns it in: 4k, blu-ray, dvd, digital, vhs, or 'owned' when the format is not known] }
//            date_estimated: true when finished_date is a guess (the intake page's "seen it recently"). A title seen
//            before the owner used the hub has no finished_date and the tag SEEN_BEFORE_HUB; neither logs a watch.
//            watch_count?, last_watched?   (running totals, see below)
//            key (the normalised name, for matching in SQL), based_on? "Dune by Frank Herbert" and
//            based_on_key (the book's titleKey), imported_from?
//   series { name, key }   a film franchise (src/core/works.js); titles are linked to it `in_series`
//   watch  { date, parent (= title_id), title_id, title_name, kind, season?, episode?, episodes?,
//            finished_season?, finished?, rating?, rewatch?, with_whom?, notes? }
// People (src/core/people.js): a watch is linked `with` who watched it (with_whom keeps their names
// too), and a title `recommended_by` who suggested it (added_from says "recommended by Sam").
// Across books (src/core/works.js): a title is linked `by` its creators, `adaptation_of` the book
// it adapts (when that book is in the library; based_on keeps the name either way), and
// `in_series`. Outside ids (external_ids): tmdb ("movie/603", "tv/1399"), imdb.
//
// Titles are a catalog (loaded whole); watches are a log (read by date window, limit, parent, or
// totals in SQL). A title keeps running totals of its watches, `watch_count` and `last_watched`,
// updated in the same putMany as the watch write; the `media-title-totals` backfill rebuilds them.
import { parentBackfill, foldBackfill } from '../../core/backfill.js';
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { search, fold } from '../../core/search.js';
import { newId, mergeRecord } from '../../core/store.js';
import { genreBackfill } from '../../core/genres.js';
import { titleKey, splitBookRef, creatorChanges, creatorsBackfill, seriesChanges, seriesOf, nextInSeries } from '../../core/works.js';
import { loadShelves, tasteProfile, lovedCreatorOf, bookLabel, titleLabel } from '../../core/taste.js';
import { withInput, withPeople, recommendedBy, putWithPeople, newPeople, recordsWith, peopleBackfill, splitNames } from '../../core/people.js';
import { tripInput, onTrip, listInput, onLists, addedTo } from '../../core/lists.js';
import {
  resolveTitle, nameScore, canonGenre, toList, genreMatches, platformKey, parseDay, addDays, daysBetween,
  checkRating, checkYear, prune, progressKey, progressLabel, nextUp, normalizeName, AUTO_MATCH, ownedList, ownedMatches,
} from './util.js';
import { recap } from './recap.js';
import { highlight, ordinal } from '../../core/highlight.js';

const D = 'media';
const STATUSES = ['watchlist', 'watching', 'finished', 'dropped', 'paused'];
const PRIORITIES = ['high', 'normal', 'low'];

// ---------------------------------------------------------------- loading and views

async function loadTitles(ctx, fields) {
  return ctx.store.list(D, { type: 'title', all: true, fields });
}

/** Store a title with changes merged in (one query; patch() would read it again first). */
function saveTitle(ctx, title, changes) {
  return ctx.store.put(D, mergeRecord(title, changes));
}

/** Episodes in a group() row of watches: `episodes` where known, else 1 per watch. */
function episodesOf(row) {
  const sum = row.sum?.episodes ?? 0;
  const known = row.avg?.episodes ? Math.round(sum / row.avg.episodes) : 0;
  return sum + (row.count - known);
}

/** Running totals of one title, from its watches. Used by the backfill and kept in step by the tools. */
export function totalsFrom(row) {
  return { watch_count: row?.count || null, last_watched: row?.max?.date ?? null };
}

function view(t) {
  return prune({
    id: t.id,
    name: t.name,
    kind: t.kind,
    year: t.year,
    status: t.status,
    rating: t.rating,
    genres: t.genres,
    platform: t.platform,
    owned: t.owned,
    progress: t.kind === 'tv' ? progressLabel(t.progress) : undefined,
    next: nextUp(t),
    seasons: t.seasons,
    runtime_min: t.runtime_min,
    priority: t.priority && t.priority !== 'normal' ? t.priority : undefined,
    added_from: t.added_from,
    tags: t.tags,
    notes: t.notes,
    last_watched: t.last_watched,
    watch_count: t.watch_count || undefined,
  });
}

const shortRef = (t) => prune({ id: t.id, name: t.name, kind: t.kind, year: t.year, rating: t.rating, genres: t.genres });

/** "Name (2021)", for compact lists. */
const label = (t) => (t.year ? `${t.name} (${t.year})` : t.name);

/** Episode label of a watch: "S2E5", "S2E3-5", "S2 done". */
function epLabel(w) {
  if (!w.season) return undefined;
  if (w.finished_season && w.episode === undefined) return `S${w.season} done`;
  const first = w.episodes > 1 && w.episode ? w.episode - w.episodes + 1 : undefined;
  const ep = w.episode ? `S${w.season}E${first ? `${first}-` : ''}${w.episode}` : `S${w.season}`;
  return w.finished_season ? `${ep} (season done)` : ep;
}

/** A watch as a short history row. */
function watchRow(w, name) {
  return prune({
    id: w.id,
    date: w.date,
    title: name ?? w.title_name,
    title_id: w.title_id,
    kind: w.kind,
    ep: epLabel(w),
    finished: w.finished || undefined,
    rating: w.rating,
    rewatch: w.rewatch || undefined,
    with_whom: w.with_whom,
    notes: w.notes,
  });
}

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
  year: { type: ['integer', 'null'], description: 'Release year (first-season year for tv). Fill in from your own knowledge if the owner does not say it. null clears it.' },
  genres: list('Genres, lowercase, e.g. ["thriller","sci-fi"]. Fill in from your own knowledge if the owner does not say them.'),
  tags: list('Free tags, e.g. ["cozy","mind-bending","date night"].'),
  creators: list('Directors/showrunners (optional, from your knowledge).'),
  cast: list('Main cast (optional).'),
  platform: str('Where they watch it, e.g. "Netflix", "Apple TV+", "theater".'),
  owned: { type: ['array', 'string', 'boolean', 'null'], items: { type: 'string' }, description: 'Formats the owner owns it in: 4k, blu-ray, dvd, digital, vhs (synonyms like "UHD" or "Movies Anywhere" work); true if the format is not known. media_update_title replaces the list; null or [] clears it.' },
  runtime_min: { type: 'integer', description: 'Movie runtime, or typical episode length for tv, in minutes (from your knowledge). Used for "short" filters and hours stats.' },
  seasons: { type: 'integer', description: 'tv: number of seasons released so far, if known.' },
  added_from: str('Where the idea came from, e.g. "trailer", "Reddit thread".'),
  recommended_by: str('Who suggested it, e.g. "Sam": linked to that person (added_from becomes "recommended by Sam" when empty).'),
  priority: { type: 'string', enum: PRIORITIES, description: 'Watchlist priority ("really want to see it" -> high).' },
  notes: str('Free notes.'),
};

// Arguments that connect a title to books and the outside world (media_add_title, media_update_title).
const WORKS_INPUT = {
  based_on: str('The book it adapts, from your knowledge, as "Title by Author" (e.g. "Dune by Frank Herbert"). Linked to that book when it is in their library. Empty string clears it.'),
  series: str('Film franchise or series it belongs to, e.g. "John Wick" (from your knowledge). Empty string takes it out.'),
  series_position: { type: 'number', description: 'Its number in that series (1, 2, 3).' },
  tmdb_id: { type: 'integer', description: 'The TMDB id, if known: the same id never makes two titles.' },
};

const roleOf = (kind) => (kind === 'tv' ? 'creator' : 'director');

/** based_on and its key from the argument: { based_on, based_on_key }, nulls to clear. */
function basedOnFields(v) {
  const s = String(v ?? '').trim();
  return s ? { based_on: s, based_on_key: titleKey(splitBookRef(s).title) } : { based_on: null, based_on_key: null };
}

/**
 * The links and outside ids a title write implies, as putWithPeople changes: its creators (`by`,
 * replaced when `creators` is given), the book it adapts (`adaptation_of`, when that book is in
 * the library), its series, and its TMDB id. A few queries, only for what was passed.
 */
async function worksChanges(store, rec, args, { newRecord = false } = {}) {
  const from = [D, rec.id];
  const [creators, adaptation, series] = await Promise.all([
    args.creators !== undefined ? creatorChanges(store, [{ from, names: rec.creators, role: roleOf(rec.kind), replace: !newRecord }]) : undefined,
    args.based_on !== undefined ? adaptationChange(store, from, rec.based_on) : undefined,
    args.series !== undefined ? seriesChanges(store, D, [{ from, name: args.series, position: args.series_position }]) : undefined,
  ]);
  const ids = args.tmdb_id ? { ids: [{ source: 'tmdb', ext_id: `${rec.kind}/${args.tmdb_id}`, to: from }] } : undefined;
  return [creators, adaptation, series, ids];
}

/** The `adaptation_of` link to the book named in based_on, if it is in the library. One query. */
async function adaptationChange(store, from, basedOn) {
  const unlink = [{ from, rel: 'adaptation_of' }];
  if (!basedOn) return { unlink };
  const { title, author } = splitBookRef(basedOn);
  const books = await store.list('books', { type: 'book', where: { key: titleKey(title) }, fields: ['author'], limit: 10 });
  const fits = (b) => !author || !b.author || fold(b.author).includes(fold(author)) || fold(author).includes(fold(b.author));
  const book = books.find(fits);
  return { unlink, link: book ? [{ from, rel: 'adaptation_of', to: ['books', book.id] }] : [] };
}

function metaChanges(args) {
  const c = {};
  if (args.kind) c.kind = args.kind;
  if (args.year === null) c.year = null;
  else if (args.year !== undefined) c.year = checkYear(args.year);
  if (args.genres !== undefined) c.genres = toList(args.genres, canonGenre);
  if (args.tags !== undefined) c.tags = toList(args.tags, (x) => String(x).trim().toLowerCase());
  if (args.creators !== undefined) c.creators = toList(args.creators);
  if (args.cast !== undefined) c.cast = toList(args.cast);
  if (args.platform !== undefined) c.platform = args.platform?.trim() || null;
  if (args.owned !== undefined) c.owned = ownedList(args.owned);
  if (args.runtime_min !== undefined) c.runtime_min = args.runtime_min;
  if (args.seasons !== undefined) c.seasons = args.seasons;
  if (args.added_from !== undefined) c.added_from = args.added_from;
  else if (args.recommended_by) c.added_from = `recommended by ${String(args.recommended_by).trim()}`;
  if (args.priority !== undefined) c.priority = args.priority;
  if (args.notes !== undefined) c.notes = args.notes;
  if (args.based_on !== undefined) Object.assign(c, basedOnFields(args.based_on));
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
    } else if (k === 'platform' || k === 'priority' || k === 'seasons' || k === 'runtime_min' || k === 'based_on' || k === 'based_on_key') {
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
  const clean = String(name).trim().replace(/\s*\(\d{4}\)$/, '');
  return {
    id: newId('t_'),
    type: 'title',
    name: clean,
    key: nameKey(clean),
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
    'Always pass kind, year and genres, filling them in from your own knowledge, and based_on when it adapts a book (that is how "read it before you watch" works). To log an actual viewing use media_log_watch. ' +
    'Returns { action: created|updated|unchanged, title, note? }. Throws with candidate ids if the name is ambiguous.',
  input: {
    title: str('Title name (or an existing title id).'),
    ...META_INPUT,
    ...WORKS_INPUT,
    status: { type: 'string', enum: STATUSES, description: 'Default "watchlist" for new titles.' },
    rating: { type: 'number', description: '0-10 (one decimal ok), only if they already watched it.' },
    new_title: { type: 'boolean', description: 'Force a separate new title even if a similar name exists (e.g. a remake). Use after an ambiguity error.' },
    list: listInput(),
  },
  required: ['title'],
  handler: async (args, ctx) => {
    const [titles, byTmdb] = await Promise.all([loadTitles(ctx), args.tmdb_id && args.kind ? ctx.store.findExternal([['tmdb', `${args.kind}/${args.tmdb_id}`]]) : null]);
    const tmdbRef = byTmdb?.get(`tmdb:${args.kind}/${args.tmdb_id}`);
    const existing = (tmdbRef && titles.find((t) => t.id === tmdbRef[1])) || resolveTitle(titles, args.title, { mode: 'upsert', kind: args.kind, year: args.year ?? undefined, newTitle: args.new_title });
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
      const [rb, works, lists] = await Promise.all([
        recommendedBy(ctx.store, [D, rec.id], args.recommended_by),
        worksChanges(ctx.store, rec, args, { newRecord: true }),
        onLists(ctx.store, [D, rec.id], args.list),
      ]);
      const [saved] = await putWithPeople(ctx.store, D, [rec], rb, ...works, lists);
      return prune({ action: 'created', title: view(saved), new_people: newPeople(rb), added_to: addedTo(lists) });
    }

    if (ctx.grant) {
      // Through a share link, an add only puts the owner's title on the list: its own fields stay theirs.
      const lists = await onLists(ctx.store, [D, existing.id], args.list);
      if (lists.link.length) await putWithPeople(ctx.store, D, [], lists);
      return prune({ action: 'unchanged', title: view(existing), added_to: addedTo(lists) });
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
    const linksAsked = args.series !== undefined || args.tmdb_id !== undefined || (args.based_on !== undefined && 'based_on' in changes);
    const rb = await recommendedBy(ctx.store, [D, existing.id], args.recommended_by);
    const lists = await onLists(ctx.store, [D, existing.id], args.list);
    if (!Object.keys(changes).length && !rb.link.length && !linksAsked && !lists.link.length) return prune({ action: 'unchanged', title: view(existing), note });
    const rec = mergeRecord(existing, changes);
    // Creators named here are added to the title's (an add never drops any).
    const works = await worksChanges(ctx.store, rec, { ...args, based_on: 'based_on' in changes ? args.based_on : undefined }, { newRecord: true });
    const [saved] = await putWithPeople(ctx.store, D, [rec], rb, ...works, lists);
    return prune({ action: 'updated', title: view(saved), changed: Object.keys(changes).filter((k) => !/(^|_)key$/.test(k)), recommended_by: rb.names[0], new_people: newPeople(rb), added_to: addedTo(lists), note });
  },
});

// ---------------------------------------------------------------- many at once (the intake page)

export const SEEN_BEFORE_HUB = 'seen before hub';

/** The library, for pages that show it next to other titles. `fields` keeps the rows small. */
export const loadLibrary = (ctx, fields) => loadTitles(ctx, fields);

/** A title's `key`: its normalised name, as titles are matched in SQL (imports). */
export const nameKey = (name) => normalizeName(String(name ?? '').replace(/\s*\(\d{4}\)$/, '')).replace(/ /g, '');

/**
 * Library titles by normalised name, so many titles can be matched in one pass. `matchTitle(index,
 * name, { kind, year })` finds the title with the same name (as media_add_title compares names:
 * case, punctuation and a leading "the" ignored) whose kind and year do not conflict. Unlike the
 * tools it never matches fuzzily, so a long list can't pick a wrong title or stop on a question.
 */
export function titleIndex(titles) {
  const m = new Map();
  for (const t of titles) {
    const k = nameKey(t.name);
    m.set(k, [...(m.get(k) || []), t]);
  }
  return m;
}
export function matchTitle(index, name, { kind, year } = {}) {
  const fits = (index.get(nameKey(name)) || []).filter((t) => (!kind || !t.kind || t.kind === kind) && (!year || !t.year || t.year === year));
  return fits.find((t) => t.year === year) || fits[0];
}

/**
 * Add or update many titles in one write: one load and one putMany.
 * Each item: { name, kind, year?, genres?, runtime_min?, seasons?, status?: 'finished'|'watching'|'watchlist',
 * when?: 'recent'|'earlier', rating? }. Follows media_add_title: no watch is logged (only real
 * viewings are), so watch_count and last_watched are left alone.
 * - finished + recent: finished_date today with date_estimated: true (the date is a guess).
 * - finished + earlier (or a rating alone, for a title not in the library): no finished_date, tagged SEEN_BEFORE_HUB.
 * - watching: started today. watchlist: added to the list; a title already watching or finished keeps its status.
 * - rating: saved unless the title is (still) on the watchlist.
 * An existing title is updated, never duplicated: missing details are filled in (seasons and
 * runtime only when unknown) and genres merged. Titles with nothing to change are not written.
 * Returns { seen, watching, watchlist, rated, saved }.
 */
export async function addTitles(ctx, items) {
  if (items.length > 300) throw new ToolError('Too many titles at once (300 at most).');
  const today = localDate(ctx);
  const index = titleIndex(await loadTitles(ctx));
  const changed = new Map();
  const counts = { seen: 0, watching: 0, watchlist: 0, rated: 0 };
  for (const it of items) {
    const name = String(it.name ?? '').trim();
    if (!name || !['movie', 'tv'].includes(it.kind)) continue;
    const rating = checkRating(it.rating ?? undefined);
    const year = checkYear(it.year);
    const found = matchTitle(index, name, { kind: it.kind, year });
    const status = it.status || (rating !== undefined && !found ? 'finished' : undefined);
    if (!found && !['finished', 'watching', 'watchlist'].includes(status)) continue;
    const current = found ? changed.get(found.id) || found : newTitleRecord(name, it.kind, {}, { status: 'watchlist', added_date: today });
    const c = {};
    let counted = false;
    const moves = status && status !== current.status && !(status === 'watchlist' && found) && !(status === 'watching' && current.status === 'finished');
    if (moves) {
      c.status = status;
      if (status === 'finished') {
        if (it.when === 'recent') {
          if (!current.finished_date) Object.assign(c, { finished_date: today, date_estimated: true });
        } else {
          c.tags = [...new Set([...(current.tags || []), SEEN_BEFORE_HUB])];
        }
        counts.seen++;
      } else if (status === 'watching') {
        if (!current.started_date) c.started_date = today;
        counts.watching++;
      }
      counted = true;
    }
    if (!found && status === 'watchlist') {
      counts.watchlist++;
      counted = true;
    }
    if (rating !== undefined && rating !== current.rating && (c.status || current.status) !== 'watchlist') {
      c.rating = rating;
      if (!counted) counts.rated++;
    }
    if (found && !Object.keys(c).length) continue;
    const meta = metaChanges({ year, genres: it.genres, runtime_min: it.runtime_min, seasons: it.kind === 'tv' ? it.seasons : undefined });
    for (const k of ['seasons', 'runtime_min']) if (current[k] !== undefined) delete meta[k];
    const rec = mergeRecord(current, { ...fillChanges(current, meta), ...c });
    changed.set(rec.id, rec);
    if (!found) index.set(nameKey(name), [...(index.get(nameKey(name)) || []), rec]);
  }
  const saved = await ctx.store.putMany(D, [...changed.values()]);
  return { ...counts, saved: saved.map(view) };
}

// ---------------------------------------------------------------- media_log_watch

/** "Logged Severance S2E3 with Sam. Next: S2E4." plus the rating and one highlight. */
function watchMessage(t, w, out) {
  const at = w.episode !== undefined ? ` S${w.season}E${w.episode}` : w.finished_season ? ` season ${w.season}` : '';
  const n = w.episodes > 1 ? ` (${w.episodes} episodes)` : '';
  const what = out.status_change?.endsWith('-> finished') ? `Finished ${t.name}${at}` : t.kind === 'movie' ? `Watched ${t.name}${w.rewatch ? ' again' : ''}` : `Logged ${t.name}${at}${n}`;
  const next = t.kind !== 'movie' && t.status !== 'finished' && t.next ? `Next: ${t.next}.` : '';
  const rated = w.rating !== undefined ? `Rated ${w.rating}/10${out.previous_rating !== undefined ? ` (was ${out.previous_rating})` : ''}.` : '';
  return [
    `${what}${w.with_whom ? ` with ${w.with_whom}` : ''}.`,
    next,
    rated,
    out.created_title ? `New ${t.kind === 'movie' ? 'movie' : 'show'} added.` : '',
    highlight(
      out.status_change === 'watchlist -> watching' || out.status_change === 'watchlist -> finished' ? 'Off your watchlist' : '',
      t.kind === 'movie' && t.watch_count > 1 ? `The ${ordinal(t.watch_count)} time you've watched it` : '',
    ),
  ].filter(Boolean).join(' ');
}

const logWatch = defineTool({
  name: 'media_log_watch',
  echo: ['logged', 'title'],
  description:
    'Log that the owner watched something: a movie, an episode, several episodes, or a whole season ' +
    '("I just finished Severance season 2, 9 out of 10" -> title "Severance", season 2, finished_season true, rating 9). ' +
    '`title` is a name or id; fuzzy/partial names work, and a new title is created if it is not in the library (pass kind, year, ' +
    'genres and runtime_min from your own knowledge). Updates the title: a movie becomes finished; a show becomes watching with ' +
    'progress moved forward (never backward); finished: true marks the whole series finished; rating (0-10) becomes the ' +
    "title's rating. Rewatches are detected automatically for already-finished titles. date defaults to today in the owner's " +
    'time zone ("last night" -> "yesterday"). Returns a message (what was logged, the next episode, anything notable) and the watch id.',
  input: {
    title: str('Title name or id.'),
    kind: META_INPUT.kind,
    year: META_INPUT.year,
    season: { type: 'integer', description: 'tv: season number.' },
    episode: { type: 'integer', description: 'tv: episode number (the last one watched in this sitting).' },
    episodes: { type: 'integer', description: 'tv: how many episodes this log covers ("binged 4 episodes" -> 4; a whole 8-episode season -> 8). Default 1 when episode is given. Used for hours stats.' },
    finished_season: { type: 'boolean', description: 'tv: they finished `season`.' },
    finished: { type: 'boolean', description: 'Movie: default true (false = only watched part of it). tv: true only when they finished the whole series.' },
    rating: { type: 'number', description: '0-10, one decimal ok (convert "4 stars" to 8). Sets the title rating too.' },
    date: str('YYYY-MM-DD, "today", "yesterday". Default today (owner time zone).'),
    rewatch: { type: 'boolean', description: 'Override automatic rewatch detection.' },
    with: withInput('they watched with'),
    with_whom: str('Older name for with.'),
    trip: tripInput(),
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
    let title = resolveTitle(titles, args.title, { mode: 'upsert', kind: args.kind, year: args.year ?? undefined, newTitle: args.new_title });
    const meta = metaChanges({ year: args.year, platform: args.platform, genres: args.genres, runtime_min: args.runtime_min, seasons: args.seasons });

    let created = false;
    if (!title) {
      const kind = requireKind(args.title, args.kind || (tvHints ? 'tv' : undefined));
      title = newTitleRecord(args.title, kind, meta, { status: 'watchlist', added_date: date });
      created = true;
    } else if (tvHints && title.kind === 'movie') {
      throw new ToolError(`"${title.name}" is stored as a movie, so season/episode don't apply. If it is a show, fix it with media_update_title (kind: "tv") first, or pass the right title.`);
    }

    const prevStatus = created ? undefined : title.status;
    const changes = created ? {} : fillChanges(title, meta);
    const watch = { id: newId('w_'), type: 'watch', date, parent: title.id, title_id: title.id, title_name: title.name, kind: title.kind };
    const people = await withPeople(ctx.store, [D, watch.id], [...splitNames(args.with), ...splitNames(args.with_whom)]);
    const trip = await onTrip(ctx.store, [D, watch.id], args.trip, { day: date });
    let hint;

    if (title.kind === 'movie') {
      const finished = args.finished ?? true;
      const rewatch = args.rewatch ?? prevStatus === 'finished';
      if (finished) {
        changes.status = 'finished';
        if (!rewatch || !title.finished_date) Object.assign(changes, { finished_date: date, date_estimated: null });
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
        if (!title.finished_date || !rewatch) Object.assign(changes, { finished_date: date, date_estimated: null });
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
    Object.assign(watch, prune({ with_whom: people.names.join(', ') || args.with_whom, notes: args.notes }));
    if (changes.status === prevStatus) delete changes.status;
    // Running totals, written in the same batch as the watch.
    changes.watch_count = (title.watch_count || 0) + 1;
    if (!title.last_watched || date > title.last_watched) changes.last_watched = date;

    const [updated, saved] = await putWithPeople(ctx.store, D, [mergeRecord(title, changes), watch], people, trip);
    const newStatus = updated.status;
    const out = prune({
      logged: watchView(saved),
      title: view(updated),
      created_title: created || undefined,
      status_change: prevStatus !== newStatus ? `${prevStatus ?? 'new'} -> ${newStatus}` : undefined,
      previous_rating: rating !== undefined && title.rating !== undefined && title.rating !== rating ? title.rating : undefined,
      new_people: newPeople(people),
      added_to: addedTo(trip),
      hint,
    });
    out.message = watchMessage(out.title, saved, out);
    return out;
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
    rating: { type: 'number', description: '0-10 (one decimal ok)' },
    notes: str('Optional short review, appended to the title notes.'),
  },
  required: ['title', 'rating'],
  handler: async (args, ctx) => {
    const title = resolveTitle(await loadTitles(ctx), args.title);
    const rating = checkRating(args.rating);
    const changes = { rating, rated_date: localDate(ctx) };
    if (args.notes) changes.notes = title.notes ? `${title.notes}\n${args.notes}` : args.notes;
    const saved = await saveTitle(ctx, title, changes);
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
    'rating, platform, owned (formats they own it in), genres/tags (replace the whole list), notes (replace), priority, progress (season/episode, e.g. "I\'m on ' +
    'season 3 episode 2 of X"), rename, or fix kind/year. Name can be partial/fuzzy or an id. Set rating or platform to null to ' +
    'clear it. Returns the updated title and which fields changed.',
  input: {
    title: str('Title name or id.'),
    name: str('Rename to this.'),
    ...META_INPUT,
    ...WORKS_INPUT,
    status: { type: 'string', enum: STATUSES },
    rating: { type: ['number', 'null'], description: '0-10 (one decimal ok), or null to clear.' },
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
    if (args.name) Object.assign(changes, { name: args.name.trim(), key: nameKey(args.name.trim()) });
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
    if (args.recommended_by !== undefined && args.added_from === undefined) changes.added_from = args.recommended_by ? `recommended by ${args.recommended_by.trim()}` : null;
    const linksAsked = args.series !== undefined || args.tmdb_id !== undefined;
    if (!Object.keys(changes).length && !linksAsked) throw new ToolError('Nothing to update: pass at least one field to change (status, rating, platform, genres, notes, season/episode, based_on, series...).');
    const rb = await recommendedBy(ctx.store, [D, title.id], args.recommended_by);
    const rec = mergeRecord(title, changes);
    const works = await worksChanges(ctx.store, rec, args);
    const [saved] = await putWithPeople(ctx.store, D, [rec], rb, ...works);
    return prune({ title: view(saved), changed: Object.keys(changes).filter((k) => !k.endsWith('_date') && !/(^|_)key$/.test(k)), new_people: newPeople(rb) });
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
      const title = await ctx.store.get(D, w.title_id);
      if (title) {
        // Keep the title's running totals: one fewer watch, and the latest of the others.
        const [latest] = await ctx.store.children(D, title.id, { type: 'watch', where: { id: { ne: w.id } }, fields: [], limit: 1 });
        await saveTitle(ctx, title, { watch_count: Math.max(0, (title.watch_count || 1) - 1) || null, last_watched: latest?.date ?? null });
      }
      await ctx.store.remove(D, w.id);
      return { removed: 'watch', watch: watchView(w) };
    }
    const title = resolveTitle(await loadTitles(ctx), args.title);
    // A title's watches, a page at a time (a long show can have hundreds), then the title itself.
    const PAGE = 400;
    let removed = 0;
    for (;;) {
      const ids = (await ctx.store.children(D, title.id, { type: 'watch', fields: [], limit: PAGE })).map((w) => w.id);
      const last = ids.length < PAGE;
      await ctx.store.removeMany(D, last ? [...ids, title.id] : ids);
      removed += ids.length;
      if (last) break;
    }
    return { removed: 'title', title: shortRef(title), watch_logs_removed: removed };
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
  if (f.owned !== undefined && !ownedMatches(t, f.owned)) return false;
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
    'creators, cast, notes, owned formats) and filters (kind, status, genre, platform, tag, min_rating, owned), and/or titles watched within a date ' +
    'range. Use for "have I seen X?", "what sci-fi have I rated 8+?", "what did Sam recommend?", "what do we own on Blu-ray?" (owned "blu-ray"). Returns titles with rating, ' +
    'status, progress, last_watched and watch_count. Default limit 25.',
  input: {
    query: str('Free text.'),
    ...FILTER_INPUT,
    status: { type: 'string', enum: STATUSES },
    tag: str('Tag to filter by.'),
    owned: { type: ['string', 'boolean'], description: 'Only titles owned in this format ("blu-ray", "4k", "dvd", "digital"); true for owned in any format, false for not owned.' },
    min_rating: { type: 'number', description: '0-10' },
    watched_since: str('Only titles with a watch on/after this day (YYYY-MM-DD).'),
    watched_until: str('Only titles with a watch on/before this day (YYYY-MM-DD).'),
    sort: { type: 'string', enum: ['relevance', 'recent', 'rating', 'name', 'added'], description: 'Default relevance with a query, else recent (last watched / added).' },
    limit: { type: 'integer', description: 'Default 25.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const since = args.watched_since ? parseDay(args.watched_since, ctx, 'watched_since') : undefined;
    const until = args.watched_until ? parseDay(args.watched_until, ctx, 'watched_until') : undefined;
    const [titles, watched] = await Promise.all([
      loadTitles(ctx),
      // Titles with a watch in the range: one row per title, counted in SQL.
      since || until ? ctx.store.group(D, { type: 'watch', since, until, by: 'title_id' }) : null,
    ]);
    let pool = titles.filter((t) => passesFilters(t, { ...args, min_rating: args.min_rating }));
    if (watched) {
      const ids = new Set(watched.map((g) => g.key));
      pool = pool.filter((t) => ids.has(t.id));
    }

    const scores = new Map();
    const query = args.query?.trim();
    if (query) {
      const text = search(pool, { query, fields: ['name', 'genres', 'tags', 'creators', 'cast', 'notes', 'platform', 'owned', 'added_from'], limit: 100000 });
      for (const r of text) scores.set(r.id, r._score * 0.9);
      for (const t of pool) {
        const s = nameScore(query, t.name);
        if (s >= 0.5 && s > (scores.get(t.id) ?? 0)) scores.set(t.id, s);
      }
      pool = pool.filter((t) => scores.has(t.id));
    }

    const sort = args.sort || (query ? 'relevance' : 'recent');
    const recency = (t) => t.last_watched || t.added_date || t.created_at || '';
    const cmp = {
      relevance: (a, b) => scores.get(b.id) - scores.get(a.id) || recency(b).localeCompare(recency(a)),
      recent: (a, b) => recency(b).localeCompare(recency(a)),
      rating: (a, b) => (b.rating ?? -1) - (a.rating ?? -1) || recency(b).localeCompare(recency(a)),
      name: (a, b) => normalizeName(a.name).localeCompare(normalizeName(b.name)),
      added: (a, b) => (b.added_date || b.created_at).localeCompare(a.added_date || a.created_at),
    }[sort];
    pool.sort(cmp);
    const limit = args.limit ?? 25;
    return prune({
      total: pool.length,
      showing: pool.length > limit ? `${limit} of ${pool.length}; pass limit for more` : undefined,
      results: pool.slice(0, limit).map((t) => (query ? { ...searchRow(t), match: +scores.get(t.id).toFixed(2) } : searchRow(t))),
    });
  },
});

/** A title as a search result: what "have I seen it / how did I rate it" needs. */
function searchRow(t) {
  return prune({
    id: t.id,
    name: t.name,
    kind: t.kind,
    year: t.year,
    status: t.status,
    rating: t.rating,
    genres: t.genres,
    platform: t.platform,
    owned: t.owned,
    progress: t.kind === 'tv' && t.status !== 'finished' ? progressLabel(t.progress) : undefined,
    added_from: t.added_from,
    last_watched: t.last_watched,
    watch_count: t.watch_count || undefined,
  });
}

// ---------------------------------------------------------------- media_watchlist

const watchlist = defineTool({
  name: 'media_watchlist',
  description:
    'What the owner is currently watching and what is on their watchlist. "What was I watching?" / "where did I leave off ' +
    'in X?" -> the watching section: in-progress shows with progress (e.g. "S2E5"), next episode and last_watched, most ' +
    'recent first. "What\'s on my list?" -> the watchlist section. Filters: kind, genre, platform. Sort the watchlist by ' +
    'priority (default), added, name, year or runtime. Returns { counts, watching, paused, watchlist, more? }: counts are ' +
    'the full section sizes; each section shows up to `limit` titles (default 10; "more" says when a section is cut).',
  input: {
    status: { type: 'string', enum: ['all', 'watching', 'watchlist', 'paused'], description: 'Which section(s). Default all.' },
    ...FILTER_INPUT,
    sort: { type: 'string', enum: ['priority', 'added', 'name', 'year', 'runtime'], description: 'Watchlist order. Default priority, then newest added.' },
    limit: { type: 'integer', description: 'Per section. Default 10.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const titles = await loadTitles(ctx);
    const today = localDate(ctx);
    const want = args.status && args.status !== 'all' ? [args.status] : ['watching', 'paused', 'watchlist'];
    const limit = args.limit ?? 10;
    const added = (t) => t.added_date || t.created_at || '';
    const prio = (t) => ({ high: 0, normal: 1, low: 2 })[t.priority || 'normal'];
    const byRecent = (a, b) => (b.last_watched || b.started_date || added(b)).localeCompare(a.last_watched || a.started_date || added(a));
    const wlSort = {
      priority: (a, b) => prio(a) - prio(b) || added(b).localeCompare(added(a)),
      added: (a, b) => added(b).localeCompare(added(a)),
      name: (a, b) => normalizeName(a.name).localeCompare(normalizeName(b.name)),
      year: (a, b) => (b.year ?? 0) - (a.year ?? 0),
      runtime: (a, b) => (a.runtime_min ?? 1e9) - (b.runtime_min ?? 1e9),
    }[args.sort || 'priority'];

    const out = { counts: {} };
    const more = [];
    for (const status of want) {
      const items = titles.filter((t) => t.status === status && passesFilters(t, { kind: args.kind, genre: args.genre, platform: args.platform }));
      items.sort(status === 'watchlist' ? wlSort : byRecent);
      out.counts[status] = items.length;
      out[status] = items.slice(0, limit).map((t) => (status === 'watchlist' ? listRow(t) : inProgressRow(t, today)));
      if (items.length > limit) more.push(`${status}: showing ${limit} of ${items.length}`);
    }
    if (more.length) out.more = `${more.join('; ')}. Pass status and a bigger limit for more.`;
    return out;
  },
});

/** A watching/paused title: where they are and what's next. */
function inProgressRow(t, today) {
  return prune({
    id: t.id,
    name: t.name,
    kind: t.kind,
    progress: t.kind === 'tv' ? progressLabel(t.progress) : undefined,
    next: nextUp(t),
    platform: t.platform,
    rating: t.rating,
    last_watched: t.last_watched,
    days_since_watched: t.last_watched ? daysBetween(t.last_watched, today) : undefined,
  });
}

/** A watchlist title: enough to choose from. */
function listRow(t) {
  return prune({
    id: t.id,
    name: t.name,
    kind: t.kind,
    year: t.year,
    genres: t.genres,
    platform: t.platform,
    owned: t.owned,
    runtime_min: t.runtime_min,
    priority: t.priority && t.priority !== 'normal' ? t.priority : undefined,
    added_from: t.added_from,
  });
}

// ---------------------------------------------------------------- media_history

const history = defineTool({
  name: 'media_history',
  description:
    'What the owner watched in a period, newest first: "what did I watch this week/last month?", "when did I last watch X?". ' +
    'since/until are days in the owner\'s time zone (YYYY-MM-DD, "today", "yesterday", "N days ago"); default the last 30 days, ' +
    'or all time when `title` is given. Filters: kind, title, with_whom, genre (of the title: "comedy" also matches "dark comedy"), min_rating (their rating of the title). Returns { since, until, summary {watches, movies, ' +
    'episodes, titles} (for the whole period), watches[] (newest first, up to `limit`, default 25; `showing` says when ' +
    'there are more), each { id (usable with media_remove), date, title, ep like "S2E5", rating, with_whom... } }.',
  input: {
    since: str('First day (inclusive).'),
    until: str('Last day (inclusive). Default today.'),
    kind: FILTER_INPUT.kind,
    title: str('Only this title (name or id).'),
    with_whom: str('Only watches with this person.'),
    genre: FILTER_INPUT.genre,
    min_rating: { type: 'number', description: '0-10: only titles they rated at least this.' },
    limit: { type: 'integer', description: 'Rows to list. Default 25.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    let title;
    if (args.title) title = resolveTitle(await loadTitles(ctx), args.title);
    const until = parseDay(args.until, ctx, 'until');
    const since = args.since ? parseDay(args.since, ctx, 'since') : title ? undefined : addDays(localDate(ctx), -29);
    if (since && since > until) throw new ToolError(`since (${since}) is after until (${until}).`);
    const limit = Math.max(1, args.limit ?? 25);
    // Genre and rating belong to the title: filtered in SQL through each watch's parent.
    const parentWhere = {};
    if (args.genre) parentWhere.genres = { has_contains: canonGenre(args.genre) };
    if (args.min_rating !== undefined) parentWhere.rating = { gte: checkRating(args.min_rating, 'min_rating') };
    const q = { type: 'watch', since, until, parent: title?.id, where: args.kind ? { kind: args.kind } : undefined, parentWhere };

    let rows;
    let summary;
    if (args.with_whom) {
      // Watches linked to that person; for a name that is no person, watches mentioning it.
      const who = fold(args.with_whom);
      const linked = await recordsWith(ctx.store, args.with_whom, { domain: D, type: 'watch', since, until, limit: 200 });
      let found = (linked ?? (await ctx.store.find(D, { ...q, text: args.with_whom, limit: 200 })).filter((w) => fold(w.with_whom).includes(who)))
        .filter((w) => (!title || w.title_id === title.id) && (!args.kind || w.kind === args.kind));
      if (linked && Object.keys(parentWhere).length) {
        const ok = new Set((await ctx.store.getMany(D, found.map((w) => w.title_id), { fields: ['genres', 'rating'] }))
          .filter((t) => (!args.genre || genreMatches(t.genres, args.genre)) && (args.min_rating === undefined || t.rating >= args.min_rating)).map((t) => t.id));
        found = found.filter((w) => ok.has(w.title_id));
      }
      rows = found.slice(0, limit);
      summary = {
        watches: found.length,
        movies: found.filter((w) => w.kind === 'movie').length,
        episodes: found.filter((w) => w.kind === 'tv').reduce((n, w) => n + (w.episodes ?? 1), 0),
        titles: new Set(found.map((w) => w.title_id)).size,
      };
    } else {
      // The rows to show, and totals for the whole period computed in SQL.
      const [listed, byKind, byTitle] = await Promise.all([
        title ? ctx.store.children(D, title.id, { ...q, limit }) : ctx.store.list(D, { ...q, limit }),
        ctx.store.group(D, { ...q, by: 'kind', sum: ['episodes'], avg: ['episodes'] }),
        title ? null : ctx.store.group(D, { ...q, by: 'title_id' }),
      ]);
      rows = listed;
      const kindRow = (k) => byKind.find((g) => g.key === k);
      summary = {
        watches: byKind.reduce((n, g) => n + g.count, 0),
        movies: kindRow('movie')?.count ?? 0,
        episodes: kindRow('tv') ? episodesOf(kindRow('tv')) : 0,
        titles: title ? (byKind.length ? 1 : 0) : byTitle.length,
      };
    }
    // Current names, in case a title was renamed after the watch was logged.
    const names = title
      ? new Map([[title.id, title.name]])
      : new Map((await ctx.store.getMany(D, rows.map((w) => w.title_id), { fields: ['name'] })).map((t) => [t.id, t.name]));
    return prune({
      since,
      until,
      summary,
      showing: summary.watches > rows.length ? `${rows.length} of ${summary.watches}; pass limit or a shorter period for more` : undefined,
      watches: rows.map((w) => watchRow(w, names.get(w.title_id))),
    });
  },
});

// ---------------------------------------------------------------- media_stats

/**
 * Viewing streaks from store.runs(): runs of consecutive days with a watch, found in SQL over the
 * whole period, so nothing is loaded per day and deleting or re-dating a watch is reflected at once.
 * The current streak is the latest run if it reaches `end` (or the day before: today may not be over).
 */
function streaks(runs, end) {
  if (!runs) return { current_days: 0, longest_days: 0 };
  const current = runs.last.last >= addDays(end, -1) ? runs.last.days : 0;
  return prune({ current_days: current, longest_days: runs.longest.days, longest_ended: runs.longest.last });
}

const STAT_FIELDS = ['name', 'kind', 'year', 'status', 'rating', 'genres', 'platform', 'runtime_min', 'owned'];
const avg1 = (xs) => (xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) : undefined);

/** Counts for ratings 0..10 (8.5 counts as 8), with the average and spread (standard deviation), from [rating, count] pairs. */
function ratingSpread(pairs) {
  const n = pairs.reduce((s, [, c]) => s + c, 0);
  if (!n) return undefined;
  const mean = pairs.reduce((s, [r, c]) => s + r * c, 0) / n;
  const histogram = Array(11).fill(0);
  for (const [r, c] of pairs) histogram[Math.min(10, Math.max(0, Math.floor(r)))] += c;
  const spread = Math.sqrt(pairs.reduce((s, [r, c]) => s + c * (r - mean) ** 2, 0) / n);
  return { rated: n, average: +mean.toFixed(1), spread: +spread.toFixed(1), histogram };
}

/** Each title's watches and episodes from group() rows keyed by title (rows of the same title add up). */
function perTitle(rows, keyOf = (g) => g.key) {
  const m = new Map();
  for (const g of rows) {
    const e = m.get(keyOf(g)) || { watches: 0, episodes: 0 };
    e.watches += g.count;
    e.episodes += episodesOf(g);
    m.set(keyOf(g), e);
  }
  return m;
}

/** Minutes watched: a movie's runtime per watch, a show's episode runtime per episode. 0 when the runtime is unknown. */
const minutesOf = (t, e) => (t?.runtime_min ? t.runtime_min * (t.kind === 'movie' ? e.watches : e.episodes) : 0);

/**
 * Viewing numbers for a period (days YYYY-MM-DD, both optional, inclusive), all from the watch
 * log in SQL: per kind; per month and title over the last 12 months of the period (watches and
 * hours by month); per title over the whole period when it is longer; rewatches per title; the
 * ratings given on watches; and streaks. Runtimes, names and genres come from the titles:
 * pass the catalog as `titles` when it is loaded already, else only the titles watched are read.
 * Six or seven queries; rows grow with the titles watched, not with the watches.
 */
export async function watchingStats(ctx, { since, until, kind, titles } = {}) {
  const today = localDate(ctx);
  const end = until && until < today ? until : today;
  const q = { type: 'watch', since, until, where: kind ? { kind } : undefined };
  // By month: the last 12 months of the period, one row per month and title watched in it.
  const [y, m] = end.split('-').map(Number);
  const monthStart = new Date(Date.UTC(y, m - 12, 1)).toISOString().slice(0, 10);
  const longer = !since || since < monthStart; // the period reaches past those 12 months
  const eps = { sum: ['episodes'], avg: ['episodes'] };
  const [byKind, byTitle, pairs, rewatched, rated, runs] = await Promise.all([
    ctx.store.group(D, { ...q, by: 'kind', ...eps }),
    longer ? ctx.store.group(D, { ...q, by: 'title_id', ...eps }) : null,
    ctx.store.group(D, { ...q, since: longer ? monthStart : since, by: ['month', 'title_id'], ...eps }),
    ctx.store.group(D, { ...q, where: { ...q.where, rewatch: 1 }, by: 'title_id' }),
    ctx.store.group(D, { ...q, where: { ...q.where, rating: { exists: true } }, by: 'rating' }),
    ctx.store.runs(D, { ...q, until: end }),
  ]);
  const watched = longer ? perTitle(byTitle) : perTitle(pairs, (g) => g.key[1]);
  const byId = new Map(
    (titles ?? (await ctx.store.getMany(D, [...watched.keys(), ...rewatched.map((g) => g.key)], { fields: STAT_FIELDS }))).map((t) => [t.id, t]),
  );

  let minutes = 0;
  let unknown = 0;
  const genres = new Map();
  for (const [id, e] of watched) {
    const t = byId.get(id);
    const min = minutesOf(t, e);
    minutes += min;
    if (!min) unknown += e.watches;
    for (const g of t?.genres || []) {
      const x = genres.get(g) || { genre: g, titles: 0, watched: 0, ratings: [] };
      x.titles++;
      x.watched += t.kind === 'movie' ? e.watches : e.episodes;
      if (typeof t.rating === 'number') x.ratings.push(t.rating);
      genres.set(g, x);
    }
  }
  const months = new Map();
  for (const g of pairs) {
    const [month, id] = g.key;
    const x = months.get(month) || { watches: 0, minutes: 0 };
    x.watches += g.count;
    x.minutes += minutesOf(byId.get(id), { watches: g.count, episodes: episodesOf(g) });
    months.set(month, x);
  }
  const kindRow = (k) => byKind.find((g) => g.key === k);
  const label = (id) => (byId.get(id) ? `${byId.get(id).name}${byId.get(id).year ? ` (${byId.get(id).year})` : ''}` : id);

  return prune({
    watches: byKind.reduce((n, g) => n + g.count, 0),
    movies: kindRow('movie')?.count ?? 0,
    episodes: kindRow('tv') ? episodesOf(kindRow('tv')) : 0,
    titles: watched.size,
    rewatches: rewatched.reduce((n, g) => n + g.count, 0),
    hours_estimate: Math.round(minutes / 6) / 10,
    watches_without_runtime: unknown,
    by_month: Object.fromEntries([...months].map(([k, x]) => [k, x.watches])),
    hours_by_month: Object.fromEntries([...months].filter(([, x]) => x.minutes).map(([k, x]) => [k, Math.round(x.minutes / 6) / 10])),
    ratings: ratingSpread(rated.map((g) => [g.key, g.count])),
    genres: [...genres.values()]
      .sort((a, b) => b.watched - a.watched || b.titles - a.titles)
      .slice(0, 6)
      .map((x) => prune({ genre: x.genre, titles: x.titles, watched: x.watched, avg_rating: avg1(x.ratings) })),
    most_rewatched: [...rewatched].sort((a, b) => b.count - a.count).slice(0, 5).map((g) => ({ title: label(g.key), rewatches: g.count })),
    streaks: streaks(runs, end),
  });
}

/**
 * A few numbers for a recap of a period: watches, movies, episodes, hours, the best-rated titles
 * watched and the most watched. Two queries; rows: the titles watched in the period.
 */
export async function watchingSummary(ctx, { since, until } = {}) {
  const byTitle = await ctx.store.group(D, { type: 'watch', since, until, by: 'title_id', sum: ['episodes'], avg: ['episodes'] });
  const titles = await ctx.store.getMany(D, byTitle.map((g) => g.key), { fields: STAT_FIELDS });
  const watched = perTitle(byTitle);
  const rows = titles.map((t) => ({ t, ...watched.get(t.id) }));
  const name = (t) => (t.year ? `${t.name} (${t.year})` : t.name);
  const most = [...rows].sort((a, b) => (b.t.kind === 'movie' ? b.watches : b.episodes) - (a.t.kind === 'movie' ? a.watches : a.episodes))[0];
  return prune({
    watches: byTitle.reduce((n, g) => n + g.count, 0),
    movies: rows.filter((r) => r.t.kind === 'movie').reduce((n, r) => n + r.watches, 0),
    episodes: rows.filter((r) => r.t.kind === 'tv').reduce((n, r) => n + r.episodes, 0),
    titles: rows.length,
    hours_estimate: Math.round(rows.reduce((n, r) => n + minutesOf(r.t, r), 0) / 6) / 10,
    best: rows.filter((r) => typeof r.t.rating === 'number').sort((a, b) => b.t.rating - a.t.rating).slice(0, 3).map((r) => `${name(r.t)}: ${r.t.rating}`),
    most_watched: most && most.t.kind === 'tv' && most.episodes > 1 ? `${name(most.t)}: ${most.episodes} episodes` : most && most.watches > 1 ? `${name(most.t)}: ${most.watches} times` : undefined,
  });
}

const stats = defineTool({
  name: 'media_stats',
  description:
    'Numbers about the owner\'s viewing: the library (titles by kind and status; ratings: average, histogram 0-10, top and lowest rated; ' +
    'genres with count and average rating, genres_by_rating; platforms) and `watching` for the period (default all time; year, or since/until ' +
    'as YYYY-MM-DD): watches, movies, episodes, rewatches, estimated hours (runtime_min x watches or episodes), by_month and hours_by_month ' +
    '(the last 12 months of the period), ratings given in the period (average, spread, histogram), top genres watched, most_rewatched, ' +
    'and viewing streaks (consecutive days with a watch). For "my year in watching" pass year.',
  input: {
    year: { type: 'integer', description: 'A calendar year, e.g. 2025 (instead of since/until).' },
    since: str('First day (inclusive).'),
    until: str('Last day (inclusive).'),
    kind: FILTER_INPUT.kind,
  },
  readOnly: true,
  handler: async (args, ctx) => {
    if (args.year !== undefined && (args.since || args.until)) throw new ToolError('Pass year, or since/until, not both.');
    if (args.year !== undefined && (args.year < 1900 || args.year > 2100)) throw new ToolError(`year must be a 4-digit year, got ${args.year}`);
    const since = args.year ? `${args.year}-01-01` : args.since ? parseDay(args.since, ctx, 'since') : undefined;
    const until = args.year ? `${args.year}-12-31` : args.until ? parseDay(args.until, ctx, 'until') : undefined;
    if (since && until && since > until) throw new ToolError(`since (${since}) is after until (${until}).`);
    const all = await loadTitles(ctx, STAT_FIELDS);
    const watching = await watchingStats(ctx, { since, until, kind: args.kind, titles: all });
    const titles = args.kind ? all.filter((t) => t.kind === args.kind) : all;

    const count = (arr, key) => arr.reduce((m, x) => ((m[key(x)] = (m[key(x)] || 0) + 1), m), {});
    const rated = titles.filter((t) => typeof t.rating === 'number');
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
      .map((e) => prune({ genre: e.genre, titles: e.titles, avg_rating: avg1(e.ratings) }));
    const byRating = [...genres.values()]
      .filter((e) => e.ratings.length >= 3)
      .map((e) => ({ genre: e.genre, avg_rating: avg1(e.ratings), rated: e.ratings.length }))
      .sort((a, b) => b.avg_rating - a.avg_rating || b.rated - a.rated)
      .slice(0, 5);
    const spread = ratingSpread(rated.map((t) => [t.rating, 1]));

    return prune({
      period: prune({ since, until }),
      library: { titles: titles.length, by_kind: count(titles, (t) => t.kind), by_status: count(titles, (t) => t.status) },
      ratings: prune({
        ...spread,
        top_rated: [...rated].sort((a, b) => b.rating - a.rating).slice(0, 10).map(shortRef),
        lowest_rated: rated.length > 10 ? [...rated].sort((a, b) => a.rating - b.rating).slice(0, 5).map(shortRef) : undefined,
      }),
      genres: topGenres,
      genres_by_rating: byRating,
      platforms: count(titles.filter((t) => t.platform), (t) => t.platform),
      owned: ownedCounts(titles),
      watching,
    });
  },
});

/** Titles owned per format ({ 'blu-ray': 12, dvd: 4 }), or undefined when none are. */
function ownedCounts(titles) {
  const out = {};
  for (const t of titles) for (const f of t.owned || []) out[f] = (out[f] || 0) + 1;
  return Object.keys(out).length ? out : undefined;
}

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

/**
 * What the owner already has, for titles Claude is thinking of suggesting. A name matches like
 * media_log_watch does (fuzzy, "(year)" as a hint); a near miss is reported as `maybe`.
 */
function checkNames(titles, names) {
  return [].concat(names).slice(0, 25).map((ref) => {
    const raw = String(ref ?? '').trim();
    const m = raw.match(/^(.*\S)\s*\((\d{4})\)$/);
    const name = m ? m[1] : raw;
    const year = m ? Number(m[2]) : undefined;
    const scored = titles
      .filter((t) => !year || !t.year || t.year === year)
      .map((t) => ({ t, s: nameScore(name, t.name) }))
      .sort((a, b) => b.s - a.s);
    const best = scored[0];
    if (!best || best.s < 0.8) return { title: raw, have: false };
    const t = best.t;
    const out = prune({
      title: raw,
      have: best.s >= AUTO_MATCH ? true : undefined,
      maybe: best.s < AUTO_MATCH ? label(t) : undefined,
      name: best.s >= AUTO_MATCH && normalizeName(t.name) !== normalizeName(name) ? label(t) : undefined,
      status: t.status,
      rating: t.rating,
      last_watched: t.last_watched,
    });
    return out;
  });
}

const recommend = defineTool({
  name: 'media_recommend',
  description:
    'Get what you need to recommend something to watch ("what should I watch tonight?", "something light under 2 hours", ' +
    '"a show to watch with Alex", "the movie of a book I loved"). Returns one taste profile shared with books_recommend (genres and creators weighted by their ratings of shows, movies AND books; loved titles >= 8, ' +
    'loved books, disliked <= 4, dropped), the best-fitting watchlist candidates (with reasons, e.g. adapts a book they loved; read_first when the book is on their reading list), ' +
    'from_books (screen versions of books they loved), next_in_series (franchises), shows in progress to continue, optional ' +
    'rewatch candidates, recently watched titles, and `guidance`. It does not list the whole library: to suggest something ' +
    'new, pass the titles you are considering as `check` and the hub says which the owner already has, rated or dropped ' +
    '(`check` alone, without other arguments, returns only that answer). You make the picks: follow the guidance. Give at ' +
    'most 3 (a safe bet from their list, a good fit for the mood, optionally something new, marked as new), one line each ' +
    'tied to their own ratings or history. Filters: kind, genre, platform, max_runtime_min (movie length or episode length; ' +
    'titles with unknown runtime/platform are kept and flagged); mood and with_whom boost matching titles.',
  input: {
    mood: str('Free text, e.g. "light and funny", "mind-bending", "something to cry to".'),
    ...FILTER_INPUT,
    max_runtime_min: { type: 'integer', description: '"under 2 hours" -> 120; for tv this is episode length.' },
    with_whom: str('Watching with someone, e.g. "Alex" or "kids".'),
    include_rewatch: { type: 'boolean', description: 'Also return highly rated titles not watched in 6+ months.' },
    check: list('Titles you are considering suggesting, e.g. ["Arrival (2016)", "The Bear"]. The answer says for each whether the owner already has it, its status, rating and when they last watched it.'),
    limit: { type: 'integer', description: 'Max watchlist candidates. Default 8.' },
  },
  readOnly: true,
  handler: async (args, ctx) => {
    const titles = await loadTitles(ctx);
    const checkList = args.check === undefined ? undefined : toList(args.check);
    const checked = checkList?.length ? checkNames(titles, checkList) : undefined;
    const onlyCheck = checked && Object.keys(args).every((k) => k === 'check' || k === 'limit');
    if (onlyCheck) {
      return {
        check: checked,
        guidance: 'have: true means it is already in their library (see status and rating): do not present it as new, and skip anything dropped or rated 4 or lower. maybe: a close name, confirm it is a different title. have: false is not in the library.',
      };
    }

    const today = localDate(ctx);
    const [{ books, pairs }, members] = await Promise.all([loadShelves(ctx.store, { titles }), seriesOf(ctx.store, D)]);
    const profile = tasteProfile({ books, titles });
    const { affinity } = profile;
    const pairOf = new Map(pairs.map((p) => [p.title.id, p]));
    const byTitleId = new Map(titles.map((t) => [t.id, t]));
    const series = nextInSeries(members, byTitleId, { done: (t) => t.status === 'finished', when: (t) => t.finished_date || t.last_watched });
    const nextIds = new Map(series.filter((x) => x.next).map((x) => [x.next.id, x]));
    const filters = { kind: args.kind, genre: args.genre, platform: args.platform, max_runtime_min: args.max_runtime_min };
    const fits = (t) => passesFilters(t, filters, { lenientUnknown: true });
    const flags = (t) => prune({
      runtime_unknown: args.max_runtime_min !== undefined && t.runtime_min === undefined ? true : undefined,
      platform_unknown: args.platform && !t.platform ? true : undefined,
    });
    const mood = moodGenres(args.mood);
    const moodWords = (args.mood || '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3);
    const who = args.with_whom ? fold(args.with_whom).trim() : undefined;

    const loved = titles.filter((t) => t.rating >= 8).sort((a, b) => b.rating - a.rating);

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
        if (who && [t.added_from, t.notes, ...(t.tags || [])].some((x) => x && fold(x).includes(who))) {
          score += 1.5;
          reasons.push(`mentions ${args.with_whom}`);
        }
        const creator = lovedCreatorOf(profile.lovedCreators, t.creators);
        if (creator) {
          score += 1;
          reasons.push(`from ${creator.name} (${creator.of}, rated ${creator.rating})`);
        }
        // Across books: the screen version of a book they loved, or of one they may want to read first.
        const p = pairOf.get(t.id);
        let readFirst;
        if (p?.book?.rating >= 8) {
          score += 1.5;
          reasons.push(`adapts ${bookLabel(p.book, false)}, a book they rated ${p.book.rating}`);
        } else if (p && (!p.book || ['to_read', 'reading'].includes(p.book.status))) {
          readFirst = p.book ? `${bookLabel(p.book, false)} (${p.book.status === 'reading' ? 'reading it now' : 'on their reading list'})` : `${p.based_on} (not read yet)`;
        }
        const next = nextIds.get(t.id);
        if (next) {
          score += 1.5;
          reasons.push(`next in ${next.series} after ${titleLabel(next.last, false)}${next.last.rating !== undefined ? `, rated ${next.last.rating}` : ''}`);
        }
        return { t, score, reasons, readFirst };
      })
      .sort((a, b) => b.score - a.score);
    const candidate = ({ t, score, reasons, readFirst }) => prune({
      id: t.id, name: t.name, kind: t.kind, year: t.year, genres: t.genres, platform: t.platform, runtime_min: t.runtime_min,
      score: +score.toFixed(1), reasons, read_first: readFirst, ...flags(t),
    });
    const fromBooks = pairs
      .filter((p) => p.book?.rating >= 8 && !['finished', 'dropped'].includes(p.title.status))
      .slice(0, 5)
      .map((p) => ({ name: titleLabel(p.title, false), status: p.title.status, book: bookLabel(p.book) }));

    const continueWatching = titles
      .filter((t) => (t.status === 'watching' || t.status === 'paused') && passesFilters(t, { kind: args.kind, platform: args.platform }, { lenientUnknown: true }))
      .sort((a, b) => (b.last_watched || '').localeCompare(a.last_watched || ''))
      .slice(0, 5)
      .map((t) => prune({ name: t.name, status: t.status === 'paused' ? 'paused' : undefined, next: nextUp(t), genres: t.genres, rating: t.rating, days_since_watched: t.last_watched ? daysBetween(t.last_watched, today) : undefined }));

    const recentCut = addDays(today, -30);
    const recent = titles
      .filter((t) => t.last_watched >= recentCut)
      .sort((a, b) => b.last_watched.localeCompare(a.last_watched))
      .slice(0, 10)
      .map((t) => prune({ name: t.name, rating: t.rating, last_watched: t.last_watched }));

    let rewatch;
    if (args.include_rewatch) {
      const cut = addDays(today, -180);
      rewatch = titles
        .filter((t) => t.status === 'finished' && t.rating >= 8 && fits(t) && (!t.last_watched || t.last_watched < cut))
        .sort((a, b) => b.rating - a.rating)
        .slice(0, 5)
        .map((t) => prune({ ...shortRef(t), last_watched: t.last_watched, ...flags(t) }));
    }

    let withWhom;
    if (who) {
      // Watches with that person (linked), or mentioning the name when it is no person.
      const fields = ['title_id', 'title_name', 'with_whom'];
      const linked = await recordsWith(ctx.store, args.with_whom, { domain: D, type: 'watch', fields, limit: 50 });
      const found = linked ?? (await ctx.store.find(D, { type: 'watch', text: args.with_whom, limit: 50, fields })).filter((w) => fold(w.with_whom).includes(who));
      const byId = new Map(titles.map((t) => [t.id, t]));
      const seen = new Set();
      withWhom = [];
      for (const w of found) {
        if (seen.has(w.title_id)) continue;
        seen.add(w.title_id);
        const t = byId.get(w.title_id);
        withWhom.push(prune({ name: t?.name ?? w.title_name, date: w.date, rating: t?.rating }));
        if (withWhom.length >= 8) break;
      }
    }

    const brief = (t) => prune({ name: t.name, kind: t.kind, year: t.year, rating: t.rating, genres: t.genres });
    const taste = {
      top_genres: profile.top_genres.slice(0, 6),
      top_creators: profile.top_creators,
      loved: loved.slice(0, 10).map(brief),
      loved_books: books.filter((b) => b.rating >= 8).sort((a, b) => b.rating - a.rating).slice(0, 5).map((b) => bookLabel(b)),
      disliked: titles.filter((t) => t.rating <= 4).sort((a, b) => a.rating - b.rating).slice(0, 5).map(brief),
      dropped: titles.filter((t) => t.status === 'dropped').slice(0, 5).map((t) => t.name),
      rated_count: titles.filter((t) => typeof t.rating === 'number').length,
      library_size: titles.length,
    };

    const thin = taste.rated_count < 5;
    const guidance = [
      'Pick 3-5 things to watch and give one line each on why, tied to their ratings or the request.',
      'Mix: the best-fitting watchlist_candidates (score is a rough guide; read the reasons), continue_watching if it fits the mood, and 1-2 new titles from your own knowledge that resemble taste.loved and taste.top_genres.',
      checked
        ? 'check says which of your ideas they already have: never present one with have: true as new.'
        : 'Before suggesting a title from your own knowledge as new, call media_recommend with check: [those titles] (or media_search) to make sure it is not already in their library.',
      'Avoid anything like taste.disliked or taste.dropped, and recently_watched unless they ask for a repeat.',
      'taste covers their books too: the movie or show of a book they loved (from_books, or one you know of for taste.loved_books) is a strong pick; for a pick with read_first, mention they may want to read the book first. Continuing a franchise they enjoy (next_in_series) is a safe bet.',
      args.max_runtime_min || args.platform ? 'Respect the runtime/platform request: for flagged unknowns, use your own knowledge and skip ones that don\'t fit.' : '',
      who ? `They are watching with ${args.with_whom}: consider with_whom_history and pick something both would enjoy.` : '',
      thin ? 'Their rating history is thin, so lean on the request and well-regarded titles, and ask a quick follow-up if useful.' : '',
      'Offer to add any new pick to the watchlist with media_add_title.',
    ].filter(Boolean).join(' ');

    return prune({
      request: prune({ mood: args.mood, mood_genres: mood, kind: args.kind, genre: args.genre, platform: args.platform, max_runtime_min: args.max_runtime_min, with_whom: args.with_whom }),
      check: checked,
      taste,
      watchlist_candidates: scored.slice(0, args.limit ?? 8).map(candidate),
      watchlist_total_matching: scored.length,
      from_books: fromBooks,
      next_in_series: series.map((x) => prune({ series: x.series, after: titleLabel(x.last), next: x.next ? titleLabel(x.next, false) : 'the next one (not in their library: use your knowledge)', status: x.next?.status })),
      continue_watching: continueWatching,
      rewatch_candidates: rewatch,
      with_whom_history: withWhom,
      recently_watched: recent,
      guidance,
    });
  },
});

// ---------------------------------------------------------------- backfills

/** Sets `parent` (the title) on watches logged before it existed. */
export const watchParentBackfill = parentBackfill('media-watch-parent', D, 'watch', 'title_id');

/**
 * Rebuilds every title's running totals (watch_count, last_watched) from its watches, 100 titles
 * per step in id order. Recomputes from scratch, so it is safe to run twice or alongside new logs.
 */
export const titleTotalsBackfill = {
  name: 'media-title-totals',
  async step({ store }, cursor) {
    const PAGE = 100;
    const titles = await store.list(D, { type: 'title', where: cursor ? { id: { gt: cursor } } : undefined, order: { by: 'id', desc: false }, limit: PAGE });
    if (!titles.length) return { done: true };
    const rows = await store.group(D, { type: 'watch', by: 'title_id', where: { title_id: { in: titles.map((t) => t.id) } }, max: ['date'] });
    const byId = new Map(rows.map((r) => [r.key, r]));
    const changed = titles
      .map((t) => {
        const totals = totalsFrom(byId.get(t.id));
        if ((t.watch_count ?? null) === totals.watch_count && (t.last_watched ?? null) === totals.last_watched) return null;
        return mergeRecord(t, totals);
      })
      .filter(Boolean);
    await store.putMany(D, changed);
    return titles.length < PAGE ? { done: true } : { cursor: titles.at(-1).id };
  },
};

/**
 * Sets `key` (and `based_on_key`) on titles saved before they existed, 200 per step in id order.
 * Safe to run twice. The books-adaptations backfill then links titles to the books they adapt.
 */
export const titleKeysBackfill = {
  name: 'media-keys',
  async step({ store }, cursor) {
    const PAGE = 200;
    const titles = await store.list(D, { type: 'title', where: cursor ? { id: { gt: cursor } } : undefined, order: { by: 'id', desc: false }, limit: PAGE });
    const put = [];
    for (const { device, created_at, updated_at, ...t } of titles) {
      const want = { key: nameKey(t.name), ...(t.based_on ? { based_on_key: titleKey(splitBookRef(t.based_on).title) } : {}) };
      if (Object.entries(want).some(([k, v]) => t[k] !== v)) put.push({ ...t, ...want });
    }
    await store.putMany(D, put);
    return titles.length < PAGE ? { done: true } : { cursor: titles.at(-1).id };
  },
};

/** People from the old fields: who watched with the owner, and who recommended a title. */
export const watchPeopleBackfill = peopleBackfill('media-watch-people', D, 'watch', [{ field: 'with_whom', rel: 'with' }]);
export const titlePeopleBackfill = peopleBackfill('media-title-people', D, 'title', [
  { field: 'added_from', rel: 'recommended_by', names: (v) => (/^\s*recommended by\s+/i.test(v || '') ? v : []) },
]);

/** How watches appear on the hub timeline (src/domains/hub). */
const timelineEntries = [
  {
    type: 'watch',
    label: 'watches',
    fields: ['title_id', 'title_name', 'kind', 'season', 'episode', 'episodes', 'finished_season', 'finished', 'rating', 'rewatch'],
    names: 'title_id',
    line: (w, nameOf) => {
      const ep = epLabel(w);
      const done = w.finished && w.kind === 'tv' ? ', finished the show' : '';
      return `${w.rewatch ? 'Rewatched' : 'Watched'} ${nameOf(w.title_id) ?? w.title_name}${ep ? ` ${ep}` : ''}${done}${w.rating !== undefined ? `, rated ${w.rating}` : ''}`;
    },
    // A day's episodes of one show: one line.
    group: 'title_id',
    lines: (watches, nameOf) => {
      const ws = [...watches].sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
      const name = nameOf(ws[0].title_id) ?? ws[0].title_name;
      const rated = ws.filter((w) => w.rating !== undefined).at(-1);
      const tail = `${ws.some((w) => w.finished && w.kind === 'tv') ? ', finished the show' : ''}${rated ? `, rated ${rated.rating}` : ''}`;
      if (ws.some((w) => !w.season || !w.episode)) return `Watched ${name} ${ws.length} times${tail}`;
      const first = ws[0];
      const eps = ws.reduce((n, w) => n + (w.episodes || 1), 0);
      return `Watched ${name} S${first.season}E${first.episode - (first.episodes || 1) + 1} to S${ws.at(-1).season}E${ws.at(-1).episode} (${eps} episodes)${tail}`;
    },
  },
];

export default {
  name: 'media',
  description:
    'TV shows and movies: watchlist, watch log with episode progress and ratings, search, history, stats, and taste-based recommendations (media_recommend).',
  tools: [addTitle, logWatch, rate, updateTitle, remove, searchTool, watchlist, history, stats, recommend],
  backfills: [
    watchParentBackfill, titleTotalsBackfill, foldBackfill('media-search-fold', D), watchPeopleBackfill, titlePeopleBackfill,
    titleKeysBackfill, genreBackfill('media-genres', D, 'title'), creatorsBackfill('media-creators', D, 'title', 'creators', (t) => roleOf(t.kind)),
  ],
  timeline: timelineEntries,
  recap, // a month or year in review (recap.js)
  listable: ['title'], // what hub_lists can find by name to put on a list or a trip
};
