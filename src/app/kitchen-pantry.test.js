// /kitchen's pantry (amounts, use-by days, used up) and the grocery list's prices and budget,
// and that a share link's page shows none of the owner-only parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from '../testing/sqlite-d1.js';
import { handleSetup } from '../setup.js';
import { handleApp } from './index.js';
import { handleShared } from './shared.js';

const ORIGIN = 'https://hub.example.workers.dev';
const PASS = 'a long enough passphrase';
const env = () => ({ DB: new SqliteD1(), OWNER_PASSPHRASE: PASS, TIMEZONE: 'America/Los_Angeles' });

async function signIn(e) {
  const res = await handleSetup(new Request(`${ORIGIN}/setup`, {
    method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ action: 'login', passphrase: PASS }),
  }), e, { wrongPassDelayMs: 0 });
  return res.headers.get('Set-Cookie').split(';')[0];
}
const get = (e, path, cookie) => handleApp(new Request(ORIGIN + path, { headers: cookie ? { Cookie: cookie } : {} }), e);
const post = (e, path, fields, cookie) =>
  handleApp(new Request(ORIGIN + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: ORIGIN }, body: new URLSearchParams(fields) }), e);
const day = (n) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date(Date.now() + n * 86400000));

test('kitchen: pantry amounts and use-by days, used up onto the list, prices and a budget', async () => {
  const e = env();
  const cookie = await signIn(e);
  await post(e, '/kitchen', { action: 'pantry_add', items: 'salt, olive oil' }, cookie);
  await post(e, '/kitchen', { action: 'pantry_add', items: '12 eggs, 10 oz baby spinach', expires: day(1) }, cookie);
  let html = await (await get(e, '/kitchen', cookie)).text();
  const pantry = html.slice(html.indexOf('id="pantry"'));
  assert.match(html, /<a href="#use-soon">2 to use soon<\/a>/);
  assert.match(pantry, /<h3 id="use-soon">Use soon<\/h3>/);
  assert.match(pantry, /<b>eggs<\/b><span class="qty">12 left<\/span>/);
  assert.match(pantry, /<b>baby spinach<\/b><span class="qty">10 oz left<\/span>/);
  assert.match(pantry, /Staples/);

  // Used up: out of the pantry and onto the list.
  let res = await post(e, '/kitchen', { action: 'pantry_use', name: 'eggs' }, cookie);
  assert.equal(res.headers.get('Location'), '/kitchen#pantry');
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html.split('id="pantry"')[0], /<b>eggs<\/b>/, 'eggs are on the grocery list');
  assert.match(html.slice(html.indexOf('id="pantry"')), /Used up<\/h3>/);

  // Change what is left from the page.
  const sid = /name="action" value="pantry_set"><input type="hidden" name="id" value="(pn_[^"]+)"><input type="hidden" name="name" value="baby spinach"/.exec(html)[1];
  await post(e, '/kitchen', { action: 'pantry_set', id: sid, name: 'baby spinach', unit: 'oz', qty: '4', expires: day(1) }, cookie);
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /<b>baby spinach<\/b><span class="qty">4 oz left<\/span>/);

  // A price and a budget.
  await post(e, '/kitchen', { action: 'grocery_add', item: 'paper towels' }, cookie);
  res = await post(e, '/kitchen', { action: 'grocery_price', item: 'paper towels', price: '12.5' }, cookie);
  assert.equal(res.headers.get('Location'), '/kitchen#groceries');
  await post(e, '/kitchen', { action: 'budget_set', weekly: '50' }, cookie);
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /<span class="qty">\$12\.50<\/span>/);
  assert.match(html, /Estimate <b>\$12\.50<\/b> for 1 of 2 items · budget \$50\.00 a week, \$37\.50 left/);
  assert.match(html, /1 item has no price yet/);

  // Bought and cleared into the pantry: eggs back in stock.
  const eggs = /value="grocery_check"><input type="hidden" name="id" value="(gr_[^"]+)">(?:(?!<li).)*?aria-label="Picked up: eggs"/s.exec(html);
  await post(e, '/kitchen', { action: 'grocery_check', id: eggs[1] }, cookie);
  await post(e, '/kitchen', { action: 'grocery_clear', stock: '1' }, cookie);
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.doesNotMatch(html, /Used up<\/h3>/);
  assert.match(html.slice(html.indexOf('id="pantry"')), /<li>eggs/);

  // The share link shows the list, never the budget, prices or pantry.
  res = await post(e, '/kitchen', { action: 'share_create', name: 'Mom', can_edit: '1' }, cookie);
  const href = /<code id="share-url">([^<]+)<\/code>/.exec(await res.text())[1];
  const url = new URL(href);
  const shared = await (await handleShared(new Request(href), e, url, url.pathname.slice(3))).text();
  assert.match(shared, /<b>paper towels<\/b>/);
  assert.doesNotMatch(shared, /\$12\.50|budget|Estimate|spinach|Use soon/i);
});
