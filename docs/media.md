# Media: TV and movie tracker

Keeps your watchlist, what you're in the middle of, what you watched and how you rated it (0-10),
and turns that history into recommendations. Claude fills in year, genres and runtime from its own
knowledge when you don't say them.

## Things you can say

| You say | Claude calls |
|---|---|
| "Add The Bear to my watchlist" / "Sam says I should watch Shōgun" | `media_add_title` (`recommended_by: "Sam"`) |
| "I just finished Severance season 2, 9 out of 10" | `media_log_watch` (season 2, `finished_season`, rating 9) |
| "Watched Dune Part Two last night with Alex, 8" | `media_log_watch` (date yesterday, `with: ["Alex"]`) |
| "What have Alex and I watched together?" | `media_history` (`with_whom: "Alex"`) or `hub_timeline` (`with: "Alex"`) |
| "Binged 4 episodes of The Bear, up to season 2 episode 6" | `media_log_watch` (season 2, episode 6, episodes 4) |
| "I finished Succession, the whole thing" | `media_log_watch` (`finished: true`) |
| "Give Oppenheimer a 7" | `media_rate` |
| "I gave up on Emily in Paris" / "Pausing The Last of Us" | `media_update_title` (status dropped / paused) |
| "I'm on season 3 episode 2 of Slow Horses" | `media_update_title` (season, episode) |
| "Take Hereditary off my list" | `media_remove` |
| "What was I watching?" / "Where did I leave off in Andor?" | `media_watchlist` |
| "What's on my watchlist that's on Netflix?" | `media_watchlist` (platform) |
| "Have I seen Arrival?" / "What sci-fi have I rated 8 or more?" | `media_search` |
| "What did I watch last week?" / "When did I last watch Paddington 2?" | `media_history` |
| "What comedies did I watch this year?" / "...that I rated 8 or more?" | `media_history` (`genre: "comedy"`, `min_rating: 8`) |
| "Add the Dune movie, it's based on the book" | `media_add_title` (`based_on: "Dune by Frank Herbert"`, `tmdb_id`, `series` when Claude knows them) |
| "How much TV did I watch this year?" / "My year in watching" | `media_stats` (`year`) |
| "Chart my hours watched per month" / "How do I rate things lately?" | `media_stats` (`hours_by_month`, `watching.ratings`) |
| "What should I watch tonight? Something light, under 2 hours" | `media_recommend`, then Claude picks 3-5 and says why |
| "Share my watchlist with Sam, she can add to it" | `hub_lists` (`name: "watchlist"`, `share: {with: "Sam", edit: true}`): a private link; Sam's page shows only the watchlist, where she can add titles (recommended by her) and mark them watched |
| "What did Sam add?" / "Undo that" | `hub_changes` (`by: "Sam"`) / (`undo: "last"` or a change id) |
| "We have Alien on 4K and Heat on Blu-ray" / "What do we own on Blu-ray?" | `media_add_title` / `media_update_title` (`owned: ["4k"]`) / `media_search` (`owned: "blu-ray"`) |

Names don't have to be exact. Case, punctuation, a leading "The", accents, "Part Two" vs "Part 2"
and small transcription typos ("Severence") are all handled. If a name could mean two titles (two
movies called "Dune"), the tool returns both with ids and Claude asks you which one. Sequels
("John Wick 4" when you have "John Wick") are treated as separate titles.

## Tools

