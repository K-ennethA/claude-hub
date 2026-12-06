# Books: reading list and reading log

Keeps what you want to read, what you're reading (with the page you're on), what you finished
and how you rated it (0-10), and turns that into "what should I read next". Claude fills in the
author, page count, genres and series from its own knowledge when you don't say them.

## Things you can say

| You say | Claude calls |
|---|---|
| "Add Project Hail Mary to my reading list" / "Sam recommended Piranesi" | `books_add` (`recommended_by: "Sam"`) |
| "I'm on page 120 of Dune" / "halfway through Piranesi" | `books_update` (`page` / `percent`) |
| "I read up to page 80 last night" | `books_update` (`page: 80`, `date: "yesterday"`) |
| "Save this line from page 52 of Piranesi: ..." | `books_update` (`quote: {text, page: 52}`) |
| "What did I highlight in Piranesi?" / "Find my quote about lighthouses" | `books_list` (`book` / `quotes: true, query`) |
| "How much did I read this year?" / "My 2025 in books" / "Chart my pages per month" | `books_stats` (`year`) |
| "What's my reading streak?" | `books_stats` (`reading.current_streak`) |
| "Something dark and fast-paced" | `books_recommend` (`mood`, `pace`) |
| "Finished The Left Hand of Darkness, a 9" | `books_update` (`status: "finished"`, rating 9) |
| "I gave up on Ulysses around page 200" | `books_update` (`status: "dropped"`, `page: 200`) |
| "What am I reading?" / "What's on my list?" | `books_list` |
| "Which fantasy books did I rate 8 or more?" | `books_list` (`genre: "fantasy"`, `min_rating: 8`, `sort: "rating"`) |
| "What have I read by Le Guin?" / "Do I have anything about lighthouses?" | `books_list` (`author`, or `query`) |
| "How many books have I read this year?" | `books_list` (`this_year`) |
| "Take Ulysses off my list" | `books_remove` |
| "What should I read next? Something short and cozy" | `books_recommend`, then Claude picks and says why |

Names don't have to be exact: case, punctuation, accents and a leading "The" are ignored, and a
partial title works when only one book fits. If two books fit, Claude gets both with ids and asks.

## Tools

