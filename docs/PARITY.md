# Feature parity with single-purpose apps

The hub replaces several apps, so it should do what people use those apps for. This page lists
the personal-tracking features of the leading apps in each area (checked December 2026), what
the hub does today, and where each gap is planned.

What we aim to match, and what we don't:
- **Tracking, organising and stats** (diaries, shelves, goals, trends, PRs, lists): match these.
- **Recommendations**: Claude already makes the picks from the data the `*_recommend` tools
  return; match the inputs those apps use (mood, pace, "why this").
- **Things Claude does without new code**: photo or voice meal logging, reading a recipe from a
  web page or a cookbook photo, warm-up and plate maths, explaining a recommendation. Marked ⓒ.
- **Big external databases** (posters, episode air dates, where-to-stream, barcodes): later and
  opt-in, because they need outside services and keys (section 6 of DATA-MODEL.md, "Later").
- **Social feeds, leaderboards, public reviews**: not a goal for a private hub. Showing a list or
  plan to chosen people is, through share links (grants, phase 6): view or add, every change
  theirs in the hub's history and undoable.
- **Live in-workout UI** (rest timers, watch apps): not Claude's medium.

Key: ✅ done · ◐ partly · ✗ missing · P7–P8 planned phase · ⓒ Claude does it · later = opt-in
external data · — not a goal.

Two apps closed in 2026: TV Time (July) and Mealime (October, with no export). That is part of
why owning your own data matters.

## Nutrition (MyFitnessPal, Cronometer, MacroFactor)

| Feature | Hub |
|---|---|
| Food diary by meal with calorie and macro targets | ✅ |
| Charts and reports over a period | ✅ `fitness_stats`, hub-charts skill |
| Logging streaks | ✅ |
| Photo, voice or description logging | ⓒ Claude estimates; ✅ filled from your own food memory |
| Saved and custom foods, "same as yesterday", repeat meals | ✅ food memory, `fitness_log_meal` `repeat` |
| Nutrition for common foods without a big database | ✅ bundled USDA table (414 foods: 196 checked against FDC, 23 recipe staples taken from it) |
| Micronutrients (sodium, sugar, saturated fat) with targets | ✅ three (`fitness_stats` `micros`); more later |
| Top contributors: which foods drive calories or protein | ✅ `fitness_stats` `top_foods` |
| **Adaptive TDEE**: real maintenance from intake plus trend weight | ✅ `fitness_stats` `expenditure`, with confidence |
| Weekly target suggestions for cut, bulk or maintain at a chosen rate | ✅ `weekly_rate` goal, suggested calories in stats |
| Different targets by weekday (training and rest days) | ✅ `fitness_set_goals` `days` |
| Fasting window from meal times | ✅ `fitness_day_summary` and `fitness_stats` `fasting`, with a `fasting` target ("16:8") |
| Barcode scan, verified database of millions of foods | later (Open Food Facts) |

## Workouts (Strong, Hevy)

| Feature | Hub |
|---|---|
| Log strength and cardio with sets, reps, weight, distance | ✅ |
| Automatic PRs with call-outs | ✅ `pr` records |
| **Routines and templates**, "do push day" | ✅ `routine` records, logged with last weights |
| Estimated 1RM, best set, session volume per exercise | ✅ Epley, e1RM PRs |
| Per-exercise progress over time | ✅ `fitness_stats` `exercise` |
| Set types (warm-up, drop, failure), RPE, supersets | ✅ warm-ups excluded from PRs and volume |
| Weekly sets per muscle group | ✅ `sets_per_week` in stats |
| Warm-up and plate calculators | ⓒ |
| Body measurements | ✅ `measurement` records, latest and change in stats |
| Progress photos | later (R2) |
| Monthly report, year in review | ✅ `hub_timeline {recap}` (with food, media, books and the rest) |
| Training load and fatigue (Strava) | later |
| Rest timer, watch app | — |

## Body weight (Happy Scale, MacroFactor)

| Feature | Hub |
|---|---|
| Weigh-ins in lb or kg | ✅ |
| Change over a period | ✅ |
| **Trend weight** (moving average that hides daily swings) | ✅ EMA, weekly rate |
| Goal ETA: when you'll reach it at the current rate | ✅ |
| Milestones along the way | ✅ `hub_goals` |

