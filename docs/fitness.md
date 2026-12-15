# Fitness

Calorie and macro tracking, workouts with personal records, body weight, goals, summaries, trends,
history search and workout suggestions. Everything is stored in the hub's D1 database under the
`fitness` domain. Dates are the owner's local day (`TIMEZONE`); "today" is resolved by the server.

## Things you can say to Claude

Logging

- "Log 2 eggs and toast for breakfast." (Claude estimates calories and macros, marked as estimated)
- "Log lunch: chipotle chicken bowl, 650 calories, 45 grams protein."
- "I had a slice of pizza and a beer last night around 8."
- "Oatmeal and a banana for breakfast." (the hub fills in nutrition from what you usually have, or USDA values for common foods)
- "Same breakfast as yesterday." / "Log my usual lunch."
- "Dinner at Tacos El Gordo with Sam: 3 birria tacos, a 9." (logs the calories and the visit in one go)
- "Made the chicken tikka for dinner, about 1.5 cups." (logs the calories and the cook)
- "Log my workout: bench 3x8 at 185, rows 3x10 at 135, pull-ups 3 sets of 10."
- "I ran 5k in 27 minutes this morning, effort 7." / "Climbed with Jordan for an hour."
- "I weighed 182.4 this morning." / "Log my weight, 82.5 kilos."
- "Bench: 135x5 warm-up, then 185x8, 185x8, 185x7 at RPE 9, and a drop set of 135x12."
- "Did push day." (a saved routine, filled in with the weights from last time) / "Save that as push day."
- "Waist 34, hips 40 this morning." (body measurements, with or without a weigh-in)

Fixing mistakes

- "Actually that was 2 slices, not 1." (updates the entry just logged)
- "The protein bar was 210 calories, it says so on the label." (fixes that item, and the hub remembers it)
- "That workout was yesterday." / "Make that 225, not 25." / "Delete that last meal."

Questions

- "How many calories do I have left today?" / "What did I eat yesterday?"
- "How was my week?" / "What's my average protein this month?" / "How's my weight trending?"
- "Where do my calories come from this month?" (top foods by calories and protein)
- "How much sodium did I have today?"
- "When did I last do squats?" / "How often did I have pizza this month?"
- "What should I work out today?" / "Plan a 45-minute leg day."
- "Set my goals: 2,200 calories, 160 g protein, 4 workouts a week, target weight 175."
- "2,600 calories on weekends." / "I want to lose half a pound a week: how much should I eat?"
- "What's my real maintenance?" / "When will I reach 175 at this rate?"
- "How's my bench going this year?" / "How many sets for legs am I doing a week?"
- "I'm doing 16:8." / "How long did I fast last night?" / "What's my eating window been this month?"

## Tools