| Tool | What it does |
|---|---|
| `media_add_title` | Add a movie/show (default status `watchlist`). Deduplicates by TMDB id (`tmdb_id`), then by name (+ year/kind): an existing title is updated and its genres/tags merged. A title you've already finished isn't moved back to the watchlist. Takes `based_on` (the book it adapts), `series` / `series_position` (a franchise), `creators` and `owned` (formats, added to the ones it has). |
| `media_log_watch` | Log a viewing of a movie, episode(s) or season. Creates the title if new. Movies become `finished`. Shows become `watching` and their progress moves forward, never back. `finished: true` ends a series. A rating sets the title's rating. Rewatches are detected. Date defaults to today in your time zone. |
| `media_rate` | Set a 0-10 rating, optionally with a short review. |
| `media_update_title` | Change status, rating, platform, `owned` (replaces the list), genres, tags, notes, priority, progress, name, kind, year, `based_on`, `series`, `creators` or `tmdb_id`. Setting `rating`, `platform` or `owned` to `null` clears it. |
| `media_remove` | Delete a title along with its watch logs, or delete one watch log by `watch_id`. |
| `media_search` | Text search (fuzzy on names, plus genres, tags, people and notes) with filters for kind, status, genre, platform, tag, `min_rating`, `owned` and a watched date range. Each result has `last_watched` and `watch_count`. Default 25 results, with `total`. |
| `media_watchlist` | Sections for `watching` (progress, next episode, days since you last watched), `paused` and `watchlist` (sorted by priority, date added, name, year or runtime). `counts` has every section's size; each section lists up to `limit` titles (default 10) and `more` says when one is cut. |
| `media_history` | Watches in a date range (or with someone: `with_whom`, accents ignored), newest first (default: the last 30 days), up to `limit` rows (default 25), with a summary of the whole period. `genre` ("comedy" also matches "dark comedy") and `min_rating` filter by the watched title, in SQL. Rows are short: `ep` is an episode label such as `S2E5`, `S2E3-5` or `S2 done`. |
| `media_stats` | The library: counts by kind/status, ratings (average, spread, `histogram` of counts for 0..10), top and lowest rated, genres (count and average rating), `genres_by_rating` (genres with 3+ rated titles, best first), platforms, `owned` (titles per format). And `watching` for the period (`year`, or `since`/`until`; all of history by default): watches, movies, episodes, rewatches, `hours_estimate`, `by_month` and `hours_by_month` (the last 12 months of the period), `ratings` given on watches in the period (average, spread, histogram), `genres` watched most (titles, episodes or movies watched, average rating), `most_rewatched`, and viewing streaks (`current_days`, `longest_days`, `longest_ended`: consecutive days with a watch). |
| `media_recommend` | Taste profile (genre affinity from your ratings of shows, movies and books, top creators, loved ≥8, loved books, disliked ≤4, dropped, library size), the best-fitting watchlist candidates with reasons (default 8; `read_first` when the book it adapts is unread), `from_books` (the movie or show of a book you loved), `next_in_series` (franchises), shows to continue, optional rewatches, recently watched, and `guidance` for Claude. It doesn't list your whole library: Claude passes the new titles it is considering as `check`, and the hub says which you already have, how you rated them or that you dropped them. `check` on its own returns only that. Read-only. |

Statuses: `watchlist`, `watching`, `finished`, `dropped`, `paused`. Ratings are 0-10 with one decimal, so 4 out of 5 stars is stored as 8 and 4.5 stars as 9.

Each title keeps running totals of its watches, `watch_count` and `last_watched`, updated with
every logged or deleted watch. Each watch stores its title as `parent`. On a hub from before
these fields existed, the `media-watch-parent` and `media-title-totals` backfills fill them in
the background.
**People.** `with` on `media_log_watch` and `recommended_by` on `media_add_title` /
`media_update_title` take names. Each name is matched to a person in the hub (ignoring case and
accents, "zoe" = "Zoë"; a new name adds a person) and linked to the watch or title; the answer
lists `new_people`. The watch still stores the names in `with_whom`, and a title without
`added_from` gets "recommended by Sam". `media_history` and `media_recommend` read
`with_whom` through those links, so "Sam" also finds watches logged as "sam" or "Sam Lee". Older
watches and titles are linked by the `media-watch-people` and `media-title-people` backfills.
`hub_people` lists and edits people; `hub_timeline` shows watches next to everything else.

