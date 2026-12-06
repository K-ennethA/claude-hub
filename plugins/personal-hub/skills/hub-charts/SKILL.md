---
name: hub-charts
description: Charts of the user's Claude Hub data, such as calories vs goal, weight, workouts, shows watched and places eaten. Use when they ask to see, chart, graph or visualize their tracked data.
---

# Charts from the user's hub

The user's data lives in their Claude Hub, reached through its tools (`fitness_*`, `media_*`,
`books_*`, `food_*`; the client may show them with a connector prefix). If no hub tools are available, say
so in one line: they connect the hub in Claude's connector settings, using the address on their
hub's `/setup` page.

## Steps

1. **Pick the recipe** below that answers the question. If the request is vague ("show me my
   progress"), choose the single most useful chart and offer one or two others in a sentence.
2. **Fetch** with the listed tool calls. Default range: the last 30 days for daily charts, the last
   12 weeks for weekly ones, unless the user names a period. Dates are already in the user's own
   time zone. Use them as they are.
3. **Shape** the data into labels and series. For days with nothing logged, use `null`, not `0`,
   so gaps show as gaps instead of looking like a fast. If a search returns exactly `limit`
   results or says it is showing only some, narrow the range, because the data was cut off.
4. **Render** it:
   - **Claude apps (claude.ai, desktop, mobile):** create an HTML artifact from
     [assets/chart-template.html](assets/chart-template.html). Fill in only the `DATA` object.
   - **Claude Code:** write the same filled-in template to `hub-chart-<topic>.html` in the
     current folder and give the user the path to open in a browser. Install nothing.
   - **No way to render:** a compact table plus one line on the trend.
5. **Explain it** under the chart in two or three sentences, with real numbers: the trend, the
   best and worst points, and the gap to the goal. No lecturing.

## Recipes

| Question | Tool calls | Shape | Chart |
|---|---|---|---|
| Calories vs goal | `fitness_stats {since, until}` (up to 31 days; for longer, one call per month and chart the averages) | `nutrition.by_day[date][0]`; goal from `nutrition.goals.calories` | Bars per day, plus a dashed goal line |
| Protein (or carbs, fat) | Same | `nutrition.by_day[date]` is `[calories, protein_g, carbs_g, fat_g]` | Bars plus a goal line (`protein_g` goal) |
| Weight trend | `fitness_search {type:"weight", since, limit:100}`; `fitness_stats` for `weight.trend` | `weight` per date (keep `unit`) | Line, plus a 7-day rolling average line; say the trend weight, its rate a week and `eta` to target |
| Workouts per week | `fitness_search {type:"workout", since, limit:100}`, `fitness_get_goals` | Count per ISO week (Mon start), one series per `kind` | Stacked bars, plus a `workouts_per_week` goal line |
| Training minutes | Same | Sum `duration_min` per week | Bars |
| Training mix | `fitness_stats {period:"month"}` | `workouts.by_kind` | Horizontal bars |
| Sets per muscle group | `fitness_stats {period:"month"}` | `workouts.sets_per_week` | Horizontal bars (working sets a week) |
| One lift over time | `fitness_stats {exercise:"bench press"}` | `exercise.rows` by `exercise.columns` (date, weight, reps, e1rm, ...) | Line of `e1rm` (estimated 1RM), heaviest weight as a second line |
| Watching over time | `media_stats {year}` (or `{since}`) | `watching.by_month`, or `watching.hours_by_month` for hours | Bars per month |
| Ratings given | `media_stats {year}` or `books_stats {year}` | `ratings.histogram` (count per score 0-10) | Bars per score |
| Reading over time | `books_stats {year}` (or `{since, until}`) | `by_month[]`: `books`, `pages`, `pages_read`, `reading_days` | Bars per month (books or pages read) |
| Book lengths, genres | `books_stats {year}` | `length.buckets`, `genres` | Horizontal bars |
| Favourite genres | `media_stats {}` | `genres[]`: `titles` and `avg_rating` | Horizontal bars of titles, average rating in the label |
| Eating out vs home | `food_history {since, limit:500}` | Count `entries` per week, split by `kind` (visit = out, cooked = home) | Stacked bars |
| Top places | `food_favorites {kind:"place", limit:10}` | `rating` per place name | Horizontal bars |
| Cuisines | `food_history {since, limit:500}` | `summary.top_cuisines` | Horizontal bars |

For anything else, find the tool whose output holds the numbers (`*_stats`, `*_history`,
`*_search`) and use the closest chart: bars for amounts per period, a line for a measurement
over time, horizontal bars for rankings.

## Rules

- **One chart per answer** unless the user asks for more. Put units in the series names (kcal, g,
  lb, min).
- **Never invent or smooth over data.** If there's too little to chart (fewer than 3 points),
  show the numbers in a sentence instead.
- **Estimated nutrition:** if most items are `estimated: true`, say once that the calories are
  estimates.
- **Personal data:** the chart is for the user. Don't publish or share it anywhere unless they
  ask.
