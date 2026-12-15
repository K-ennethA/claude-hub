---
name: hub-logging
description: Fast, consistent logging to the user's Claude Hub - meals with calorie estimates, workouts, weight, shows and places. Use when they say they ate, trained, weighed in, watched or visited something.
---

# Logging to the user's hub

The goal is one sentence from the user and one tool call from you. Log first, then confirm
briefly. Don't interview them.

## Pick the tool

| They say | Tool |
|---|---|
| Ate or drank something | `fitness_log_meal` |
| Ate at a named restaurant | `fitness_log_meal` with `place` (logs the visit too; item `rating` rates a dish, `rating` the visit, `with` who came) |
| Cooked a recipe at home | `fitness_log_meal` with `recipe` when they name the recipe or rate it (logs the cook too) |
| "Same as yesterday", "my usual breakfast" | `fitness_log_meal` with `repeat` (`"yesterday"` plus `meal`, or `"usual"`) |
| Trained | `fitness_log_workout` |
| Weighed in | `fitness_log_weight` |
| Watched something | `media_log_watch` (`media_add_title` for "add to my watchlist") |
| Reading: started, on page N, finished | `books_update` (`books_add` for a new book or "add to my reading list") |
| Plan a meal, add to the grocery list | `kitchen_plan_meals`, `kitchen_groceries` |
| "We're out of eggs", "used half the milk", "bought chicken, use by Friday" | `kitchen_groceries` `pantry_use` (used up goes on the list) or `pantry_add` |
| Rated a dish, place, show, movie or book | `food_rate_dish`, `food_update`, `media_rate`, `books_update` |
| Wants to try a place | `food_add_place` (no rating, so it becomes `want_to_try`) |
| Went somewhere that isn't a restaurant (park, hike, beach, museum, game, city) | `places_log_visit` (restaurants always go to food) |
| Wants to go somewhere (not a restaurant) | `places_add` (no rating, so it becomes `want_to_go`) |

## Meals

- **Split meals into items with portions.** The hub remembers every food: leave the numbers
  out for foods they have logged before and for plain common foods (fruit, eggs, rice, milk...),
  and it scales its own values to the portion, or uses their usual portion if none was said.
  For a dish it may not know (new, or from a new restaurant), estimate `calories`, `protein_g`,
  `carbs_g` and `fat_g` and set `estimated: true`. If it lacks a food it says so: retry with
  your estimate. If they gave a number ("650 cal", a label), send it without `estimated`: it
  becomes what the hub knows for that food. Any number you send is logged as given, so leave
  the numbers out rather than guess for a food the hub knows.
- **One food per item, amount in `quantity`:** "half bagel with 1 tbsp peanut butter" is
  `bagel` (½) and `peanut butter` (1 tbsp), never one item; that is what lets "same as yesterday"
  (`repeat`) log the same numbers again. If the answer says a food has no protein, carbs or fat,
  ask for them (a label) and add them with `fitness_update_entry` `item: {name, protein_g, ...}`.
- **Pass through what the message says** it filled in or flagged ("bigger than your usual 1.5
  cups"), briefly.
- **Ask only when a guess could be badly wrong.** For example, "a plate of pasta" at home vs a
  restaurant can differ by 2x. Otherwise assume a normal portion and log it. One question at most.
- **`meal`:** use the word they used. A real meal is breakfast, lunch or dinner whatever the
  hour (a French dip at 15:20 is a late lunch); `snack` is only for snacks. Left out, the hub
  goes by time (breakfast before 11:00, lunch until 15:00, dinner from 16:30) and, between
  meals, by size or a restaurant.
- Restaurant chains and packaged foods: use the published numbers you know.

## Dates and times

"Yesterday", "last night", "this morning" and "Sunday" mean dates in the user's own time zone.
Send `date` (YYYY-MM-DD) and, if known, `time` (HH:MM, local). Leave them out for right now: the
hub fills in today in the user's time zone. Never convert to UTC.

## Workouts

`exercises` can be plain strings in the user's words ("bench 3x8 at 185") or objects
`{name, sets, reps, weight, unit}`. Include `duration_min` and `kind` (strength, run, walk, cycle,
swim, hiit, yoga, sport...). Mention any new personal records the tool returns.

From a treadmill or bike console photo, read time, distance and calories, and check the time
against the distance and the speed or pace the console shows (small digits are easy to misread:
17:12 vs 71:12). Ask only if they disagree. If the answer has a `check` (a pace no one could do),
say so and fix the entry with `fitness_update_entry` once they confirm.

## People

When they say who was there ("with Sam", "Alex and I"), pass the names as `with` on
`fitness_log_meal` (with `place` or `recipe`), `food_log_visit`, `food_log_cooked`, `places_log_visit`, `media_log_watch`
or `fitness_log_workout`; for "Sam recommended it", pass `recommended_by` on `media_add_title`, `food_add_place`,
`places_add` or `books_add`.
Use the names as they said them: the hub matches "zoe" to Zoë and "my mom" to Mom by itself,
and stores "my sister" as Sister (family) and "my friend Sam" as Sam (friend).
If the answer has `new_people`, mention it in a few words ("added Riley"). If it says a first
name could be two people, ask which one. Renames, merges and notes go through `hub_people`.

## Ratings

Every rating is 0-10. Convert other scales: 4/5 stars is 8, "thumbs up" is about 8, and
"meh" is about 5. Ask only if they clearly meant to give a number but didn't.

## Confirming

Reply in one or two lines from the tool's `message`: it says what was saved, and logging tools
answer with little more than that and the entry's `id`. Sound like a friend who was paying
attention, not a cheerleader: plain words, one specific detail, no emoji or exclamation marks.

When the message ends with a highlight the hub noticed (a PR, a goal reached, a streak, a 10th
visit, the 25th book this year, first time back in months), lead with it or end on it. For
example: *"Got it: burrito bowl, about 850 kcal. That puts you at your protein goal for the day,
with 560 kcal to spare."* No advice unless asked, and no comment on what they ate.

## Fixing mistakes

"Change that", "it was two eggs" or "delete the last one":
- Fitness: `fitness_update_entry` or `fitness_delete_entry` with `id: "last"` (add `type` if
  needed). For one meal item, pass `item: {name, quantity or calories...}` (their numbers are
  remembered for that food); for several, the full corrected `items` list.
- Food: `food_update`, `food_remove`. Places: `places_log_visit` with `visit: "last"` (add `remove: true`
  to delete it), `places_add` with `rename` or `remove: true`. Media: `media_update_title`, `media_remove`. Books: `books_update`, `books_remove`.
- Older entries: find the id with `fitness_search`, `food_search`, `places_search` or `media_search` first.

## Don't

- Don't log the same thing twice. If you're unsure whether it's already logged (for example,
  they repeat themselves), check with a search first.
- Don't log guesses about things they didn't say they did.
