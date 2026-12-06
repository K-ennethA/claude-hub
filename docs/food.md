# Food

A taste tracker and recommender: restaurants you've been to or want to try, the dishes you had there and how good they were, recipes you cook at home, and "where/what should we eat?" suggestions based on all of it.

Calories and macros are **not** tracked here; that's the fitness domain. To log both at once, `fitness_log_meal` takes `place` or `recipe`: it logs the visit or the cook here too, in the same call, and links the meal to it.

## Things you can say

Logging
- "The birria tacos at Tacos El Gordo were a 9, get them again."
- "Lunch at Phở Hòa downtown with Sam. Pho was a 7, spring rolls were bad, skip them."
- "We got delivery from Lotus Thai last night. Khao soi, 8."
- "I want to try that ramen place downtown. Sam recommended it."
- "Add Hodad's, it's an 8, good for a quick lunch."
- "Never going back to Bad Burger." (status `avoid`)
- "Thai Basil closed." (status `closed`)
- "Save this recipe" (pasted text or a URL Claude has read).
- "Made the chicken tikka tonight, an 8. Used less cream."

Asking
- "Where did I have good pho?" / "What was that Thai place I liked?"
- "What do I usually get at El Gordo?"
- "What are my favorite Mexican places?" / "My top recipes?"
- "What did I eat this week?" / "Where did we go out in October?"
- "How do I make my chili?"

Ranking (as in Beli)
- "Rank Kin Khao, I liked it." Claude asks "better or worse than Lotus Thai (8)?" a few times, then says where it landed: "8.5, #3 of 40 restaurants you liked".
- "Rank it again, it wasn't as good this time." / "Take Kin Khao out of the ranking."
- "Add the address of Kin Khao." (Claude fills the address or coordinates from what it knows.)

Sharing and undo
- "Share our Lisbon trip with Mom, she can suggest places." (`hub_lists` share: her page shows the trip and lets her add places, recommended by her)
- "Share the date night list with Sam." (view only unless you say she can add)
- "Oops, I deleted the wrong place, undo that." (`hub_changes` undo: the place comes back with its visits and dishes)

Recommendations
- "Where should we eat tonight?"
- "I'm craving noodles, something cheap near downtown."
- "Date night with Sam, somewhere we haven't been in a while."
- "Something I can cook in 30 minutes."

Preferences
- "We're vegetarian, and Sam is allergic to peanuts." / "Add sesame to our allergies." / "We don't like cilantro."
- "How many calories are in a serving of my chili?"

## How it works

- **Ratings are 0-10.** Claude converts other scales (4/5 stars = 8). `"8/10"` is accepted.
- **Rating aggregation.** Every place, dish and recipe keeps a history of occasions.
  - `rating` = the **latest** rating by date (kitchens and tastes change). A backdated visit doesn't override a newer one.
  - `avg_rating` = the mean of all ratings; `ratings_count` = how many.
  - Places: an overall rating you actually gave wins over one derived from dish ratings. A visit with only dish ratings counts as the average of those dishes.
  - `would_order_again` (dishes) and `would_make_again` (recipes) = the latest value you stated.
  - `food_update` with `rating` *corrects* the latest rating. Logging another visit or calling `food_rate_dish` adds a new one.
- **Name matching for voice.** Case, punctuation, accents and plurals are ignored ("Phở Hòa's" = "pho hoa", "birria taco" = "Birria Tacos"). Partial names work ("El Gordo" finds "Tacos El Gordo").
  - The same name in a different area is treated as a different branch.
  - If a name is ambiguous, or only a near-miss typo matches ("Sushi Ray" vs "Sushi Ran"), the tool returns an error listing the candidates with their ids. Claude asks you, then retries with the id (or `new_place: true`). Nothing is written when this happens.
