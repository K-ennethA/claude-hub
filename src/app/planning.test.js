// The kitchen page's planning parts (phase 8): servings and scale on the plan, menus saved and put
// on the plan from the page, nutrition per serving and preference flags on recipe cards, and none
// of the owner-only parts on a shared page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from '../testing/sqlite-d1.js';
import { handleApp } from './index.js';
import { handleSetup } from '../setup.js';
import { toolContext } from '../core/context.js';
import { runTool } from '../core/tools.js';
import { TOOLS } from '../registry.js';

const ORIGIN = 'https://hub.example.workers.dev';
const PASS = 'a long enough passphrase';

const get = (e, path, cookie) => handleApp(new Request(ORIGIN + path, { headers: cookie ? { Cookie: cookie } : {} }), e);
const post = (e, path, fields, cookie) => handleApp(new Request(ORIGIN + path, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN, ...(cookie ? { Cookie: cookie } : {}) }, body: new URLSearchParams(fields),
}), e);

async function signIn(e) {
  const res = await handleSetup(new Request(`${ORIGIN}/setup`, {
    method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ action: 'login', passphrase: PASS }),
  }), e, { wrongPassDelayMs: 0 });
  return res.headers.get('Set-Cookie').split(';')[0];
}

test('kitchen page: servings, menus, nutrition and preference flags; a shared page shows none of the owner-only parts', async () => {
  const e = { DB: new SqliteD1(), OWNER_PASSPHRASE: PASS, TIMEZONE: 'America/Los_Angeles' };
  const owner = await toolContext(e, 'claude');
  const call = (name, args) => runTool(TOOLS.get(name), args, owner);
  const cookie = await signIn(e);
  await call('food_save_recipe', { name: 'Chicken tikka', servings: 4, ingredients: ['1 lb chicken thighs', '1 cup plain yogurt', '1 onion'] });
  await call('food_save_recipe', { name: 'Peanut noodles', servings: 2, ingredients: ['8 oz noodles', '1/4 cup peanut butter'] });
  await call('food_update', { preferences: { allergies: ['peanuts'] } });
  let html = await (await get(e, '/kitchen', cookie)).text();
  const since = /name="action" value="plan_add"><input type="hidden" name="date" value="(\d{4}-\d{2}-\d{2})"/.exec(html)[1]; // the week shown starts today
  await call('kitchen_plan_meals', { add: [{ date: since, meal: 'dinner', recipe: 'chicken tikka', servings: 8 }, { date: since, meal: 'lunch', recipe: 'peanut noodles' }] });

  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /8 servings · ×2 the recipe/);
  assert.match(html, /<span class="warn-note">Allergy: peanuts<\/span>/, 'flagged on the plan and on its card');
  assert.match(html, /kcal, [^<]*per serving \(estimated/);
  assert.match(html, /Allergies: peanuts\./);
  assert.ok(!html.includes('value="menu_apply"'), 'no menus yet');

  // Save this week as a menu, then put it on the next week: the page says what was added.
  const until = /name="action" value="menu_save"><input type="hidden" name="since" value="[^"]+"><input type="hidden" name="until" value="([^"]+)"/.exec(html)[1];
  let res = await post(e, '/kitchen', { action: 'menu_save', since, until, name: 'Our usual week' }, cookie);
  assert.equal(res.headers.get('Location'), '/kitchen#menus');
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /<b>Our usual week<\/b>/);
  assert.match(html, /onsubmit="return confirm\(/);
  const id = /name="action" value="menu_apply"><input type="hidden" name="id" value="([^"]+)"/.exec(html)[1];
  const next = new Date(Date.parse(`${since}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
  res = await post(e, '/kitchen', { action: 'menu_apply', id, start: next }, cookie);
  assert.equal(res.status, 200);
  html = await res.text();
  assert.match(html, /2 meals added/);
  assert.match(html, /Chicken tikka \(8 servings\)/);
  assert.match(html, /Check these/);
  res = await post(e, '/kitchen', { action: 'menu_apply', id, start: next }, cookie);
  assert.match(await res.text(), /0 meals added; 2 already on the plan/);

  // A shared page shows the plan, but not the preferences, nutrition or menus.
  res = await post(e, '/kitchen', { action: 'share_create', name: 'Mom', can_edit: '1' }, cookie);
  const path = new URL(/<code id="share-url">([^<]+)<\/code>/.exec(await res.text())[1]).pathname;
  const guest = await (await get(e, path)).text();
  assert.match(guest, /Chicken tikka/);
  for (const word of ['kcal', 'Allergies', 'allergy', 'peanuts:', 'Our usual week', 'menu_']) assert.ok(!guest.includes(word), `${word} stays off the shared page`);

  res = await post(e, '/kitchen', { action: 'menu_delete', id }, cookie);
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.ok(!html.includes('<b>Our usual week</b>'));
});
