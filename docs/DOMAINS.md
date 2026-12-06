# Writing a domain module

A domain is one folder under `src/domains/<name>/` whose `index.js` default-exports:

```js
import { defineTool, ToolError, localDate } from '../../core/tools.js';
import { search } from '../../core/search.js';

export default {
  name: 'media',                       // also the storage domain key
  description: 'TV and movie tracker…', // one line, shown to Claude at connect time
  tools: [ /* defineTool(...) */ ],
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
| `await store.find(domain, { type, text, where, since, limit })` | Records containing any word of `text` (case, accents and plurals ignored: "pho" finds "Phở"), filtered in SQL, newest first, up to 200. Rank them in code with `search()`. |
| `await store.group(domain, { type, by, sum, avg, min, max, values, ...filters })` | Totals in SQL. `by`: `'day'`, `'week'`, `'month'`, `'year'` or a field. Returns `[{ key, count, sum: {field}, ... }]`. `values: ['key']` adds `values.key`: the field's distinct values as one array, one row instead of one per record. |
| `await store.runs(domain, { type, since, until, where })` | Streaks: `{ longest, last }`, each `{ first, last, days }`, the longest and the most recent run of consecutive days with a matching record, found in SQL over all of history (two rows). `null` if nothing matches. |
| `await store.count(domain, { type, ...filters })` | How many match. |
| `await store.patch(domain, id, changes)` | Merge changes in; a field set to `null` is removed. Returns the record or `null`. |
| `await store.remove(domain, id)` | Delete; returns `true`/`false`. |
| `await store.putMany(domain, records)` | Insert or replace many in one transaction. Returns the stored records. |
| `await store.removeMany(domain, ids)` | Delete many in one transaction. Returns how many were removed. |
| `await store.write(domain, { put, remove })` | Puts and deletes together in one transaction (one query). Returns `{ put, removed }`. |
| `mergeRecord(record, changes)` | What `patch` would store, without touching the database. Use it to change records you already loaded, then `putMany` them. |

**Query budget.** On Cloudflare's free plan, one request can run at most 50 database queries, and a batch counts as one. `put`, `get`, `list` and `remove` are one query each; `patch` is two; `putMany` and `removeMany` are one no matter how many rows. Never call `put`, `patch` or `remove` in a loop over user data: collect the changes and write them with `putMany` and `removeMany`. Tests can check a tool's cost with `ctx.queries()` from `testContext()` (see `src/core/store.test.js`).

**Filters** (`where`) run in SQL on any field: `{ status: 'wishlist' }`, `{ rating: { gte: 8 } }`, `{ status: { in: ['a', 'b'] } }`, `{ genres: { has: 'comedy' } }`, `{ name: { eqi: 'dune' } }`, `{ rating: null }` (missing), `{ parent: { exists: true } }`. `order: { by: 'rating' }` sorts by a field, newest first otherwise. Work done in SQL does not count toward the Worker's 10 ms of CPU, so filter, sort and total there; keep fuzzy matching and scoring of short lists in code. `search(records, { query, fields, filters, since, until, limit, sort })` from `src/core/search.js` ranks loaded records.

**Text matching** ignores case and accents everywhere: use `fold(text)` (or `foldIncludes(text, part)`) from `src/core/search.js` when comparing text in code, never `toLowerCase()`, so code agrees with `find`. For `find` to match accented text, `put` keeps folded words inside the record (as `_f`; reads never return it). A domain that uses `find` exports `foldBackfill('<domain>-search-fold', domain)` from `src/core/backfill.js` so records saved before get them.

**Data backfills.** When a change needs existing data moved or derived (setting `parent`, rebuilding totals), export it from your domain as `backfills: [...]` on the default export. Use `parentBackfill(name, domain, type, field)` from `src/core/backfill.js` for parents. Steps run in the background a few at a time, resume from a cursor, write at most about 200 records, and must be safe to run twice. The test history runs every backfill, so the budget test checks them.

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
