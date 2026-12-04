# Claude Hub

Your personal data hub for Claude. Talk to Claude from your phone or any machine to log meals, workouts, shows, movies and restaurants, and to search them or get recommendations from your own history. It also keeps an index of your Claude Code sessions on every machine, so "let's keep working on X" finds the right one.

```
 iPhone: Claude app (voice) ─┐                      ┌─ fitness  (meals, macros, workouts, weight)
 claude.ai / Claude Desktop ─┼─ MCP (OAuth) ─┐      ├─ media    (TV & movies: watchlist, ratings, recommend)
 Claude Code (each machine) ─┘               ├─ Worker ─┼─ food     (restaurants, dishes, recipes, recommend)
 iPhone Shortcuts ─────────── HTTP (API key) ┤      └─ sessions (Claude Code sessions across machines)
 Claude Code session hook ─── HTTP (API key) ┘            │
                                                      D1 (SQLite)
```

- **One Cloudflare Worker** (free tier) serves the same tools two ways: MCP at `/mcp` for Claude, and plain HTTP at `/api/tools/<name>` for Shortcuts and hooks.
- **One D1 table** (`records`): each row is one entity, and domain fields live in JSON. Adding a field or a domain needs no migration.
- **Recommendations:** the `*_recommend` tools return your taste profile, favourites, wishlist and recent history as data, and Claude makes the picks. No extra API key or model calls.
- **Sign-in:** the Claude connector uses OAuth with your owner passphrase. Shortcuts and the hook use an API key.

## Layout

| Path | What |
|---|---|
| `src/index.js` | Routes, OAuth consent page, API-key API |
| `src/mcp.js` | Stateless MCP over HTTP (tools only) |
| `src/core/` | Storage (`store.js`), search, tool definition and validation |
| `src/domains/<name>/` | One folder per domain: tools and tests |
| `hooks/` | Claude Code session hook and its installer |
| `docs/` | `DEPLOY.md` (setup), `DOMAINS.md` (adding a domain), one guide per domain |

## Quick start

```powershell
npm install
npm test
```

Then follow [docs/DEPLOY.md](docs/DEPLOY.md).