| Tool | What it does |
|---|---|
| `fitness_log_meal` | Log foods (`items: [{name, quantity?, calories?, protein_g?, carbs_g?, fat_g?, fiber_g?, sugar_g?, sat_fat_g?, sodium_mg?, grams?, estimated?}]`), `meal` (breakfast/lunch/dinner/snack; pass it for real meals. Left out: breakfast before 11:00, lunch to 15:00, dinner 16:30-22:00, and between those a 400+ kcal plate or a restaurant meal is the nearer main meal, else a snack), `date`, `time`, `notes`. Nutrition left out comes from food memory (see below). `place` (`new_place`, `rating`, item `rating`, `with`, `trip`) also logs the restaurant visit in food; `recipe` (`new_recipe`, `rating`, `with`, `trip`) the cook. `trip` puts that visit or cook on a trip or occasion (see `hub_lists`). `repeat` (or `same_as`) logs an earlier meal again with the numbers it was logged with: `"usual"`, `"last"`, a day like `"yesterday"` (with `meal`), a day and meal (`"yesterday's breakfast"`, `"last lunch"`), or a meal id; `meal` files the copy, `items` adds to it. An item naming two foods with an amount ("half bagel with 1 tbsp peanut butter") is flagged, or sent back to be split when memory doesn't know it. Returns the entry plus the day's totals and remaining vs goals, and a message saying what came from memory. |
| `fitness_log_workout` | Log a workout: `kind` (strength, run, walk, hike, cycle, swim, row, hiit, yoga, pilates, mobility, sport, other; synonyms mapped, new kinds kept), `duration_min`, `exercises: [{name, sets?, reps? (number or per-set list), weight?, unit lb/kg, rpe?, superset?, distance?, distance_unit?, duration_min?}]` (strings like `"bench 3x8 at 185"` also work), `distance`, `distance_unit`, `calories_burned`, `effort` 1-10, `muscle_groups`, `date`, `time`, `notes`, `with` (who trained with you, by name: linked to people in the hub, see `hub_people`), `trip` (a trip or occasion it was part of, by name; see `hub_lists`). `sets` may list each set: `[{reps, weight, type, rpe}]` or strings (`"135x5 warmup"`, `"225x5 rpe 8"`), `type` warmup, working, drop or failure; warm-ups count toward nothing (PRs, volume, sets per muscle). `routine` logs a saved routine by name (`kind` optional), with each lift's sets and weights from the last time it was done; exercises given replace that lift's. `save_routine` saves the exercises as a routine (`save_only: true` saves without logging). Returns the entry (each lift with its `e1rm`; a lift with set details as one line, `"3x8 @ 185 lb, 1x7 @ 185 lb RPE 9, 1x12 @ 135 lb drop (+1 warm-up)"`), new PRs (heaviest weight, best estimated 1RM, most bodyweight reps, longest distance), first-time exercises, `routine`/`routine_saved`, and 7-day count vs goal. A pace or speed outside what the kind allows (run 3-25 km/h, walk 1-10, cycle 3-70, swim 0.3-8, row 2-25) or more than 25 kcal a minute comes back as `check` ("8 mi in 17:00 is 2:08 /mi"), most likely a misread console photo, and sets no pace or race-time record. |
| `fitness_log_weight` | Log a weigh-in: `weight` (number or `"82.5 kg"`), `unit` (lb/lbs/pounds/kg/kilos), `body_fat_pct`, `date`, `time`, and body `measurements` (`{waist, hips, chest, neck, shoulders, arm, forearm, thigh, calf}`, numbers or `"86 cm"`; `measure_unit` in or cm, default in for lb users and cm for kg users). `weight` is optional when only measuring. Returns change since the previous weigh-in, distance to target, the `trend` (below), and `measurement` with `measurement_change` (each site since the last measurement). |
| `fitness_set_goals` | Set daily `calories`, `protein_g`, `carbs_g`, `fat_g`, `fiber_g`, limits on `sugar_g`, `sat_fat_g`, `sodium_mg`, `workouts_per_week`, `target_weight`, `weight_unit` (lb/kg). Only given fields change; `null` clears one. `workouts_per_week` and `target_weight` are also the workout and weight goals of `hub_goals`, which reports their pace next to the others and adds weight milestones (the weight goal compares the trend weight, with the latest weigh-in beside it); other workout goals there count one kind ("run twice a week") or minutes. `weekly_rate`: weight change wanted per week, negative to lose (`"lose 0.5 lb"` works; at most 1 kg a week), used for the suggested calories in `fitness_stats`. `fasting`: a daily fasting target, `"16:8"` or the hours fasting (`16`), stored as `fasting_hours` (`null` clears it). `days` (`"sat"`, `["sat", "sun"]`, `"weekends"`, `"weekdays"`, `"mon-fri"`) makes the nutrition targets given apply on those days only (`by_weekday`; `null` values clear them); summaries, remaining and averages then use each day's own target. |
| `fitness_get_goals` | Current goals (with `weekly_rate`, `by_weekday` and `fasting_hours`) plus the latest weigh-in and the weight `trend`. |
| `fitness_day_summary` | One day (default today): per-meal calories/macros with entry ids, totals vs goals (that weekday's own targets when set), remaining, workouts, calories burned, net, weigh-in, measurement, and `fasting` (below). Sugar, saturated fat and sodium appear when they have a goal, or with `micros: true`. |
| `fitness_stats` | `period` week (7 days) / month (30) / year (365), or `since`/`until` (at most 366 days per call): average daily intake on logged days vs goals, days logged, logging streak, `by_day` (periods up to 31 days, for charts: `[calories, protein_g, carbs_g, fat_g]` per day; days with nothing logged are absent), workouts by kind, minutes, lifting volume, distance, weekly-goal streak, weight trend, PRs set in the period (newest 10; `prs_total` when there are more). `top_foods: true` adds the 8 foods that gave the most calories and the most protein (`{food, calories or protein_g, pct, times}`); `micros: true` averages sugar, saturated fat and sodium. Averages are compared with each day's own target (`goals_by_weekday` lists them). `weight.trend` and `expenditure` are below; `workouts.sets_per_week` is working sets per muscle group per week (an exercise's main group counts 1, the others it trains 0.5); `measurements` gives each site's latest and change; `nutrition.fasting` averages the eating window (below). `exercise: "bench"` answers with that lift's progress only (default the last year; see below). |
| `fitness_search` | `query`, `type` (meal/workout/weight/measurement), `since`, `until`, `meal`, `kind`, `sort`, `limit` (default 20, at most 100). Ignores case, accents and plurals ("squats" finds "back squat", "pho" finds "phở"). Without `since`/`until` it searches the last year, then all history if nothing matched. Answers `total` matches and the first `limit` results, each with `id` and `days_ago`; a meal's `items` are one line ("2 slices pizza, 1 apple") with its `totals` (calories, protein, carbs, fat). |
| `fitness_suggest_workout` | Read-only data for a recommendation: days since each muscle group and activity, weekly goal progress, consecutive training days, recent workouts, recent working sets per exercise with best weights, PRs from the last 30 days, plus a `guidance` string. Days since each muscle group and activity cover all history. Best weights include `best_e1rm`, and `routines` lists the saved ones (`{name, exercises, last_done}`, least recently done first). Optional `focus` ("legs", "upper body", "push", "squat") and `lookback_days`. Claude picks the workout. |
| `fitness_update_entry` | Correct a meal, workout, weigh-in or measurement by `id` (or `id: "last"` with optional `type`). Only the given fields change. For one meal item pass `item: {name or index, quantity?, calories?, ...}` (numbers you give are remembered for that food; a new quantity alone rescales); to change several, the full corrected `items` list. A measurement takes `measurements` (`null` removes a site), `measure_unit` and `body_fat_pct`. |
| `fitness_delete_entry` | Delete a meal, workout, weigh-in or measurement by `id` (or `"last"`), or a saved routine (`type: "routine"`, `id` its name). A visit or cook logged with a meal stays in food. |

