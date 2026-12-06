# Writing a domain module

A domain is one folder under `src/domains/<name>/` whose `index.js` default-exports:

```js
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { search } from '../../core/search.js';

export default {
  name: 'media',                       // also the storage domain key
  description: 'TV and movie tracker…', // one line, shown to Claude at connect time
  tools: [ /* defineTool(...) */ ],
  backfills: [ /* optional, see "Data backfills" */ ],
  timeline: [ /* optional, see "The timeline" */ ],
  recap,                               // optional: (ctx, period) => { headline, highlights }, see "A month or year in review"
  listable: ['title'],                 // optional: catalog types hub_lists finds by name (see "Lists, trips and goals")
};
```

`src/registry.js` already imports every domain. Don't edit it, `src/core/*`, `src/index.js` or `src/mcp.js`; if you need a core change, say so in your report.

## Tools

```js
defineTool({
  name: 'media_log_watch',             // <domain>_<verb>_<noun>, snake_case, unique across the hub
  description: 'Log that the owner watched a movie or episode. Use when they say…',
  input: {                             // JSON Schema properties (top-level types/enums are validated)
    title: { type: 'string', description: 'Title name or id' },
    rating: { type: 'number', minimum: 0, maximum: 10 },
  },
  required: ['title'],
  readOnly: false,                     // true for search / list / stats / recommend
  handler: async (args, ctx) => { … return plainJsonObject; },
});
```

- `ctx.store`: the storage API below. `ctx.now()`: current `Date`. `localDate(ctx, offsetDays)`: today (`YYYY-MM-DD`) in the owner's time zone. Use it whenever the owner omits a date.
- Throw `ToolError('message')` for bad input. Claude sees the message and can retry, so make it say what to fix.
- Return compact JSON objects. Lists should have a default `limit` (around 25) and say how many there are in total.
- Claude reads every answer, so each tool has a size budget (see "Budgets" below).
- Descriptions are the only manual Claude gets: say when to use the tool, what units fields take, and what it returns. Voice input is messy, so be lenient (accept names, not just ids; accept "lbs", "kg"…).

## Storage (`ctx.store`)

One generic table. A record is a flat object `{ id, type, date?, ...fields }`. `type` is the kind within your domain (e.g. `title`, `watch`). `date` is the day it's *about* (`YYYY-MM-DD`, or full ISO). Other fields can be any JSON.

Decide for each type whether it is a **catalog** or a **log**:
- **Catalog**: things the owner has (titles, books, places, recipes, pantry). It grows slowly, so a tool may load it whole with `all: true`, ideally with `fields`.
- **Log**: things that happen (meals, watches, visits, workouts). It grows forever, so never load it whole. Read it by a date window, a `limit`, `latest`, `children`, or totals from `group`.

