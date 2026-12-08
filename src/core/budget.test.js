// Every tool, run against three years of realistic history, must stay inside its budgets:
// - what Claude reads (tokens of the MCP result text), by kind of tool;
// - rows returned to the Worker (the stable stand-in for its 10 ms of CPU);
// - D1 queries (50 per request on the free plan).
// See docs/DATA-MODEL.md, section 3.
//
// BUDGET_TOOLS=fitness_,food_search   only run tools starting with these
// BUDGET_REPORT=1                     print every case, not just failures
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyContext } from '../testing/history.js';
import { FREE_QUERY_LIMIT } from '../testing/sqlite-d1.js';
import { runTool } from './tools.js';
import { TOOLS } from '../registry.js';
import { resultText, answerFor } from '../mcp.js';

export const TOKENS = { write: 300, read: 1500, big: 2500 };
export const MAX_ROWS = 500;
export const MAX_READ_QUERIES = 15;

// Reads that summarise or plan get the larger answer budget.
const BIG = /_recommend$|_stats$|^kitchen_meal_plan$|^kitchen_groceries$|^kitchen_deals$|^fitness_suggest_workout$/;
// Writes that report what they matched, so they answer like a read. hub_people, hub_lists,
// hub_goals and hub_changes list things and only write when asked to change one.
const REPORTING_WRITES = new Set(['kitchen_save_deals', 'kitchen_groceries', 'hub_people', 'hub_lists', 'hub_goals', 'hub_changes']);

function kindOf(tool, args = {}) {
  if (BIG.test(tool.name) || args.recap) return 'big'; // a recap is a summary, like *_stats
  if (tool.annotations.readOnlyHint || REPORTING_WRITES.has(tool.name)) return 'read';
  return 'write';
}

// What Claude reads: the answer as MCP sends it (answerFor leaves out what a message already says).
const tokens = (result, tool) => Math.ceil(resultText(answerFor(tool, result) ?? null).length / 4);

