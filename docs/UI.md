# Page design notes

The owner's pages (Today at `/`, `/media`, `/books`, `/kitchen`, `/places`, the quick-add pages `/books/intake`,
`/media/intake`, `/places/intake` and `/food/intake`, `/food`, `/places/rank`, `/places/map`, and the import pages `/books/import` and `/media/import`) and the shared pages (`/s/<token>`) are
plain server-rendered HTML forms. They are used mostly on a phone, often one-handed in a store.

These notes list the patterns borrowed from well-regarded apps for the same jobs, and why. Only
patterns were taken: no names, artwork, colours or layouts were copied.

## Borrowed patterns

**Today** (`/`), as in the summary screens of health, reading and TV-tracking apps:
- Opens with the date and a greeting by the owner's clock, then one card per area, each linking to
  its page: calories against the goal as a ring (numbers in text beside it, so the ring is never
  the only cue), protein, meals and workouts; tonight's meal with how many groceries are left,
  pantry items to use soon and open requests; three shows in progress, each with one button for
  its next episode; three books in progress with progress bars; trips and occasions in the next
  60 days with their reminders (the card is left out when there are none).
- "New in your hub": the last three releases' changes for the owner, each with a phrase to say
  to Claude (`WHATS_NEW` in `src/app/home.js`; add a line with each release that adds something the
  owner would use). "What your hub can do": phrases by area and links to the pages for it. It is
  open on a hub with nothing going on yet, folded otherwise. Features are found here, so the
  server instructions (sent on every connection) don't have to list them.
- Signed out, `/` is still the plain "hub is running" page, which says nothing about the owner;
  its sign-in link comes back to Today.
- Reads stay small: 19 queries and about 320 rows on three years of history (a test checks it).
  Groceries are counted in SQL rather than loaded.

**Grocery list**, as in AnyList, Bring! and OurGroceries:
- Items are grouped by store section, in the order you walk a store: produce, bakery, meat and
  seafood, dairy and eggs, frozen, pantry, spices and sauces, snacks, drinks, household, other.
  You shop in one pass without scrolling back. The hub stores no category, so `src/app/aisles.js`
  guesses one from the item's name for display only.
- The whole row is the tap target, with a large box. Picked-up items move to a "Picked up"
  group, struck through, with one button to clear them. An accidental tap is easy to undo.
- Quantity sits next to the name in a lighter style. Which meal it is for and who added it sit
  underneath in small text, so the list scans by name.

- Each item shows its price next to the amount: the owner's ("$3.49") or the estimate from its
  deal ("about $4.99"). Above the list, one line gives the estimate and the weekly budget with
  what is left (or over) and a bar, and says how many items have no price yet, so a partial total
  never looks complete. Setting a price or the budget is folded away under "Prices and budget".
- "Picked up" has a second button, "Clear and add to the pantry", for stocking after a shop. It
  is opt-in; an item that was used up is restocked by ticking it off anyway.

**Pantry**, as in the "expiring soon" lists of food-inventory apps:
- "Use soon" comes first: items near or past their use-by day, each with what is left and the
  day in words ("use by Wed, Dec 2", "expired Mon, Nov 30"). The page's top line links to it
  ("2 to use soon").
- Stock with an amount or a day sits under "In stock", one row each with a large "Used up"
  button; "Change" folds away the amount left and the use-by day.
- "Used up" items are chips that say they are on the grocery list. Staples stay compact chips,
  with one "Ran out of something?" box under them instead of a button on every chip.
- One add box takes "salt, olive oil, 12 eggs" and an optional use-by date for all of them.

**Store deals**:
- The deal shows on the item it applies to, where the buying decision is made. The tag starts
  with the word "Sale" and shows the store and price, so it does not rely on colour.
- Each store shows how many deals it has and when the ad ends.
- "Potential deals" lists the cheapest meat and seafood per pound across stores, whether or
  not a recipe uses it, since meat is usually the dearest part of a meal. Meat priced per item
  is listed apart: it has no weight to compare.
- Swap ideas Claude leaves (`kitchen_suggest_swaps`) sit under the week as "You could swap",
  each with Done and Dismiss. They never change the plan.

**Meal plan**, as in Plan to Eat, Mealime and Paprika:
- One row per day, stacked vertically for phone scrolling: a date block on the left, that
  day's meals on the right. Today is labelled "Today", not just coloured.
- An empty day says "Nothing planned". The add form for each day is folded away behind
  "+ Add", so seven open forms no longer bury the plan.
