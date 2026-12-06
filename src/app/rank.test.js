// The ranking page /places/rank ("which was better?"), the /food restaurants page and the /places/map page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from '../testing/sqlite-d1.js';
import { handleSetup } from '../setup.js';
import { handleApp } from './index.js';
import { toolContext } from '../core/context.js';
import { runTool } from '../core/tools.js';
import { TOOLS } from '../registry.js';

const ORIGIN = 'https://hub.example.workers.dev';
const PASS = 'a long enough passphrase';
const env = () => ({ DB: new SqliteD1(), OWNER_PASSPHRASE: PASS, TIMEZONE: 'America/Los_Angeles' });

async function signIn(e) {
  const res = await handleSetup(new Request(`${ORIGIN}/setup`, {
    method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ action: 'login', passphrase: PASS }),
  }), e, { wrongPassDelayMs: 0 });
  return res.headers.get('Set-Cookie').split(';')[0];
}
const get = (e, path, cookie) => handleApp(new Request(ORIGIN + path, { headers: { Cookie: cookie } }), e);
const post = (e, path, fields, cookie) => handleApp(new Request(ORIGIN + path, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: ORIGIN }, body: new URLSearchParams(fields),
}), e);
const tool = async (e, n, args) => runTool(TOOLS.get(n), args, await toolContext(e, 'test'));

test('/places/rank: how was it, then two big buttons until it lands, then where it sits; out again', async () => {
  const e = env();
  const cookie = await signIn(e);
  for (const [name, rating] of [['Nopa', 9], ['Lotus Thai', 8], ['Pho Hoa', 7]]) await tool(e, 'food_add_place', { name, rating });
  const { place } = await tool(e, 'food_add_place', { name: 'Kin Khao', area: 'Union Square', status: 'want_to_try' });
  const at = `/places/rank?d=food&id=${place.id}`;

  let html = await (await get(e, at, cookie)).text();
  assert.match(html, /How was Kin Khao\?/);
  assert.match(html, /Ranking it marks it as been/);
  assert.match(html, /I liked it<small>7 to 10<\/small>/);
  assert.doesNotMatch(html, /Take it out/);

  let res = await post(e, '/places/rank', { action: 'start', d: 'food', id: place.id, tier: 'liked' }, cookie);
  assert.equal(res.status, 303);
  let next = res.headers.get('Location');
  assert.match(next, /^\/places\/rank\?d=food&id=pl_[\w-]+&s=l\.[a-z0-9.]+$/);
  html = await (await get(e, next, cookie)).text();
  assert.match(html, /<h1>Which was better\?<\/h1>/);
  assert.match(html, /class="duel"/);
  assert.match(html, /Kin Khao<small>Union Square<\/small>/);
  assert.match(html, /Lotus Thai<small>8<\/small>/);
  assert.match(html, /About the same/);
  // Showing a question writes nothing: a reload asks the same.
  assert.equal(await (await get(e, next, cookie)).text(), html);

  const step = new URL(ORIGIN + next).searchParams.get('s');
  res = await post(e, '/places/rank', { action: 'answer', d: 'food', id: place.id, s: step, answer: 'better' }, cookie);
  next = res.headers.get('Location');
  html = await (await get(e, next, cookie)).text();
  assert.match(html, /Nopa<small>9<\/small>/);
  res = await post(e, '/places/rank', { action: 'answer', d: 'food', id: place.id, s: new URL(ORIGIN + next).searchParams.get('s'), answer: 'worse' }, cookie);
  next = res.headers.get('Location');
  assert.match(next, /&done=1$/);
  html = await (await get(e, next, cookie)).text();
  assert.match(html, /<p class="eyebrow">Ranked<\/p>/);
  assert.match(html, /Kin Khao: 8\.5, #2 of 4 restaurants you liked\./);
  assert.match(html, /#1 Nopa <span class="meta">9 · rated by hand/);
  assert.match(html, /Take it out of the ranking/);

  // The restaurants page shows the ranking.
  html = await (await get(e, '/food', cookie)).text();
  assert.ok(html.indexOf('Nopa') < html.indexOf('Kin Khao') && html.indexOf('Kin Khao') < html.indexOf('Lotus Thai'));
  assert.match(html, new RegExp(`href="/places/rank\\?d=food&#38;id=${place.id}"`));

  res = await post(e, '/places/rank', { action: 'unrank', d: 'food', id: place.id }, cookie);
  assert.equal(res.headers.get('Location'), at);
  html = await (await get(e, at, cookie)).text();
  assert.match(html, /How was Kin Khao\?/);
  assert.doesNotMatch(html, /Take it out/);

  // Bad input: no such place, a forged form.
  assert.match(await (await get(e, '/places/rank?d=food&id=nope', cookie)).text(), /No such place/);
  assert.equal((await post(e, '/places/rank', { action: 'start', d: 'food', id: place.id, tier: 'loved' }, cookie)).status, 400);
});

test('/places/rank for a place ranks it within its category', async () => {
  const e = env();
  const cookie = await signIn(e);
  await tool(e, 'places_add', { name: 'Zion National Park', rating: 9 });
  await tool(e, 'places_add', { name: 'The Getty', category: 'museum', rating: 8 });
  const { place } = await tool(e, 'places_add', { name: 'Arches National Park', status: 'been' });
  const res = await post(e, '/places/rank', { action: 'start', d: 'places', id: place.id, tier: 'liked' }, cookie);
  const html = await (await get(e, res.headers.get('Location'), cookie)).text();
  assert.match(html, /Ranking Arches National Park among the national parks you liked/);
  assert.match(html, /Zion National Park<small>9<\/small>/);
  assert.doesNotMatch(html, /Getty/);
});

test('/places/map: grouped by city, links to Apple and Google Maps only, nothing loaded from a map service', async () => {
  const e = env();
  const cookie = await signIn(e);
  await tool(e, 'food_add_place', { name: 'Kin Khao', city: 'San Francisco', address: '55 Cyril Magnin St', rating: 8 });
  await tool(e, 'food_add_place', { name: 'Nopa', city: 'San Francisco', status: 'want_to_try' });
  await tool(e, 'places_add', { name: 'Zion National Park', region: 'Utah', coords: '37.2982, -113.0263', status: 'want_to_go' });
  let html = await (await get(e, '/places/map', cookie)).text();
  assert.match(html, /<span class="h2">San Francisco<\/span>/);
  assert.match(html, /<span class="h2">Utah<\/span>/);
  assert.match(html, /href="https:\/\/maps\.apple\.com\/\?q=Kin%20Khao%2C%2055%20Cyril%20Magnin%20St" target="_blank" rel="noreferrer noopener"/);
  assert.match(html, /href="https:\/\/www\.google\.com\/maps\/search\/\?api=1&#38;query=37\.2982,-113\.0263"/);
  assert.doesNotMatch(html, /<iframe|<img|<script[^>]+src=|leaflet|openstreetmap/i, 'no embedded map');
  html = await (await get(e, '/places/map?show=want', cookie)).text();
  assert.match(html, /<b>Nopa<\/b>/);
  assert.doesNotMatch(html, /<b>Kin Khao<\/b>/);
});