- **Wishlist.** `food_add_place` without a rating adds a place as `want_to_try`. Your first logged visit flips it to `visited`.
- **How records link.** A visit and a restaurant dish point to their place (`parent`), a cook log to its recipe, so a place's or recipe's page reads only its own records. Home dishes have no place. Recipes keep their ingredient `keys` for matching deals. Hubs made before these fields fill them in by themselves after an update (backfills).
- **People.** `with` on `food_log_visit`, `food_log_cooked` and `food_update` (an edit replaces who was there), and `recommended_by` on `food_add_place`, take names. Each is matched to a person in the hub, ignoring case and accents ("zoe" = "Zoë", "my mom" = "Mom"), or added as a new one, and linked to the visit, cook or place; the answer lists `new_people`. Visits and cooks still store the names in `companions` (the older argument name still works). `food_recommend` with `with_whom` reads these links. Recommenders that are not people ("TikTok", "Eater list") are kept as text only. Older records are linked by the `food-visit-people`, `food-cook-people` and `food-place-people` backfills.
- **Trips, lists and goals.** `trip` on `food_log_visit` and `food_log_cooked` puts the meal on a trip or occasion by name ("dinner in Tokyo", "the cake for Mom's 60th"); a new name starts one. `list` on `food_add_place` and `food_save_recipe` puts the place or recipe on lists ("date night", "holiday menu"). The answer says what it was `added_to`. `hub_lists` shows and edits them. `food_history` reports cooking and eating-out goals (`hub_goals`, e.g. "cook 3 times a week") with their pace.
- **Food memory.** What you eat is also remembered for calories: `food` records (one per food; a restaurant dish gets its own), kept by `fitness_log_meal` (see docs/fitness.md). Dishes you keep eating at home without a saved recipe show up in `food_recommend` (cook) as `recipes.from_meals`, with an offer to save them.
- **Diet, allergies and dislikes.** One small record for the household, set with `food_update {preferences: {diet, allergies, dislikes, mode}}` (`mode` add, remove or replace; only the owner). Allergies and diets are matched by food group, not by letters: "peanuts" catches satay and peanut butter, "shellfish" catches shrimp, "dairy" skips coconut milk, "tree nuts" skips nutmeg. `food_recommend` leaves out recipes and loved dishes that hit an allergy or the diet (and says how many), and only leans away from dislikes; at restaurants Claude tells you to check allergens with the staff. Saving or opening a recipe, planning it, and swap ideas say when one clashes. The meal plan, deals and pages use the same record.
- **Nutrition per serving.** Saving a recipe, or changing its ingredients or servings, estimates calories and macros per serving from the ingredients (the food memory first, then the bundled USDA table); `food_get` shows it with the ingredients it could not count. It is always an estimate. `fitness_log_meal {recipe}` uses it when you have not logged that dish with your own numbers. Older recipes get it from the `food-recipe-nutrition` backfill.
- **Dates** default to today in your time zone (`TIMEZONE`). "today" and "yesterday" are accepted.
- **Quick add.** `/food/intake` lists about 80 US chains by kind plus rows for your own spots. Been (recently or a while ago, tagged `been before hub`), want to try, a rating and your usual order are saved as `food_add_place` and `food_rate_dish` would (the usual order is a dish with `would_order_again`), in one write. No visit is invented.
- **Ranking by comparison.** `food_add_place` with `rank` (liked, fine or disliked) asks "better or worse than X?" through `rank_step` and `answer` (better, worse, same, stop) about log2(n) times; each answer is one small call. The place lands in order within its tier (liked 7-10, fine 4-6.9, didn't like 0-3.9) and its `rank_score` becomes its rating, so `food_recommend` and `food_favorites` use it. Places rated by hand are anchors: they keep their rating, and a ranked place gets a score between the anchors around it. A rating given by hand later replaces the rank (`unranked`); a visit rated in another tier keeps it and says so (`rank_note`). `rank: "none"` takes a place out. The order is the "Restaurant ranking" list (`hub_lists`), and each landing is one change `hub_changes` can undo. Ranking is the owner's only: share links cannot rank.
- **Maps.** `address` and `coords` ("37.78, -122.41") on `food_add_place` and `food_update` (empty clears). `/food` and `/places/map` link each place to Apple Maps and Google Maps. Nothing is sent anywhere until you tap a link, and then only that place.
- **Pages.** `/food` lists your restaurants by tier with a Rank button each; `/places/rank` ranks one with two big "which was better?" buttons.
- **Not restaurants.** Parks, hikes, museums, venues and cities are in [places](places.md).

## Tools

| Tool | What it does |
|---|---|
| `food_log_visit` | Log a meal at a place (dine-in, takeout or delivery) with dishes, ratings and would-order-again. Creates or dedupes the place and its dishes, and updates the stats. |
| `food_add_place` | Add or update a place, including want-to-try wishlist entries, status, tags, price level, address, coordinates and who recommended it. With `rank`, ranks it by comparison: answers `{ rank: { id, place, tier, ask, step, questions_left } }` until it lands with `{ message, ranked: { id, score, tier, position, of }, rescored? }`. |
| `food_rate_dish` | Rate or re-rate one dish without logging a visit. Use place `"home"` for home food that isn't a saved recipe. |
| `food_save_recipe` | Save or update a recipe: ingredients, steps, time, servings, tags and source URL. Estimates nutrition per serving, and says if it clashes with the preferences. |
| `food_log_cooked` | Log cooking a recipe at home, with a rating and tweaks. Creates a minimal recipe if it's new. |
| `food_search` | Text plus filters (kind, cuisine, area, status, min_rating, would_order_again, tags, place) and a date range. Text ignores case and accents ("bun bo hue" finds "Bún Bò Huế", "phở" finds "Pho Tai"). |
| `food_favorites` | Your top places, dishes and recipes, optionally by cuisine or area. With `place`, it answers "what do I usually get there?" |
| `food_history` | Visits and home-cooked meals in a period: a summary first (counts, spend, top places and recipes), then the latest entries as short rows (`limit`, default 30, up to 500; `more` says how many were left out). Defaults to the last 30 days. |
| `food_get` | Full details of one record: a recipe's steps and last cooks, a place's dishes (top 30, with `dish_count`) and recent visits, a dish's last 10 ratings (with `history_count`). |
| `food_update` | Rename, or fix the area, address, coordinates, cuisine, price, tags, status, a rating, or a visit's date. A rename writes one record; visits and dishes show the new name from then on. With `preferences` alone, sets the household's diet, allergies and dislikes. |
| `food_remove` | Delete a record. A place with history, or a recipe with cook logs, needs `cascade: true`. |
| `food_recommend` | Gathers your taste profile, matching favorites with their go-to dishes ("Khao Soi 9"), your wishlist, recent meals (to avoid repeats) and matching recipes, with what is on sale and what shares ingredients with this week's plan, plus up to 3 dishes you often eat at home with no saved recipe (`from_meals`). Short lists (`limit`, default 5). Claude then makes 3 picks with reasons. |

`food_recommend` inputs: `craving`, `cuisine`, `area`, `price_max` (1-4 or `"$$"`), `mode` (`eat_out` / `cook` / `either`), `time_available_min`, `occasion`, `with_whom`, `avoid_recent_days` (default 7), `limit` (candidates per list, default 5).
- Hard filters: cuisine, area, price, cooking time.
- Soft boosts: craving, occasion, and with_whom (places you've been with that person).

## iPhone Shortcuts

Every tool is also an HTTP endpoint:

```
POST https://<worker>/api/tools/<tool_name>
Authorization: Bearer <HUB_API_KEY>
X-Hub-Device: iphone
Content-Type: application/json
{ ...arguments }
→ { "ok": true, "result": … }      (errors: { "ok": false, "error": "…" } with HTTP 400)
```

In Shortcuts this is the **Get Contents of URL** action:
- Method `POST`.
- Headers: `Authorization` = `Bearer <key>` and `X-Hub-Device` = `iphone`.
- Request Body `JSON`, with one field per argument. Use the Number type for ratings and prices, and Boolean for `would_order_again`.

Keep the API key in the Shortcut itself, or in a Text action at the top of the Shortcut. Don't share the Shortcut with the key inside it.

### "Where should we eat?"

1. **Choose from Menu** (or **Ask for Input**): "Craving?" Keep the answer in a variable `Craving` (it can be empty).
2. **Get Contents of URL**: `POST https://<worker>/api/tools/food_recommend` with a JSON body:
   - `craving`: `Craving`
   - `mode`: `eat_out`
   - optionally `area`, and `price_max` as a Number.
3. **Get Dictionary Value**: key `result` from the response. Optionally pass it through **Get Text from Input**.
4. Hand it to Claude. Use the Claude app's Shortcuts action (for example "Ask Claude"; **verify the action name and its parameters in your Shortcuts app**, since they depend on the Claude app version). Use a prompt like:
   > Here is my food history and what I'm in the mood for. Following the `guidance` field, pick 3 places for tonight with one-line reasons: `<result>`
5. **Show Result** or **Speak Text** with Claude's answer.

If the Claude app is connected to this hub as a connector, the simpler route is to just ask Claude "where should we eat?". It calls `food_recommend` itself. The Shortcut is useful as a one-tap home-screen button, or when you don't want to open a chat.

### Quick "rate what I'm eating" (no Claude involved)

1. **Ask for Input**: "Place?". **Ask for Input**: "Dish?". **Ask for Input** (Number): "Rating 0-10?".
2. **Get Contents of URL**: `POST /api/tools/food_log_visit` with this body:
   ```json
   { "place": "<Place>", "dishes": [{ "name": "<Dish>", "rating": <Rating> }] }
   ```
   Building a list of dictionaries in Shortcuts is fiddly. `"dishes": "<Dish>"` (plain text) also works, and you can rate it later. Alternatively, call `food_rate_dish` with `{ "dish": "<Dish>", "place": "<Place>", "rating": <Rating> }`.
3. If the response has `"ok": false`, show `error` with **Show Result**. That happens, for example, when the place name matched several places; the error lists them with ids.

### Wishlist from the share sheet

A Shortcut that accepts URLs or text from the share sheet (for example a restaurant link from Maps or Instagram) can call `food_add_place` with `{ "name": "<name>", "url": "<Shortcut Input>", "notes": "from share sheet" }`.
- Getting the place name out of a Maps link depends on the source. Asking for the name with **Ask for Input** is the reliable option; verify what your share source provides.
