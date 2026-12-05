# Data model plan

Status: proposal, December 2026. Nothing here is built yet.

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

What goes wrong today is not the single table but how it is read (fixed in phase 0):
- Date filters wrap the column in `COALESCE` and `substr`, so they can't use the index. Every
  date lookup reads every row of that type, and D1 bills rows read.
- Several tools load a whole domain and filter in code.
- Every save reads the row back: two queries instead of one.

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

Links between records of one domain (a visit's dishes, a watch's title) can stay in JSON where
the tools already handle them; `links` is required for anything that crosses domains or points at
a person.

### New things are record types

| Domain | Type | Fields (JSON) |
|---|---|---|
| `people` | `person` | name, aliases[], relation (household, family, friend), notes |
| `food` | `food` | name, aliases[], kind (generic, home, restaurant, packaged), unit, grams_per_unit, per_unit nutrition, nutrition_source |
| `events` | `trip`, `occasion` | name, date (start), end_date, place, notes |
| `lists` | `list` | name, description, domains[] |
| `goals` | `goal` | domain, metric (books_finished, cooked_meals, workouts), target, period |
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
  per_unit    TEXT NOT NULL DEFAULT '{}', -- {calories, protein_g, carbs_g, fat_g, fiber_g}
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

## 3. What is deliberately not changing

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

## 4. Rules for every migration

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

## 5. Phases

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

**Phase 1: links and people (medium)**
- `links` table, the relation vocabulary, and `Store` helpers (`link`, `unlink`, `related`).
- `person` records. Backfill: `companions`, `with_whom`, `recommended_by` and share link names
  become people and `with` / `recommended_by` links; `recipe_id`, `place_id`, `title_id` get links
  where they cross domains.
- Existing tools take people by name (`with: ["Sam"]`) and link on the server. No new tool
  calls for Claude.
- New tools: `hub_timeline` (everything in a date range, across domains) and `hub_people`.
- Migration `0004_links.sql`.

**Phase 2: food memory (medium)**
- `food` records, `food_stats`, the item-to-food key on meals, and the backfill from existing
  meals.
- `fitness_log_meal` fills nutrition from memory, scaled to the portion; reports what it reused
  or assumed; flags unusual photo portions. Item-level corrections.
- Bundled table of about 400 common foods (USDA, public domain).
- Logging a meal can name the recipe or place; the hub links it and logs the cook or visit in
  the same call. Repeated home meals become recipe suggestions in `food_recommend`.
- Migration `0005_food.sql`.

**Phase 3: across books, shows and movies (medium)**
- `external_ids`. `adaptation_of`, `in_series`, `by` links.
- Shared tag vocabulary; one taste profile used by both recommenders.
- "Read before you watch" and "the movie of the book you loved" in recommendations.
- Import tools for Goodreads, StoryGraph and Letterboxd CSV exports, de-duplicated by ISBN or
  TMDB id.
- Migration `0006_external_ids.sql`.

**Phase 4: occasions, lists and goals (medium)**
- `trip`, `occasion`, `list` and `goal` records with `part_of` and `in_list` links.
- Records within a trip's dates are suggested for it.
- Goals for books, cooking and workouts, reported in the weekly review.

**Phase 5: sharing and history (medium)**
- `changes` log, "undo that", and "what changed through this link".
- Share links become general grants: a watchlist, a reading list, a list or a trip, view or edit.
- Migration `0007_changes.sql`.

**Later, opt-in:** photo attachments (R2), live USDA and barcode lookups, sharing between hubs.

## 6. Tools: more done on the server, not more tools

Every tool is described to Claude in every conversation, so adding tools has a cost. Prefer new
arguments on existing tools over new tools:
- `with`, `recommended_by`, `trip` and `list` arguments on the logging tools, linked on the
  server.
- `fitness_log_meal` fills nutrition and links recipes itself.
- Recommenders read links and the taste profile themselves and return the reasons.

Only five new tools are planned across all phases: `hub_timeline`, `hub_people`, `hub_link`
(connect or disconnect any two things, and list what is connected), `hub_lists` and
`hub_undo`.