### Trend, expenditure and lift progress

Weight trend (`trend` in `fitness_log_weight`, `fitness_get_goals` and `fitness_stats`'s `weight`): an
exponential moving average of the weigh-ins (alpha 0.1 a day; a gap of n days moves it as n days
would; same-day weigh-ins averaged), read from the last 63 days only. `per_week` is its change over
the last 28 days (given from 4 weigh-ins); `eta` is when it reaches `target_weight` at that rate,
else `eta_note` says why not (no rate yet, not moving toward the target, or over 2 years);
`reached` once within half a pound (0.25 kg). In stats, `change` is the
trend's change over the period when the 63 days cover its start.

```jsonc
"trend": { "weight": 181.7, "date": "2026-11-30", "per_week": -0.1, "to_go": 3.7, "eta": "2027-08-13" }
```

Expenditure (`fitness_stats`): real maintenance from the 28 days ending yesterday (or `until`):
average intake on logged days minus the trend's change times 3,500 kcal per lb (7,700 per kg).
Days with meals logged are taken as complete. `confidence` is high from 24 logged days and 12
weigh-ins, else medium; under 14 logged days or 6 weigh-ins it answers `needs_more_data` instead.
`targets` suggests daily calories for the goal's `weekly_rate` and for maintenance (without a
rate: two rates toward `target_weight`), `too_low` under 1,200 kcal.

```jsonc
"expenditure": { "since": "2026-11-03", "until": "2026-11-30", "days_logged": 27, "weigh_ins": 12, "calories": 2510,
                 "avg_intake": 2454, "trend_change": -0.4, "confidence": "high",
                 "targets": [ { "per_week": -0.5, "calories": 2260 }, { "per_week": 0, "calories": 2510 } ] }
```

One lift (`fitness_stats {exercise: "bench"}`): one row per session (per week past 60 sessions),
best working set by estimated 1RM (Epley, sets of 12 reps or fewer), plus `e1rm_change` over the
period, `best_in_period` and `all_time` from the PR records. A bodyweight lift has columns
`[date, max_reps, sets]`.

```jsonc
{ "since": "2026-11-02", "until": "2026-12-01",
  "exercise": { "name": "bench press", "unit": "lb", "sessions": 1, "per": "session",
                "columns": ["date", "weight", "reps", "e1rm", "sets", "volume"], "rows": [["2026-11-15", 210, 8, 266, 3, 5040]],
                "best_in_period": { "date": "2026-11-15", "weight": 210, "reps": 8, "e1rm": 266 },
                "all_time": { "weight": { "value": 220, "date": "2026-10-26" }, "e1rm": { "value": 294, "date": "2026-10-08" } } } }
```

Fasting (`fasting` in `fitness_day_summary`, `nutrition.fasting` in `fitness_stats`): from meal
times. A day's eating window runs from its first to its last meal, and `fasted_h` is the time from
the day before's last meal to its first. Only days with at least two meals with a time count, and
the fast also needs the day before to count; a meal logged for today without a time gets the time
it was logged, a past day's meal has one only when given. Today shows its first meal and fast as
soon as one is logged. With a `fasting` goal, `met` compares the fast with the target (16 h for
16:8), or the eating window (8 h at most) when the fast is not known. Stats average over the
counted days, computed from each day's first and last meal time in SQL (the same query as the
daily totals), and say how many days with meals had too few times (`days_without_times`; today
only once it is over). With no counted day: `{ days: 0, note }`.