## Books (Goodreads, StoryGraph, Literal, Fable)

| Feature | Hub |
|---|---|
| Shelves: to read, reading, finished, did not finish | ✅ (`dropped`, keeping the page reached) |
| Page progress | ✅, kept as a dated reading log (P7) |
| Ratings with halves or quarters | ✅ 0–10 with one decimal |
| Filter by genre, author, rating, text | ✅ `books_list` |
| Recommendations with mood, pace and length | ✅ one taste profile with shows and movies; StoryGraph moods and pace on books |
| Yearly goal by books or pages, with "ahead/behind" pace | ✅ `hub_goals` |
| Custom lists, ranked | ✅ `hub_lists` |
| Import from Goodreads and StoryGraph (custom shelves become tags) | ✅ `/books/import` |
| Stats: pages per year or month, by genre, length, mood, pace; fiction vs non-fiction; ratings spread; top authors | ✅ `books_stats` |
| Year in review | ✅ `hub_timeline {recap: "2026"}` across every area; `books_stats` (`year`) |
| Quotes and highlights | ✅ `books_update` (`quote`), `books_list` (`quotes`) |
| Reading streaks and reading days | ✅ `books_stats` (`runs` over the reading log) |
| Share the reading list or a list with someone (view, or add to it) | ✅ `hub_lists` share, `/s/` page |
| Buddy reads, clubs, reviews feed | — |

## Movies and TV (Letterboxd, Trakt, Serializd, JustWatch)

| Feature | Hub |
|---|---|
| Watchlist | ✅ |
| Diary with dates, rewatch flag, notes, tags | ✅ |
| Show progress, next episode, watching / paused / dropped / finished | ✅ |
| Ratings per watch and per title | ✅ |
| Filter by genre, platform, rating | ✅ search, watchlist, recommend, history |
| Recommendations with "why this" | ✅ ⓒ |
| Read-before-you-watch, the movie of the book you loved | ✅ adaptations linked to books |
| Import from Letterboxd (diary, rewatches, tags, ratings) | ✅ `/media/import` |
| Custom lists, ranked | ✅ `hub_lists` |
| Stats: hours watched, ratings spread, by year or month, top genres, most rewatched | ✅ `media_stats` (`year`, `hours_by_month`) |
| Year in review | ✅ `hub_timeline {recap: "2026"}` across every area; `media_stats` (`year`) |
| Calendar of upcoming episodes, new-season alerts | later (TMDB), or ⓒ on request via web search |
| Share the watchlist or a list with someone (view, or add and mark watched) | ✅ `hub_lists` share, `/s/` page |
| Where to stream, "now on your services" alerts | later |
| Top directors and actors | later (needs credits) |
| Owned media | ✅ `owned` formats on a title (4K, Blu-ray, DVD, digital), `media_search` `owned` |

## Restaurants (Beli, Google Maps lists)

| Feature | Hub |
|---|---|
| Been and want-to-try lists | ✅ |
| Notes and favourite dishes, "what do I get here" | ✅ |
| Tags and occasions | ✅ tags, occasions and trips |
| Who you went with | ✅ P2 |
| Personal recommendations by cuisine, price, area | ✅ |
| Natural-language search over your own places | ✅ ⓒ |
| **Ranking by head-to-head comparison** into a 0–10 score | ✅ `food_add_place` `rank`, `/places/rank`; hand ratings kept as anchors |
| Map of your places | ✅ `/places/map` and `/food`: grouped by city, Apple and Google Maps links (no embed) |
| Year recap | ✅ `hub_timeline {recap}`: visits, new places, top places and cuisines |
| Share a list or a trip's places with someone (view, or suggest places) | ✅ `hub_lists` share, `/s/` page |
| Friends' match score, feed | — |
| Quick start: tap chains you've been to, with a rating and your usual order | ✅ `/food/intake` |

## Places beyond restaurants (Beli, Google Maps saved lists, Wanderlog, national park checklists)