| Tool | What it does |
|---|---|
| `books_add` | Add a book (default status `to_read`), or update it if it is already there: the same ISBN (`isbn`), or the same title and author. Genres and tags are merged; a finished book isn't moved back to the list. Takes `series` / `series_position`. |
| `books_update` | Page or percent (marks it reading), status (start, finish, drop), rating, title, author, pages, format, genres, tags, moods, pace, notes, priority, series, ISBN. `date` says when it happened (default today). A dropped book keeps the page you stopped at and the date (`dropped_date`). Each page update, start, finish or drop is also a dated record in the reading log; the answer says `pages_read` when it is known. `quote` (the text, or `{ text, page, note }`) saves a quote; with nothing else, only the quote is written and the answer is `{ quote, book }`. |
| `books_list` | Sections `reading` (with progress), `to_read` (high priority first) and `finished` (newest first), up to `limit` each (default 10, at most 100), with `counts` and this year's finished count and pages. Filters, all in SQL: `status`, `genre` ("fantasy" also matches "urban fantasy"), `author` (part of the name), `min_rating`, `since` (finished on or after), `query` (words in the title, author, genres or tags) and `sort` (`rating`, `title`, `added`, `pages`: shortest first, `finished`). With `quotes: true` (or `book`) it lists saved quotes instead, newest first: all, one book's (`book`), or those containing words (`query`); `{ quotes: [{ id, book, page, text, note, date }], total, more? }`, 10 by default, at most 50. |
| `books_remove` | Delete a book, with its reading log and quotes; or one quote (`quote_id`). |
| `books_stats` | Reading stats for a year (`year`, default this year) or `since`/`until`: see below. Read-only. |
| `books_recommend` | Your taste (top genres and creators across books, shows and movies; loved, disliked and dropped books), the best-fitting to-read candidates with reasons (default 8), `next_in_series` (the next book in series you're enjoying), `read_before_watching` (books whose movie or show is on your watchlist), `from_screen` (books behind shows or movies you loved) and `reading_now`, plus `guidance` for Claude. `mood` matches the books' moods first ("dark and gripping" is dark and tense), then tags and genres; `pace` (slow, medium, fast) favours books of that pace. It doesn't send the whole library: Claude passes ideas as `check`, and the hub says which you already have, with status and rating. Read-only. |

Statuses: `to_read`, `reading`, `finished`, `dropped`. Moods are StoryGraph's: adventurous, challenging,
dark, emotional, funny, hopeful, informative, inspiring, lighthearted, mysterious, reflective,
relaxing, sad, tense ("uplifting" is hopeful, "gripping" tense); any other word is kept as a tag.
Pace: `slow`, `medium`, `fast`. Claude fills both in from its own knowledge. Ratings are 0-10 with one decimal, so 4
stars out of 5 is 8 and 4.25 stars is 8.5. Formats: `print`, `ebook`, `audio`.

**Authors, series and adaptations.** A book's author is linked `by` to a creator record shared
with shows and movies, so an author you love counts in `media_recommend` too. A series is a
`series` record that books are linked to with their number (`series`, `series_position`).
When a show or movie says it adapts a book in your library (`based_on` on `media_add_title`),
the two are linked (`adaptation_of`), from whichever is added second. Genres use one vocabulary
with media ("Science Fiction", "sci fi" and "SF" are all "sci-fi"). ISBNs are kept as outside
ids (ISBN-13), so the same edition never becomes two books.

**People.** `recommended_by` takes a name; it is matched to a person in the hub (or adds one)
and linked to the book. `hub_people` lists and edits people.

Older books get their keys, genres, creator links and adaptation links from the `books-keys`,
`books-genres`, `books-creators` and `books-adaptations` backfills, which run in the background.

## Reading log, stats and quotes

Every reading update is kept as a dated `progress` record of the book: the page reached, the pages
read since the last page you gave (`read`), and a start, finish or drop. A finish counts the pages
left after your last page update; a book finished without page updates adds no pages to any day,
since they were read some time before. Reading days and streaks start when you start giving page
updates: books finished before have no log.

`books_stats` answers, for the period:

```
{ period, finished, pages, dropped,
  by_month: [{ month, books, pages, pages_read, reading_days }],      // books and pages finished; read, from the log
  ratings: { rated, average, spread, histogram: [counts for 0..10] },  // 8.5 counts as 8
  length: { average, buckets: { "under 200", "200-299", "300-399", "400-499", "500+" }, unknown },
  genres: [{ genre, books }], fiction: { fiction, non_fiction },        // non-fiction: memoir, history, science...
  moods: [{ mood, books }], pace: { slow, medium, fast },
  top_authors: [{ author, books, avg_rating }],                        // 2 or more books
  days_per_book,                                                       // start to finish, on average
  highest_rated, longest, shortest,
  reading: { days, pages_read, updates, current_streak, longest_streak, longest_streak_ended } }
```

Books count in the month of their `finished_date`; books read before the hub (no finished date)
are left out. Four queries: the books finished in the period (one row each, only the fields
above), the books dropped, the reading log per month (pages read and distinct reading days, in
SQL) and its streaks (`runs`). For a month or year recap, `readingStats(ctx, { since, until })`
(the same answer) and `readingSummary(ctx, { since, until })` (finished, pages, average rating,
the best three, reading days and pages read; two queries) are exported from
`src/domains/books/index.js`.

Quotes are `quote` records of the book (`text`, `page`, `note`, `date`). Search ignores case,
accents and plurals.

## Importing from Goodreads or StoryGraph

Open **Books** in the hub (`/books`) and choose **Import from Goodreads or StoryGraph**
(`/books/import`), then upload the CSV file. Which app it came from is worked out from its
columns.

- **Goodreads**: My Books, then **Import and export**, then **Export Library**. The exclusive
  shelf gives the status (`read`, `currently-reading`, `to-read`); a shelf named like `dnf`,
  `did-not-finish` or `abandoned` marks the book dropped. Other shelves become genres when they
  name one ("science-fiction" is sci-fi) and tags otherwise. Titles like "The Way of Kings (The
  Stormlight Archive, #1)" become the title plus the series and its number. My Rating is
  doubled (0 stars means not rated); Date Read becomes the finished date.
- **StoryGraph**: your profile, **Manage Account**, **Export StoryGraph Library**. Read Status
  `did-not-finish` is dropped (with Last Date Read as the date) and `paused` is reading, tagged
  "paused". Star ratings keep their quarters (4.25 stars is 8.5). Moods become moods (a word
  StoryGraph does not use stays a tag), Pace becomes pace, and tags become tags, or genres when
  they name one.

Books already in the hub are matched by ISBN or Goodreads / StoryGraph id, else by title and
author, and filled in: nothing is duplicated, missing details (author, pages, year, format) are
added, genres and tags merged, a status only moves forward (to read, then reading, then finished
or dropped) and a rating is only set where there was none. Importing the same file again
changes nothing. Large files go in pieces of 100 books; the page carries on by itself (without
JavaScript, pick the file again and press Continue).
