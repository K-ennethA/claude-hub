import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from '../testing/sqlite-d1.js';
import { handleSetup } from '../setup.js';
import { handleApp } from './index.js';

const ORIGIN = 'https://hub.example.workers.dev';
const PASS = 'a long enough passphrase';

const env = () => ({ DB: new SqliteD1(), OWNER_PASSPHRASE: PASS, TIMEZONE: 'America/Los_Angeles' });

async function signIn(e, next) {
  const fields = { action: 'login', passphrase: PASS };
  if (next) fields.next = next;
  const res = await handleSetup(new Request(`${ORIGIN}/setup`, {
    method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields),
  }), e, { wrongPassDelayMs: 0 });
  assert.equal(res.status, 303);
  assert.match(res.headers.get('Set-Cookie'), /Path=\/;/, 'the session covers every page');
  return { cookie: res.headers.get('Set-Cookie').split(';')[0], location: res.headers.get('Location') };
}

const get = (e, path, cookie) => handleApp(new Request(ORIGIN + path, { headers: cookie ? { Cookie: cookie } : {} }), e);
function post(e, path, fields, cookie, origin = ORIGIN) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie };
  if (origin) headers.Origin = origin;
  return handleApp(new Request(ORIGIN + path, { method: 'POST', headers, body: new URLSearchParams(fields) }), e);
}

test('pages need the owner to sign in, and send them back afterwards', async () => {
  const e = env();
  for (const path of ['/media', '/books', '/kitchen']) {
    const res = await get(e, path);
    const html = await res.text();
    assert.match(html, /Owner passphrase/);
    assert.ok(html.includes(`name="next" value="${path}"`));
  }
  assert.equal((await signIn(e, '/kitchen')).location, '/kitchen');
  assert.equal((await signIn(e, 'https://evil.example')).location, '/setup', 'only the hub\'s own pages');
  assert.equal(await get(e, '/elsewhere'), null);
});

test('forms from other sites are refused', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  assert.equal((await post(e, '/books', { action: 'add', title: 'X' }, cookie, 'https://evil.example')).status, 403);
  assert.equal((await post(e, '/books', { action: 'add', title: 'X' }, cookie, '')).status, 403);
  assert.equal((await post(e, '/books', { action: 'nope' }, cookie)).status, 400);
});

test('shows and movies: add, watch, rate, and names are escaped', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  let res = await post(e, '/media', { action: 'add', title: 'Severance', kind: 'tv', status: 'watching', platform: 'Apple TV+' }, cookie);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), '/media#watching');
  await post(e, '/media', { action: 'add', title: '<script>alert(1)</script>', kind: 'movie', status: 'watchlist' }, cookie);
  await post(e, '/media', { action: 'add', title: 'Arrival', kind: 'movie', status: 'finished', rating: '9' }, cookie);

  let html = await (await get(e, '/media', cookie)).text();
  assert.ok(html.includes('Severance'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&#60;script&#62;'));
  assert.ok(html.includes('Arrival'));
  const id = /name="action" value="episode"><input type="hidden" name="id" value="([^"]+)"/.exec(html)[1];
  res = await post(e, '/media', { action: 'episode', id, season: '1', episode: '3' }, cookie);
  assert.equal(res.status, 303);
  html = await (await get(e, '/media', cookie)).text();
  assert.match(html, /at S1E3/);

  // A tool error is shown on the page instead of failing.
  res = await post(e, '/media', { action: 'add', title: 'Brand New Thing' }, cookie);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /role="alert"/);
});

test('books: add, track pages, finish with a rating', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  await post(e, '/books', { action: 'add', title: 'Dune', author: 'Frank Herbert', pages: '600', status: 'reading' }, cookie);
  let html = await (await get(e, '/books', cookie)).text();
  const id = /name="action" value="page"><input type="hidden" name="id" value="([^"]+)"/.exec(html)[1];
  await post(e, '/books', { action: 'page', id, page: '150' }, cookie);
  html = await (await get(e, '/books', cookie)).text();
  assert.match(html, /page 150 of 600 \(25%\)/);
  assert.match(html, /width:25%/);
  const done = await post(e, '/books', { action: 'finish', id, rating: '8' }, cookie);
  assert.equal(done.headers.get('Location'), '/books#finished');
  html = await (await get(e, '/books', cookie)).text();
  assert.match(html, /1 book finished this year, 600 pages/);
  assert.match(html, /<option value="8" selected>/);
});

test('kitchen: recipe, plan, grocery list, pantry, cooked', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  await post(e, '/kitchen', { action: 'pantry_add', items: 'salt, olive oil' }, cookie);
  await post(e, '/kitchen', { action: 'recipe_add', name: 'Fried rice', ingredients: '2 cups cooked rice\n2 eggs\n1 tbsp olive oil\npinch of salt', time_min: '20' }, cookie);
  let html = await (await get(e, '/kitchen', cookie)).text();
  const day = /name="action" value="plan_add"><input type="hidden" name="date" value="(\d{4}-\d{2}-\d{2})"/.exec(html)[1];
  let res = await post(e, '/kitchen', { action: 'plan_add', date: day, meal: 'dinner', recipe: 'fried rice' }, cookie);
  assert.equal(res.headers.get('Location'), '/kitchen#plan');

  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /<span class="tag">dinner<\/span><a href="#r-/);
  const since = /name="since" value="([^"]+)"/.exec(html)[1];
  const until = /name="until" value="([^"]+)"/.exec(html)[1];
  await post(e, '/kitchen', { action: 'grocery_from_plan', since, until }, cookie);
  await post(e, '/kitchen', { action: 'grocery_add', item: 'milk' }, cookie);
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /<b>cooked rice<\/b>/);
  assert.match(html, /<b>eggs<\/b>/);
  assert.match(html, /<b>milk<\/b>/);
  assert.ok(!/<b>olive oil<\/b>/.test(html.split('id="pantry"')[0]), 'pantry staples stay off the list');
  assert.match(html, /3 to buy/);

  const milk = /value="grocery_check"><input type="hidden" name="id" value="([^"]+)"><input type="hidden" name="back" value="">\s*<button class="check" aria-label="Picked up: milk"/.exec(html)[1];
  await post(e, '/kitchen', { action: 'grocery_check', id: milk }, cookie);
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /2 to buy/);
  assert.match(html, /Picked up<\/h3>/);
  await post(e, '/kitchen', { action: 'grocery_clear' }, cookie);
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.ok(!html.includes('Picked up</h3>'));

  const recipe = /name="action" value="cooked"><input type="hidden" name="recipe" value="([^"]+)"/.exec(html)[1];
  await post(e, '/kitchen', { action: 'cooked', recipe, date: day, rating: '7' }, cookie);
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /cooked 1×/);
  assert.match(html, /Recently cooked/);

  // Another week keeps its place after a change.
  res = await post(e, '/kitchen', { action: 'grocery_add', item: 'bread', back: '?from=2030-01-07' }, cookie);
  assert.equal(res.headers.get('Location'), '/kitchen?from=2030-01-07#groceries');
  res = await post(e, '/kitchen', { action: 'grocery_add', item: 'jam', back: '//evil.example' }, cookie);
  assert.equal(res.headers.get('Location'), '/kitchen#groceries');
});