| Feature | Hub |
|---|---|
| Been and want-to-go lists for parks, hikes, museums, venues, cities | ✅ `places_add`, `/places` |
| Visits with dates, ratings, notes and who you were with | ✅ `places_log_visit` |
| Counts by kind ("how many national parks?") and search by kind, area, rating, date | ✅ `places_search` |
| Checklist start: all 63 US national parks, theme parks, landmarks, cities | ✅ `/places/intake` |
| Places on trips and in ranked lists | ✅ `trip`, `list`, `hub_lists` |
| Visit goals ("12 outings this year") | ✅ `hub_goals` `places_visited` |
| Ranking by head-to-head comparison, by kind | ✅ `places_add` `rank`, `/places/rank` |
| Map of your places, coordinates | ✅ `address`, `coords`; `/places/map` |
| Opening hours, photos, reviews | — |

## Recipes, meal planning and groceries (Paprika, AnyList, Plan to Eat, Flipp)

| Feature | Hub |
|---|---|
| Recipe library with ratings and cuisine | ✅ |
| Recipe import from a web page, social post or cookbook photo | ⓒ Claude reads it, then `food_save_recipe` |
| Meal-plan calendar | ✅ |
| Grocery list from the plan, merged, pantry staples skipped | ✅ |
| Aisle-sorted list, shared live with the household | ✅ `/kitchen`, share links; what they changed is listed and undoable |
| Weekly ads matched to the list and recipes | ✅ by what each item is, not any word in it |
| Standout meat and seafood deals, swap ideas on the plan | ✅ `kitchen_deals` `potential_deals`, `kitchen_suggest_swaps` (never applied) |
| Recipe scaling | ✅ servings on a plan entry scale the plan's ingredients and the `from_plan` list; amounts that aren't numbers stay as text |
| Pantry with quantities and expiry, back on the list when out | ✅ `kitchen_groceries` `pantry_add` / `pantry_use`; use-soon items in `kitchen_meal_plan` and `food_recommend`; ticking an item off restocks it |
| Reusable menus ("our usual week") | ✅ `kitchen_plan_meals` `menu` save/apply/delete, `/kitchen`; clashes listed, never overwritten |
| Nutrition per serving from ingredients | ✅ estimated from the food memory and USDA table, unmatched listed; used by `fitness_log_meal {recipe}` |
| Diet, allergy and dislike preferences used in plans | ✅ `food_update` `preferences`; allergens and diet left out of `food_recommend`, flagged on plans; dislikes leaned away from |
| Item prices and a grocery budget | ✅ the list's estimate (your prices, deal prices where units allow, and how much is unpriced) against a weekly budget; no price history |
| Cook mode with steps and timers | ⓒ step by step in chat; a page later |
| Coupons, loyalty cards | — |

## Proposed phases after 6

**Phase 7: the numbers people expect (medium-large).** Mostly new fields and arguments on
existing tools, computed in SQL, with budget cases:
- Weight trend (exponential moving average), goal ETA, adaptive TDEE from intake and trend,
  and a weekly target suggestion. Targets by weekday.
- Workouts: routines (records, "log push day"), set types, RPE, supersets, estimated 1RM in
  PRs, per-exercise series, weekly sets per muscle group, measurements.
- Books stats (pages, genres, length, mood, ratings spread), quotes, reading streaks; media
  hours watched and ratings spread. Done: `books_stats`, quotes, the reading log, moods and pace;
  `media_stats` `year`, hours by month, ratings spread, genres watched, most rewatched.
- A month or year in review across every area. Done: `recap` on `hub_timeline` (DATA-MODEL.md,
  phase 7); the new numbers above join it through each domain's `recap` hook.

**Phase 8: kitchen and restaurants (medium).**
- Pantry quantities and expiry, added back to the list when used up. Done, with item prices and a
  weekly grocery budget (DATA-MODEL.md, phase 8).
- Reusable menus, recipe scaling carried into the plan and grocery list, nutrition per serving.
- Diet, allergy and dislike preferences used by `food_recommend` and planning.
- Restaurant ranking by comparison; a map view. Done: `rank` on `food_add_place` and `places_add`,
  `/places/rank`, `/places/map` (DATA-MODEL.md, phase 8).

**Later, opt-in external data:** TMDB (posters, runtimes, upcoming episodes, credits), Open Food
Facts (barcodes), progress photos (R2). Where-to-stream needs a licensed source; JustWatch has
no public API.