function cases(S) {
  const tvW = S.tvWatching;
  const dealLines = ['Fresh Lean Ground Beef | $3.99 lb', 'Boneless Skinless Chicken Thighs | $1.99 lb', 'Yellow Onions 3 lb bag | $2.49', 'Hass Avocados | 2 for $4', 'Large Eggs 18 ct | $4.99', 'Corn Tortillas 30 ct | $2.29', 'Baby Spinach 10 oz | $3.49', 'Atlantic Salmon Fillets | $8.99 lb', 'Crushed Tomatoes 28 oz | $1.49', 'Coconut Milk | 3 for $5', 'Limes | 5 for $2', 'Broccoli Crowns | $1.49 lb', 'Greek Yogurt 32 oz | $4.49', 'Spaghetti 16 oz | $1.25', 'Black Beans 15 oz | $0.99', 'Cilantro | 2 for $1', 'Fresh Mozzarella 8 oz | $3.99', 'Pork Shoulder Roast | $1.79 lb', 'Red Bell Peppers | $0.99 ea', 'Kimchi 16 oz | $5.99'];
  return [
    // fitness
    ['fitness_log_meal', { items: [{ name: 'turkey sandwich', quantity: '1', calories: 450, protein_g: 30, carbs_g: 42, fat_g: 16, estimated: true }], meal: 'lunch' }],
    ['fitness_log_meal', { items: [{ name: 'oatmeal', quantity: '1.5 cups' }, { name: 'banana' }, { name: 'coffee with milk' }], meal: 'breakfast' }, 'from memory'],
    ['fitness_log_meal', { items: [{ name: 'hard boiled eggs', quantity: '2' }, { name: 'string cheese', quantity: '4' }], meal: 'snack' }, 'USDA table, unusual portion'],
    ['fitness_log_meal', { place: S.place.name, with: 'Sam', rating: 8, meal: 'dinner', items: [{ name: S.placeDish.name, quantity: '1', calories: 700, estimated: true, rating: 9 }, { name: 'horchata', calories: 250, estimated: true }] }, 'at a place, with Sam'],
    ['fitness_log_meal', { recipe: S.recipe.name, rating: 8, meal: 'dinner', items: [{ name: S.recipe.name, quantity: '1 serving', calories: 620, estimated: true }, { name: 'white rice', quantity: '1 cup' }] }, 'cooked recipe'],
    ['fitness_log_meal', { repeat: 'yesterday', meal: 'dinner' }, 'repeat yesterday'],
    ['fitness_log_meal', { repeat: 'usual', meal: 'breakfast' }, 'repeat usual'],
    ['fitness_log_workout', { kind: 'strength', duration_min: 60, exercises: [{ name: 'bench press', sets: 3, reps: 8, weight: 185, unit: 'lb' }, { name: 'back squat', sets: 5, reps: 5, weight: 225, unit: 'lb' }] }],
    ['fitness_log_workout', { kind: 'run', distance: 3.1, duration_min: 28, with: 'Jordan' }, 'with a person'],
    ['fitness_log_workout', { kind: 'run', distance: 4, duration_min: 36, date: '2026-04-05', trip: 'Tokyo' }, 'on a trip'],
    ['fitness_log_weight', { weight: 181.4 }],
    ['fitness_set_goals', { calories: 2100 }],
    ['fitness_set_goals', { sodium_mg: 2300, sugar_g: 50 }, 'micros'],
    ['fitness_get_goals', {}],
    ['fitness_day_summary', {}],
    ['fitness_day_summary', { date: 'yesterday', micros: true }, 'yesterday, micros'],
    ['fitness_stats', {}, 'week'],
    ['fitness_stats', { period: 'month' }, 'month'],
    ['fitness_stats', { period: 'year' }, 'year'],
    ['fitness_stats', { period: 'month', top_foods: true, micros: true }, 'month, top foods, micros'],
    ['fitness_stats', { period: 'year', top_foods: true }, 'year, top foods'],
    ['fitness_search', { query: 'squat' }],
    ['fitness_search', { query: 'pizza', type: 'meal' }, 'pizza meals'],
    ['fitness_search', {}, 'no query'],
    ['fitness_suggest_workout', {}],
    ['fitness_update_entry', { id: 'last', type: 'meal', notes: 'at the office' }],
    ['fitness_update_entry', { id: 'last', type: 'meal', item: { index: 1, calories: 420, protein_g: 14 } }, 'one item, owner numbers'],
    ['fitness_update_entry', { id: 'last', type: 'meal', item: { index: 1, quantity: 'a double' } }, 'one item, new quantity'],
    ['fitness_update_entry', { id: 'last', type: 'meal', items: [{ name: 'oatmeal', quantity: '1 cup' }, { name: 'blueberries', quantity: '1 cup' }] }, 'all items'],
    ['fitness_delete_entry', { id: 'last', type: 'weight' }],
    ['fitness_delete_entry', { id: 'last', type: 'meal' }, 'meal'],
    // fitness, phase 7: trend, expenditure, weekday targets, set details, routines, lift progress, measurements
    ['fitness_log_workout', { kind: 'strength', exercises: [{ name: 'bench press', sets: ['135x5 warmup', '185x3 warmup', { reps: 5, weight: 225, rpe: 8 }, { reps: 5, weight: 225, rpe: 9 }, '185x8 drop'] }, { name: 'barbell row', sets: 3, reps: 8, weight: 155, superset: 'A' }, { name: 'face pulls', sets: 3, reps: 15, weight: 40, superset: 'A' }] }, 'set types, RPE, superset'],
    ['fitness_log_workout', { routine: 'push day' }, 'a routine, last weights'],
    ['fitness_log_workout', { kind: 'strength', duration_min: 50, exercises: ['bench 3x8 at 185', 'barbell row 3x8 at 155', 'overhead press 3x8 at 115', 'pull-ups 3x8'], save_routine: 'upper day' }, 'saved as a routine'],
    ['fitness_log_workout', { save_routine: 'arm day', save_only: true, exercises: ['curls 3x12 at 35', 'tricep pushdown 3x12 at 60'] }, 'a routine only'],
    ['fitness_log_weight', { weight: 181, measurements: { waist: 34.5, hips: 40 } }, 'with measurements'],
    ['fitness_log_weight', { measurements: { waist: '88 cm', arm: 15.3 }, body_fat_pct: 17.5 }, 'measurements only'],
    ['fitness_set_goals', { calories: 2600, days: 'weekends' }, 'weekend calories'],
    ['fitness_set_goals', { weekly_rate: 'lose 0.5 lb a week' }, 'weekly rate'],
    ['fitness_day_summary', { date: '2026-11-28' }, 'a Saturday, its own target'],
    ['fitness_stats', { exercise: 'bench' }, 'one lift, a year'],
    ['fitness_stats', { exercise: 'squat', period: 'month' }, 'one lift, a month'],
    ['fitness_stats', { exercise: 'pull-ups' }, 'a bodyweight lift'],
    ['fitness_stats', { since: '2026-06-01', until: '2026-06-30' }, 'a past month'],
    ['fitness_search', { type: 'measurement', since: '2023-12-01' }, 'measurements'],
    ['fitness_update_entry', { id: 'last', type: 'measurement', measurements: { waist: 34 } }, 'a measurement'],
    ['fitness_delete_entry', { id: 'leg day', type: 'routine' }, 'a routine'],
    // phase 7 leftovers: fasting window, owned media, measurements on the timeline, weight goal on the trend
    ['fitness_set_goals', { fasting: '16:8' }, 'fasting target'],
    ['fitness_day_summary', { date: '2026-11-25' }, 'a past day, fasting'],
    ['fitness_stats', { since: '2026-11-01', until: '2026-11-30' }, 'a month, fasting vs target'],
    ['media_add_title', { title: S.movieFinished.name, owned: ['Blu-ray', '4K UHD'] }, 'owned formats'],
    ['media_update_title', { title: S.movieFinished.name, owned: null }, 'not owned any more'],
    ['media_search', { owned: 'blu-ray' }, 'owned on blu-ray'],
    ['media_search', { owned: true, kind: 'movie', sort: 'name', limit: 50 }, 'every owned movie, 50'],
    ['hub_timeline', { domains: ['fitness'], days: 31, limit: 80 }, 'fitness, 31 days, measurements'],
    ['hub_goals', { metric: 'weight', milestones: [184, 180] }, 'weight on the trend'],
    // media
    ['media_add_title', { title: 'Andor', kind: 'tv', year: 2022, genres: ['sci-fi', 'drama'], platform: 'Disney+' }],
    ['media_add_title', { title: 'Glass Harbor', kind: 'movie', year: 2021, genres: ['drama'], creators: ['Ida Director'], tmdb_id: 990001, based_on: `${S.bookReading.title} by ${S.bookReading.author}`, series: 'Hollow Gate', series_position: 4 }, 'tmdb id, based_on, series'],
    ['media_add_title', { title: 'Some Other Name', kind: 'movie', tmdb_id: 100001, rating: 8.5 }, 'known tmdb id'],
    ['media_log_watch', { title: tvW.name, season: tvW.progress?.season || 1, episode: (tvW.progress?.episode || 0) + 1 }],
    ['media_log_watch', { title: S.movieFinished.name, with: ['sam', 'Zoe', 'Riley'] }, 'with people, one new'],
    ['media_log_watch', { title: S.movieFinished.name, trip: 'Ski weekend' }, 'a new trip'],
    ['media_add_title', { title: 'Paddington 2', kind: 'movie', year: 2017, genres: ['family', 'comedy'], list: 'comfort movies' }, 'on a list'],
    ['media_rate', { title: S.movieFinished.name, rating: 8 }],
    ['media_update_title', { title: S.tvFinished.name, platform: 'Netflix' }],
    ['media_update_title', { title: S.movieFinished.name, based_on: `${S.bookToRead.title} by ${S.bookToRead.author}`, creators: ['Ida Director'] }, 'based_on, creators'],
    ['media_remove', { title: S.tvFinished.name }, 'show with history'],
    ['media_search', { query: S.tvFinished.name.split(/[ :]/).filter((w) => w.length > 3)[0] }],
    ['media_search', { genre: 'sci-fi', min_rating: 8 }, 'genre filter'],
    ['media_watchlist', {}],
    ['media_history', {}],
    ['media_history', { since: '2025-12-01' }, '1 year'],
    ['media_history', { title: S.tvFinished.name }, 'one show'],
    ['media_history', { with_whom: 'Sam', since: '2025-12-01' }, 'with Sam, 1 year'],
    ['media_history', { genre: 'comedy', since: '2025-12-01' }, 'genre, 1 year'],
    ['media_history', { min_rating: 8, since: '2023-12-01' }, 'min_rating, all'],
    ['media_history', { with_whom: 'Sam', genre: 'drama', since: '2023-12-01' }, 'with Sam, genre, all'],
    ['media_stats', {}],
    ['media_stats', { year: 2026 }, 'this year'],
    ['media_stats', { since: '2026-11-01', until: '2026-11-30', kind: 'tv' }, 'a month of tv'],
    ['media_recommend', { mood: 'something funny' }],
    ['media_recommend', { with_whom: 'Alex' }, 'with Alex'],
    // books
    ['books_add', { title: 'Piranesi', author: 'Susanna Clarke', pages: 272, genres: ['fantasy'], recommended_by: 'Sam' }],
    ['books_add', { title: 'The Remains of the Day', author: 'Kazuo Ishiguro', pages: 258, list: ['books to gift', 'Lisbon trip'] }, 'on a list and a trip'],
    ['books_add', { title: 'Clockwork Tide', author: 'Ann Example', isbn: '9780000000019', series: 'Ember Cycle', series_position: 4, pages: 300, genres: ['fantasy'] }, 'isbn and series'],
    ['books_add', { title: 'A Different Title', isbn: S.isbn, status: 'finished', rating: 8.5 }, 'known isbn'],
    ['books_update', { book: S.bookReading.title, page: (S.bookReading.page || 50) + 20 }],
    ['books_update', { book: S.bookReading.title, status: 'dropped', page: 99 }, 'dropped at a page'],
    ['books_update', { book: S.bookReading.title, author: 'Ann Example', series: 'Starlight Saga', series_position: 4 }, 'author and series'],
    ['books_update', { book: S.bookReading.title, status: 'finished', rating: 9, moods: ['dark', 'tense', 'cozy'], pace: 'fast' }, 'finish, moods, pace'],
    ['books_update', { book: S.bookReading.title, page: (S.bookReading.page || 50) + 30, date: 'yesterday' }, 'page yesterday'],
    ['books_update', { book: S.bookReading.title, quote: { text: 'The house is valuable because it is the house; it needs nothing else to be valuable.', page: 61, note: 'the opening' } }, 'save a quote'],
    ['books_list', {}],
    ['books_list', { genre: 'fantasy' }, 'genre'],
    ['books_list', { author: 'Le Guin', status: 'all' }, 'author'],
    ['books_list', { min_rating: 8, sort: 'rating', status: 'finished', limit: 100 }, 'min_rating by rating, 100'],
    ['books_list', { query: 'glass' }, 'text query'],
    ['books_list', { status: 'finished', since: '2026-01-01', sort: 'pages' }, 'this year by pages'],
    ['books_list', { status: 'to_read', sort: 'title' }, 'to read by title'],
    ['books_remove', { book: S.bookToRead.title }],
    ['books_remove', { book: S.bookQuoted.title }, 'with its reading log and quotes'],
    ['books_remove', { quote_id: S.quote.id }, 'one quote'],
    ['books_list', { quotes: true }, 'quotes'],
    ['books_list', { quotes: true, query: 'lighthouses' }, 'quotes, search'],
    ['books_list', { book: S.bookQuoted.title, limit: 50 }, "one book's quotes"],
    ['books_stats', {}],
    ['books_stats', { year: 2025 }, 'a past year'],
    ['books_stats', { since: '2023-12-01' }, 'all time'],
    ['books_recommend', {}],
    ['books_recommend', { mood: 'something cozy', genre: 'fantasy', max_pages: 400 }, 'mood, genre, short'],
    ['books_recommend', { mood: 'dark and gripping', pace: 'fast' }, 'moods, pace'],
    // food
    ['food_log_visit', { place: S.place.name, dishes: [{ name: S.placeDish.name, rating: 9, would_order_again: true }], rating: 8 }],
    ['food_log_visit', { place: S.place.name, with: ['Sam', 'zoe', 'my mom'], rating: 7 }, 'with people'],
    ['food_log_visit', { place: S.place.name, dishes: [S.placeDish.name], date: '2026-04-06', trip: 'Tokyo trip' }, 'on a trip'],
    ['food_add_place', { name: 'Ramen Nagi', area: 'downtown', status: 'want_to_try', list: 'date night' }, 'on a list'],
    ['food_save_recipe', { name: S.recipe.name, list: 'holiday menu' }, 'on a new list'],
    ['food_log_cooked', { recipe: S.recipe.name, trip: "Mom's 60th" }, 'for an occasion'],
    ['food_add_place', { name: 'Ramen Nagi', area: 'downtown', cuisine: ['japanese', 'ramen'], status: 'want_to_try' }],
    ['food_rate_dish', { dish: S.placeDish.name, place: S.place.name, rating: 9 }],
    ['food_save_recipe', { name: 'Sheet Pan Gnocchi', cuisine: 'italian', ingredients: ['1 lb gnocchi', '1 pint cherry tomatoes', '1 red onion', '2 tbsp olive oil', '4 oz mozzarella'], steps: ['Heat oven to 425F', 'Toss everything on a sheet pan', 'Roast 25 minutes'], time_min: 35, servings: 4 }],
    ['food_log_cooked', { recipe: S.recipe.name, rating: 8 }],
    ['food_search', { query: 'tacos' }],
    ['food_search', { query: 'phở' }, 'accented query'],
    ['food_search', { query: 'banh mi', kind: 'dish' }, 'accent-free query'],
    ['food_search', { status: 'want_to_try', area: 'downtown' }, 'wishlist downtown'],
    ['food_favorites', { place: S.place.name }],
    ['food_favorites', {}, 'overall'],
    ['food_history', {}],
    ['food_history', { days: 365 }, '1 year'],
    ['food_get', { name: S.recipe.name, kind: 'recipe' }],
    ['food_get', { id: S.place.id }, 'place by id'],
    ['food_update', { id: S.place.id, add_tags: ['patio'] }],
    ['food_update', { id: S.visit.id, with: ['Jordan', 'Priya'] }, 'visit with people'],
    ['food_update', { id: S.place.id, new_name: `${S.place.name} II` }, 'rename busiest place'],
    ['food_remove', { id: S.visit.id }],
    ['food_remove', { id: S.place.id, cascade: true }, 'busiest place'],
    ['food_recommend', { mode: 'cook' }],
    ['food_recommend', { craving: 'noodles' }, 'craving'],
    ['food_recommend', { with_whom: 'Sam', mode: 'eat_out' }, 'with Sam'],
    ['food_add_place', { name: S.place.name, rank: 'liked' }, 'rank: first question'],
    ['food_add_place', { name: 'Kin Khao', area: 'Union Square', cuisine: 'thai', rank: 'liked' }, 'new place, rank'],
    ['food_add_place', { name: S.place.name, rank: 'none' }, 'rank none, not ranked'],
    ['food_add_place', { name: 'Kin Khao', city: 'San Francisco', address: '55 Cyril Magnin St', coords: '37.7853, -122.4087' }, 'address, coords'],
    ['food_update', { id: S.place.id, address: '123 Main St', coords: '45.52, -122.68' }, 'address, coords'],
    // places
    ['places_log_visit', { place: S.spot.name, rating: 9, with: ['Sam', 'Riley'] }],
    ['places_log_visit', { place: 'Mount Tamalpais', category: 'hike', city: 'Mill Valley', region: 'California', trip: 'Bay Area weekend' }, 'new place, new trip'],
    ['places_log_visit', { visit: 'last', rating: 7, with: 'Alex' }, 'fix the last visit'],
    ['places_log_visit', { visit: S.spotVisit.id, remove: true }, 'remove a visit'],
    ['places_add', { name: 'Great Sand Dunes National Park', category: 'national park', region: 'Colorado', country: 'USA', recommended_by: 'Sam', list: 'Colorado road trip' }],
    ['places_add', { name: S.spotWant.name, rating: 8 }, 'rate a want-to-go'],
    ['places_add', { name: S.spot.name, remove: true }, 'remove the busiest place'],
    ['places_add', { name: S.spot.name, rank: 'liked' }, 'rank: first question'],
    ['places_add', { name: 'Zion National Park', region: 'Utah', address: 'Springdale, UT 84767', coords: [37.2982, -113.0263] }, 'address, coords'],
    ['places_search', {}],
    ['places_search', { query: 'museum' }, 'text'],
    ['places_search', { area: 'Portland', status: 'been' }, 'been in Portland'],
    ['places_search', { category: 'national park' }, 'national parks'],
    ['places_search', { since: '2023-12-01' }, 'every visit'],
    ['places_search', { with: 'Sam', since: '2025-12-01' }, 'with Sam, 1 year'],
    // kitchen
    ['kitchen_plan_meals', { add: [{ date: 'friday', recipe: S.recipe.name }] }],
    ['kitchen_meal_plan', {}],
    ['kitchen_groceries', {}],
    ['kitchen_groceries', { from_plan: true }, 'from_plan'],
    // kitchen, phase 8: pantry amounts and use-by days, used up, stocking from the list, prices and a budget
    ['kitchen_groceries', { pantry_add: ['12 eggs', { name: 'whole milk', qty: 1, unit: 'gallon', expires: 'friday' }, { name: 'baby spinach', expires: 'in 5 days', opened: 'today' }, 'saffron'] }, 'pantry stock'],
    ['kitchen_groceries', { pantry_use: ['3 eggs', 'cilantro', '2 cups whole milk', 'paprika'] }, 'pantry used, some up'],
    ['kitchen_groceries', { check: ['oat milk', 'paper towels', 'parmesan'], stock: true }, 'check, into the pantry'],
    ['kitchen_groceries', { clear_checked: true, stock: true }, 'clear 40 into the pantry'],
    ['kitchen_groceries', { price: { 'paper towels': 11.49, 'dish soap': null, milk: '$3.49' }, budget: 160 }, 'prices and budget'],
    ['kitchen_save_deals', { store: 'Albertsons', deals: dealLines }],
    ['kitchen_deals', {}],
    ['kitchen_suggest_swaps', { suggest: [{ day: 'today', text: 'Chicken pozole rojo instead', deal: 'thighs $2.99 lb' }, { day: 'friday', meal: 'dinner', text: 'Pork carnitas', deal: 'picnic $2.99 lb' }] }],
    ['kitchen_requests', {}],
    // phase 8 planning: menus, scaling, nutrition per serving, preferences (the seed has a peanut allergy and a menu)
    ['kitchen_plan_meals', { add: [{ date: 'friday', recipe: S.recipe.name, servings: 8 }] }, 'scaled servings'],
    ['kitchen_plan_meals', { menu: { save: 'Busy week', since: 'today' } }, 'save a menu'],
    ['kitchen_plan_meals', { menu: { apply: 'our usual week', start: '2026-12-08' } }, 'apply a menu, free week'],
    ['kitchen_plan_meals', { menu: { apply: 'our usual week', start: '2026-12-02' } }, 'apply a menu, clashes'],
    ['kitchen_plan_meals', { menu: { delete: 'our usual week' } }, 'delete a menu'],
    ['kitchen_meal_plan', { menu: 'usual week' }, 'one menu'],
    ['kitchen_suggest_swaps', { suggest: [{ day: 'friday', text: 'Peanut noodles with the chicken thighs on sale' }] }, 'against preferences'],
    ['food_update', { preferences: { allergies: ['shellfish (Sam)'], dislikes: 'olives' } }, 'preferences'],
    ['food_update', { preferences: { diet: 'vegetarian' } }, 'a diet'],
    ['food_save_recipe', { name: 'Peanut Noodles', ingredients: ['8 oz rice noodles', '1/4 cup peanut butter', '2 tbsp soy sauce', '1 tbsp honey', '1 lime', '2 cups broccoli'], servings: 2 }, 'nutrition, against preferences'],
    ['food_update', { id: S.recipe.id, servings: 8 }, 'recipe servings, nutrition again'],
    ['food_recommend', { mode: 'cook', craving: 'thai' }, 'cook, preferences'],
    ['fitness_log_meal', { recipe: S.recipe.name, meal: 'dinner' }, 'cooked recipe, its nutrition'],
    // sessions
    ['sessions_record_event', { session_id: S.session.id, event: 'prompt', machine: 'laptop', cwd: S.session.cwd, prompt: 'keep going on the pathing fix' }],
    ['sessions_find', { query: 'pathing bug' }],
    ['sessions_find', {}, 'no query'],
    ['sessions_projects', {}],
    ['sessions_update', { id: S.session.id, tags: ['follow-up'] }],
    ['sessions_remove', { id: S.session.id }],
    // hub
    ['hub_timeline', {}],
    ['hub_timeline', { since: '2026-01-01', until: '2026-12-31' }, 'a year'],
    ['hub_timeline', { with: 'Sam', days: 90 }, 'with Sam, 90 days'],
    ['hub_timeline', { domains: ['food', 'media'], days: 30, limit: 80 }, 'food and media, 30 days, limit 80'],
    ['hub_timeline', { trip: 'Tokyo' }, 'a trip'],
    ['hub_timeline', { recap: '2026' }, 'recap, a year'],
    ['hub_timeline', { recap: 'last month' }, 'recap, a month'],
    ['hub_timeline', { recap: 'range', since: '2025-12-02', until: '2026-12-01' }, 'recap, 365 days'],
    ['hub_lists', {}],
    ['hub_lists', { name: 'Tokyo trip' }, 'a trip'],
    ['hub_lists', { name: 'comfort movies' }, 'a list'],
    ['hub_lists', { name: 'comfort movies', limit: 500 }, 'a list, all'],
    ['hub_lists', { name: 'Japan', add_suggested: true }, 'add suggested'],
    ['hub_lists', { name: 'Movie night', add: [S.movieFinished.name, { item: S.tvFinished.name, note: 'season 1 only' }, `book: ${S.bookReading.title}`, S.place.name] }, 'new list, 4 items'],
    ['hub_lists', { name: 'comfort movies', move: { item: S.listMovie, to: 1 } }, 'reorder'],
    ['hub_lists', { name: 'date night', remove: [S.listPlace], add: [{ item: S.recipe.name, note: 'make it together' }] }, 'remove and add'],
    ['hub_lists', { name: 'Tokyo trip', date: '2026-04-01', place: 'Tokyo and Kyoto' }, 'edit dates'],
    ['hub_lists', { name: 'Portland weekend', delete: true }, 'delete'],
    ['hub_lists', { name: 'comfort movies', share: { with: 'Mom', edit: true } }, 'share a list'],
    ['hub_lists', { name: 'watchlist', share: { with: 'Jordan' } }, 'share the watchlist'],
    ['hub_lists', { name: 'comfort movies', unshare: 'Alex' }, 'unshare'],
    ['hub_lists', { name: 'kitchen', unshare: 'all' }, 'unshare all'],
    ['hub_changes', {}],
    ['hub_changes', { by: 'Alex', limit: 30 }, 'one person, 30'],
    ['hub_changes', { by: 'owner', limit: 30 }, 'the owner, 30'],
    ['hub_changes', { undo: 'last' }, `undo: ${S.changes.placeName} deleted with its visits`],
    ['hub_changes', { undo: S.changes.guest }, 'undo a change through a share link'],
    ['hub_goals', {}],
    ['hub_goals', { metric: 'cooking', target: 4, period: 'week' }, 'change'],
    ['hub_goals', { metric: 'workouts', target: 5 }, 'a fitness setting'],
    ['hub_goals', { metric: 'weight', target: 175, milestones: [182, 178] }, 'weight'],
    ['hub_goals', { metric: 'books', period: 'year', remove: true }, 'remove'],
    ['hub_people', {}],
    ['hub_people', { name: 'Sam' }, 'one person'],
    ['hub_people', { name: 'zoe', relation: 'friend', notes: 'vegetarian' }, 'edit'],
    ['hub_people', { name: 'the team', merge_into: 'Jordan' }, 'merge'],
  ];
}