A log record that belongs to a catalog record (a watch of a title, a visit to a place) stores its id as `parent`, and is read with `children`. When a tool would otherwise recount history on every call, keep the total on the catalog record (a title's `watch_count`), update it in the same `putMany` as the log write, and add a backfill that rebuilds it.

| Call | Does |
|---|---|
| `await store.put(domain, record)` | Insert, or replace if `id` exists (an id is generated if missing). Returns the stored record with `created_at`, `updated_at`, `device`. |
| `await store.get(domain, id)` | One record, or `null`. |
| `await store.list(domain, { type, since, until, where, order, fields, limit, all })` | Newest first by `date` (else `created_at`). `type` can be an array. `until` is inclusive of that day. **`limit` defaults to 50**; `all: true` returns every match (catalog types only). |
| `await store.getMany(domain, ids, { fields })` | Records by id, in that order. One query however many. |
| `await store.latest(domain, { type, by, ...filters })` | The newest one: by `date` (`by: 'when'`, default) or by when it was logged (`by: 'created'`). |
| `await store.children(domain, parentId, { type, since, limit, ... })` | Records whose `parent` is that id (indexed). |
| `await store.find(domain, { type, text, where, since, limit, every })` | Records containing any word of `text` (case, accents and plurals ignored: "pho" finds "Phở"), filtered in SQL, newest first, up to 200. `every: true`: every word, for looking a name up. Rank them in code with `search()`. |
| `await store.group(domain, { type, by, sum, avg, min, max, values, ...filters })` | Totals in SQL. `by`: `'day'`, `'week'`, `'month'`, `'year'` or a field. Returns `[{ key, count, sum: {field}, ... }]`. `values: ['key']` adds `values.key`: the field's distinct values as one array, one row instead of one per record. `each: 'items'` groups the elements of an array field instead (`by` and the totals then name element fields: calories per food over meal items); `top: N` (with `rank`, one of the `sum` fields, or by count) keeps only the N biggest groups. `days: true` adds `days`, the distinct days of each group (days logged, reading days). `by: ['month', 'title_id']` groups by several keys at once (`key` is then an array: hours per month need each title's runtime). `by: 'parent.<field>'` groups log records by a field of their parent (visits by the place's `cuisine`); an array field's key is its JSON text (`tally()` in `src/core/recap.js` splits it). In `sum`, `avg`, `min` or `max`, `{ field, type, as }` totals one type only, named `as` (a day's first and last meal time next to its workouts). |
| `await store.runs(domain, { type, since, until, where })` | Streaks: `{ longest, last }`, each `{ first, last, days }`, the longest and the most recent run of consecutive days with a matching record, found in SQL over all of history (two rows). `null` if nothing matches. |
| `await store.count(domain, { type, ...filters })` | How many match. |
| `await store.patch(domain, id, changes)` | Merge changes in; a field set to `null` is removed. Returns the record or `null`. |
| `await store.remove(domain, id)` | Delete; returns `true`/`false`. |
| `await store.putMany(domain, records)` | Insert or replace many in one transaction. Returns the stored records. |
| `await store.removeMany(domain, ids)` | Delete many in one transaction. Returns how many were removed. |
| `await store.write(domain, { put, remove })` | Puts and deletes together in one transaction (one query). Returns `{ put, removed }`. |
| `await store.commit({ move, remove, put, unlink, link, ids, foodStats })` | Writes across domains and links in one transaction (one query), in an order the foreign keys accept. `put`/`remove` are `{ domain: [...] }`; `ids` are outside ids (below); `foodStats` are rows of the derived `food_stats` table (a row with `times: 0` is deleted). Returns `{ put: { domain: records }, removed, unlinked, linked }`. |
| `await store.findExternal([[source, ext_id], ...])` / `externalIdsOf(domain, id)` | Which records some outside ids name (a `Map` from `"source:ext_id"` to `[domain, id]`, one query however many) / one record's ids. |
| `store.stage()` | A unit of work: has the same reads, but `put`, `putMany`, `write`, `commit`, `link`... only collect, and `await tx.apply(more)` writes everything (plus `more`, commit's arguments) in one query. Lets one tool reuse another's handler (`{ ...ctx, store: tx }`) and still write once: `fitness_log_meal` logs a visit this way. |
| `await store.foodStats(ids)` / `listFoodStats({ since, minTimes, limit })` | `food_stats` rows by food id (a `Map`), or the most eaten since a day. One query. |
| `mergeRecord(record, changes)` | What `patch` would store, without touching the database. Use it to change records you already loaded, then `putMany` them. |

**Query budget.** On Cloudflare's free plan, one request can run at most 50 database queries, and a batch counts as one. `put`, `get`, `list` and `remove` are one query each; `patch` is two; `putMany` and `removeMany` are one no matter how many rows. Never call `put`, `patch` or `remove` in a loop over user data: collect the changes and write them with `putMany` and `removeMany`. Tests can check a tool's cost with `ctx.queries()` from `testContext()` (see `src/core/store.test.js`).

**Filters** (`where`) run in SQL on any field: `{ status: 'wishlist' }`, `{ rating: { gte: 8 } }`, `{ status: { in: ['a', 'b'] } }`, `{ genres: { has: 'comedy' } }`, `{ genres: { has_contains: 'comedy' } }` (an element containing it: "dark comedy"), `{ author: { contains: 'le guin' } }` (case ignored), `{ name: { eqi: 'dune' } }`, `{ rating: null }` (missing), `{ parent: { exists: true } }`, `{ keys: { hasAny: ['a', 'b'] } }` (an array field holding any of these). `order: { by: 'rating' }` sorts by a field, newest first otherwise; `order` can be a list, and `{ by: 'priority', rank: ['high', '*', 'low'] }` sorts by a fixed order of values (`*` is every other value). On `list`, `parentWhere` filters log records by their parent record (watches of titles rated 8 or more: `{ type: 'watch', parentWhere: { rating: { gte: 8 } } }`). Work done in SQL does not count toward the Worker's 10 ms of CPU, so filter, sort and total there; keep fuzzy matching and scoring of short lists in code. `search(records, { query, fields, filters, since, until, limit, sort })` from `src/core/search.js` ranks loaded records.

**Text matching** ignores case and accents everywhere: use `fold(text)` (or `foldIncludes(text, part)`) from `src/core/search.js` when comparing text in code, never `toLowerCase()`, so code agrees with `find`. To look up a catalog record by a spoken name (typos, partial names, the same name in another area), reuse `rankMatches`, `pickMatch` and `nameKey` from `src/domains/food/lib.js`, as food and places do. For `find` to match accented text, `put` keeps folded words inside the record (as `_f`; reads never return it). A domain that uses `find` exports `foldBackfill('<domain>-search-fold', domain)` from `src/core/backfill.js` so records saved before get them.

**Outside ids** (`external_ids`, migration 0007): an ISBN, a TMDB or IMDb id, a Goodreads id. Pass them to `commit` as `ids: [{ source, ext_id, to: [domain, id] }]` (`source` is lowercase, e.g. `isbn`, `tmdb`); an id that already names a record keeps it (first wins), and the ids go when the record is deleted. Look one up with `findExternal` before matching by name, so the same id never makes two records. Normalise first (ISBN-13 digits; TMDB as `movie/603` or `tv/1399`).

**Keys for matching in SQL.** A catalog that other domains or imports match by name stores a normalised `key` on each record (a book's `titleKey(title)`, a title's `nameKey(name)`), written on every save and filled in by a backfill, so a lookup of many names is one `where: { key: { in: [...] } }` query instead of loading the catalog.

**Genres** are one vocabulary across domains (`src/core/genres.js`): store `genreList(input)` ("Science Fiction" and "sci fi" are both "sci-fi"), compare with `genreMatches(genres, wanted)`, and turn shelves or tags that name a genre into one with `asGenre(tag)`. A domain with genres exports `genreBackfill('<domain>-genres', domain, type)`.

**Data backfills.** When a change needs existing data moved or derived (setting `parent`, rebuilding totals), export it from your domain as `backfills: [...]` on the default export. Use `parentBackfill(name, domain, type, field)` from `src/core/backfill.js` for parents. Steps run in the background a few at a time, resume from a cursor, write at most about 200 records, and must be safe to run twice. The test history runs every backfill, so the budget test checks them.

## Links and people

Connections that cross domains or point at a person are rows of the `links` table, not ids or
names inside JSON (docs/DATA-MODEL.md, section 2). A link is `{ from: [domain, id], rel, to:
[domain, id], position?, data? }`; `rel` must be in the vocabulary in `src/core/links.js` (add
a word there, with a comment, before using it). Both ends must exist, and deleting either one
deletes the link.

| Call | Does |
|---|---|
| `await store.link(links)` / `store.unlink({ from?, to?, rel? }, ...)` | Add (or update) links / remove matching links. One query. A link with `keep: true` is only added: one that exists keeps its position and data. |
| `await store.related(domain, id, { rel, dir, domains, type, since, until, fields, limit, order })` | The records linked to one record, newest first, each with `domain`, `rel`, `dir` ('out' or 'in'), `position` and the link's `data`. Limit 50 by default. `order: 'position'`: a list's order instead (by position, then the order they were added). |
| `await store.relatedMany([[domain, id], ...], { rel, dir, fields })` | The same for a page of records, in one query: a `Map` keyed `"domain:id"`. Use it to name the people of a list. |
| `await store.linkCounts(domain, { ids, dir, rel, since, until, by })` | How many links each record has and the latest date, in SQL. `by`: any of `id`, `rel`, `domain`, `type`. |
| `await store.timeline({ kinds: [[domain, type]], since, until, fields, limit, unlinked })` / `timelineTotals(...)` | Records of chosen types of every domain in a date range, newest first / counted. `unlinked: { rel, to }` leaves out those already linked that way (what happened during a trip but isn't on it). |

**People** are `person` records in the `people` domain: `{ name, aliases, relation?, notes? }`.
Use `src/core/people.js`, never your own matching. It also turns roles into people sensibly:
"my sister" is Sister (relation family), "my friend Sam" is Sam (relation friend):
- A logging tool that knows who was there takes `with` (`withInput('they ate with')` for the
  schema): a list of names or a string like "Sam and Alex". In the handler,
  `const w = await withPeople(ctx.store, [domain, rec.id], args.with)` (pass `{ replace: true }`
  in an edit), then `putWithPeople(ctx.store, domain, records, w)` writes the records, any new
  people and the links in one query. Answer with `new_people: newPeople(w)` so Claude can say who
  was added.
- `recommended_by` works the same with `recommendedBy(ctx.store, [domain, id], args.recommended_by)`;
  sources that are not people ("TikTok", "an Eater list") are kept as text and not linked.
- To filter by a person, `recordsWith(ctx.store, name, { domain, type, since, limit })` reads the
  linked records, or returns `null` for a name no person has (fall back to a text search then).
- Names match ignoring case, accents and punctuation ("zoe" is "Zoë"), by alias, or by a unique
  first name. An ambiguous first name is a `ToolError` asking for the full name; an unknown name
  becomes a new person.
- To turn an old names field into links, add `peopleBackfill(name, domain, type, [{ field, rel }])`
  to your `backfills`.
- `putWithPeople` also takes other changes of the same shape: `{ put: { domain: [records] }, link,
  unlink, ids }`, such as the creators and series below, so a record, its people, its creators
  and its outside ids are still one write.

**Creators, series and adaptations** (`src/core/works.js`) are what books, shows and movies share.
Authors, directors and showrunners are `creator` records in the `creators` domain (not people),
linked `by` with `data.role`; `creatorChanges(store, [{ from, names, role, replace }])` returns the
changes (one query), and `creatorsBackfill(...)` links old records. A series is a `series` record
in its members' domain, linked `in_series` with a `position` (`seriesChanges`, `seriesOf`,
`nextInSeries`). A title links `adaptation_of` the book it adapts. `store.linksOf({ rel, from, to,
fields })` reads every link of one relation, with fields of the linked records, in one query (at
most 500): use it for relations a record has few of. A recommender that looks across domains uses
`loadShelves` and `tasteProfile` from `src/core/taste.js` rather than its own weights.

## Lists, trips and goals

**Lists, trips and occasions** are records of the `lists` domain (`src/core/lists.js`):
`list { name, aliases, description? }`, `trip` / `occasion { name, aliases, date?, end_date?, place?, notes?, auto_dates? }`,
with ids `li_`, `tr_`, `oc_` plus the name as a slug. What is on one is links, never JSON: `item -in_list-> list`
(`position` once the list is put in order; otherwise the order added; `data.note` is a note on the item) and
`record -part_of-> trip|occasion`. Use the helpers, like people:
- A logging tool (a visit, cook, watch, workout) takes `trip: tripInput()`. In the handler,
  `const trip = await onTrip(ctx.store, [domain, rec.id], args.trip, { day: rec.date })`, then pass `trip` to
  `putWithPeople(...)` with the other changes, and answer `added_to: addedTo(trip)`. A new name starts a trip (or an
  occasion, for "Mom's 60th"), whose dates grow with what is logged on it until the owner sets them.
- A tool that adds a catalog record (a title, book, place, recipe) takes `list: listInput()` and uses
  `onLists(ctx.store, [domain, rec.id], args.list)` the same way. A name may also be a trip ("books for Lisbon").
  Something already on a list keeps its place and note.
- Declare `listable: ['place', 'recipe']` on the domain so `hub_lists` can find those records by name. A list line
  shows the record's `category` as its kind when it has one ("national park"), else its type.
- Kinds offered as a trip's suggestions are the timeline's one-line kinds; add `suggest: false` to a timeline entry
  to leave it out (weigh-ins).

**Goals** are records of the `goals` domain (`src/core/goals.js`), counted per week, month or year over any timeline
kind, by its label as a metric name ("books finished" is `books_finished`). On a timeline entry:
- `metric: 'weight'` names it instead of the label;
- `measures: { pages: 'pages' }` lets a goal sum a field instead of counting records;
- `goal: { id, type, field, period?, unit? }` says a setting record of the domain already holds the target (fitness:
  `workouts_per_week`, `target_weight`), so it stays the one source of truth;
- `level: { field, unit, current? }` makes it a level goal (weight): where it stands against the target, with milestones. `current(store, { until, unit })` gives a smoothed value `{ value, date, latest? }` (fitness: the trend weight from 63 days of weigh-ins, the latest weigh-in as `latest`); without it, or when it returns null, the latest record.
To report a domain's goals in its own answers, `goalsFor(ctx, domain, timelineEntries)` (one query, plus one per goal).

## Food memory

What the owner eats is remembered once, for every tool: `src/domains/food/memory.js`
(docs/DATA-MODEL.md, phase 3). A tool that logs food goes through `remember(store, items, {
date, mealId, dishIds, placeId, recipe, previous })`: it fills each item's nutrition (the owner's
numbers, else the food's facts or history scaled to the amount, else the estimate given, else
the bundled USDA table in `nutrition.js`), gives each item its `food`, `amount` and `unit`, and
returns the food records and `food_stats` rows to write in the same `commit` as the meal, with
`notes` for the answer (`memoryMessage(notes)`). Three queries however many items. Use
`foodKey(name)` to compare food names and `parseQuantity` / `amountIn` for amounts; never copy
calories from an earlier log, since portions vary. A tool that deletes a meal writes
`forget(store, meal)`'s rows with the delete.

## Change history and share links

**Every write is logged** in `changes` by `Store` itself (`src/core/changes.js`), in the same batch as the write:
who (`ctx.store.actor`: `claude`, `web`, an API device, or `grant:<id>` for a share link), which tool, and each
record or link as it was before. Nothing to do in a domain, as long as it writes through `ctx.store`:
- `runTool` gives each call its own `ctx.store.forCall(tool)`, so everything one call writes is one change, undone
  together by `hub_changes` {undo}. Do not write through `ctx.store.db` directly: that is neither logged nor undoable.
- A record's `updated_at` is how undo knows nothing changed it since, so do not set it yourself.
- Writes that are not anyone's change (a derived total, a "last used" stamp) use a `Store` made with `log: false`.
  Backfills already do.
- Data kept outside records is not in the log. Outside ids (`external_ids`) go with a record and come back with it.
  A table derived from records (food memory's `food_stats`) needs `undone(store, records)` on the domain's default
  export: after an undo it gets each record of the domain the change touched, `{ id, was, now }`, and updates what
  it derives (fitness: `undoneMeals` in `src/domains/food/memory.js`).

**Share links** are grants (`src/core/grants.js`): one scope (`kitchen`, `watchlist`, `reading`, `list`, `trip`),
view or edit. Each scope has one page in `src/app/shared.js` or `src/app/guest.js`. To let a domain be shared:
- add the scope to `SCOPES` (what it shows and what an edit link may do, in words) and a page to `GUEST_PAGES`
  with `render` and `actions` (`target` too if a grant names one record);
- render only that scope, with only the fields the page shows (`fields: [...]`), never ratings, notes or people;
- make each action call the domain's own tools (`call(ctx, ...)`), check that whatever the form names is in the
  scope, take a list or trip from the grant, not the form, and cap text with `capped(form, name, max)`; throw
  `GuestError` for messages the guest may see (tool errors are replaced by a fixed one, as they can name other
  records). `ctx.actor` is the guest's name, for `recommended_by` or `added_by`.
- An add tool a guest page calls (`ctx.grant` is set) must leave a record the owner already has as it is: when the
  name matches one, it only puts it on the list or trip (`onLists`) and returns. Its rating, notes, status and who
  recommended it stay the owner's. `books_add`, `media_add_title`, `food_add_place` and `places_add` do this.
- Add a case to `src/app/guest.test.js`: the page shows nothing outside its scope, and its actions refuse ids from
  outside it.

## The timeline

`hub_timeline` shows every domain by day. A domain takes part by declaring, on its default export,
how its records read as one line (`src/domains/hub/index.js` has the details):

```js
timeline: [
  // One line per record. `names` looks up that id's live name; return [text, detail] to put
  // "with Sam" between them ("Ate at X with Sam: tacos").
  { type: 'visit', label: 'meals out', fields: ['place_id', 'dishes'], names: 'place_id',
    line: (v, nameOf) => [`Ate at ${nameOf(v.place_id)}`, v.dishes.join(', ')] },
  // One line per day, totals in SQL.
  { type: 'meal', label: 'meals logged', daily: { sum: ['totals.calories'] }, line: (g) => `Food: ${g.count} meals` },
  // A catalog record dated by one of its fields.
  { type: 'book', label: 'books finished', when: 'finished_date', fields: ['title'], line: (b) => `Finished ${b.title}` },
],
```

Add `group: 'title_id'` and `lines(records, nameOf)` to collapse a day's records with the same
value into one line (a show's episodes). `label` is the plural used in totals. People named with
`with` are added to each line by the hub.


## A month or year in review

`hub_timeline {recap: "2026" | "2026-11" | "last month" | ...}` answers "how was my year" with one headline per
area. A domain takes part by declaring `recap` on its default export, written in its own `recap.js`:

```js
// src/domains/<name>/recap.js
import { plural, before, tally, listTop } from '../../core/recap.js';

export async function recap(ctx, p) {
  // p: { since, until, days, label, unit: 'year'|'month'|'range', partial, today, prev: { since, until, label } }
  const range = { since: p.since, until: p.until };
  const [[visits], earlier, cuisines] = await Promise.all([      // start every read at once
    ctx.store.group('food', { type: 'visit', ...range, values: ['parent'] }),
    ctx.store.count('food', { type: 'visit', ...p.prev }),
    ctx.store.group('food', { type: 'visit', ...range, by: 'parent.cuisine' }),
  ]);
  if (!visits) return null;                                      // nothing in the period: left out
  return {
    headline: `${plural(visits.count, 'meal')} out${before(p, earlier)}`,  // "173 meals out (2025: 163)"
    highlights: [`Cuisines: ${listTop(tally(cuisines))}`],        // most important first; the hub keeps 5
  };
}
```

- `ctx.store` is read-only and batched (`src/core/batch.js`): every read any hook starts before the next wait goes
  out as one query. So start all reads together with `Promise.all`, and read again only for what the first reads
  tell you (the names of the top three records, with one `getMany`). The whole recap is then two queries.
- Every number is a total in SQL (`group` with `days`, `values`, `top`, `by: 'parent.<field>'`; `count`; `runs`;
  `linkCounts`) or a list with a small `limit`. Never load a log; a catalog read should be filtered to the period
  (`finished_date`, `first_visited`). Aim for a few dozen rows for a year.
- `until` is never after today, and `prev` has the same number of days, so comparisons are fair while a year is
  still going. `before(p, n)` prints nothing when the period before had nothing (the hub was not used yet).
- A headline is one line with the numbers that matter most; highlights are a few short lines (favourites, firsts,
  bests). Name records, not ids. Keep a year's area under about 200 tokens: the budget test runs a month and a year
  against three years of history (2,500 tokens, 500 rows, 15 queries for the whole answer).
- People, trips and goals are added by the hub from links and goals; a domain does not repeat them.

## Budgets

`src/core/budget.test.js` runs every tool against three years of realistic history (`src/testing/history.js`) and fails if a call goes over:

| | Limit |
|---|---|
| Answer, logging/editing/deleting | 300 tokens |
| Answer, lookups/lists/search | 1,500 tokens |
| Answer, recommendations/stats/plans | 2,500 tokens |
| Rows returned to the Worker | 500 |
| Queries | 15 for a read, 50 for anything |

Every new tool needs a case there. Run `BUDGET_TOOLS=media_ BUDGET_REPORT=1 node --no-warnings --test src/core/budget.test.js` to see one domain's numbers.

## Recommendation tools

The server has no model of its own. A `*_recommend` tool gathers the owner's taste as structured data (top-rated items, frequent genres or cuisines, recent items to avoid repeating, wishlist candidates that fit the request) and returns it with a short `guidance` string. Claude then reasons over it and makes the picks. It may also suggest things outside the owner's history from its own knowledge.

## Imports

An import of another app's export is an owner web page, not a tool (a file does not belong in Claude's context). Read the file a piece at a time with `readCsv(text, { offset, maxRows })` from `src/core/csv.js`, which parses only from `offset` and returns the next one, so every request costs the same. Write each piece in one commit; match by outside ids first and then by `key`, never load the catalog; merge instead of overwriting (status only forward, ratings only where missing); and make it safe to import the same file twice, with deterministic ids for log records. `src/app/imports.js` has the page side (pieces of 100 rows, continued by the page itself, or by picking the file again without JavaScript). Test a piece's queries and rows in `budget.test.js`.

## Tests

Put tests next to the code as `src/domains/<name>/<name>.test.js` (Node's built-in runner: `node:test`, `node:assert/strict`). Use the in-memory store:

```js
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import domain from './index.js';
const tool = (n) => domain.tools.find((t) => t.name === n);
const ctx = testContext();            // fixed clock: 2026-12-01T18:00Z, America/Los_Angeles
await runTool(tool('media_log_watch'), { title: 'Dune' }, ctx);
```

Run everything with `npm test` from the repo root. There's no network or wrangler needed.

## Phone docs

Each domain also writes `docs/<name>.md`: what you can say, the tools, and how an iPhone Shortcut calls them:

```
POST https://<worker>/api/tools/<tool_name>
Authorization: Bearer <HUB_API_KEY>
X-Hub-Device: iphone
Content-Type: application/json
{ ...arguments }
→ { "ok": true, "result": … }
```
