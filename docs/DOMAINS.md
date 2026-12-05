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
- Return compact JSON objects. Lists should have a default `limit` (around 25).
- Descriptions are the only manual Claude gets: say when to use the tool, what units fields take, and what it returns. Voice input is messy, so be lenient (accept names, not just ids; accept "lbs", "kg"…).

## Storage (`ctx.store`)

One generic table. A record is a flat object `{ id, type, date?, ...fields }`. `type` is the kind within your domain (e.g. `title`, `watch`). `date` is the day it's *about* (`YYYY-MM-DD`, or full ISO). Other fields can be any JSON.

| Call | Does |
|---|---|
| `await store.put(domain, record)` | Insert, or replace if `id` exists (an id is generated if missing). Returns the stored record with `created_at`, `updated_at`, `device`. |
| `await store.get(domain, id)` | One record, or `null`. |
| `await store.list(domain, { type, since, until, limit })` | Newest first by `date` (else `created_at`). `type` can be an array. `until` is inclusive of that day. |
| `await store.patch(domain, id, changes)` | Merge changes in; a field set to `null` is removed. Returns the record or `null`. |
| `await store.remove(domain, id)` | Delete; returns `true`/`false`. |
| `await store.putMany(domain, records)` | Insert or replace many in one transaction. Returns the stored records. |
| `await store.removeMany(domain, ids)` | Delete many in one transaction. Returns how many were removed. |
| `mergeRecord(record, changes)` | What `patch` would store, without touching the database. Use it to change records you already loaded, then `putMany` them. |

**Query budget.** On Cloudflare's free plan, one request can run at most 50 database queries, and a batch counts as one. `put`, `get`, `list` and `remove` are one query each; `patch` is two; `putMany` and `removeMany` are one no matter how many rows. Never call `put`, `patch` or `remove` in a loop over user data: collect the changes and write them with `putMany` and `removeMany`. Tests can check a tool's cost with `ctx.queries()` from `testContext()` (see `src/core/store.test.js`).

**Data backfills.** When a change needs existing data moved or derived (filling a new table, turning names into links), add a step to `BACKFILLS` in `src/core/backfill.js`, not to a migration. Steps run in the background a few at a time, resume from a cursor, and must be safe to run twice.

Data is personal scale (thousands of rows), so loading a type with `list` and computing in JS is fine. `search(records, { query, fields, filters, since, until, limit, sort })` from `src/core/search.js` does text and filter search over loaded records.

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
