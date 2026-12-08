# Claude Hub

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/K-ennethA/claude-hub)

Your personal data hub for Claude. Talk to Claude from your phone or any machine to log meals, workouts, shows, movies, books, restaurants and places you go, plan the week's cooking, and to search them or get recommendations from your own history. It also keeps an index of your Claude Code sessions on every machine, so "let's keep working on X" finds the right one.

```
 iPhone: Claude app (voice) ─┐                      ┌─ fitness  (meals, macros, workouts, weight)
 claude.ai / Claude Desktop ─┼─ MCP (OAuth) ─┐      ├─ media    (TV & movies: watchlist, ratings, recommend)
 Claude Code (each machine) ─┘               │      ├─ books    (reading list, page progress, ratings, recommend)
 iPhone Shortcuts ─────────── HTTP (API key) ┼─ Worker ─┼─ food     (restaurants, dishes, recipes, recommend)
 Claude Code session hook ─── HTTP (API key) ┘      ├─ kitchen  (meal plan, groceries, pantry, deals)
 Your browser: /media /books /kitchen /places ──────┘ ├─ places   (parks, hikes, museums, cities: been, want to go)
                                                      └─ sessions (Claude Code sessions across machines)
                                                      D1 (SQLite)
```

- **One Cloudflare Worker** (free tier) serves the same tools two ways: MCP at `/mcp` for Claude, and plain HTTP at `/api/tools/<name>` for Shortcuts and hooks.
- **One D1 table** (`records`): each row is one entity, and domain fields live in JSON. Adding a field or a domain needs no migration.
- **Recommendations:** the `*_recommend` tools return your taste profile, favourites, wishlist and recent history as data, and Claude makes the picks. No extra API key or model calls.
- **Today and pages for adding by hand:** your hub's home page shows today at a glance (calories, tonight's meal, what you're watching and reading, what's coming up) and what you can ask Claude to do; `/media`, `/books`, `/places` and `/kitchen` on your hub (signed in with your passphrase) let you add shows, books and places, track progress, log a visit, plan meals and tick off groceries from any browser, including your phone. They use the same tools as Claude, so both always see the same data.
- **Restaurant and place ranking:** say you liked a place and answer a few "better or worse than X?" questions (in chat, or with two big buttons on `/places/rank`), as in Beli. It lands in order with a 0-10 score; places you rated by hand keep their rating. `/food` shows your restaurants in order, and `/places/map` groups everything by city with Apple and Google Maps links. Nothing is sent to a map service until you tap one.
- **Store deals:** Claude reads your grocery stores' weekly ads in a browser (or from a screenshot or photo of the ad, in the Claude app) and saves them to the hub. Sale items then show on the grocery list and in cooking suggestions, which also point out meals that share ingredients. The kitchen page lists the cheapest meat and seafood per pound, and Claude can leave "you could swap" ideas on the meal plan without changing it.
- **Pantry and grocery budget:** the pantry keeps staples and, if you like, how much is left and a use-by day ("12 eggs, use by Friday"). Saying "we're out of eggs" puts them back on the grocery list, ticking them off restocks them, and items near their use-by day show on the meal plan and in cooking suggestions. The grocery list shows an estimated cost (from your prices and this week's deal prices where the amounts allow, and it says how many items have no price) against an optional weekly budget; neither shows on share links.
- **Planning:** plan a meal for more servings and its ingredients and grocery amounts scale; save a week as a menu ("our usual week") and put it on the plan again later, with anything already planned kept and listed; recipes get estimated calories and macros per serving from their ingredients; tell Claude your diet, allergies and dislikes once and recommendations and plans respect them.
- **Quick add:** `/books/intake` and `/media/intake` list about 100 well-known books and 100 movies and shows by genre; `/food/intake` lists about 80 restaurant chains (with a box for your usual order) and `/places/intake` the 63 US national parks, theme parks, landmarks, museums and cities, each with rows for your own local spots. Tap what you've read, seen or been to (recently or a while ago), rate it, or add it to your list, and save once. A fast way to give recommendations something to go on.
- **People and a timeline:** say who you were with ("dinner with Sam and Alex") or who recommended something, and the hub remembers them as people. `hub_timeline` shows everything you logged over some days, across fitness, food, places, shows, books and sessions, optionally only what you did with one person, or a month or year in review (`recap`: one headline per area, compared with the period before); `hub_people` lists who you spend time with and what they recommended.
- **Trips, lists and goals:** say a meal, visit, watch or workout was "on the Tokyo trip" (or for "Mom's 60th") and it is linked to it; `hub_lists` shows a trip day by day, suggests other things logged during its dates, and keeps ranked lists of anything (movies, books, places, recipes) with a note per item. `hub_goals` sets goals for books (count or pages), cooking, workouts (count or minutes) and weight (with milestones), and reports whether you are ahead or behind pace.
- **Sharing:** ask Claude ("share my comfort movies list with Mom, she can add to it") or use the settings or kitchen page to make a private link (`/s/...`) to the meal plan and grocery list, the watchlist, the reading list, one list or one trip. It shows only that, can let them add to it (tick off groceries, add titles, books or places), and the kitchen link takes requests. Only a hash of the link is stored, and you can revoke it any time.
- **History and undo:** every change is recorded with who made it (you through Claude or the pages, or someone through a share link), kept 90 days. Ask "what did Mom change?" or "undo that", even for a deletion with everything that went with it.
- **Sign-in:** the Claude connector uses OAuth with your owner passphrase. Shortcuts and the hook use API keys made on the hub's settings page.
- **Yours alone:** every person runs their own hub in their own Cloudflare account, so nobody else (including whoever wrote this code) can see the data.

## Get your own

Click **Deploy to Cloudflare** above. It copies this project to your GitHub, creates your database and deploys your hub, and asks you to make up a passphrase. Then open `https://<your hub>/setup`, sign in with the passphrase, and follow the steps there to connect Claude. No terminal needed.

Your copy keeps itself up to date: it installs new releases after testing them, and never changes anything if a test fails or an update clashes with your own edits. See [docs/UPDATES.md](docs/UPDATES.md).

## Add the skills

Skills teach Claude to chart your data, write a weekly review, log in one sentence and recommend from your own taste. See [plugins/personal-hub](plugins/personal-hub/README.md) for the full list and example phrases.

- **Claude apps:** go to **Customize**, then **Plugins**, then **Add marketplace**. Paste `https://github.com/K-ennethA/claude-hub` and install **personal-hub**.
- **Claude Code:** `/plugin marketplace add K-ennethA/claude-hub`, then `/plugin install personal-hub@personal-hub`.

To share them, send someone this repository's address. Skills never carry your data. To write your own, see [docs/SKILLS.md](docs/SKILLS.md).

For a guided version for friends and family, host the one-page guide in `site/` (`npm run site:deploy`) and send them its link.

## Layout

| Path | What |
|---|---|
| `src/index.js` | Routes, OAuth consent page, API-key API |
| `src/setup.js` | The owner's settings page: connect Claude, time zone, API keys, share links |
| `src/app/` | The owner's pages: shows and movies, books, kitchen (meal plan, groceries, deals, recipes, pantry, requests, sharing), and the pages seen through share links at `/s/<link>` |
| `src/mcp.js` | Stateless MCP over HTTP (tools only) |
| `src/core/` | Storage (`store.js`), search, tools, tables created on first use (`schema.js`), keys and settings (`hub.js`), the change log and undo (`changes.js`), share links (`grants.js`) |
| `src/domains/<name>/` | One folder per domain: tools and tests |
| `hooks/` | Claude Code session hook and its installer |
| `site/` | The static sign-up guide (no server, no data) |
| `plugins/personal-hub/` | Skills (charts, weekly review, logging, recommendations), listed in `.claude-plugin/marketplace.json` |
| `scripts/` | The updater each copy runs (`update.mjs`) and the release script |
| `.github/workflows/update.yml` | Runs the updater daily in each owner's copy |
| `docs/` | `DEPLOY.md` (setup), `UPDATES.md` (updates and releases), `SKILLS.md` (writing skills), `DOMAINS.md` (adding a domain), one guide per domain |

## Quick start

```powershell
npm install
npm test
```

Then follow [docs/DEPLOY.md](docs/DEPLOY.md).