test('every tool stays inside its budgets with three years of history', { timeout: 120_000 }, async () => {
  const { ctx, samples } = await historyContext();
  const only = process.env.BUDGET_TOOLS?.split(',').filter(Boolean);
  const all = cases(samples);

  const covered = new Set(all.map(([name]) => name));
  const missing = [...TOOLS.keys()].filter((n) => !covered.has(n));
  assert.deepEqual(missing, [], 'every tool needs a case here');

  const rows = [];
  for (const [name, args, variant = ''] of all) {
    if (only && !only.some((p) => name.startsWith(p))) continue;
    const tool = TOOLS.get(name);
    const kind = kindOf(tool, args);
    const q0 = ctx.queries();
    const r0 = ctx.rows();
    const t0 = performance.now();
    let result;
    let error;
    await ctx.undoing(async () => {
      try {
        result = await runTool(tool, structuredClone(args), ctx);
      } catch (err) {
        error = err.message;
      }
    });
    const row = {
      tool: variant ? `${name} (${variant})` : name,
      kind,
      queries: ctx.queries() - q0,
      rows: ctx.rows() - r0,
      tokens: tokens(result, tool),
      ms: Math.round(performance.now() - t0),
      problems: [],
    };
    if (error) row.problems.push(`error: ${error}`);
    if (row.tokens > TOKENS[kind]) row.problems.push(`answer ${row.tokens} tokens > ${TOKENS[kind]}`);
    if (row.rows > MAX_ROWS) row.problems.push(`${row.rows} rows > ${MAX_ROWS}`);
    const maxQ = kind === 'write' || !tool.annotations.readOnlyHint ? FREE_QUERY_LIMIT : MAX_READ_QUERIES;
    if (row.queries > maxQ) row.problems.push(`${row.queries} queries > ${maxQ}`);
    rows.push(row);
  }

  const failing = rows.filter((r) => r.problems.length);
  const show = process.env.BUDGET_REPORT ? rows : failing;
  if (show.length) {
    const pad = (s, n) => String(s).padEnd(n);
    console.log(`\n${pad('tool', 44)}${pad('kind', 6)}${pad('q', 4)}${pad('rows', 6)}${pad('tokens', 7)}${pad('ms', 5)}problems`);
    for (const r of show) console.log(`${pad(r.tool, 44)}${pad(r.kind, 6)}${pad(r.queries, 4)}${pad(r.rows, 6)}${pad(r.tokens, 7)}${pad(r.ms, 5)}${r.problems.join('; ')}`);
  }
  assert.equal(failing.length, 0, `${failing.length} of ${rows.length} cases over budget`);
});