```jsonc
// fitness_day_summary
"fasting": { "first_meal": "12:00", "last_meal": "19:30", "eating_window_h": 7.5, "fasted_h": 16, "target": "16:8", "met": true }
// fitness_stats
"fasting": { "days": 28, "avg_first_meal": "08:59", "avg_last_meal": "19:04", "avg_eating_window_h": 10.1, "avg_fasted_h": 13.8,
             "target": "16:8", "days_met": 3, "days_without_times": 1 }
```

Every logging tool also returns a one-line `message` (for example
`"Logged breakfast: 2 eggs, 1 slice toast (220 kcal, estimated). Today: 220 kcal of 2200 (1980 left), 15 g protein of 150."`),
which is handy for a Shortcut's **Show Notification** or **Speak Text**.

## Calling from an iPhone Shortcut

Every tool is a plain HTTPS call:

```
POST https://<worker>/api/tools/<tool_name>
Authorization: Bearer <HUB_API_KEY>
X-Hub-Device: iphone
Content-Type: application/json
{ ...arguments }
→ { "ok": true, "result": … }       (errors: { "ok": false, "error": "what to fix" }, HTTP 400)
```

In Shortcuts this is the **Get Contents of URL** action: set Method to POST, add the three headers,
and set Request Body to JSON (either build the fields in the action, or pass a Dictionary or JSON text
from an earlier step). Store the API key in the Shortcut (or a Text action at the top), never in a
shared Shortcut.

Example bodies:

```jsonc
// fitness_log_meal
{ "meal": "breakfast", "items": [ { "name": "eggs", "quantity": "2", "calories": 140, "protein_g": 12, "estimated": true },
                                  { "name": "toast", "quantity": "1 slice", "calories": 80, "estimated": true } ] }

// fitness_log_workout
{ "kind": "strength", "duration_min": 50, "exercises": [ "bench 3x8 at 185", { "name": "pull-ups", "sets": 3, "reps": 10 } ] }

// fitness_log_weight
{ "weight": 182.4, "unit": "lb" }

// fitness_day_summary
{}
```

### Recipe 1: speak a meal, let Claude structure it

The hub has no language model of its own, so something has to turn "two eggs and toast" into the
JSON above. Two ways:

**A. Just talk to Claude.** If the hub is connected to the Claude app as a custom connector, saying
"log 2 eggs and toast for breakfast" in the Claude app (typed or voice) is enough: Claude calls
`fitness_log_meal` itself. No Shortcut needed.

**B. A one-tap Shortcut** (works from the Action Button, Back Tap or Siri). Steps:

1. **Dictate Text** (stop listening: after pause).
2. The Claude app's Shortcuts action for sending a prompt to Claude (the name and options depend on
   the app version, e.g. something like "Ask Claude"; **verify** it exists in your Shortcuts action
   list under Claude, and whether it can return Claude's reply as output). Prompt:

   ```
   Convert this food log into JSON arguments for a calorie tracker. Reply with ONLY the JSON object,
   no code fences, no other text. Shape:
   {"meal": "breakfast|lunch|dinner|snack" (omit if not said),
    "items": [{"name": str, "quantity": str, "calories": int, "protein_g": num, "carbs_g": num,
               "fat_g": num, "estimated": true if you estimated the numbers}]}
   Estimate calories and macros from typical portions when not given.
   Food log: [Dictated Text]
   ```

3. **Get Dictionary from Input** on Claude's reply (turns the JSON text into a dictionary). If this
   fails, Claude probably added text around the JSON; tighten the prompt.