**Trips and lists.** `trip` on `media_log_watch` puts the watch on a trip or occasion ("watched it
on the plane to Tokyo"), and `list` on `media_add_title` puts the title on lists ("add Paddington 2
to my comfort movies"); new names start new ones, and the answer says what it was `added_to`.
`hub_lists` shows a list in order with notes, reorders it, and takes things off. A goal such as
"two movies a week" is `hub_goals` with metric `watches` and kind `movie`.

`runtime_min` is the movie's length or a typical episode's length. The hours estimate and the
`max_runtime_min` filter both use it: a movie's runtime for each watch, a show's for each episode
(`episodes` on the watch, 1 when not given). Watches of titles with no runtime are counted in
`watches_without_runtime`. Hours are worked out when asked, from the watch log grouped in SQL by
month and title, so setting a runtime later fixes every past month at once.

**Owned media.** `owned` on a title lists the formats you own it in: `4k`, `blu-ray`, `dvd`,
`digital`, `vhs` ("UHD", "Blu ray", "Movies Anywhere", "iTunes" and the like are mapped; other
words are kept), or `owned` alone when you don't say which (`owned: true`). It is a field of the
title, so no new tool: `media_search` filters with `owned` ("blu-ray", `true` for any format,
`false` for titles you don't own) and finds the formats as text, and `media_stats` counts titles
per format. Owning a title doesn't change its status: something owned but never watched can sit
on the watchlist.

For a month or year recap, `watchingStats(ctx, { since, until, kind })` (the `watching` part of
`media_stats`, six or seven queries) and `watchingSummary(ctx, { since, until })` (watches,
movies, episodes, hours, the best-rated and the most watched titles; two queries) are exported
from `src/domains/media/index.js`.

**Books, creators and franchises.** A title can say which book it adapts (`based_on`, "Dune by
Frank Herbert"); when that book is in your library the two are linked (`adaptation_of`), from
whichever is added second. Creators (directors, showrunners) are linked `by` to creator records
shared with books, so a writer you love on the page counts on screen too. Franchises are series
(`series`, `series_position`). Genres use one vocabulary with books ("Science Fiction" is
"sci-fi"). A TMDB id is kept as an outside id ("movie/603"), so the same film is never added
twice. Older titles get their keys, genres and creator links from the `media-keys`,
`media-genres` and `media-creators` backfills.

## Importing from Letterboxd

Open **Shows & movies** in the hub (`/media`) and choose **Import from Letterboxd**
(`/media/import`).

1. On Letterboxd: **Settings**, **Data**, **Export your data**. You get a zip; unzip it.
2. Upload the files you want, one at a time, in any order:
   - `diary.csv`: every logged viewing becomes a watch with its date, rewatch flag, tags and
     rating, and the film's `watch_count` and `last_watched` move with it.
   - `ratings.csv` and `watched.csv`: films you've seen (finished), with your ratings.
     `watched.csv` has no viewing dates, so those films don't count toward this year.
   - `watchlist.csv`: your watchlist (picked from the file name, or choose "My watchlist").
   Files in Letterboxd's import format (`Title`, `Year`, `tmdbID`, `imdbID`, `Directors`,
   `Rating` or `Rating10`, `WatchedDate`, `Rewatch`, `Tags`) work too.
3. Ratings are doubled to 0-10 (3.5 stars is 7). A tag that names a genre becomes a genre.

Films already in the hub are matched by TMDB or IMDb id, else by name and year, and filled in:
nothing is duplicated, a status only moves forward (watchlist, then watching, then finished)
and a rating is only set where there was none. Each diary entry has a fixed id, so importing the
same file twice adds nothing. Large files go in pieces of 100 rows; the page carries on by itself
(without JavaScript, pick the file again and press Continue).

## iPhone Shortcuts

Every tool is also a plain HTTP endpoint:

```
POST https://<worker>/api/tools/<tool_name>
Authorization: Bearer <HUB_API_KEY>
X-Hub-Device: iphone
Content-Type: application/json

{ ...arguments }
→ { "ok": true, "result": … }      (errors: { "ok": false, "error": "…" } with HTTP 400)
```

In Shortcuts, use **Get Contents of URL**: set Method to POST, add the two headers, and set Request
Body to JSON with the arguments as fields.

### "Add to watchlist" (no Claude needed)

1. **Ask for Input** (Text): "What should I add?"
2. **Choose from Menu**: Movie / TV. Each branch sets a `kind` variable.
3. **Get Contents of URL** → `…/api/tools/media_add_title`, JSON body `{ "title": <Provided Input>, "kind": <kind> }`.
4. **Get Dictionary Value** `result` → `title` → `name`, then **Show Notification**.

Without Claude, nothing fills in genres and year. You can add them later by asking Claude
("fill in the details for my recent watchlist adds"), and it will call `media_update_title`.

### "Where was I?"

**Get Contents of URL** → `…/api/tools/media_watchlist` with body `{ "status": "watching", "limit": 5 }`.
Then use **Get Dictionary Value** `result.watching` and **Repeat with Each** to show `name` and `next`.

### "What should I watch?" (data from the hub, picks from Claude)

1. **Ask for Input** (Text, optional): "Any mood or limit?" (for example "light, under 2 hours").
2. **Get Contents of URL** → `…/api/tools/media_recommend`, JSON body `{ "mood": <Provided Input> }`.
   Add `"kind": "movie"` or `"max_runtime_min": 120` if you want a fixed preset.
3. **Get Dictionary Value** `result` (or pass the whole response as text).
4. Pass that text to the Claude app's Shortcuts action, together with a prompt like:
   *"Here is my watch history and watchlist as JSON. Follow its `guidance` field and suggest 3-5
   things to watch tonight, one line each on why."*
   The Claude app's Shortcuts action name and its inputs depend on the app version, so verify
   them in the Shortcuts action list (search "Claude"). If no such action is available, the
   simpler route is to ask Claude directly ("what should I watch?") in the Claude app with this
   hub connected as a connector. Claude then calls `media_recommend` itself.
5. **Show Result** / **Speak Text** with Claude's answer.

Passing the JSON straight to Claude works without a connector because the recommend result
contains everything Claude needs (taste, candidates, what to avoid, guidance). It stays around
1,500 tokens however big the library is: about 8 candidates, a compact taste profile, and no
list of the whole library. Without a connector Claude can't run `check`, so it may suggest
something you already have.

### Logging by voice without opening Claude

You can do it with Siri and a Shortcut: Dictate Text, then call `media_log_watch` with
`{ "title": <dictated text> }`. This only works well for titles that are already in the library,
because a new title needs `kind`, and the Shortcut can't parse "season 2, 9 out of 10" from free
speech. For anything more detailed, talking to Claude is the better path.
