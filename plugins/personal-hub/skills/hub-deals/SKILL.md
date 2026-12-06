---
name: hub-deals
description: Reads grocery stores' weekly ads in a browser, saves the deals to the user's Claude Hub and suggests meals around them. Use for "check this week's deals" or "what's on sale?"
---

# Store deals into the hub

The hub matches saved deals to the user's recipes, grocery list and cooking suggestions. It
can't fetch ads itself: most weekly ads are interactive flyers that only load in a browser. So
this needs a browser tool (the built-in browser in the Claude desktop app, or Claude in
Chrome). Don't guess prices.

**No browser (the Claude app on a phone, or on the web):** ask in one line for a screenshot or
photo of the ad, or of the paper flyer. Read the items and prices from the image, then
continue from step 4 below. Leave out anything you can't read clearly. If they have no image,
work from the deals already saved (`kitchen_deals`).

## Steps

1. **Ask which stores only if you don't know.** The user's usual stores and ZIP may already be
   in the conversation. Use their ZIP only on the store's own site, never in a web search.
2. **Open the store's weekly ad page and choose their store.** The ad is for one store at a
   time. Look for "Change store", "Store Location" or a ZIP box. If a store picker needs a wide
   window, resize the browser to about 1280x800.
3. **Read the items with the page's script tool, not screenshots.** Many chains (Albertsons,
   Safeway, Vons, Superior Grocers and others) use Flipp flyers: the items sit in a same-origin
   iframe, each with an `aria-label` like `Chicken Thighs, , $1.99 LB . Select for details.`.
   This returns `Item | deal` lines:

   ```js
   const docs = [document, ...[...document.querySelectorAll('iframe')].map((f) => { try { return f.contentDocument; } catch { return null; } })].filter(Boolean);
   const labels = docs.flatMap((d) => [...d.querySelectorAll('[aria-label*="Select for details"]')].map((e) => e.getAttribute('aria-label')));
   [...new Set(labels)].map((l) => {
     const s = l.replace(/\s*\.?\s*Select for details\.?\s*$/i, '');
     const i = s.indexOf(',');
     return i < 0 ? s : `${s.slice(0, i).trim()} | ${s.slice(i + 1).replace(/^[\s,]+/, '').trim()}`;
   });
   ```

   If it returns few items, scroll the flyer and run it again. If the page isn't a Flipp flyer,
   read the page text and build the same `Item | deal` lines.
4. **Keep food and kitchen staples.** Drop household goods, alcohol and anything without a
   price. Note the ad's dates if the page shows them.
5. **Save each store:** `kitchen_save_deals` with `store`, `deals`, and `valid_from` /
   `valid_until` when known. It replaces that store's earlier deals.
6. **Look at the deals on their own merit:** `kitchen_deals` lists `potential_deals`, the
   cheapest meat and seafood per lb across stores. Meat is usually the dearest part of a meal,
   so a cheap cut can be worth changing a meal for. Skip ones that aren't really a deal.
   `meat_priced_each` has no weight, so it can't be compared per lb: say so instead of guessing.
7. **Leave swap ideas, don't change the plan.** Read `kitchen_meal_plan`. Where a sale cut makes
   a planned meal cheaper, or an open day could use a standout deal (a saved recipe or a simple
   well-known dish), save the ideas with `kitchen_suggest_swaps`: `{ day, meal, text, deal }`,
   e.g. `{ day: "thursday", meal: "dinner", text: "Chicken pozole rojo", deal: "Superior: thighs
   $2.99 lb, until 12-08" }`. They show on the plan for the user to take or dismiss. Change the
   plan itself (`kitchen_plan_meals`) only when the user asks.
8. **Report briefly:** deals per store and the ad dates, the best meat deals, the swap ideas
   you left, and the best matches to their own recipes, naming the store and price for each.
   Suggest meals that **share ingredients** (one pack of chicken thighs for two dinners).

## Be careful

- Matches are by what each item is ("beef" finds Beef Chuck Roast, not Beef Tripe), but it is
  still word-based: check the item text before calling something a deal for a recipe.
- Member prices often need the store's free card. Say "member price" when the ad does.
- Don't sign in, clip coupons or add anything to a cart on the store's site.