4. **Get Contents of URL**: POST `https://<worker>/api/tools/fitness_log_meal`, headers as above,
   Request Body: JSON, using the dictionary from step 3 as the body (**verify** how your iOS version
   lets you pass a whole dictionary as the JSON body; alternatively set the body fields `meal` and
   `items` from the dictionary's values).
5. **Get Dictionary Value** `result` from the response, then **Get Dictionary Value** `message`,
   then **Show Notification** (or **Speak Text**) with it.
6. Optional, Apple Health: **Get Dictionary Value** `result` → `entry` → `totals` → `calories`
   (one Get Dictionary Value per level), then **Log Health Sample** with type *Dietary Energy*,
   value = that number, unit kcal. Repeat for *Protein* (`protein_g`), *Carbohydrates* (`carbs_g`)
   and *Total Fat* (`fat_g`) if you want macros in Health. (**Verify** the exact sample type names
   in the Log Health Sample picker; Health will ask for write permission the first time.)

If Claude's reply is not valid JSON, or the hub rejects it, the response has `"ok": false` and an
`error` saying what to fix. Add an **If** on `ok` to show `error` instead.

**C. No-AI fallback.** **Ask for Input** (food name), **Ask for Input** (calories, Number), build a
**Dictionary** `{"items": [{"name": …, "calories": …}]}` (or use a Text action with the JSON and
the two variables inserted), then the same Get Contents of URL step. The meal is inferred from the
time of day.

### Recipe 2: speak a workout

Same shape as recipe 1, with this prompt and tool:

```
Convert this workout log into JSON arguments. Reply with ONLY the JSON object, no code fences.
Shape: {"kind": "strength|run|walk|hike|cycle|swim|row|hiit|yoga|sport|other",
        "duration_min": num (omit if not said), "distance": num, "distance_unit": "mi|km",
        "effort": 1-10 (omit if not said), "calories_burned": int (omit if not said),
        "exercises": [{"name": str, "sets": int, "reps": int or [int per set],
                       "weight": num, "unit": "lb|kg"}]}
Omit fields that were not said. Workout log: [Dictated Text]
```

POST it to `/api/tools/fitness_log_workout`. The response's `result.message` mentions any new PRs
(`result.new_prs` has the details). Optional Apple Health: Shortcuts' Health actions for workouts
vary by iOS version (**verify** whether your version offers a workout-logging action); if
`calories_burned` was given you can at least **Log Health Sample** of type *Active Energy* with it.

### Recipe 3: weigh-in and daily check

- Weight: **Ask for Input** (Number, "Weight?") → **Get Contents of URL** POST
  `/api/tools/fitness_log_weight` with body `{"weight": <input>}` (unit defaults to your
  `weight_unit` goal, lb if unset) → show `result.message`. Optionally **Log Health Sample**
  *Weight* (**verify** the type name; it may be listed as Body Mass).
- Calories left: POST `/api/tools/fitness_day_summary` with an empty body `{}` → **Speak Text**
  `result.message`.

## Notes

- Food memory: every food you log is remembered (a `food` record in the food domain, plus stats
  rebuilt from your meals: your usual portion, range, and nutrition per unit). Next time, leave the
  numbers out: they are scaled from your own history to the amount you say ("2 cups", "a double",
  "half"), or to your usual portion when you say none (the message says so). Numbers you give are
  always what gets logged, even rough ones ("about 170"), and the message says when memory had
  different ones; exact ones ("the label says 210") are kept as facts for that food. A food saved
  with calories but no protein, carbs or fat is flagged each time until you give them. Common foods you have never logged use
  USDA values (414 foods, FoodData Central SR Legacy, public domain); for anything else Claude
  estimates. A dish at a restaurant is its own food, separate from the same name at home. A portion
  far outside your usual range is flagged, and an amount the hub can't convert ("1 jar" of
  something it knows in cups) is asked about rather than guessed. Older meals are added to memory
  by the `fitness-food-memory` backfill.

- Estimates: when Claude estimates nutrition it sets `estimated: true` per item; summaries report
  `includes_estimates` so numbers can be read with appropriate care.
- Units: lifts and body weight accept lb or kg per entry; comparisons (PRs, trends) convert, and
  totals are reported in `weight_unit` from goals (lb by default; distances in mi for lb users, km for
  kg users).
- PRs compare against every earlier logged workout for the same exercise. The hub keeps one `pr` record per exercise and measure (best value, date, workout, and the best it beat), updated when a workout is logged, corrected or deleted; on an existing hub a background backfill builds them from past workouts once. Exercise names are
  matched loosely ("bench" = "Bench Press", "pullups" = "Pull-ups", "squats" = "back squat"), but
  distinct lifts like "front squat" stay separate. Estimated 1RM PRs on an existing hub are built
  from past workouts by the `fitness-prs-e1rm` backfill, and sets per muscle group by
  `fitness-workout-sets`.
- On `hub_timeline`, weigh-ins and body measurements are lines on their day ("Measured waist
  34.5 in, hips 40 in"), and meals one line a day.
- Routines are `routine` records (id `rt_<name>`): a name, a kind and its exercises. Saving
  one with the same name replaces it. Logging one reads the newest 30 workouts that have its lifts.
- Corrections keep the entry's id. Use `id: "last"` right after logging, or get ids from
  `fitness_day_summary` / `fitness_search`.
