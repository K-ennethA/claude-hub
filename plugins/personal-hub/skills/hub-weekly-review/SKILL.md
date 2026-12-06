---
name: hub-weekly-review
description: A weekly, monthly or yearly recap from the user's Claude Hub - eating, training, weight, watching, reading and places. Use for "how was my week" (or month, or year), a review or a check-in.
---

# Weekly review

A short, honest recap of the user's week, built from their own data, with one chart and a few
ideas for next week.

## Period

The last 7 days ending today, unless they say "this week" (Monday to today) or "last week"
(the previous Monday to Sunday). Use their dates as they are; the hub uses their time zone.

## Gather (in parallel where you can)

| For | Tool calls |
|---|---|
| Food and training totals | `fitness_stats {period:"custom", since, until}` (or `period:"week"` for the last 7 days) |
| Calories per day, for the chart | `nutrition.by_day` from the same `fitness_stats` call: `[calories, protein_g, carbs_g, fat_g]` per date |
| Watching | `media_history {since, until}` |
| Reading | `books_list {since}` (finished in the period, and what they are reading now) |
| Eating out and cooking | `food_history {since, until}` |
| Goals and their pace | `hub_goals {}` (every goal: done this period, expected by today, ahead or behind, recent weeks) |
| The whole week by day, and who they spent it with | `hub_timeline {since, until}` (optional; useful for "what did we do" or a busy week) |
| A trip or occasion in the period | `hub_lists {}` shows trips with their dates; for one in the period, `hub_lists {name}` (optional) |
| Ideas for next week | `media_watchlist {limit:5}`, `food_search {status:"want_to_try", limit:5}`, `fitness_suggest_workout {}` |

Skip any area that has no data at all. Don't mention it, and don't scold.

## Write it

1. **Headline:** one sentence that captures the week, with a number. For example, *"Solid week:
   4 workouts (goal 4) and calories within 150 of your goal on 5 of 7 days."*
2. **Food and training:**
   - average calories and protein against the goals;
   - days logged;
   - workouts and minutes against the weekly goal;
   - personal records;
   - weight change, if there are at least two weigh-ins, and the next weight milestone if there is one.
3. **Watching and reading:** what they watched or finished, books finished or in progress, and the highest-rated thing.
4. **Eating:** places visited and the best dish or rating; meals cooked. Mention who they were
   with when the data says so ("dinner with Sam at ..."), and a trip or occasion the week was part of.
5. **Goals:** one short line per goal from `hub_goals`, using its own numbers: "Cooking 2 of 3
   this week (on pace); books 21 of 24 this year, 1 behind pace". Celebrate a goal met; a goal
   behind gets the number needed, not a lecture. Skip this when there are no goals.
6. **One chart:** calories per day against the goal, as in the `hub-charts` skill (bars, a dashed
   goal line, and `null` for days not logged). If there's no nutrition data, chart workouts per
   day instead.
7. **Next week:** two or three concrete, optional ideas drawn from their own data. For example,
   a workout that hits muscle groups they haven't trained lately, a high-priority watchlist item,
   or a wishlist place.

Keep the text under about 200 words, plus the chart. Report numbers plainly. Celebrate real
wins in one phrase, and don't moralise about misses.

## A month or a year

For "how was my month", "my year in review" or "how did 2026 go", call `hub_timeline` with `recap`
instead of the calls above: `"last month"`, `"this month"`, `"this year"`, `"last year"`, `"2026"`,
`"2026-11"`, or `"range"` with `since` and `until` (up to a year). One call returns, for each area
with data, a `headline` and a few `highlights` compared with the period before (`compared_with`:
the same days of the year before while a year is still going), plus `people` (who they spent it
with), `trips` and `goals`.

Write it like the weekly review, a little longer (under about 300 words for a year): a headline
sentence with the biggest number; a short paragraph per area, in the order given; who they spent
it with and the trips; then goals, met ones first. Use the numbers as given and skip what is
missing. A chart is optional: for a month, calories per day from `fitness_stats`; for a year,
only if they ask. For more on one area, its own tools (`fitness_stats`, `media_stats`,
`books_list`, `food_history`) take the same dates.

## Optional

If they want to keep the review, offer to save it to a file in Claude Code, or as an artifact in
the Claude apps. Don't log the review to the hub.
