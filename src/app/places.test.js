// The /places page and the quick-add pages /places/intake and /food/intake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1, FREE_QUERY_LIMIT } from '../testing/sqlite-d1.js';
import { handleSetup } from '../setup.js';
import { handleApp } from './index.js';
import { fieldKey } from './intake.js';
import { POPULAR_PLACES } from '../domains/places/popular.js';
import { POPULAR_RESTAURANTS } from '../domains/food/popular.js';
import { CATEGORIES, categoryOf } from '../domains/places/index.js';

const ORIGIN = 'https://hub.example.workers.dev';
const PASS = 'a long enough passphrase';
const env = () => ({ DB: new SqliteD1(), OWNER_PASSPHRASE: PASS, TIMEZONE: 'America/Los_Angeles' });

async function signIn(e) {
  const res = await handleSetup(new Request(`${ORIGIN}/setup`, {
    method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ action: 'login', passphrase: PASS, next: '/places/intake' }),
  }), e, { wrongPassDelayMs: 0 });
  assert.equal(res.headers.get('Location'), '/places/intake', 'signing in returns to the quick-add page');
  return res.headers.get('Set-Cookie').split(';')[0];
}
const get = (e, path, cookie) => handleApp(new Request(ORIGIN + path, { headers: cookie ? { Cookie: cookie } : {} }), e);
function post(e, path, fields, cookie, origin = ORIGIN) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie };
  if (origin) headers.Origin = origin;
  return handleApp(new Request(ORIGIN + path, { method: 'POST', headers, body: new URLSearchParams(fields) }), e);
}
const rows = async (e, domain, type) => (await e.DB.prepare('SELECT id, data FROM records WHERE domain = ? AND type = ?').bind(domain, type).all()).results
  .map((r) => ({ id: r.id, ...JSON.parse(r.data) }));
const k = (name) => fieldKey(name);

test('popular lists: grouped, unique keys, public places only, categories the tools know', () => {
  const places = POPULAR_PLACES.flatMap((g) => g.places);
  assert.equal(POPULAR_PLACES.find((g) => g.id === 'national-parks').places.length, 63);
  assert.ok(places.length >= 150 && places.length <= 180);
  assert.equal(new Set(places.map((p) => k(p.name))).size, places.length);
  for (const p of places) {
    assert.ok(p.name && CATEGORIES.includes(p.category) && p.country, p.name);
    assert.equal(categoryOf(p.category).category, p.category);
  }
  const chains = POPULAR_RESTAURANTS.flatMap((g) => g.places);
  assert.ok(POPULAR_RESTAURANTS.length >= 8 && chains.length >= 75 && chains.length <= 90);
  assert.equal(new Set(chains.map((p) => k(p.name))).size, chains.length);
  for (const c of chains) {
    assert.ok(c.name && c.cuisine.length && c.price >= 1 && c.price <= 4, c.name);
    for (const x of c.cuisine) assert.equal(x, x.toLowerCase());
  }
});

test('/places: owner only, in the nav, add, log a visit, rate and remove through the places tools', async () => {
  const e = env();
  assert.match(await (await get(e, '/places')).text(), /Owner passphrase/);
  const cookie = await signIn(e);
  let html = await (await get(e, '/places', cookie)).text();
  assert.match(html, /<a href="\/places" aria-current="page">/);
  assert.match(html, /href="\/places\/intake"/);
  assert.match(html, /href="\/food\/intake"/);
  assert.match(html, /Your list is empty/);

  assert.equal((await post(e, '/places', { action: 'add', name: 'Zion National Park', category: 'national_park', region: 'Utah', status: 'want_to_go' }, cookie)).status, 303);
  await post(e, '/places', { action: 'add', name: 'Bayview Botanic Garden', category: 'park', city: 'Bayview', status: 'been', rating: '8' }, cookie);
  await post(e, '/places', { action: 'visit', place: 'Ridge Trail', category: 'trail', date: '2026-11-28', rating: '9', with: 'Sam' }, cookie);
  const zion = (await rows(e, 'places', 'place')).find((p) => p.name === 'Zion National Park');
  assert.equal(zion.status, 'want_to_go');
  await post(e, '/places', { action: 'visit', place: zion.id, rating: '10' }, cookie);
  html = await (await get(e, '/places', cookie)).text();
  assert.match(html, /3 been · 0 want to go/);
  assert.match(html, /Ridge Trail<\/b><div class="meta">trail · 1 visit · last Sat, Nov 28/);
  assert.match(html, /Zion National Park<\/b><div class="meta">national park · Utah · 1 visit/);
  const garden = (await rows(e, 'places', 'place')).find((p) => p.name === 'Bayview Botanic Garden');
  await post(e, '/places', { action: 'rate', id: garden.id, rating: '6' }, cookie);
  assert.equal((await rows(e, 'places', 'place')).find((p) => p.id === garden.id).rating, 6);
  await post(e, '/places', { action: 'remove', id: garden.id }, cookie);
  assert.equal((await rows(e, 'places', 'place')).length, 2);
  assert.equal((await rows(e, 'places', 'visit')).length, 2);

  // Restaurants are refused with the tool's message, on the page.
  const res = await post(e, '/places', { action: 'add', name: 'Taco Spot', category: 'restaurant' }, cookie);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /role="alert">Restaurants live in food/);
  assert.equal((await post(e, '/places', { action: 'add', name: 'X' }, cookie, 'https://evil.example')).status, 403);
});

