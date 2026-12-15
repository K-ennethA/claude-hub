# Data model plan

Status: December 2026. Phases 0 to 6 are built, plus a places domain (docs/places.md). docs/PARITY.md proposes what comes next.

The hub stores everything in one table, `records`. That has worked well, but the next features
connect things across domains: a meal to the food it was, a book to its movie, a dinner to the
people at it, a trip to everything that happened on it. This plan settles the shape of the data
for those features once, so later work adds tools rather than reshaping the database again.

## The short version

Keep `records` as the source of truth for everything the owner logs, and add four tables next to
it:

| Table | What it is | Source of truth or derived |
|---|---|---|
| `links` | One record connected to another, with the kind of connection | Source of truth |
| `external_ids` | A record's id in the outside world (ISBN, TMDB, barcode, USDA) | Source of truth |
| `food_stats` | Per-food portion history and nutrition per unit, built from meal logs | Derived, rebuildable |
| `changes` | Who changed what, and what it was before | Append-only log |

New kinds of things (people, foods, trips, lists, goals) are new record **types** in `records`,
not new tables. They get links, search, editing, deletion and export for free.

Every tool reads only what it needs and answers in a fixed budget (section 3). Things the owner
*has* (books, titles, places, recipes) may be loaded whole; things that *happen* (meals, watches,
visits, workouts) never are. Tests enforce both against three years of realistic history.

## 1. Scenarios this has to cover

Grouped by what they need from the data. ✱ marks the ones asked for so far.

**Food and fitness**
- ✱ Logging from a photo: Claude estimates the food and portion; the hub fills in nutrition.
- ✱ A food eaten before reuses what is known about it, scaled to this time's portion.
- ✱ Better calorie lookup than guessing: own history, then a bundled table, then estimate.
- ✱ Home meals that keep being logged become recipe suggestions; real eating history guides the
  meal plan.
- Plan meals around what is left of today's protein or calories.
- A restaurant dish recreated at home (dish to recipe).
- Barcode and nutrition-label logging for packaged food.

**Books, shows and movies**
- ✱ Adaptations: finished the book, the movie exists; read it before the show starts.
- One taste profile across books and screen (genres and themes shared).
- The same creator in both (author, director, showrunner).
- Series and franchise order: what is next.
- "I have 45 minutes": an episode, some chapters, or a short film.
- Imports from Goodreads, StoryGraph, Letterboxd and Trakt without duplicates.

**People**
- Who you ate, watched or cooked with; who recommended something; who is in the household.
- "What does Sam like?", "what did we do together this month?", "cooking for 4".
- ✱ Shared kitchen: requests and edits from household members, and seeing what they changed.

**Time, places and occasions**
- Timeline: "what did we do last weekend?", and a year in review across everything.
- Trips and occasions: a trip with its restaurants, books and shows; birthdays; date nights.
- Dinner and a movie planned together.

**Lists and goals**
- Lists: comfort movies, books to gift, date-night places, a holiday menu.
- Goals beyond fitness: 24 books this year, finish a series, cook at home 4 nights a week.

**Sharing and the hub itself**
- Share more than the kitchen: a watchlist, a reading list, a trip, one list. View or edit.
- Undo a mistake, and see what a shared link changed.
- Later: photos attached to a meal or a visit; sharing between two people's hubs.

## 2. Decisions

### Keep `records` as the main store

Each thing the owner logs stays one row with its fields as JSON. This keeps three properties
worth keeping:
- **New fields and types need no migration.** Every hub updates itself from upstream releases,
  so a schema change that fails on someone's hub is hard to fix remotely.
- **One code path** for saving, editing, deleting, search, export and the timeline.
- **The timeline is one query**, since everything has a `date` in one table.

What goes wrong is not the single table but how it is read:
- Date filters wrapped the column in `COALESCE` and `substr`, so they couldn't use the index.
  Fixed in phase 0.
- Every save read the row back: two queries instead of one. Fixed in phase 0.
- Most tools load whole record types and filter in code, and return more than Claude needs.
  Phase 0 did **not** fix this; section 3 and phase 1 do.

### Connections go in `links`, not inside JSON

Today connections are ids or names inside JSON: `recipe_id`, `place_id`, `title_id`,
`companions`, `with_whom`, `recommended_by`. That has three problems:
1. The database can't find "everything connected to X" without loading everything.
2. Deleting X leaves broken references.
3. Names typed as text can't be joined ("Sam" vs "sam").

One `links` table fixes all three for every domain at once:

```sql
CREATE TABLE IF NOT EXISTS links (
  from_domain TEXT NOT NULL, from_id TEXT NOT NULL,
  rel         TEXT NOT NULL,             -- see the vocabulary below
  to_domain   TEXT NOT NULL, to_id TEXT NOT NULL,
  position    REAL,                       -- order within a list or series
  data        TEXT NOT NULL DEFAULT '{}', -- e.g. {"role": "director"}, {"note": "..."}
  created_at  TEXT NOT NULL,
  PRIMARY KEY (from_domain, from_id, rel, to_domain, to_id),
  FOREIGN KEY (from_domain, from_id) REFERENCES records (domain, id) ON DELETE CASCADE,
  FOREIGN KEY (to_domain, to_id)     REFERENCES records (domain, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_links_to ON links (to_domain, to_id, rel);
```

D1 enforces foreign keys by default, so deleting a record removes its links automatically. The
test database shim must turn on `PRAGMA foreign_keys` to match.

**Relation vocabulary** (a fixed list in code, so tools and Claude use the same words):

| rel | from → to | Example |
|---|---|---|
| `with` | event → person | a visit, watch or cook with Sam |
| `recommended_by` | anything → person | Sam said watch Severance |
| `for` | plan, recipe → person | cooking for the kids |
| `adaptation_of` | movie/show → book | Dune (2021) → Dune |
| `same_work` | any ↔ any | two editions, the audiobook |
| `in_series` | book/movie/show → series | position = order |
| `by` | book/title → person (creator) | data.role = author, director |
| `recreates` | recipe → dish | home al pastor → the dish at Tacos El Gordo |
| `source` | recipe → book/title | from a cookbook or a cooking show |
| `is_food` | dish/recipe → food | links a nutrition identity |
| `part_of` | anything → trip/occasion | dinner on the Japan trip |
| `in_list` | anything → list | position = order |
| `shared_with` | grant → person | a share link for Mom |
| `of` | plan → recipe | Tuesday's dinner is the chicken tikka recipe |
| `same_event` | meal → visit/cook | Friday's dinner logged for calories and as a visit to Tacos El Gordo |

Links between records of one domain (a visit's dishes, a watch's title) can stay in JSON where
the tools already handle them; `links` is required for anything that crosses domains or points at
a person.

### New things are record types

| Domain | Type | Fields (JSON) |
|---|---|---|
| `people` | `person` | name, aliases[], relation (household, family, friend), notes |
| `food` | `food` | name, aliases[], kind (generic, home, restaurant, packaged), unit, grams_per_unit, per_unit nutrition, nutrition_source |
| `lists` | `trip`, `occasion` | name, aliases[], date (start), end_date, place, notes, auto_dates |
| `lists` | `list` | name, aliases[], description |
| `goals` | `goal` | metric (books_finished, meals_cooked, workouts, weight...), of { domain, type }, target, period, measure?, kind?; weight: milestones[], start |
| `media`, `books` | `series` | name, kind, total? |
| `shares` | `grant` | name, hash, scope (kitchen, list, record, domain), target, can_edit, last_used |

The existing kitchen share link becomes a `grant` with scope `kitchen`: same token, same page.

### `food` records plus a derived `food_stats` table

A food's identity and the owner's corrections are facts: "this is the same as that", "a slice is
40 g", "the label says 210 kcal". Those live in the `food` record. Statistics computed from meal
logs live in `food_stats`, which can be dropped and rebuilt at any time:

```sql
CREATE TABLE IF NOT EXISTS food_stats (
  food_id     TEXT PRIMARY KEY,           -- the food record's id
  unit        TEXT,                        -- base unit: g, ml, cup, piece, slice, serving
  per_unit    TEXT NOT NULL DEFAULT '{}', -- {calories, protein_g, carbs_g, fat_g, fiber_g, sugar_g?, sat_fat_g?, sodium_mg?}
  portions    TEXT NOT NULL DEFAULT '[]', -- last ~20: [{amount, date, meal_id}]
  typical REAL, min REAL, max REAL,
  times       INTEGER NOT NULL DEFAULT 0,
  last_eaten  TEXT,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_food_stats_last ON food_stats (last_eaten);
```

Each meal item stores the food it was (`items[i].food`), in the meal's JSON. So `food_stats` can
always be rebuilt from `records`.

**Portions vary, so nothing copies last time's calories.** Nutrition is kept per unit and scaled
to the amount stated ("2 cups", "a double", "half") or estimated from a photo. With no amount,
the usual portion is used and reported as assumed. A photo estimate outside the usual range is
flagged ("bigger than your usual 1.5 cups"). Units convert where they can: grams to cups or
pieces only when a weight per unit is known. When they can't, the hub says so and keeps Claude's
estimate.

### `external_ids`

```sql
CREATE TABLE IF NOT EXISTS external_ids (
  source TEXT NOT NULL,   -- isbn, openlibrary, tmdb, imdb, barcode, usda
  ext_id TEXT NOT NULL,
  domain TEXT NOT NULL, id TEXT NOT NULL,
  PRIMARY KEY (source, ext_id),
  FOREIGN KEY (domain, id) REFERENCES records (domain, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_external_ids_record ON external_ids (domain, id);
```

This makes imports idempotent (the same ISBN never makes two books), finds adaptations reliably
(a movie's TMDB entry names its source book), and caches nutrition lookups by barcode or USDA id.
Claude fills these in when it knows them. The hub only calls outside services where the owner
has turned that on.

### `changes`: who changed what

```sql
CREATE TABLE IF NOT EXISTS changes (
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  at     TEXT NOT NULL,
  actor  TEXT NOT NULL,   -- claude, web, api key name, or grant:<id>
  op     TEXT NOT NULL,   -- put, patch, remove
  domain TEXT NOT NULL, id TEXT NOT NULL,
  before TEXT             -- the record's JSON before the change; NULL for a new record
);
CREATE INDEX IF NOT EXISTS idx_changes_record ON changes (domain, id);
CREATE INDEX IF NOT EXISTS idx_changes_actor ON changes (actor, at);
```

This gives undo ("undo that"), shows what a household member changed through a share link, and
recovers deletions. It is written by `Store`, so every tool gets it. Old entries are pruned
after 90 days (configurable).

### Tags and taste across domains

Genres and themes stay as JSON arrays. A shared vocabulary in code maps synonyms
("sci-fi" = "science fiction", "rom-com" = "romantic comedy") so `books_recommend` and
`media_recommend` can build one taste profile. No table is needed at this scale.

## 3. Reading data and answering Claude

### What three years of history costs today

Measured December 2026 on a seeded history of 10,300 records (3,228 meals, 2,174 watches,
600 visits, 150 titles, 120 books, 80 recipes, 1,000 sessions...):

- 34 of 49 tools load at least one whole record type with no bound. `fitness_delete_entry
  {id:"last"}` parses 3,228 meals to find one. `food_favorites` for one place loads the whole
  food domain (1,552 rows) to show about 10 dishes.
- About 10 tools pass the free plan's 10 ms of CPU per request: `fitness_search` (30 ms of
  JavaScript), `food_recommend` (22-33 ms), `kitchen_deals` (26 ms). The Kitchen page takes
  55 ms.
- `fitness_stats` for a week costs the same as for a year: it always loads 400 days of meals.
- Renaming a busy restaurant writes each of its visits and dishes one query at a time: 181
  queries for a weekly spot, far over the limit of 50.
- Six tools answer with over 4,000 tokens by default (`food_recommend`, `books_list`,
  `kitchen_groceries`, `media_recommend`), and several lists in answers grow with history
  forever (`books_recommend.library`, `fitness_stats.prs`, every dish of a place).

The server's own work and Claude's context are two different costs. A query that reads 2,000
rows costs milliseconds and counts toward D1's rows-read allowance; Claude never sees it. What a
tool **returns** is read by Claude on every call and is the scarcer resource. The design limits
both, and the answer more strictly.

### Two kinds of record

| Kind | Types | Growth | How tools read them |
|---|---|---|---|
| **Catalog**: things the owner has | media `title`, books `book`, food `place` and `recipe`, kitchen `pantry`, current `grocery` and `deal`, goals, share links | Slowly; hundreds over years | May be loaded whole, preferably only the fields needed (`fields`) |
| **Log**: things that happen | `meal`, `workout`, `weight`, `watch`, `visit`, `dish` ratings, `cook`, `plan`, `request`, `session` | Forever; thousands per year | Never loaded whole. Always by a date window, a `limit`, a parent, or an aggregate in SQL |

Loading a catalog of 150 titles in one query is simpler and about as fast as anything cleverer,
so it stays. A log is the opposite: its size depends on how long the owner has used the hub.

### Store reads: ask for exactly what the tool needs

`Store` gets a small set of reads that cover every tool. Each is one query.

| Read | Returns | Replaces |
|---|---|---|
| `get(domain, id)` | One record | (exists) |
| `getMany(domain, ids)` | Records by id | Loading a whole type to label 26 history rows |
| `latest(domain, { type, by })` | The newest record by `date` or by `created_at` | Loading 3,228 meals to find "last" |
| `list(domain, { type, since, until, where, order, fields, limit })` | Filtered records. **`limit` defaults to 50**; a whole catalog needs `all: true` | Unbounded loads |
| `children(domain, parent, { type, since, limit })` | Records belonging to one record: a title's watches, a place's visits and dishes, a recipe's cooks | Loading every watch or dish and filtering in code |
| `find(domain, { type, text, fields, where, since, limit })` | Text search: SQL keeps rows containing any of the words (ignoring case and accents, plurals trimmed), then code ranks at most 200 of them | `fitness_search`, `food_search`, `sessions_find` parsing everything |
| `group(domain, { type, by, sum, count, values, since, until })` | Totals per day, week, month or field, computed in SQL; `values` gives a field's distinct values as one array (the keys on the grocery list) | `fitness_stats`, `media_stats`, `sessions_projects` loading years of rows |
| `runs(domain, { type, since, until, where })` | Streaks: the longest and the latest run of consecutive days with a record, found in SQL over all of history | `media_stats` loading a row per day |

