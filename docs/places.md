# Places

Everywhere you go that isn't a restaurant: national and city parks, hikes, beaches, museums, zoos, theme parks, landmarks, concerts and games, cities, cafés and bars. A list of where you've been (with ratings and every visit) and where you want to go, searchable by kind, place, date and who you were with.

**Restaurants stay in food.** A meal out belongs with its dishes, cuisines and `food_recommend`, so the places tools refuse a restaurant and point Claude to `food_log_visit` or `food_add_place`, which it calls in the same turn. Coffee shops and bars are places unless you're logging what you ate there.

## Things you can say

Logging
- "We hiked the Ridge Trail today with Sam, a 9."
- "Went to the Getty yesterday. 8, the gardens were the best part."
- "Saw the Giants game at Oracle Park on the Bay Area trip."
- "I want to go to Zion someday. Alex recommended it."
- "Add Glacier National Park to my want-to-go list."
- "Put Point Reyes on my 'day trips' list."
- "Actually that hike was an 8" / "delete that last visit."

Ranking
- "Rank Yosemite, I loved it." Claude asks "better or worse than Zion (9)?" among your national parks only, then says where it landed.

Asking
- "Which national parks have I been to?" / "How many?"
- "Where do I want to go in Utah?"
- "What museums did I like?"
- "Where did we go with Sam this year?"
- "What did we do in Portland?" / "Where have I been since June?"

## How it works

- **Two record kinds.** A *place* is the catalog entry (name, kind, location, status, rating, running totals). A *visit* is one time you went: its date, rating, notes and who was there, pointing to its place (`parent`).
- **Running totals.** Every visit updates its place in the same write: `visit_count`, `first_visited`, `last_visited`, and `rating`, which follows your newest rated visit (you can still set the overall rating by hand with `places_add`). Fixing or deleting a visit recomputes them.
- **Status.** `want_to_go`, `been` or `avoid`. Adding a place without a rating puts it on the want-to-go list; your first visit (or a rating) flips it to been.
- **Kinds.** Claude can use the words you used: "state park", "hike", "aquarium", "ballpark", "concert hall", "brewery". They map to one of: national park, park, beach, trail, nature, museum, zoo, theme park, landmark, venue, café, bar, city, lodging, shop, other. A more specific word is kept as a tag ("waterfall", "national seashore"), so searches for it still work.
- **Name matching** is the same as food's: case, accents and "the" are ignored, partial names work ("Zion" finds "Zion National Park"), and a near-miss typo or an ambiguous name returns the candidates with their ids instead of guessing. Common words such as "park" or "museum" on their own don't count as a near miss.
- **People.** `with` on `places_log_visit` and `recommended_by` on `places_add` link people, as in the other domains. `hub_timeline` with a person and `hub_people` include these visits.
- **Trips and lists.** `trip` on `places_log_visit` puts the visit on a trip ("on the Tokyo trip"); `list` on `places_add` puts a place on a ranked list. `hub_lists` shows trips day by day (visits included, and suggests places visited during the trip's dates) and lists of places with their kind.
- **Ranking by comparison.** `places_add` with `rank` works as in [food](food.md): a few "better or worse than X?" answers (`rank_step`, `answer`) put a place in order among places of the same kind ("national parks you liked"), and its score becomes its `rating`. The rating from visits is kept as `hand_rating` and comes back if it is taken out (`rank: "none"`). A rating given with `places_add` replaces the rank; a rated visit doesn't, but says so when it is in another tier (`rank_note`). Each kind's order is a list ("National park ranking").
- **Maps.** `address` and `coords` ("37.30, -113.03" or [lat, lng]) on `places_add` and `places_log_visit` (a visit only fills blanks). `/places/map` groups everything, restaurants too, by city (else state or country), each with Apple Maps and Google Maps links. The links are built in the page, so nothing goes to a map service until you tap one.
- **Timeline and goals.** Visits appear in `hub_timeline` as "Went to X". `hub_goals` can track `places_visited` ("12 outings this year"); it counts visits, not distinct places.
- **Dates** default to today in your time zone.

## Tools

Three tools. Fixing and removing ride on the same tools as arguments (`visit`, `remove`, `rename`) instead of separate update and delete tools, which keeps the tool list and the server instructions short.

| Tool | What it does | Answer |
|---|---|---|
| `places_log_visit` | Log going somewhere: creates the place if it's new, updates its totals, links people and a trip. `visit: "last"` (or an id) edits a visit instead; add `remove: true` to delete it. | `{ message, visit, place, created?, status_change?, new_people?, added_to? }` |
| `places_add` | Add or update a place without a visit: want to go (default), been (with a rating), avoid; kind, location, tags, notes, url, `recommended_by`, `list`, `address`, `coords`. `rename` renames it; `remove: true` deletes it and its visits. `rank` ranks it by comparison (see above). | `{ place, created? \| updated?, status_change?, new_people?, added_to?, unranked? }`; ranking: `{ rank: { ask, step, ... } }`, then `{ message, ranked }` |
| `places_search` | Your places by text, kind, status, area and minimum rating, with counts by kind and status. With `since`, `until` or `with`, it lists visits instead (date, place, rating, who). | `{ count, by_category, by_status?, places }` or `{ count, places, by_category, visits, more? }` |

## Quick add pages

- **`/places`** (signed in with your passphrase): your want-to-go and been lists, a form to add a place or log a visit, and one-tap "Went today" and rating buttons.
- **`/places/rank`** ranks a place or restaurant by comparison: "how was it?", then two big "which was better?" buttons, then where it landed. **`/places/map`** lists every place and restaurant by city with map links.
- **`/places/intake`**: all 63 US national parks, major theme parks, US landmarks and museums, and about 45 US and world cities, plus rows for your own places. Tap where you've been (recently or a while ago) or want to go, rate it, and save once. "Recently" sets the last visit to about today (marked as an estimate); "a while ago" adds the tag `been before hub`. Neither invents a visit.
- **`/food/intake`**: the same for about 80 US restaurant chains, grouped by kind, with a rating and your usual order, plus rows for local spots. These are saved as food records, so `food_search`, `food_favorites` and `food_recommend` see them.

## Calling from an iPhone Shortcut

Same as every tool (see [fitness.md](fitness.md#calling-from-an-iphone-shortcut)):

```
POST https://<worker>/api/tools/places_log_visit
Authorization: Bearer <HUB_API_KEY>
X-Hub-Device: iphone
Content-Type: application/json
{ "place": "Ridge Trail", "category": "trail", "rating": 9 }
```

A "Log where I am" Shortcut: **Get Current Location**, then **Get Details of Locations** (Name and City), then **Ask for Input** (a number, the rating), then **Get Contents of URL** with the body above using those variables for `place`, `city` and `rating`, then **Show Notification** with the answer's `result.message` ("Logged Ridge Trail on 2026-12-05, rated 9: 3rd visit."). If the name could be a restaurant, the answer says to use food instead.

```jsonc
// places_add: want to go
{ "name": "Glacier National Park", "region": "Montana" }

// places_search: national parks I've been to
{ "category": "national park", "status": "been" }

// places_search: everywhere with Sam this year
{ "with": "Sam", "since": "2026-01-01" }
```