test('/places/intake: grouped destinations, own rows, one save within the query limit', async () => {
  const e = env();
  const cookie = await signIn(e);
  await post(e, '/places', { action: 'add', name: 'Yosemite National Park', category: 'national_park', status: 'want_to_go' }, cookie);
  await post(e, '/places', { action: 'visit', place: 'Paris', category: 'city', date: '2025-05-01', rating: '9' }, cookie);
  let html = await (await get(e, '/places/intake', cookie)).text();
  assert.match(html, /<a href="\/places" aria-current="page">/);
  for (const g of POPULAR_PLACES) assert.ok(html.includes(`id="g-${g.id}"`), g.name);
  assert.equal((html.match(/<li class="pick">/g) || []).length, POPULAR_PLACES.flatMap((g) => g.places).length + 3);
  assert.ok(html.includes(`name="s.${k('Yosemite National Park')}" value="want" checked`));
  assert.ok(!html.includes(`name="s.${k('Paris')}"`), 'a place been to shows its rating, not the choices');
  assert.match(html, /In your library<\/span>Been 1 time, last/);
  assert.ok(html.includes('Disney&#39;s Hollywood Studios'), 'names are escaped');

  const fields = {
    action: 'save',
    'n.1': 'Driftwood Cove', 'c.1': 'beach', 'w.1': 'Bayview', 's.1': 'recent', 'r.1': '8',
    'n.2': 'Fern Canyon Loop', 'c.2': 'trail', 's.2': 'want',
    'n.3': '',
    [`s.${k('Yosemite National Park')}`]: 'recent', [`r.${k('Yosemite National Park')}`]: '10',
    [`s.${k('Zion National Park')}`]: 'earlier',
    [`s.${k('Magic Kingdom')}`]: 'want',
    [`r.${k('Golden Gate Bridge')}`]: '9',
    [`r.${k('Paris')}`]: '10',
    [`s.${k('Kyoto')}`]: '',
  };
  const before = e.DB.queries;
  const res = await post(e, '/places/intake', fields, cookie);
  const used = e.DB.queries - before;
  assert.equal(res.status, 200);
  assert.ok(used <= 6, `save + page used ${used} queries`);
  assert.ok(used < FREE_QUERY_LIMIT);
  html = await res.text();
  assert.match(html, /<div class="flash" role="status">Added 4 been, 2 to go\. Updated 1 rating\.<\/div>/);
  const places = await rows(e, 'places', 'place');
  const by = (n) => places.find((p) => p.name === n);
  assert.equal(places.length, 2 + 5);
  assert.equal(by('Driftwood Cove').category, 'beach');
  assert.equal(by('Driftwood Cove').city, 'Bayview');
  assert.equal(by('Fern Canyon Loop').status, 'want_to_go');
  assert.equal(by('Yosemite National Park').status, 'been');
  assert.equal(by('Yosemite National Park').date_estimated, true);
  assert.equal(by('Yosemite National Park').region, 'California', 'details filled in from the list');
  assert.ok(by('Zion National Park').tags.includes('been before hub'));
  assert.equal(by('Magic Kingdom').status, 'want_to_go');
  assert.equal(by('Golden Gate Bridge').status, 'been');
  assert.equal(by('Paris').rating, 10);
  assert.equal((await rows(e, 'places', 'visit')).length, 1, 'no visits invented');
});

