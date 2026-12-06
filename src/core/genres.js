// One genre vocabulary for books, shows and movies (docs/DATA-MODEL.md, "Tags and taste across
// domains"). Genres stay JSON arrays on each record; this maps the ways people and exports write
// them to one word ("sci fi", "science fiction" and "SF" are all "sci-fi"), so a taste profile
// can add up a reader's sci-fi books and a viewer's sci-fi shows, and filters agree everywhere.
//
// Matching is by canonical word, and a broader word matches narrower ones that contain it:
// "comedy" matches "dark comedy" and "romantic comedy" (genreMatches, and `has_contains` in SQL).

const ALIASES = {
  'sci fi': 'sci-fi', scifi: 'sci-fi', 'science fiction': 'sci-fi', sf: 'sci-fi', 'science-fiction': 'sci-fi',
  'rom com': 'romantic comedy', romcom: 'romantic comedy', 'rom-com': 'romantic comedy', romcoms: 'romantic comedy',
  doc: 'documentary', docu: 'documentary', docuseries: 'documentary', documentaries: 'documentary',
  animated: 'animation', cartoon: 'animation', cartoons: 'animation', anime: 'animation',
  comedies: 'comedy', dramas: 'drama', thrillers: 'thriller', westerns: 'western', musicals: 'musical',
  mysteries: 'mystery', whodunit: 'mystery', whodunnit: 'mystery', 'murder mystery': 'mystery',
  'true-crime': 'true crime', truecrime: 'true crime', 'reality tv': 'reality',
  'super hero': 'superhero', superheroes: 'superhero', scary: 'horror',
  // Books, as Goodreads shelves and StoryGraph tags write them
  nonfiction: 'non-fiction', 'non fiction': 'non-fiction',
  'literary': 'literary fiction', 'lit fic': 'literary fiction', litfic: 'literary fiction', 'literary-fiction': 'literary fiction',
  ya: 'young adult', 'young-adult': 'young adult', 'historical-fiction': 'historical fiction',
  memoirs: 'memoir', biographies: 'biography', bio: 'biography', 'self help': 'self-help', selfhelp: 'self-help',
  romances: 'romance', fantasies: 'fantasy', 'graphic novels': 'graphic novel', 'graphic-novels': 'graphic novel', comics: 'graphic novel',
  'short stories': 'short stories', poems: 'poetry', classics: 'classic', dystopian: 'dystopia',
};

/** Genres the hub knows: used to tell a genre from any other shelf or tag in an import. */
export const KNOWN_GENRES = new Set([
  'action', 'adventure', 'animation', 'biography', 'classic', 'comedy', 'crime', 'dark comedy', 'documentary', 'drama', 'dystopia',
  'family', 'fantasy', 'graphic novel', 'historical fiction', 'history', 'horror', 'literary fiction', 'memoir', 'musical',
  'mystery', 'non-fiction', 'poetry', 'reality', 'romance', 'romantic comedy', 'science', 'sci-fi', 'self-help', 'short stories',
  'sitcom', 'superhero', 'thriller', 'true crime', 'war', 'western', 'young adult', 'philosophy', 'psychology', 'business',
  'cozy mystery', 'space opera', 'urban fantasy', 'epic fantasy', 'cyberpunk', 'satire', 'essays', 'travel', 'cookbook',
]);

/** The one word for a genre: lowercase, single spaces, synonyms mapped ("SciFi" -> "sci-fi"). */
export function canonGenre(g) {
  const s = String(g ?? '').toLowerCase().trim().replace(/[_]+/g, ' ').replace(/\s+/g, ' ');
  return ALIASES[s] ?? ALIASES[s.replace(/-/g, ' ')] ?? s;
}

/** Genres from an array or a comma/slash/semicolon separated string: canonical, deduped, no empties. */
export function genreList(v) {
  if (v === undefined || v === null) return [];
  const arr = Array.isArray(v) ? v : String(v).split(/[,/;\n]/);
  const out = [];
  for (const x of arr) {
    const c = canonGenre(x);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

/** Whether a record's genres fit the one asked for: the same word, or one containing it. */
export function genreMatches(genres = [], wanted) {
  const w = canonGenre(wanted);
  return (genres || []).some((g) => g === w || g.includes(w));
}

/** A shelf or tag that names a known genre, as that genre; otherwise undefined. */
export function asGenre(tag) {
  const c = canonGenre(String(tag ?? '').replace(/-/g, ' '));
  if (KNOWN_GENRES.has(c)) return c;
  const d = canonGenre(tag);
  return KNOWN_GENRES.has(d) ? d : undefined;
}

/**
 * A backfill that rewrites the genres of `type` records through canonGenre, 200 per step in id
 * order. Only records whose genres change are written; safe to run twice.
 */
export function genreBackfill(name, domain, type) {
  const PAGE = 200;
  return {
    name,
    async step({ store }, cursor) {
      const recs = await store.list(domain, { type, where: { genres: { exists: true }, ...(cursor ? { id: { gt: cursor } } : {}) }, order: { by: 'id', desc: false }, limit: PAGE });
      const changed = recs
        .filter((r) => Array.isArray(r.genres) && JSON.stringify(genreList(r.genres)) !== JSON.stringify(r.genres))
        .map(({ device, created_at, updated_at, ...r }) => ({ ...r, genres: genreList(r.genres) }));
      await store.putMany(domain, changed);
      return recs.length < PAGE ? { done: true } : { cursor: recs.at(-1).id };
    },
  };
}