// The import pages (src/app/imports.js) are not tools, but each request imports one piece of a
// file in the same Worker, so a piece has the same budgets as a write: rows and queries.
test('one piece of an import stays inside the budgets, half of it already in the library', { timeout: 60_000 }, async () => {
  const { importBooks } = await import('../domains/books/import.js');
  const { importTitles } = await import('../domains/media/import.js');
  const { ROWS_PER_REQUEST } = await import('../app/imports.js');
  const { ctx } = await historyContext();
  const books = await ctx.store.list('books', { type: 'book', all: true, fields: ['title', 'author'] });
  const titles = await ctx.store.list('media', { type: 'title', where: { kind: 'movie' }, all: true, fields: ['name', 'year'] });
  const half = ROWS_PER_REQUEST / 2;
  const bookRows = Array.from({ length: ROWS_PER_REQUEST }, (_, i) => {
    const known = books[i % books.length];
    return i < half
      ? { 'Book Id': String(5000 + i), Title: known.title, Author: known.author, 'My Rating': '4', 'Exclusive Shelf': 'read', Bookshelves: 'favourites', 'Date Read': '2024/05/01' }
      : { 'Book Id': String(5000 + i), Title: `Imported Book ${i} (Imported Series, #${i})`, Author: `Writer ${i % 30}`, ISBN13: '', 'My Rating': String(i % 6), 'Exclusive Shelf': i % 3 ? 'read' : 'to-read', Bookshelves: 'fantasy, owned', 'Number of Pages': '320' };
  });
  const diaryRows = Array.from({ length: ROWS_PER_REQUEST }, (_, i) => {
    const known = titles[i % titles.length];
    return i < half
      ? { Name: known.name, Year: String(known.year || ''), 'Letterboxd URI': `https://boxd.it/x${i}`, Rating: '4', Rewatch: 'Yes', Tags: 'cinema', 'Watched Date': '2025-03-01' }
      : { Name: `Imported Film ${i}`, Year: '2019', 'Letterboxd URI': `https://boxd.it/x${i}`, Rating: '3.5', Rewatch: '', Tags: 'sci-fi', 'Watched Date': '2025-03-02' };
  });
  for (const [what, run] of [['books (Goodreads)', () => importBooks(ctx, bookRows, 'goodreads')], ['films (Letterboxd diary)', () => importTitles(ctx, diaryRows, 'diary')]]) {
    for (const pass of ['first', 'again']) {
      const q0 = ctx.queries();
      const r0 = ctx.rows();
      const counts = await run();
      const queries = ctx.queries() - q0;
      const rows = ctx.rows() - r0;
      if (process.env.BUDGET_REPORT) console.log(`import ${what}, ${pass}: ${queries} queries, ${rows} rows`, JSON.stringify(counts));
      assert.ok(queries <= FREE_QUERY_LIMIT, `${what} ${pass}: ${queries} queries`);
      assert.ok(rows <= MAX_ROWS, `${what} ${pass}: ${rows} rows`);
      if (pass === 'again') assert.equal(counts.added + counts.updated, 0, `${what}: importing again changes nothing`);
    }
  }
});

