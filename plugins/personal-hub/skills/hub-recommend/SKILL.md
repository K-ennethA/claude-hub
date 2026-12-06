---
name: hub-recommend
description: Picks what to watch, where to eat or what to cook from the user's own history and taste in their Claude Hub. Use for "what should I watch, eat or cook" and similar requests.
---

# Recommendations from the user's own taste

The hub doesn't pick for you. Its `*_recommend` tools return the user's taste profile,
candidates, what to avoid, and a `guidance` field. You make the picks. Follow `guidance` when
it's present.

## Steps

1. **Call the right tool with what they asked for:**
   - Watching: `media_recommend` with `mood`, `kind` (movie or tv), `genre`, `platform`,
     `max_runtime_min` ("something short" means about 100 minutes), `with_whom`, and
     `include_rewatch` if they want comfort rewatches.
   - Eating out or cooking: `food_recommend` with `craving`, `cuisine`, `area`, `price_max`,
     `mode` (eat_out, cook or either), `time_available_min`, `occasion`, `with_whom`.
   - Reading: `books_recommend` with `mood`, `genre`, `max_pages` ("something short" means about 300 pages).
   - For workouts, use `fitness_suggest_workout` with `focus`. It works the same way.
2. **Pick three at most**, varied on purpose:
   - a **safe bet**: something from their watchlist, wishlist or favourites that fits right now;
   - a **good fit**: something matched to the mood or craving and to what they rate highly;
   - optionally **something new** that isn't in their library, only if `guidance` allows it and
     it clearly fits their taste. Mark it as new. For shows, movies and books, first call the
     same tool with only `check: [the titles you're considering]` (for example
     `media_recommend {check: ["Arrival (2016)"]}` or `books_recommend {check: ["Piranesi by Susanna Clarke"]}`).
     The answer is short and says which ones they already have (`have: true`, with status and
     rating). Drop those, and anything they dropped or rated 4 or lower.
3. **Give one line per pick, tied to their own data.** For example, *"You rated Arrival and
   Interstellar 9, and this is the same slow, big-idea sci-fi"*, or *"Your al pastor at Tacos El
   Gordo got a 9, and this place is known for it, 10 minutes closer."* Don't write generic blurbs.
4. **Offer one next step:** add the new one to the watchlist (`media_add_title` with
   `status:"watchlist"`) or the wishlist (`food_add_place`). Or, once they've chosen, offer to log
   it afterwards.

## Books and screen together

`books_recommend` and `media_recommend` share one taste profile: `taste.top_genres` and
`taste.top_creators` count books, shows and movies together, so a writer or genre they love on
the page is a reason on screen too, and the other way round. Use the cross-over fields when
they're there; they make the strongest picks:
- `next_in_series`: the next book or film in a series they rated well. A safe bet.
- `read_before_watching` (books) and `read_first` on a watch candidate: the book behind
  something on their watchlist. Say so: *"It's on your watchlist; the book is on your list too,
  if you'd rather read it first."*
- `from_books` (media) and `from_screen` (books): the movie or show of a book they loved, or
  the book behind a show they loved. Name the one they rated: *"You gave the book a 9."*

When you add a pick, pass what you know: `based_on` ("Title by Author"), `series` and
`series_position`, `tmdb_id` or `isbn`. That's what links the two sides next time.

If they have a Goodreads, StoryGraph or Letterboxd history and the hub is nearly empty, mention
they can import it on the hub's Books or Shows & movies page (Import), and the picks get better.

## Cooking picks

`food_recommend` marks recipes with `on_sale` (ingredients in this week's saved store deals) and
`shares_with_this_week` (ingredients already needed for planned meals or on the grocery list).
When they're there, say so in the pick's line, with the store and price: *"Chicken thighs are
$1.99/lb at Albertsons, and you already need the onions and rice for Tuesday."* Leftover
ingredients from one meal are a good reason to suggest another, and so is `uses_soon`: pantry
items near their use-by day (*"uses the spinach that's good until Wednesday"*).

## Avoid

- Anything they watched or ate very recently (the tool lists it), unless they ask for a repeat.
- Things they rated 4 or lower, or dropped, and anything marked `avoid` or `closed`.
- Suggesting a title, book or place that's already in their library as if it were new. The
  media and books tools don't list the whole library, so use `check` (see step 2).
- Asking a string of questions first. If the request is vague, pick for the most likely case and
  mention one way to adjust ("want something shorter?").