- Non-recipe entries ("Leftovers", "Eating out") are allowed and look the same.
- A meal planned for more or fewer servings than its recipe says so ("8 servings · ×2 the
  recipe"); a recipe that goes against the household's allergies, diet or dislikes is flagged.
- One button turns the week into a grocery list.
- Menus, as in Plan to Eat: "Save this week as" names the week; each saved menu opens to its
  meals and a first day, and its button asks before adding anything. The answer is shown on
  the page: what was added, and what was skipped because something is already planned then.
  Menus, flags and nutrition stay off shared pages.

**Recipes**, as in Paprika and Plan to Eat:
- Cards answer "can I make this tonight?" at a glance: name, total time, rating, times cooked,
  cuisine. The card opens to show ingredients, steps, "Cooked it" and "Plan it".
- A recipe with no ingredients says so on the card, since it adds nothing to the grocery list.
- An open card shows calories and macros per serving, marked estimated, with the ingredients
  that were not counted; a card that clashes with the preferences says how ("Allergy: peanuts").

**Reading**, as in StoryGraph and Goodreads:
- "Reading" comes first. Each book shows a progress bar with "page X of Y (Z%)" in text, and
  the page update sits on the card.
- A small "this year" summary sits at the top. The add form is folded away, since updating
  progress is more frequent than adding books.

**Watching**, as in TV Time, Trakt and Letterboxd:
- Each show in progress shows "Next: S2E5" with one large button to mark it watched. Logging a
  different episode is one step further away.
- Recently watched reads like a diary: date first, then the title and the rating.

**Edit or delete** (recipes on `/kitchen`, books on `/books`, shows and movies on `/media`):
- Each item has an "Edit or delete" fold under it, closed by default, so fixing a detail never
  crowds the everyday buttons. The form starts with what is saved, and saving goes through the
  domain's own update tool (`food_update`, `books_update`, `media_update_title`), so every change
  is logged and can be undone. On `/books` and `/media` only the fields that changed are sent
  (`call(..., { keepEmpty: true })`), and an emptied field clears it. Books cannot change their
  dates or clear a page count here, and titles cannot clear a year: those tools have no way to.
- The page reads the fields its forms need for every item shown in one query, never one per item.
  A title shows its form once, on its Watching or Want to watch row, or else on its latest
  Recently watched row.
- Delete asks first and says what goes with it ("Delete Severance and its 12 watch logs?").
  Books and titles add that Claude can bring them back with "undo that" (`hub_changes`).

**Quick add** (`/books/intake`, `/media/intake`), as in the "rate books you've read" and "pick
titles you've seen" onboarding steps of StoryGraph, Goodreads, Letterboxd and TV Time:
- About 100 well-known titles (`src/domains/books/popular.js`, `src/domains/media/popular.js`),
  in genre sections that fold, so a phone shows a short list of genres first.
- Each title has one row of chips: Skip, "Read/Seen recently", "a while ago", "Want to read/watch"
  (shows also have "Watching"), plus an optional 0-10 rating. One tap per title; the chosen chip
  gets a tick as well as a colour.
- Titles already in the library say so ("In your library: On your reading list") and are
  updated, never added twice. Only something on the list can still be marked read or seen here.
- One save button that stays above the phone tab bar saves every section in one write; a line at
  the top says what was added.
- "Recently" sets the finish date to today with `date_estimated: true`. "A while ago" leaves the
  date empty (so it does not count toward this year) and tags it `read before hub` /
  `seen before hub`. A rating on its own counts as read or seen. No watch is logged for movies or
  shows: only real viewings go in the watch history.
- `/places/intake` (national parks, theme parks, landmarks, museums, cities) and `/food/intake`
  (about 80 restaurant chains by kind, each with a "usual order" box) work the same way, with a
  few free rows at the top for local places that can't be listed. Neither logs a visit.

**Import** (`/books/import`, `/media/import`), as in the import screens of StoryGraph and
Letterboxd:
- Says where to find the export in the other app, in its own menu words, then one file field.
- Progress in one line ("40% through the file. So far 200 books: 180 added, 20 updated.") and
  a summary at the end with a link back. The page carries on by itself; without JavaScript, a
  Continue button asks for the same file again. Retrying is always safe.

**Shared pages**, as in Bring! and OurGroceries share links:
- No account and no jargon. The kitchen's opens with tonight's meal, then the week, then the list
  grouped by section with large checkboxes, then a plain "Ask for a change" box.
- A watchlist, reading list, list or trip link shows just that, with one add box on an edit
  link (and "Watched it" on the watchlist), and a line saying what the link allows.
- Owner-only things (ratings, notes, people, pantry, prices, the estimate and budget, deals
  overview, sharing) are not shown. Sale tags on list items still are: they help whoever shops.
- The owner sees what was changed through each link, with an Undo button per change, under
  Sharing on the kitchen page and on the settings page.

**Ranking by comparison** (`/places/rank`), as in Beli:
- First "How was it?" with three buttons (liked it, fine, didn't like it, with their score ranges), then
  "Which was better?" with the two places as two large side-by-side buttons. The one being ranked
  is on the left with its area, and the other on the right with its score. Below them are "About the same", "Stop
  here and place it" and "Start over".
- The search position is in the address (`s`), so reloading or going back shows the same
  question and writes nothing. Only an answer writes, and only the last one lands the place.
- The result shows the place's score and rank in its tier with two neighbours above and below, and
  marks places rated by hand. `/food` lists restaurants by tier with a Rank button on each.

**Map** (`/places/map`):
- Places grouped by city (else area, state or country), largest groups first, the first three
  open, with Want to go / Been filters. Each row links "Open in Maps" (Apple) and "Google Maps".
- No drawn map: tiles and embeds would send the owner's places to a map service as the page
  opens. Links send nothing until tapped, and `rel="noreferrer"` keeps the hub's address out.

**General mobile**:
- On phones the page links sit in a bar at the bottom, within thumb reach, translucent over the
  page. On wide screens they sit at the top; between 720 and 900px they use the short labels so
  the bar stays on one line. Settings is a gear in the header, so the bar keeps five tabs.
- Like an app: the pages have a manifest and an icon (`/manifest.webmanifest`, `/icon.svg`,
  `/icon-180.png`, `/icon-512.png`, drawn in `src/app/icons.js` and served by the Worker without
  signing in, since they say nothing about the owner), so "Add to Home Screen" opens Today full
  screen. Pages slide into each other with CSS view transitions where the browser has them, and
  buttons and tabs press in when tapped; both are off with reduced motion.
- Tap targets are at least 44px. Fields use 16px text so phones do not zoom in.
- The long kitchen page has a sticky row of section links and consistent section headers
  with counts.
- Empty states say what goes there and the next step, such as a phrase to ask Claude.

## Constraints kept

- Every form works without JavaScript. The only script copies a share link.
- Light and dark mode both follow the system setting.
- No external fonts, images, CDNs or trackers. Icons are inline SVG; the app icon is served by the Worker.
- Every value is escaped with `esc()`. Tool calls and form action names did not change.
