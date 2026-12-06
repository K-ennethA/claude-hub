// One taste profile across books, shows and movies (docs/DATA-MODEL.md, phase 4), used by both
// books_recommend and media_recommend. Genres share one vocabulary (src/core/genres.js), so a
// loved sci-fi novel and a loved sci-fi show add up; creators are matched by creatorKey, so an
// author whose books the owner loves counts when their show comes up, and the other way round.
//
// Both catalogs are small (things the owner has), so a recommender loads the other one with only
// the fields below, plus the adaptation links between them: at most three queries.
import { creatorKey, creatorNames, titleKey } from './works.js';

export const BOOK_FIELDS = ['title', 'author', 'status', 'rating', 'genres', 'key', 'finished_date'];
export const TITLE_FIELDS = ['name', 'kind', 'year', 'status', 'rating', 'genres', 'creators', 'based_on', 'based_on_key', 'last_watched', 'finished_date'];

const round1 = (n) => Math.round(n * 10) / 10;
const prune = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== 0 && !(Array.isArray(v) && !v.length)));

/** A book or title as one line: "Dune by Frank Herbert (9)", "Arrival (2016, 9)". */
export const bookLabel = (b, withRating = true) => `${b.title}${b.author ? ` by ${b.author}` : ''}${withRating && b.rating !== undefined ? ` (${b.rating})` : ''}`;
export const titleLabel = (t, withRating = true) => {
  const bits = [t.year, withRating ? t.rating : undefined].filter((x) => x !== undefined);
  return `${t.name}${bits.length ? ` (${bits.join(', ')})` : ''}`;
};

/**
 * Loads what a recommender does not have yet: the books, the titles (pass the ones already
 * loaded), and the adaptation links. Returns { books, titles, pairs } (see adaptationPairs).
 */
export async function loadShelves(store, { books, titles } = {}) {
  const [b, t, links] = await Promise.all([
    books ?? store.list('books', { type: 'book', all: true, fields: BOOK_FIELDS }),
    titles ?? store.list('media', { type: 'title', all: true, fields: TITLE_FIELDS }),
    store.linksOf({ rel: 'adaptation_of', from: 'media', to: 'books' }),
  ]);
  return { books: b, titles: t, pairs: adaptationPairs(b, t, links) };
}

/**
 * Each title that adapts a book: [{ title, book? , based_on? }]. The book comes from an
 * `adaptation_of` link, or from the title's based_on matching a library book (a book added after
 * the title); `based_on` alone means the book is not in the library.
 */
export function adaptationPairs(books, titles, links) {
  const bookById = new Map(books.map((b) => [b.id, b]));
  const byKey = new Map();
  for (const b of books) {
    const k = b.key || titleKey(b.title);
    if (!byKey.has(k)) byKey.set(k, b);
  }
  const linked = new Map();
  for (const l of links) if (bookById.has(l.to[1])) linked.set(l.from[1], bookById.get(l.to[1]));
  const out = [];
  for (const t of titles) {
    const book = linked.get(t.id) || (t.based_on_key ? byKey.get(t.based_on_key) : undefined);
    if (book) out.push({ title: t, book });
    else if (t.based_on) out.push({ title: t, based_on: t.based_on });
  }
  return out;
}

/**
 * The profile, from both catalogs: genre affinity (each rated item adds (rating - 5.5) / 4.5, so
 * 10 -> +1 and 1 -> -1; finished unrated +0.2; dropped -0.5), scaled so the strongest is +-1, and
 * the creators they rate highly. Returns { affinity: Map genre -> -1..1, lovedCreators: Map
 * creatorKey -> { name, rating, of }, top_genres, top_creators } where the two lists are for the
 * answer: [{ genre, affinity, books, screen, avg_rating }] (8) and [{ name, books, screen, avg_rating }] (5).
 */
export function tasteProfile({ books = [], titles = [] }) {
  const items = [
    ...books.map((b) => ({ side: 'books', label: bookLabel(b, false), rating: b.rating, status: b.status, genres: b.genres, by: creatorNames(b.author) })),
    ...titles.map((t) => ({ side: 'screen', label: titleLabel(t, false), rating: t.rating, status: t.status, genres: t.genres, by: creatorNames(t.creators) })),
  ];
  const g = new Map();
  const c = new Map();
  for (const it of items) {
    let w;
    if (typeof it.rating === 'number') w = (it.rating - 5.5) / 4.5;
    else if (it.status === 'finished') w = 0.2;
    else if (it.status === 'dropped') w = -0.5;
    else continue;
    for (const genre of it.genres || []) {
      const e = g.get(genre) || { genre, score: 0, books: 0, screen: 0, sum: 0, n: 0 };
      e.score += w;
      e[it.side]++;
      if (typeof it.rating === 'number') {
        e.sum += it.rating;
        e.n++;
      }
      g.set(genre, e);
    }
    if (typeof it.rating !== 'number') continue;
    for (const name of it.by) {
      const k = creatorKey(name);
      const e = c.get(k) || { name, books: 0, screen: 0, sum: 0, n: 0, best: null };
      e[it.side]++;
      e.sum += it.rating;
      e.n++;
      if (!e.best || it.rating > e.best.rating) e.best = it;
      c.set(k, e);
    }
  }
  const max = Math.max(1, ...[...g.values()].map((e) => Math.abs(e.score)));
  const affinity = new Map([...g.values()].map((e) => [e.genre, e.score / max]));
  const top_genres = [...g.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((e) => prune({ genre: e.genre, affinity: +(e.score / max).toFixed(2), books: e.books, screen: e.screen, avg_rating: e.n ? round1(e.sum / e.n) : undefined }));
  const creators = [...c.entries()]
    .map(([k, e]) => ({ k, ...e, avg: e.sum / e.n }))
    .filter((e) => e.avg >= 7)
    .sort((a, b) => b.avg * Math.log(1 + b.n) - a.avg * Math.log(1 + a.n));
  const lovedCreators = new Map(creators.filter((e) => e.avg >= 8 || e.best.rating >= 8).map((e) => [e.k, { name: e.name, rating: e.best.rating, of: e.best.label }]));
  const top_creators = creators.slice(0, 5).map((e) => prune({ name: e.name, books: e.books, screen: e.screen, avg_rating: round1(e.avg) }));
  return { affinity, lovedCreators, top_genres, top_creators };
}

/** A loved creator among some names, as { name, rating, of }, or undefined. */
export function lovedCreatorOf(lovedCreators, names) {
  for (const n of creatorNames(names)) {
    const hit = lovedCreators.get(creatorKey(n));
    if (hit) return { ...hit, name: n };
  }
  return undefined;
}