// The reading and watching numbers books_stats and media_stats are built from, exported for a
// month or year recap: each stays a small part of one request's budget.
test('reading and watching stats for a recap stay small', { timeout: 60_000 }, async () => {
  const { readingStats, readingSummary } = await import('../domains/books/index.js');
  const { watchingStats, watchingSummary } = await import('../domains/media/index.js');
  const { ctx } = await historyContext();
  const year = { since: '2026-01-01', until: '2026-12-31' };
  const month = { since: '2026-11-01', until: '2026-11-30' };
  for (const [what, run, maxQ] of [
    ['readingStats, a year', () => readingStats(ctx, year), 4],
    ['readingSummary, a month', () => readingSummary(ctx, month), 2],
    ['watchingStats, a year', () => watchingStats(ctx, year), 7],
    ['watchingSummary, a month', () => watchingSummary(ctx, month), 2],
    ['watchingSummary, a year', () => watchingSummary(ctx, year), 2],
  ]) {
    const q0 = ctx.queries();
    const r0 = ctx.rows();
    const out = await run();
    const row = { queries: ctx.queries() - q0, rows: ctx.rows() - r0, tokens: tokens(out) };
    if (process.env.BUDGET_REPORT) console.log(what, JSON.stringify(row));
    assert.ok(row.queries <= maxQ, `${what}: ${row.queries} queries`);
    assert.ok(row.rows <= 300, `${what}: ${row.rows} rows`);
    assert.ok(row.tokens <= TOKENS.big, `${what}: ${row.tokens} tokens`);
  }
});

