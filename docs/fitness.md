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

## Tools

| Tool | What it does |
|---|---|
| `fitness_log_meal` | Log foods (`items: [{name, quantity?, calories?, protein_g?, carbs_g?, fat_g?, fiber_g?, sugar_g?, sat_fat_g?, sodium_mg?, grams?, estimated?}]`), `meal` (breakfast/lunch/dinner/snack; inferred from local time if omitted), `date`, `time`, `notes`. Nutrition left out comes from food memory (see below). `place` (`new_place`, `rating`, item `rating`, `with`, `trip`) also logs the restaurant visit in food; `recipe` (`new_recipe`, `rating`, `with`, `trip`) the cook. `trip` puts that visit or cook on a trip or occasion (see `hub_lists`). `repeat` logs an earlier meal again: `"usual"`, `"last"`, a day like `"yesterday"` (with `meal`), or a meal id; `items` adds to it. Returns the entry plus the day's totals and remaining vs goals, and a message saying what came from memory. |
| `fitness_log_workout` | Log a workout: `kind` (strength, run, walk, hike, cycle, swim, row, hiit, yoga, pilates, mobility, sport, other; synonyms mapped, new kinds kept), `duration_min`, `exercises: [{name, sets?, reps? (number or per-set list), weight?, unit lb/kg, distance?, distance_unit?, duration_min?}]` (strings like `"bench 3x8 at 185"` also work), `distance`, `distance_unit`, `calories_burned`, `effort` 1-10, `muscle_groups`, `date`, `time`, `notes`, `with` (who trained with you, by name: linked to people in the hub, see `hub_people`), `trip` (a trip or occasion it was part of, by name; see `hub_lists`). Returns new PRs (heaviest weight, most bodyweight reps, longest distance), first-time exercises, and 7-day count vs goal. |
| `fitness_log_weight` | Log a weigh-in: `weight` (number or `"82.5 kg"`), `unit` (lb/lbs/pounds/kg/kilos), `body_fat_pct`, `date`, `time`. Returns change since the previous weigh-in and distance to target. |
| `fitness_set_goals` | Set daily `calories`, `protein_g`, `carbs_g`, `fat_g`, `fiber_g`, limits on `sugar_g`, `sat_fat_g`, `sodium_mg`, `workouts_per_week`, `target_weight`, `weight_unit` (lb/kg). Only given fields change; `null` clears one. `workouts_per_week` and `target_weight` are also the workout and weight goals of `hub_goals`, which reports their pace next to the others and adds weight milestones; other workout goals there count one kind ("run twice a week") or minutes. |
| `fitness_get_goals` | Current goals plus the latest weigh-in. |
| `fitness_day_summary` | One day (default today): per-meal calories/macros with entry ids, totals vs goals, remaining, workouts, calories burned, net, weigh-in. Sugar, saturated fat and sodium appear when they have a goal, or with `micros: true`. |
| `fitness_stats` | `period` week (7 days) / month (30) / year (365), or `since`/`until` (at most 366 days per call): average daily intake on logged days vs goals, days logged, logging streak, `by_day` (periods up to 31 days, for charts: `[calories, protein_g, carbs_g, fat_g]` per day; days with nothing logged are absent), workouts by kind, minutes, lifting volume, distance, weekly-goal streak, weight trend, PRs set in the period (newest 10; `prs_total` when there are more). `top_foods: true` adds the 8 foods that gave the most calories and the most protein (`{food, calories or protein_g, pct, times}`); `micros: true` averages sugar, saturated fat and sodium. |
| `fitness_search` | `query`, `type` (meal/workout/weight), `since`, `until`, `meal`, `kind`, `sort`, `limit` (default 20, at most 100). Ignores case, accents and plurals ("squats" finds "back squat", "pho" finds "phở"). Without `since`/`until` it searches the last year, then all history if nothing matched. Answers `total` matches and the first `limit` results, each with `id` and `days_ago`; a meal's `items` are one line ("2 slices pizza, 1 apple") with its `totals` (calories, protein, carbs, fat). |
| `fitness_suggest_workout` | Read-only data for a recommendation: days since each muscle group and activity, weekly goal progress, consecutive training days, recent workouts, recent working sets per exercise with best weights, PRs from the last 30 days, plus a `guidance` string. Days since each muscle group and activity cover all history. Optional `focus` ("legs", "upper body", "push", "squat") and `lookback_days`. Claude picks the workout. |
| `fitness_update_entry` | Correct a meal, workout or weigh-in by `id` (or `id: "last"` with optional `type`). Only the given fields change. For one meal item pass `item: {name or index, quantity?, calories?, ...}` (numbers you give are remembered for that food; a new quantity alone rescales); to change several, the full corrected `items` list. |
| `fitness_delete_entry` | Delete a meal, workout or weigh-in by `id` (or `"last"`). A visit or cook logged with a meal stays in food. |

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
  "half"), or to your usual portion when you say none (the message says so). Numbers you give
  ("the label says 210") are kept as facts for that food. Common foods you have never logged use
  USDA values (391 foods, FoodData Central SR Legacy, public domain); for anything else Claude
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
  distinct lifts like "front squat" stay separate.
- Corrections keep the entry's id. Use `id: "last"` right after logging, or get ids from
  `fitness_day_summary` / `fitness_search`.