- **Accents.** SQLite's `lower()` only folds A-Z, and D1 has no collation for accents. So `put`
  stores the folded form of any word that `lower()` would not match ("Phở Bò" -> "pho bo") inside
  the record's JSON under `_f`, and `find` looks for folded query words, so "pho" finds "Phở" and
  "phở" finds "Pho". Reads never return `_f`; records without accents don't get it. Ranking in
  code (`search()`, the domains' name matching) uses the same `fold()`. Each domain that searches
  has a `<domain>-search-fold` backfill for records saved before.
- `where` filters on JSON fields in SQL: `{ status: 'wishlist' }`, `{ rating: { gte: 8 } }`,
  `{ valid_until: { gte: today } }`, `{ status: { in: ['open', 'seen'] } }`. Field names are
  checked against `[a-z_]+` and values are bound, never concatenated.
- `order` sorts by a field (`{ by: 'rating', desc: true }`), so "top 10 rated" is a query.
- `fields` returns only those fields (`['name', 'aliases']` to match a name), so the Worker
  doesn't parse full records it doesn't need.
- Work done inside D1 does not count toward the Worker's 10 ms of CPU, so filtering, sorting and
  totals belong in SQL. Fuzzy matching and scoring of a short candidate list stay in code.

**Parents.** A log record that belongs to one catalog record stores it as `parent` (a watch's
title, a visit's or dish's place, a cook's recipe), next to the existing `title_id`, `place_id` or
`recipe_id`. One partial index finds children of anything without costing writes for records
that have no parent:

```sql
CREATE INDEX IF NOT EXISTS idx_records_parent ON records (domain, json_extract(data, '$.parent'))
  WHERE json_extract(data, '$.parent') IS NOT NULL;
```

A backfill sets `parent` on existing rows. `links` (below) is still used for connections across
domains and to people; `parent` is only "this belongs to that, and is deleted with it".

**Running totals on catalog records.** Tools that summarise history every call keep the summary
on the catalog record instead, updated in the same batch as the log write:

| Record | Kept on it |
|---|---|
| media `title` | `watch_count`, `last_watched`, `progress` (season, episode) |
| food `place` | `visit_count`, `last_visit`, `avg_rating` |
| food `recipe` | `cook_count`, `last_cooked` |
| fitness `pr` (new type, one per exercise and measure) | best value, date, workout id |

These are derived, not facts: each domain exports backfills that recompute them (for example `fitness-prs`; names are global, so each starts with its domain), and a
test checks that rebuilding gives the same values as logging one by one.

**Work done once at save time.** Deal matching currently splits every recipe's ingredients and
every deal into words on every call. Instead, `kitchen_save_deals` stores each deal's match
`keys`, and saving a recipe stores its ingredient `keys`. Matching becomes set lookups. Renames
write all affected rows with one `putMany`.

### Answers: a budget for Claude's context

Every tool's default answer has a size budget, measured in tokens of what is sent over MCP:

| Kind of tool | Default budget |
|---|---|
| Logging, editing, deleting | 300 |
| Lookups, lists, history, search | 1,500 |
| Recommendations, stats, plans, the grocery list | 2,500 |

How tools stay inside it:
- **Summary first, detail on request.** Lists return the first `limit` items (about 10-25) plus
  a total (`"showing 25 of 212"`), and say which argument gets more.
- **No list in an answer grows with history.** Recommenders send a short candidate list and a
  compact taste profile (top genres or cuisines with counts), not the library. To avoid
  suggesting something already known, they take a `check` argument: Claude passes the titles
  it is considering and the hub says which the owner already has, rated, or dropped.
- **Ids only where Claude will use them**, and short field names in repeated rows.
- **Compact over the wire.** MCP results are sent as compact JSON, not indented, and once:
  `structuredContent` is dropped, since no tool declares an output schema.
- **Logging answers are a message and an id.** A logging tool's `message` says what was saved
  (the day's totals, the next episode, progress), so the records it would echo stay on the
  server: a tool lists them in `echo` (`defineTool`), and `answerFor` (src/mcp.js) sends Claude
  the answer without them, with the saved record's `id` first and any flags (`new_prs`,
  `added_to`, `new_people`, hints and questions). Empty lists are dropped. Pages and
  `/api/tools` still get the whole result. Answers without a message are sent whole. Fewer
  tokens, and less of the owner's data copied into conversations: a meal answers in about 55
  tokens instead of 220; across the budget cases of the eight tools that do this, 4,563 tokens
  become 1,387. `fitness_update_entry` keeps its echo: a correction should show what it changed.
- **One thing the hub noticed.** A logging message ends with at most one highlight
  (src/core/highlight.js): a goal reached, a streak or count at a round number, a want-to-try
  place tried, the first visit in months, a new low weigh-in while losing. Claude voices it;
  the server instructions only ask for a warm, plain confirmation. Highlights use data the tool
  already read; the two that need a query (a meal streak, books finished this year) ask only on
  the day's first meal or on finishing a book.

### Enforced by tests

- `src/testing/history.js` builds three years of realistic history (the seed used for the
  measurements above).
- A budget test runs every tool with typical arguments against it and fails if any call goes
  over: its answer budget; 500 rows returned to the Worker; 15 queries for a read, 50 for
  anything.
- Query plans are checked for the new reads, as phase 0 does for dates.
- Time is reported but not a pass/fail check, since it varies between machines; rows returned to
  the Worker is the stable stand-in for CPU.

## 4. What is deliberately not changing

- **No table per type** (meals, workouts, books...). It would mean a migration for every new
  field and gain nothing at one person's scale.
- **No full-text search tables (FTS5) yet.** D1 can't export databases containing them, and
  matching in code is fast enough at this size.
- **No separate service.** One Worker is enough. A cron trigger may rebuild derived tables and
  prune `changes`; nothing needs queues, Durable Objects or AI services.
- **No photo storage yet.** Photos carry location data and add cost. If wanted later: an
  `attachments` table and R2, opt-in.
- **One owner per hub.** A partner keeps their own hub; sharing between hubs would be a grant
  given to another hub, designed later.

## 5. Rules for every migration

- `CREATE TABLE/INDEX IF NOT EXISTS` only. No `ALTER TABLE`, no triggers, no virtual tables.
  This keeps migrations safe when two Worker instances start at once and on every self-hosted
  hub.
- Each migration file is mirrored in `src/core/schema.js` (a test checks this).
- **Data backfills are separate from schema.** Each is a named step in `src/core/backfill.js`;
  its progress (a cursor, or "done") is kept in `hub_settings` under `backfill:<name>`. Each one
  is idempotent and writes in batches to stay under D1's per-request query limit. If it is
  interrupted, it resumes.
- **Moving from JSON to links:** for one release, the hub writes both the old JSON field and the
  link, and reads the link. The release after stops writing the JSON field. Old fields are never
  deleted from existing rows.

## 6. Phases

Each phase is shippable on its own and leaves every hub working.

**Phase 0: foundation (small). Done.**
- `Store.list` date filters use the new `idx_records_when` index (checked with the query plan
  in tests and on local D1). Writes return the row with `RETURNING`, one query instead of two.
- `putMany` and `removeMany` write many rows in one batch. Tools that wrote in a loop (saving
  deals, building the grocery list, planning meals, deleting a show or a place with its
  history) now stay inside D1's 50-queries-per-request free limit, and a test enforces it.
- Index for the cross-domain timeline: `idx_records_timeline`.
- The backfill runner (`src/core/backfill.js`): named steps with a saved cursor, run in the
  background after the response. Progress lives in `hub_settings` under `backfill:<name>`.
- Foreign keys on in the test database, as on D1.
- Migration `0003_foundation.sql`.
- Not done in phase 0, despite the first version of this plan: tools still load whole types.
  That is phase 1.

**Phase 1: reads that scale, answers that fit (medium). Done.**
- The three-years-of-history seed and the budget test from section 3, written first so every
  change below is measured against it.
- `Store`: `getMany`, `latest`, `children`, `find`, `group`; `where`, `order`, `fields` and a
  default `limit` of 50 on `list`.
- `parent` on log records, the `idx_records_parent` index and its backfill.
- Running totals on titles, places and recipes; `pr` records; their per-domain backfills.
- Deal and ingredient `keys` stored at save time; renames in one batch.
- Every tool moved onto these reads and inside its answer budget, domain by domain:
  fitness, food and kitchen first (the slowest), then media, books and sessions. The web pages
  use the same reads.
- MCP results sent compact and once.
- Search ignores accents end to end (`fold()`, folded words kept in the record, the
  `*-search-fold` backfills), with no schema change.
- Viewing streaks in `media_stats` cover all of history: `Store.runs` finds them in SQL
  (gaps and islands), so deleting or re-dating a watch shows at once and no state is kept.
- `food_recommend` reads what each mode needs: cooking skips the wishlist, and the pantry and
  grocery list come back as two rows of ingredient keys (`group` with `values`). Its rows fell
  from 461 to 328 (`craving`) and from 416 to 253 (`cook`); the floor is the place and recipe
  catalogs, which it ranks with fuzzy filters and so loads whole, as catalogs may be.
- `docs/DOMAINS.md` updated: catalog vs log, the reads, and the budgets, so new domains start
  right.
- Migration `0004_reads.sql`.

**Phase 2: links and people (medium). Done.**
- The `links` table above and its vocabulary (`src/core/links.js`), plus `of` (a meal plan
  entry → its recipe). Unknown relations are refused.
- `Store` (`src/core/store.js`): `commit` writes records of several domains, removes, moves,
  unlinks and links in one batch, in an order the foreign keys accept; `link`, `unlink`,
  `related` (one record's links with the linked records, newest first, filtered by relation,
  direction, domain, type and dates), `relatedMany` (the people of a page of records in one
  query), `linkCounts` (counts and latest date in SQL), `timeline` and `timelineTotals` (chosen
  types of every domain in a date range, on `idx_records_timeline`). Id lists are chunked under
  D1's bound-parameter limit.
- People are `person` records in a `people` domain (`src/core/people.js`). Names match ignoring
  case, accents, punctuation and a leading "the"/"my", by alias, or by a unique first name; an
  ambiguous first name is a question, a new name a new person. Recommenders that are sources
  ("TikTok", "Eater list") are not made into people. A role is not a name: "my sister" becomes
  Sister (relation family), and "my friend Sam" becomes Sam (relation friend, alias "friend").
- Tools take people by name: `with` on `food_log_visit`, `food_log_cooked`, `food_update`,
  `media_log_watch` and `fitness_log_workout`; `recommended_by` linked on titles, places and
  books. Answers list `new_people`. The old fields (`companions`, `with_whom`,
  `recommended_by`) are still written, with the matched names, and the read filters
  (`with_whom` on `media_history`, `media_recommend`, `food_recommend`) read links first.
- New tools: `hub_timeline` (a date range by day, across domains, in pages of whole days, with
  totals for the whole range, optionally only what was done with one person) and `hub_people`
  (everyone, one person, and rename / relation / notes / aliases / merge). Each domain declares
  how its records appear on the timeline (`timeline` in its module, see DOMAINS.md).
- Backfills: `food-visit-people`, `food-cook-people`, `food-place-people`, `media-watch-people`,
  `media-title-people`, `books-people`, `hub-share-people` (names → people and links) and
  `kitchen-plan-recipe` (plans → `of` links).
- Different from the plan: `place_id` and `title_id` stay as `parent` (they never cross a
  domain); the only cross-domain id link is plan → recipe, hence `of`. A workout's people are
  links only (workouts had no names field). `hub_people` also edits and merges people, so no
  separate tool is needed for that.
- Migration `0005_links.sql`.

**Phase 3: food memory (medium). Done.**
- `food` records in the `food` domain (`src/domains/food/memory.js`): name, key,
  kind (generic, home, restaurant), unit, weight per unit, and the owner's own numbers per unit.
  Ids come from what the food is (`fd_<key>`; `fd_<dish id>` for a dish at one restaurant), so
  two writers agree. The key ignores case, accents, plurals, word order and filler ("leftover",
  sizes). Meal items store `food`, `amount` and `unit`; meals list their `foods`.
- `food_stats` as above, written in the same batch as the meal: the latest log's nutrition per
  unit, the last 20 portions, the usual portion (median), range and count. Edits and deletes
  take a meal back out. Store: `foodStats`, `listFoodStats`, `commit({ foodStats })`.
- `fitness_log_meal`: calories are optional. Per item: numbers given are logged as given,
  estimated or not (the owner's "about 170" is often sent as an estimate); without `estimated`
  they are remembered as the food's facts. When memory had something more than 5% (and 10 kcal)
  different, the answer says so ("Kept the numbers given: chicken tenders 170 kcal (your history
  had 260)"); an estimate never replaces saved facts, and the answer says how to. Numbers left
  out come from the food's saved facts or its history scaled to the amount said (the usual
  amount when none, reported as assumed), else the bundled table; with none of those the hub
  asks for an estimate. At a restaurant the dish's own memory comes first. Units convert within
  mass and volume, and between them and pieces when a weight per unit is known; otherwise the
  hub asks for numbers. A portion outside the usual range (after 3 logs) is flagged. The
  answer's message says what came from history, what from USDA, and what looks unusual.
- Facts given with calories but without some nutrients keep the ones the food already had,
  when its calories per unit agree within 5% ("190 cal" off the same label keeps its 10 g
  protein). An item whose calories come from the owner or memory with no protein, carbs or fat
  is flagged in the answer each time, since it would count as 0 g; `fitness_update_entry` with
  `item: {name, protein_g}` adds macros to the item's calories and saves them for the food.
- An item named like two foods with an amount ("half bagel with 1 tbsp peanut butter", not
  "mac and cheese") is flagged: one food per item, so each is remembered and `repeat` copies
  each one's numbers.
- A name the owner hasn't logged with numbers finds their own food named with the same words and
  more, when the main word agrees ("bagel" and "toasted bagel" are their "Sara Lee toaster-size
  bagel"; "milk" is their "2% milk", not their "smoothie with milk"). It comes before USDA's
  values, and the item keeps `matched` (that food's name); an item given numbers is never matched,
  but the answer says what that food has when it differs. Two candidates
  with different numbers are never guessed between: the answer asks which. A name's own history
  wins over a similar food; when that history is only estimates and two or more of the owner's
  foods with their own numbers differ, the answer still asks which, so a plain "bagel" logged
  once from a guess doesn't quietly stand for every bagel after. A matched item that gets the owner's numbers in `fitness_update_entry`
  becomes its own food, so the wrong food's facts are never overwritten. Whole words only, and
  no typo matching: Claude spells the names. One more query (`Store.find` with several names),
  only when an item isn't already known by its own numbers. No search index: FTS5 virtual tables
  would stop `wrangler d1 export` (backups) from working, and an outside search service would
  put the owner's data somewhere else.
- `place` (with `new_place`, `rating`, item `rating`, `with`) logs the visit through
  `food_log_visit`, and `recipe` (`new_recipe`) the cook through `food_log_cooked`, in the same
  batch as the meal, linked `same_event`. `Store.stage()` collects the writes of several handlers
  for one commit. `repeat` logs an earlier meal again: "usual" (the most frequent set of foods
  for that meal over 30 days), "last", a day, a day and meal ("yesterday's breakfast", "last
  lunch") or a meal id; `same_as` is the same. Its items keep the numbers they were logged with.
- `meal` left out: breakfast 04:00-11:00, lunch to 15:00, dinner 16:30-22:00 (lib.js
  `mealFromTime`); between those and at night a snack, unless the meal is 400+ kcal or from a
  place, then the nearer main meal. Worked out after memory fills the calories.
- Workouts: a distance in a time outside the kind's speed range (lib.js `SPEED_RANGE`) or more
  than 25 kcal a minute is returned as `check` in the answer, and `workoutMetrics` skips its pace
  and race-time metrics, so a misread time never becomes a record (when logging and when
  records are rebuilt alike). Distance records still count.
- `fitness_update_entry` takes `item` to fix one item: nutrition given replaces the item's and
  sticks, estimated or not (without `estimated` it is saved on the food, so later logs use it);
  macros alone are added to the item's calories; a new quantity alone rescales. `fitness_delete_entry` takes a meal
  out of its foods' stats.
- Bundled table (`src/domains/food/nutrition.js`): 414 common foods from USDA FoodData Central
  SR Legacy (public domain), per household portion with grams, with sugar, saturated fat and
  sodium where the entry has them. Matched by exact key only, so a dish is never priced as one
  of its ingredients; a name two foods share matches neither.
- Sugar, saturated fat and sodium are kept on items and totals when known, set as goals with
  `fitness_set_goals`, and shown by `fitness_day_summary` and `fitness_stats` only with a goal
  or `micros: true`. `fitness_stats` `top_foods: true` lists the foods that gave the most
  calories and protein (`Store.group` with `each` and `top`: per array element, biggest N).
- `food_recommend` (cook) adds `recipes.from_meals`: dishes eaten 3+ times, lately, with no
  recipe (not restaurant dishes, not plain foods from the table).
- Backfill `fitness-food-memory`: meals without `foods`, oldest first, 200 per step, keeping
  their numbers; non-estimated numbers become the food's facts.
- Different from the plan: dish/recipe → food is kept in the food record (`dish_id`,
  `recipe_id`, and the id itself) rather than `is_food` links, since all three are in the food
  domain; the new `same_event` relation links the meal to its visit or cook across domains.
  `packaged` foods are not detected yet (a food with label numbers is `generic` with
  `nutrition_source`). Photo estimates go through the same path as any estimate.
- Migration `0006_food.sql`.

**Phase 4: across books, shows and movies (medium). Done.**
- `external_ids` as above (sources `isbn` as ISBN-13, `goodreads`, `storygraph`, `tmdb` as
  "movie/603" or "tv/1399", `imdb`, `letterboxd`). An id that already names a record keeps it
  (first wins), so an import never moves one. `Store`: `commit({ ids })`, `findExternal` (many
  ids in one query), `externalIdsOf`. `books_add` / `books_update` take `isbn`,
  `media_add_title` / `media_update_title` take `tmdb_id`: the same id never makes two records.
- Links (`src/core/works.js`): `by` (book or title → a `creator` record in a new `creators`
  domain, `data.role` author, director or creator; creators are not people, so an author never
  matches a dinner guest), `in_series` (→ a `series` record in the member's domain, with a
  position), `adaptation_of` (title → book). A title keeps the book it adapts as `based_on`
  ("Dune by Frank Herbert") and `based_on_key`; books and titles keep a `key` (normalised
  title), so adaptations and imports match in SQL without loading a catalog. The link is made
  from whichever side is saved second. `Store.linksOf` reads every link of one relation (with
  the linked record's fields) in one query.
- One genre vocabulary for both domains (`src/core/genres.js`): "Science Fiction", "sci fi"
  and "SF" are all "sci-fi"; a shelf or tag that names a genre becomes one.
- One taste profile (`src/core/taste.js`) from both catalogs: genre affinity weighted by
  rating, loved creators, and the adaptation pairs. `books_recommend` returns `taste` (top
  genres and creators across books and screen), `next_in_series`, `read_before_watching`
  (books whose adaptation is on the watchlist) and `from_screen` (books behind shows they
  loved); candidates are scored with those. `media_recommend` adds `from_books` (the movie or
  show of a book they loved), `next_in_series` for franchises, `read_first` on candidates whose
  book is unread, and `taste.top_creators` / `taste.loved_books`.
- Filters as arguments, not tools: `books_list` takes `genre`, `author`, `min_rating`, `query`,
  `sort` (rating, title, added, pages, finished) and `limit`, filtered and sorted in SQL
  (`Store`: `contains` and `has_contains` conditions, ranked orders such as high priority
  first). `media_history` takes `genre` and `min_rating`, applied to the watch's title in SQL
  (`parentWhere`).
- Ratings keep one decimal everywhere in books and media (StoryGraph's 4.25 stars is 8.5). A
  book set to `dropped` keeps the page reached and `dropped_date`.
- Imports from Goodreads, StoryGraph and Letterboxd CSV exports at `/books/import` and
  `/media/import` (`src/core/csv.js`, `src/domains/*/import.js`, `src/app/imports.js`): 100
  rows per request, parsed from where the last piece stopped, matched by outside id then by
  key and author or year, merged without duplicates (status only moves forward, ratings fill
  gaps), so importing a file twice changes nothing. A piece costs at most about ten queries.
  Letterboxd diary rows become watch logs with their dates, rewatch flags, tags and ratings.
- Backfills: `books-keys`, `books-genres`, `books-creators`, `books-adaptations`, `media-keys`,
  `media-genres`, `media-creators`.
- Different from the plan: no `openlibrary` source and no outside lookups (Claude passes ids it
  knows). Imports are owner web pages, not tools: a CSV is a file upload, not something Claude
  should carry through its context.
- Migration `0007_external_ids.sql`.

**Phase 5: occasions, lists and goals (medium). Done.**
- `trip`, `occasion` and `list` records in one `lists` domain (`src/core/lists.js`), ids `tr_`, `oc_`, `li_` plus
  the name as a slug. What is on them is links: `part_of` (record -> trip or occasion) and `in_list` (item -> list,
  `position` once put in order, else the order added, `data.note` a note on the item). Names match like people
  ("tokyo" is "Tokyo trip", aliases kept on rename); a new name makes a new one.
- Logging tools take `trip` (`food_log_visit`, `food_log_cooked`, `media_log_watch`, `fitness_log_workout`) and
  adding tools take `list` (`media_add_title`, `books_add`, `food_add_place`, `food_save_recipe`; a list name may
  be a trip), linked on the server in the same batch. A trip started this way is dated by what is logged on it
  (`auto_dates`) until the owner sets its dates.
- Records within a trip's dates are suggested, not linked automatically: reading a trip lists what was logged in its
  dates and is not on it (`Store.timeline` with `unlinked`, one query), and `add_suggested` links them. Linking at log
  time would cost a query on every log, guess wrong for things done at home on a trip day, and miss trips created
  afterwards; suggesting at read time costs nothing until a trip is asked about and works retroactively.
- Goals (`src/core/goals.js`) are `goal` records in a `goals` domain, per week, month or year, over any timeline kind
  (`books_finished`, `meals_cooked`, `meals_out`, `workouts`, `watches`...), counted or summed (`measure`: pages,
  minutes), optionally of one `kind` (runs). Progress is one `group()` per goal in SQL: done this period, expected by
  today, ahead or behind by N, what is left, and how recent periods went. Settings that already held a goal stay the
  source of truth: fitness's `workouts_per_week` and `target_weight`. A weight goal adds milestones and where it
  started, against the latest weigh-in (the trend since the phase 7 leftovers).
- Goals appear in `books_list` and `food_history` and in the weekly review skill (`hub_goals`).
- New tools: `hub_lists` (all lists, trips and occasions; one with its items or its days and suggestions; create,
  edit, add, remove, reorder, delete) and `hub_goals` (progress; set, change, remove). `hub_timeline` takes `trip`.
- `Store`: `related(..., { order: 'position' })`, links with `keep` (insert only), `timeline`/`timelineTotals` with
  `unlinked`, `find` with `every`. No migration: everything is records and links.
- Different from the plan: one `lists` domain instead of `events` and `lists`, since trips and lists are matched and
  shown by the same tool and one catalog query finds either; goals name what they count as `of: { domain, type }`
  (`domain` is a column name); metrics are timeline labels (`meals_cooked`, not `cooked_meals`); `hub_goals` is a
  tool beyond the five planned, since goals are a different shape from lists, and `hub_link` was not needed: `hub_lists`
  adds and removes `part_of` and `in_list` links, and people's links are edited through the logging tools.

**Phase 6: sharing and history (medium). Done.**
- `changes` (migration `0008_changes.sql`, `src/core/changes.js`): one row per record or link written, in the same
  batch as the write (`Store`), so logging adds no query and no rows to the Worker; the `before` is taken by a
  subquery inside that statement. A `tx` groups the rows of one tool call or page action (`Store.forCall`, called by
  `runTool`), with the `actor` (`claude`, `web`, an API device, or `grant:<id>`) and `tool`. Ops: `put` and `remove`
  (the record before, with its links for a remove), `link` (the link before, and after), `unlink` and `move` (the
  links removed or copied). Backfills and "last opened" stamps are not logged. Kept 90 days (`CHANGES_KEEP_DAYS`)
  and at most 10,000 rows, pruned oldest first in the background at most hourly.
- Undo: `hub_changes` {undo: "last" or an id}. Set-based SQL over the change's own rows, in one batch: records it
  wrote go back to their first `before` (deleted if new), records it deleted come back with their links, links it
  made are removed and links it removed or changed are put back where both ends exist. Four reads plus that batch,
  whatever the size (a place deleted with 180 visits returns no rows). The undo is itself a change (`undo` = the tx),
  so undoing it redoes. Refused when a record it touched changed since (undo newest first; later changes that were
  undone do not block), when already undone, when it revoked a share link, or when older than the log keeps whole.
- "What changed through this link": `hub_changes` {by: "Mom"} and, with Undo buttons, the settings page and the
  kitchen page's Sharing section. Answers group a change's rows by kind ("removed place X; removed visit X (+15 more
  visits)"), one line per change.
- Grants (`src/core/grants.js`): `grant` records in `shares` {name, hash, scope, target?, can_edit, last_used?},
  linked `shared_with` the person. Scopes: `kitchen` (meal plan and groceries), `watchlist`, `reading`, `list` and
  `trip` (a trip or occasion; both with `target`). Made and revoked with `hub_lists` {share: {with, edit}, unshare}
  (`name` "watchlist", "reading list" or "kitchen" for the built-in scopes) and on the settings page. Each scope has
  one guest page at `/s/<token>` showing only its own items and fields; edit links add (and tick groceries, mark a
  watchlist title watched) through the owner's own tools, logged as `grant:<id>`. Old kitchen `link` records are
  read as kitchen grants and turned into grants with the same id and hash (`hub-share-grants`), so sent links work.
- Security: 24 random bytes per token, only a SHA-256 kept, compared in constant time against every grant;
  revoking deletes the grant (next request fails); every action re-checks its scope (a list or trip comes from
  the grant, never the form); guests see fixed error messages; Origin check on every POST, 4 KB bodies, capped
  text, 60 changes an hour per link; `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, `no-store`.
- Different from the plan: a `hub_changes` tool for history and undo instead of an `undo` argument on each write
  tool (a change can span domains and tools, and one small tool costs less context than an argument on twenty);
  `changes` also has `tx`, `tool`, `after` (for links) and `undo`, and the actor index is (actor, seq); ops are
  `put`/`remove`/`link`/`unlink`/`move` (no `patch`: a patch is a put). Scopes are kitchen, watchlist, reading,
  list and trip rather than "a record or a domain": each needs its own page and its own safe edits anyway.

**Phase 7 (recap): a month or year in review (small). Done.**
- `hub_timeline {recap}`: "2026", "2026-11", "november", "this month", "last month", "this year", "last year", or
  "range" with since/until (at most 366 days), in the owner's time zone. A period still going stops at today and is
  compared with the same days of the one before; a whole month with the whole month before. The answer is
  `{ recap, since, until, compared_with, areas: { <domain>: { headline, highlights } }, people, trips, goals }`;
  areas with nothing in the period are left out, and `domains` keeps only some.
- Each domain declares `recap(ctx, period)` on its default export, written in its own `recap.js` (fitness, media,
  books, food, places, kitchen, sessions; contract in `src/core/recap.js`, DOMAINS.md). The hub runs them in parallel
  and adds what crosses domains: who the owner did the most with (`linkCounts` of `with`, then the top three by
  kind), trips and occasions overlapping the period with how many things are on each, and each goal over the period
  (one `group()` each: the average per week or month against the target, or the total against what these days
  expect; a goal set after the period is left out; the weight goal reads the trend weight at its end, since the phase 7 leftovers, and its milestones).
- Firsts, bests and comparisons where they are one more total: new restaurants and places (their `first_visited`),
  the best meal out, the best rated books and titles, the heaviest PRs, the longest run or ride, the most read
  author, and the period before for every headline count.
- `batchedReads(store)` (`src/core/batch.js`): a read-only Store whose reads started together go out in one
  `db.batch()`, one query. Hooks use the ordinary Store API, and the recap costs as many queries as waves of reads:
  two (everything; then the names of the top records, the goals' totals and the top people's kinds).
- `Store.group`: `days: true` (distinct days: days logged, days trained) and `by: 'parent.<field>'` (log records by a
  field of their parent, looked up by primary key: visits by the place's cuisine, watches by the title's genres).
  An array field's key comes back as its JSON text; `tally()` splits it.
- Against three years of history: a year is 2 queries, 195 rows and about 850 tokens; a month 2 queries, 124 rows
  and about 600 tokens.
- Different from the plan: an argument on `hub_timeline` rather than a new tool (it takes the same range and
  `domains` arguments, and an argument costs less context than a tool). No "new people" (everyone the phase 2
  backfill made would look new) and no busiest month (a dozen rows per area for one line).

**Phase 7 (books and media): Done.**
- The reading log: a `progress` record per update of a book (`books_update` page or percent, a start, finish or drop;
  `books_add` with a status), child of the book, written in the same batch as the book: the page reached, `read` (pages
  since the previous known page; a finish counts the pages left, a book finished without page updates adds none) and the
  status it moved to. `books_update` takes `date` ("yesterday"), used for the log and the started, finished or dropped
  date. Old books get no log: reading days start with page updates, rather than inventing days from start and finish
  dates.
- `books_stats` (`src/domains/books/reading.js`): for a year (default this year) or a period, books and pages finished
  by month, pages read and reading days by month, ratings (average, spread, a 0-10 histogram), lengths, genres, fiction
  vs non-fiction (from genres), moods, pace, top authors, days per book, highlights, books dropped, and the current and
  longest reading streak (`runs` over the log). Four queries for any period. The books finished in a period are catalog
  rows (one per book, a few dozen a year), read in one query with only the fields stats need and counted in code; the
  log, which grows with every update, is only grouped in SQL (`group` by month with `days`) and read by `runs`.
- Moods (StoryGraph's fourteen, with synonyms: "uplifting" is hopeful) and `pace` (slow, medium, fast) on a book, filled
  in by Claude; other words stay tags. StoryGraph imports fill both. `books_recommend` matches `mood` to the books'
  moods first and takes `pace`.
- Quotes: `quote` records of the book (`text`, `page`, `note`), saved with `books_update` {quote} (alone, the book is
  not rewritten), listed and searched with `books_list` {quotes, book, query} (children or `find`, a page and a total),
  deleted with `books_remove` {quote_id}. Deleting a book deletes its log and quotes, a page at a time.
- `media_stats`: `year`; `watching` gains `hours_by_month`, the ratings given in the period (average, spread,
  histogram), the genres watched most, `most_rewatched`; the library gains a ratings histogram and `genres_by_rating`.
  Hours by month come from one `group` by month and title over the last 12 months of the period, times each title's
  runtime: nothing is stored on watches, so a runtime set later fixes past months at once.
- For a recap: `readingStats` / `readingSummary` (books) and `watchingStats` / `watchingSummary` (media) take
  `(ctx, { since, until })`; the summaries are two queries each.
- `Store.group`: `by` can be a list of keys (`['month', 'title_id']`, the key an array), and `days: true` counts the
  distinct days of each group. No migration: the log and quotes are record types.
- Different from the plan: a `books_stats` tool rather than a `stats` argument on `books_list`. Its answer is a
  different shape with the stats budget (2,500), `books_list`'s filters and sections don't apply to it, and the
  server's chart guidance already sends Claude to `*_stats`. Quotes are read through `books_list` and written
  through `books_update`, so no other tool was added.

**Phase 7 (fitness): Done.**
- Weight trend: an exponential moving average of weigh-ins (alpha 0.1 a day, a gap of n days weighted as n days,
  same-day weigh-ins averaged) from one 63-day window (28 days of rate plus 35 to settle), never the whole log. Its
  weekly rate and an ETA to `target_weight` are in `fitness_log_weight`, `fitness_get_goals` and the stats weight
  trend; a period's trend change is given only when the window covers its start.
- Adaptive expenditure in `fitness_stats`: average intake on logged days over the 28 days ending yesterday (or
  `until`), minus the trend's change at 3,500 kcal a lb (7,700 a kg). High or medium confidence, or
  `needs_more_data` under 14 logged days or 6 weigh-ins; suggested calories for the new goal `weekly_rate` (else
  toward `target_weight`) and for maintenance. Intake reuses the period's daily totals when they cover the window.
- Targets by weekday: `fitness_set_goals` `days` writes `goals.by_weekday`; day summaries, remaining and stats
  averages compare each day with its own target.
- Workouts: exercises keep `sets_detail` (`{reps, weight, type: warmup|working|drop|failure, rpe}`), `rpe` and
  `superset`; `sets`/`reps`/`weight` describe working sets, so warm-ups count toward no PR, volume or sets. A
  new `e1rm` PR metric (Epley, sets of 12 reps or fewer). `group_sets` (working sets per muscle group, main group 1,
  others 0.5) is derived at save time, so weekly sets per muscle are a SQL sum. `fitness_stats` `exercise` gives one
  lift's progress (`exercise_keys has`, at most 400 workouts, one row a session or a week past 60).
- `routine` records (catalog, id `rt_<slug>`): saved with `save_routine` (`save_only`), logged with `routine`
  filled from the newest 30 workouts with those lifts (`exercise_keys hasAny`), listed with last done in
  `fitness_suggest_workout`, deleted with `fitness_delete_entry` {type: "routine"}.
- `measurement` records (date, unit in|cm, nine sites, body fat) logged with `fitness_log_weight` `measurements`
  (weight optional), searchable, editable; latest and change per site in stats.
- No migration: new record types and fields. Backfills `fitness-workout-sets` (`group_sets` on old
  workouts, 200 a step) and `fitness-prs-e1rm` (replays workouts; only e1RM records are new). Every new argument and answer has a
  budget case; the costliest new one is `fitness_stats` (a past month) at 9 queries, 148 rows, 745 tokens.
- Different from the plan: no new tools and nothing added to the server instructions; routines are listed by
  `fitness_suggest_workout` rather than a list argument; per-exercise history is an argument on `fitness_stats`
  rather than `fitness_search`. Not done here, done below (phase 7 leftovers): the fasting window, measurements on
  `hub_timeline`, and the weight goal on the trend. The monthly report is the recap work.

**Phase 7 leftovers (fasting, owned media, measurements, weight goal on the trend): Done.**
- Fasting window: each day's first and last meal time come from `dailyActivity`'s one query (`Store.group` gains
  `{ field, type, as }` totals: MIN/MAX of `time` over meals only, next to the workouts of the same days), so
  `fitness_stats` adds no query and no row (`nutrition.fasting`: average first and last meal, eating window, hours
  fasted since the day before's last meal, `days_met`, `days_without_times`). `fitness_day_summary` reads the day
  before's first and last time with one `group` (1 row). A day counts with two meal times at least; the fast also
  needs the day before to count. Target: `fitness_set_goals` `fasting` ("16:8" or 16) as `fasting_hours`; `met`
  is the fast against it, else the eating window. A fitness setting, not a `hub_goals` metric: it is a daily
  shape rather than a count per period.
- Owned media: `owned` on a title, a list of formats (`4k`, `blu-ray`, `dvd`, `digital`, `vhs`, synonyms mapped;
  `owned` alone when unknown), set by `media_add_title` (merged) and `media_update_title` (replaced, null clears).
  `media_search` `owned` filters it (a format, true, false) and finds it as text; `media_stats` counts per format.
  Titles are a catalog read whole, so no query is added.
- Measurements on `hub_timeline`: a `measurement` timeline entry ("Measured waist 34.5 in, hips 40 in"), counted
  in the totals; not offered as a trip suggestion.
- Weight goal on the trend: a level timeline entry may give `level.current(store, { until, unit })`; fitness's
  reads the 63 days of weigh-ins ending `until` (one query, as fitness does) and returns the trend weight and its
  date, with the latest weigh-in. `hub_goals` shows `trend` (compared with the target, milestones and `done`) and
  `latest`; the recap's goals line says "trend 181.7 on 2026-11-30 (latest 181.1 on 2026-11-30)". With no
  weigh-in in the window it falls back to the latest weigh-in, as before.
- Budgets: `fitness_stats` (a month, fasting vs target) 9 queries, 153 rows, 853 tokens; `fitness_day_summary`
  3 queries (was 2); `media_search` (every owned movie, 50) 1 query, 1,207 tokens; `hub_timeline` (fitness, 31
  days) 4 queries, 67 rows, 783 tokens; `hub_goals` 9 queries, 150 rows (was 124: the trend window), the year
  recap 3 queries, 324 rows (was 298).
- No new tools, no migration, nothing added to the server instructions.

**Phase 8 (pantry and budget): Done.**
- Pantry records gain optional `qty` and `unit` (how much is left), `expires` (the use-by day), `opened` and `out`
  (`src/domains/kitchen/pantry.js`). One without an amount is a staple, as before. Only what is in stock keeps an
  item off lists built from the plan (`stockKeys`); something used up does not.
- `kitchen_groceries`: `pantry_add` takes "12 eggs" or `{ name, qty, unit, expires, opened }` and updates or restocks
  an item already there (qty 0 is used up); `pantry_use` ("eggs": used up, "3 eggs": used some, in the same unit or
  between weights) marks it out and puts it on the list. An owner ticking off an item that was out restocks it with
  the list's amount (a buying amount, not "2 tbsp"); `stock: true` with check or clear_checked puts every picked-up
  item in the pantry. A list item put in the pantry is marked `stocked`, so it never counts twice.
- Use soon: in-stock items with a use-by day within 4 days or past. `kitchen_meal_plan` lists up to 8 (`use_soon`)
  with the planned meals that use them, flagging a meal planned after the day; `food_recommend` gives recipes
  `uses_soon` (ingredient keys) and a small boost, and its guidance says so.
- Prices: a grocery item may carry the owner's `price`. Otherwise its cost comes from its best deal only where units
  allow: a weight for a per-lb deal; for a per-item deal, packages named, the count a pack size needs ("18 ct"), the
  packages a weight needs ("2 lb bag"), or one package; per piece ("2 for $4") times the count. Everything else is
  unpriced, and the estimate says how many items it leaves out ("a floor"). No price is invented.
- Budget: one `budget` record (`kb_budget`, `{ weekly }`), set with `kitchen_groceries` `budget` (0 removes it). The
  list's answer has `estimate` and `budget` lines; a change to prices or the budget answers with them.
- Share links: a guest's `kitchen_groceries` call may only add, check and uncheck (`ctx.grant`); it never restocks
  the pantry (the owner's clear does). The shared page shows no prices, estimate, budget or pantry.
- `food_recommend` cooking reads (deals, grocery keys, the week's plans, the pantry) go out as one query through
  `batchedReads`: 12 queries became 10 (craving 14 to 12).
- No migration and no backfill: old pantry records are staples. Budget cases: the list with no arguments 4 queries,
  198 rows, 2,112 tokens; stocking, using, checking with stock and pricing 41 to 85 tokens; clearing 40 items into the
  pantry 6 queries, 229 tokens; `kitchen_meal_plan` 1,284; `food_recommend` (craving) 2,454.
- Not done: a price book (prices remembered after the list is cleared), spending from receipts, unit conversion
  beyond weights, and per-person or per-store budgets.

**Phase 8 (planning): Done.**
- Recipe scaling: a plan entry's `servings` over the recipe's gives a factor (`kitchen/scale.js`). The meal plan
  shows `scale` on the meal and the recipe's ingredients scaled (`scaled: "×2 (8 servings)"`); `from_plan` grocery
  quantities are scaled before they are merged. Only a leading amount is multiplied (fractions, mixed numbers,
  ranges, "a"/"an"); a package size right after it ("1 (14 oz) can") stays; a line without an amount is kept as
  written. A recipe planned twice with different servings is bought once at the larger.
- Reusable menus: `menu` records (kitchen catalog, id `mn_<slug>`: name, days, start_weekday, meals with a day
  offset, meal, name, recipe_id, servings). `kitchen_plan_meals` `menu: {save, since, until}` saves the plan's
  days; `{apply, start}` plans them from `start` (default the next day with the menu's first weekday). A slot
  that already has another meal is skipped and listed under `clashes`; the same recipe there counts as
  `already_planned`, so applying twice adds nothing. `{delete}` leaves the plan alone. `kitchen_meal_plan` lists
  menus (owner only) and shows one with `menu`.
- Nutrition per serving: `recipe.nutrition = {v, matched, of, per_serving?, servings_unknown?, missing?, not_counted?}`
  from the ingredients through the food memory and the bundled USDA table (`food/recipe-nutrition.js`). Amounts are
  read as bought: "raw X", "uncooked X" and "dry X" are looked up first unless the line says cooked; "1 can (15 oz)"
  and "4 fillets (6 oz each)" are weights; "kidney or pinto beans" tries each. `per_serving` is given only when
  every line that matters was counted: anything not found goes in `missing` and there is no total, never a partial
  one. Seasoning, low-calorie vegetables and lines with no amount are left out and listed in `not_counted`; water,
  salt and pepper count as nothing. Derived when a recipe is saved or its ingredients or servings change; shown on
  `food_get` (`per_serving` text), as `kcal_per_serving` in the meal plan, and used by `fitness_log_meal {recipe}`
  when the owner has not logged that dish with its own numbers (marked estimated).
- Preferences: one `preferences` record in food (id `preferences`: `diet`, `allergies`, `dislikes`), set with
  `food_update {preferences: {diet, allergies, dislikes, mode: add|remove|replace}}` (owner only). Allergies and
  diets match by food group (peanut, tree nut, shellfish, fish, dairy, egg, gluten, soy, sesame, meat, pork,
  alcohol, honey) with exceptions ("coconut milk", "nutmeg"); dislikes match the words. `food_recommend` leaves
  out recipes and loved dishes that hit an allergy or the diet and says how many, lowers dislikes, and adds
  `preferences` (one line). `kitchen_plan_meals`, `food_save_recipe`, `food_get` and `kitchen_suggest_swaps` flag
  a clash (`preferences_flag(s)`); the meal plan puts `flag` on the recipe; `kitchen_deals` drops recipes and
  meat deals that go against them. The record is read in the same query as the recipes.
- No migration. Backfill `food-recipe-nutrition` (50 recipes a step, by id, after `food-recipe-keys`; writes only
  what changed). Budget cases for every new argument; the costliest new answer is `kitchen_plan_meals` applying a
  menu with clashes (4 queries, 14 rows, 237 tokens). `food_recommend` (craving) is 2,428 tokens.
- Pages: `/kitchen` shows servings and scale on plan entries, flags, per-serving nutrition and what was not
  counted on recipe cards, the preferences line, and a Menus block (save this week; put a menu on the plan
  with a confirm, then what was added and what clashed). Shared pages show none of it.
- Different from the plan: no new tools, no server instruction changes. Not done: editing preferences on the
  page (Claude sets them); recipe nutrition is not recomputed when the food memory learns a better number
  (saving the recipe again does it); amounts of the same ingredient in different units are not summed.

**Phase 8 (ranking and maps): Done.**
- Ranking by comparison, as in Beli (`src/core/ranking.js`): `food_add_place` and `places_add` take `rank` (liked,
  fine or disliked; `none` takes a place out), then `rank_step` and `answer` (better, worse, same, stop) until the
  place lands. Liked is 7-10, fine 4-6.9, disliked 0-3.9. Each question halves the part of the tier left to search, so
  it takes about log2(n) questions. Each place ranked by comparison is one step of the search. Places rated by hand
  with the same whole number are one step together, asked about through the most visited of them. Starting asks
  without writing.
- Hand ratings stay meaningful: they are anchors and never move. A ranked place gets an evenly spaced score in the gap
  between the anchors (or tier edges) around it, together with the run of ranked places in that gap; the run is
  rescored in the same write. Restaurants: `rank_score` is the rating (`summarize`). Places: `rating` is
  `rank_score`, and the rating from visits is kept as `hand_rating` (what unranking restores). A hand rating
  (`food_add_place`, `food_update`, `places_add`, the intake pages) replaces the rank and answers `unranked`. A
  visit rated in another tier keeps the rank and adds `rank_note`.
- Where the search is travels in the step (`<tier>.<lo>.<hi>.<n>.<hash>`, the hash over the tier's steps), so the
  server keeps no session. If the ranking changed meanwhile, it starts over and says so. Landing is one logged commit:
  the records, the list link and, the first time, the list. `hub_changes` undoes it.
- The order lives on hub lists: `li_rank-restaurants`, and `li_rank-<category>` for places (national parks are
  ranked among national parks). Links have fractional positions: midpoints, renumbered when a gap is under 1e-6 or
  the order was changed by hand. A place squeezed down to the hand rating just above it gets link data
  `{below: true}`, so it stays after that rating. `hub_lists` shows them like any list.
- Maps: `address` and `coords` ("lat, lng", [lat, lng], "" clears) on `food_add_place`, `food_update`,
  `places_add` and `places_log_visit` (fills blanks), stored as `address`, `lat`, `lng`. Claude fills them from
  its own knowledge. Pages build Apple Maps and Google Maps search links (`src/core/maps.js`): no key, nothing sent
  from the server, `rel="noreferrer"`, and only the place tapped goes to the map service.
- Pages: `/food` (restaurants by tier, rank buttons, map links), `/places/rank` (how was it, then two big "which
  was better?" buttons, then where it landed) and `/places/map` (every place grouped by city, with map links).
- Against three years of history, `food_add_place` with `rank` costs 5-6 queries, about 270 rows and under 90
  tokens to start. Each answer costs 4 queries, about 120 rows and about 50 tokens. Landing costs 6 queries and
  about 125 rows. A busy restaurant takes 3-4 calls in all; a place takes 2.
- No migration and no backfill: `rank_score`, `hand_rating`, `address`, `lat` and `lng` are fields, and the
  order is list links.
- Different from the plan: no new tools and nothing added to the server instructions. The map view is links grouped
  by city, not a drawn map: tiles would tell a map service every place on the page as it opens, and Apple's and
  Google's embeds need a key. Not done:
  - A place whose category changes keeps its score but drops out of the old category's order at the next landing
    there.
  - Map links are not in tool answers (Claude can make them).
  - `food_log_visit` takes no coordinates.

**Pace: Done.**
- A workout's pace is worked out when it is shown, from its distance and `duration_min` (nothing stored): per mile
  or km for runs, walks and hikes, mph or km/h for rides, per 100 m or yd for swims, per 500 m for rows. An
  exercise with its own distance and minutes (a 2000 m row in a circuit) has its own; a workout's minutes count for
  its distance only when it has no exercises, so a lifting hour is never a pace. `fitness_log_workout` says it
  ("Logged run (3.1 mi, 26 min, 8:23 /mi)").
- New PR metrics, with `cmp` in km/h so higher is still better: `pace` (or `speed` for rides) over at least 1 km
  (swims 100 m, rows 500 m, rides 3 km), and for runs `time_1mi`, `time_5k`, `time_10k`, `time_half` and
  `time_marathon` when the run is within 2.5% of that distance (3.1 mi is a 5K, 3 mi is not). PR rows gain `text`
  ("run 5K in 26:03 (was 27:04)").
- `fitness_stats` `exercise` for a distance activity ("run", "running", "bike"): distance, minutes and pace per
  session (weekly totals past 60), the fastest session, `pace_change` first to last, and all-time bests.
- Distances in meters or yards may go past 1000 (a 2000 m row); 1000 km is the limit in any unit.
- No migration. Backfill `fitness-prs-pace` replays workouts, as `fitness-prs-e1rm` did; only the new records
  are new.

**Later, opt-in:** photo attachments (R2), live USDA and barcode lookups, sharing between hubs.

## 7. Tools: more done on the server, not more tools

Every tool is described to Claude in every conversation, so adding tools has a cost. Prefer new
arguments on existing tools over new tools:
- `with`, `recommended_by`, `trip` and `list` arguments on the logging tools, linked on the
  server.
- `fitness_log_meal` fills nutrition and links recipes itself.
- Recommenders read links and the taste profile themselves and return the reasons.

Only five new tools are planned across all phases: `hub_timeline`, `hub_people`, `hub_link`
(connect or disconnect any two things, and list what is connected), `hub_lists` and
`hub_undo`.