// Ranking by comparison (src/core/ranking.js): every step of a whole conversation, start to landing,
// is a small write, for the busiest restaurant and place of three years of history.
test('ranking a restaurant or a place: each step of the conversation stays small', { timeout: 60_000 }, async () => {
  const { ctx, samples: S } = await historyContext();
  for (const [tool, name, answer] of [['food_add_place', S.place.name, 'better'], ['food_add_place', S.place.name, 'worse'], ['places_add', S.spot.name, 'better'], ['food_add_place', 'Kin Khao', 'worse']]) {
    await ctx.undoing(async () => {
      let args = { name, rank: 'liked' };
      const steps = [];
      for (let i = 0; i < 12; i++) {
        const q0 = ctx.queries();
        const r0 = ctx.rows();
        const out = await runTool(TOOLS.get(tool), args, ctx);
        steps.push({ queries: ctx.queries() - q0, rows: ctx.rows() - r0, tokens: tokens(out) });
        if (!out.rank) break;
        args = { name: out.rank.id, rank_step: out.rank.step, answer };
      }
      if (process.env.BUDGET_REPORT) console.log(`rank ${name} (${tool}, always ${answer}): ${steps.length} calls`, JSON.stringify(steps));
      assert.ok(steps.length <= 9, `${name}: ${steps.length} calls`);
      for (const st of steps) {
        assert.ok(st.tokens <= TOKENS.write, `${name}: ${st.tokens} tokens`);
        assert.ok(st.rows <= MAX_ROWS, `${name}: ${st.rows} rows`);
        assert.ok(st.queries <= MAX_READ_QUERIES, `${name}: ${st.queries} queries`);
      }
    });
  }
});