test('/food/intake: chains and own spots saved as the food tools would, usual orders as dishes', async () => {
  const e = env();
  const cookie = await signIn(e);
  // Already there: Chipotle on the wishlist, Starbucks visited with a dish.
  const { runTool } = await import('../core/tools.js');
  const { TOOLS } = await import('../registry.js');
  const { toolContext } = await import('../core/context.js');
  const ctx = await toolContext(e, 'test');
  await runTool(TOOLS.get('food_add_place'), { name: 'Chipotle', status: 'want_to_try' }, ctx);
  await runTool(TOOLS.get('food_log_visit'), { place: 'Starbucks', area: 'downtown', dishes: [{ name: 'Cold Brew', rating: 7 }] }, ctx);

  let html = await (await get(e, '/food/intake', cookie)).text();
  assert.match(html, /<a href="\/places" aria-current="page">/);
  for (const g of POPULAR_RESTAURANTS) assert.ok(html.includes(`id="g-${g.id}"`), g.name);
  assert.equal((html.match(/<li class="pick">/g) || []).length, POPULAR_RESTAURANTS.flatMap((g) => g.places).length + 4);
  assert.ok(html.includes(`name="s.${k('Chipotle')}" value="want" checked`));
  assert.ok(!html.includes(`name="s.${k('Starbucks')}"`));
  assert.ok(html.includes(`name="d.${k('Starbucks')}"`), 'a visited place can still get its usual order');
  assert.ok(html.includes('McDonald&#39;s'));

  const fields = {
    action: 'save',
    'n.1': 'Corner Taqueria', 'a.1': 'Old Town', 'c.1': 'mexican, tacos', 's.1': 'recent', 'r.1': '9', 'd.1': 'al pastor tacos',
    'n.2': 'Lotus Noodle House', 's.2': 'want',
    [`s.${k('Chipotle')}`]: 'earlier', [`r.${k('Chipotle')}`]: '7', [`d.${k('Chipotle')}`]: 'burrito bowl',
    [`s.${k('In-N-Out Burger')}`]: 'recent', [`r.${k('In-N-Out Burger')}`]: '9', [`d.${k('In-N-Out Burger')}`]: 'Double-Double animal style',
    [`s.${k('Olive Garden')}`]: 'want',
    [`d.${k('Starbucks')}`]: 'cold brew', // the dish they already have: marked as their usual
    [`r.${k('Panda Express')}`]: '5', // a rating alone counts as been
  };
  const before = e.DB.queries;
  const res = await post(e, '/food/intake', fields, cookie);
  const used = e.DB.queries - before;
  assert.equal(res.status, 200);
  assert.ok(used <= 7, `save + page used ${used} queries`);
  html = await res.text();
  assert.match(html, /<div class="flash" role="status">Added 4 been, 2 to try, 4 usual orders\.<\/div>/);

  const places = await rows(e, 'food', 'place');
  const by = (n) => places.filter((p) => p.name === n);
  assert.equal(places.length, 2 + 5);
  assert.equal(by('Chipotle').length, 1, 'not duplicated');
  const chip = by('Chipotle')[0];
  assert.equal(chip.status, 'visited');
  assert.equal(chip.rating, 7);
  assert.equal(chip.wishlist_added, undefined);
  assert.ok(chip.tags.includes('been before hub'));
  assert.deepEqual(chip.cuisine, ['mexican']);
  const taq = by('Corner Taqueria')[0];
  assert.equal(taq.area, 'Old Town');
  assert.deepEqual(taq.cuisine, ['mexican', 'tacos']);
  assert.equal(taq.rating, 9);
  assert.equal(taq.price, undefined);
  assert.equal(by('In-N-Out Burger')[0].price, 1);
  assert.equal(by('Lotus Noodle House')[0].status, 'want_to_try');
  assert.equal(by('Olive Garden')[0].status, 'want_to_try');
  assert.equal(by('Panda Express')[0].status, 'visited');
  assert.equal(by('Panda Express')[0].visit_count, undefined, 'no visits invented');
  assert.equal((await rows(e, 'food', 'visit')).length, 1);

  const dishes = await rows(e, 'food', 'dish');
  const dish = (n) => dishes.filter((d) => d.name === n);
  assert.equal(dish('Cold Brew').length, 1, 'matched, not duplicated');
  assert.equal(dish('Cold Brew')[0].would_order_again, true);
  assert.equal(dish('Cold Brew')[0].times_had, 1, 'the usual order is not counted as another time had');
  assert.equal(dish('burrito bowl')[0].parent, chip.id);
  assert.equal(dish('al pastor tacos')[0].place_name, 'Corner Taqueria');
  assert.equal(dish('Double-Double animal style')[0].would_order_again, true);

  // Claude's tools see it: search and favorites.
  const fav = await runTool(TOOLS.get('food_favorites'), { place: 'Chipotle' }, ctx);
  assert.match(JSON.stringify(fav), /burrito bowl/);

  // Saving the same again changes nothing.
  const again = await (await post(e, '/food/intake', { ...fields, 'n.1': '', 'n.2': '', [`s.${k('Chipotle')}`]: '', [`s.${k('In-N-Out Burger')}`]: '', [`s.${k('Olive Garden')}`]: 'want' }, cookie)).text();
  assert.match(again, /Nothing new to save/);
  assert.equal((await rows(e, 'food', 'place')).length, 7);
});
