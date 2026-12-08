import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1, FREE_QUERY_LIMIT } from '../testing/sqlite-d1.js';
import { historyContext } from '../testing/history.js';
import { handleSetup } from '../setup.js';
import { handleApp, PAGES } from './index.js';
import { toolContext } from '../core/context.js';
import { runTool, localDate } from '../core/tools.js';
import { TOOLS } from '../registry.js';
import { VERSION } from '../version.js';
import home, { WHATS_NEW, CAN_DO, comingUp, greeting } from './home.js';

const ORIGIN = 'https://hub.example.workers.dev';
const PASS = 'a long enough passphrase';
// Rows returned to the Worker per request, as in src/core/budget.test.js (not imported: that would
// run its tests again here).
const MAX_ROWS = 500;
const env = () => ({ DB: new SqliteD1(), OWNER_PASSPHRASE: PASS, TIMEZONE: 'America/Los_Angeles' });
const form = (fields) => ({ method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });

async function signIn(e, next) {
  const res = await handleSetup(new Request(`${ORIGIN}/setup`, form({ action: 'login', passphrase: PASS, ...(next ? { next } : {}) })), e, { wrongPassDelayMs: 0 });
  return { cookie: res.headers.get('Set-Cookie').split(';')[0], location: res.headers.get('Location') };
}
// The Worker tries the app's pages first, then / and /setup.
const site = async (e, path, init = {}) => (await handleApp(new Request(ORIGIN + path, init), e)) || handleSetup(new Request(ORIGIN + path, init), e);
const page = async (e, cookie) => (await site(e, '/', { headers: { Cookie: cookie } })).text();
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

test('signed out, / is still the plain page; signing in from it lands on Today', async () => {
  const e = env();
  const html = await (await site(e, '/')).text();
  assert.match(html, /This Claude Hub is running/);
  assert.doesNotMatch(html, /Good (morning|afternoon|evening)|kcal|mcp/i);
  const login = await (await site(e, '/setup?next=%2F')).text();
  assert.ok(login.includes('name="next" value="/"'));
  const { cookie, location } = await signIn(e, '/');
  assert.equal(location, '/');
  const today = await page(e, cookie);
  assert.match(today, /<h1>Good (morning|afternoon|evening)<\/h1>/);
  assert.match(today, /<a href="\/" aria-current="page">/, 'Today is the current tab');
  assert.match(today, /<a class="gear" href="\/setup" aria-label="Settings"/);
  assert.match(today, /rel="manifest"/);
});

test('a new hub: empty states with phrases to try, and what the hub can do is open', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  const html = await page(e, cookie);
  assert.match(html, /0 kcal/);
  assert.match(html, /Nothing planned for tonight/);
  assert.match(html, /Nothing in progress/);
  assert.match(html, /No book in progress/);
  assert.doesNotMatch(html, /id="soon-h"/, 'no empty Coming up card');
  assert.match(html, /<details class="card fold can-do" open/);
  assert.match(html, /New in your hub/);
});

test('today across the hub, and one tap logs the next episode', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  const ctx = await toolContext(e, 'test');
  const run = (name, args) => runTool(TOOLS.get(name), args, ctx);
  const today = localDate(ctx);
  await run('fitness_set_goals', { calories: 2000, protein_g: 150 });
  await run('fitness_log_meal', { meal: 'lunch', items: [{ name: 'burrito <bowl>', calories: 650, protein_g: 40, estimated: true }] });
  await run('media_log_watch', { title: 'Severance', kind: 'tv', season: 1, episode: 3 });
  await run('books_add', { title: 'Piranesi', author: 'Susanna Clarke', pages: 272, status: 'reading' });
  await run('books_update', { book: 'Piranesi', page: 68 });
  await run('food_save_recipe', { name: 'Chicken tacos', time_min: 25, ingredients: ['1 lb chicken', 'tortillas'] });
  await run('kitchen_plan_meals', { add: [{ date: today, meal: 'dinner', recipe: 'Chicken tacos' }] });
  await run('kitchen_groceries', { add: ['limes', 'cilantro'] });
  await run('hub_lists', { name: "Bryan's wedding", kind: 'occasion', date: addDays(today, 13), remind: [7, 1] });
  await run('hub_lists', { name: 'Far away trip', kind: 'trip', date: addDays(today, 200) });

  const html = await page(e, cookie);
  assert.match(html, /650 of 2000 kcal/);
  assert.match(html, /1350 left/);
  assert.match(html, /40 of 150 g protein/);
  assert.match(html, /stroke-dasharray="85\.8 263\.9"/, 'the ring is 650/2000 of the way round');
  assert.match(html, /<b>Chicken tacos<\/b>/);
  assert.match(html, /25 min/);
  assert.match(html, /href="\/kitchen#groceries">2 to buy</);
  assert.match(html, /Next: S1E4/);
  assert.match(html, /Watched S1E4/);
  assert.match(html, /Piranesi/);
  assert.match(html, /style="width:25%"/);
  assert.match(html, /Bryan&#39;s wedding/);
  assert.match(html, /In 13 days/);
  assert.match(html, /reminder 1 week before, 1 day before/);
  assert.doesNotMatch(html, /Far away trip/, 'only the next 60 days');
  assert.doesNotMatch(html, /burrito <bowl>/);
  assert.match(html, /<details class="card fold can-do" id="can-do">/, 'folded once there is something to show');

  const id = /name="id" value="([^"]+)"/.exec(html)[1];
  const res = await site(e, '/', { ...form({ action: 'watched', id, season: '1', episode: '4' }), headers: { ...form({}).headers, Cookie: cookie } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), '/#watching');
  assert.match(await page(e, cookie), /Next: S1E5/);
});

test('the app manifest and icons are served to anyone, and say nothing about the owner', async () => {
  const e = env();
  const manifest = await site(e, '/manifest.webmanifest');
  assert.equal(manifest.headers.get('Content-Type'), 'application/manifest+json');
  const m = await manifest.json();
  assert.equal(m.start_url, '/');
  assert.equal(m.display, 'standalone');
  for (const icon of m.icons) {
    const res = await site(e, icon.src);
    assert.equal(res.status, 200, icon.src);
    assert.equal(res.headers.get('Content-Type'), icon.type);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (icon.type === 'image/png') assert.deepEqual([...bytes.slice(1, 4)], [80, 78, 71], `${icon.src} is a PNG`);
  }
  assert.equal(await handleApp(new Request(`${ORIGIN}/manifest.webmanifest`, { method: 'POST' }), e), null);
});

test('what the hub can do links only to real pages; what is new is newest first and released', async () => {
  const cmp = (a, b) => a.split('.').map(Number).reduce((r, x, i) => r || x - b.split('.').map(Number)[i], 0);
  for (const [, , pages] of CAN_DO) {
    for (const [href] of pages) assert.ok(href.split('#')[0] in PAGES || href.startsWith('/setup'), href);
  }
  assert.ok(WHATS_NEW.length >= 3);
  for (let i = 1; i < WHATS_NEW.length; i++) assert.ok(cmp(WHATS_NEW[i - 1][0], WHATS_NEW[i][0]) > 0, 'newest first');
  assert.ok(cmp(WHATS_NEW[0][0], VERSION) <= 0, 'only released versions');
});

test('coming up: going on now, the next 60 days, nothing past', () => {
  const today = '2026-12-01';
  const groups = [
    { name: 'Past', date: '2026-11-20' },
    { name: 'Now', date: '2026-11-29', end_date: '2026-12-03' },
    { name: 'Soon', date: '2026-12-10' },
    { name: 'Edge', date: '2027-01-30' },
    { name: 'Later', date: '2027-01-31' },
    { name: 'Undated' },
  ];
  assert.deepEqual(comingUp(groups, today).map((g) => g.name), ['Now', 'Soon', 'Edge']);
});

test('greeting follows the owner\'s clock', () => {
  const at = (iso) => greeting({ timeZone: 'America/Los_Angeles', now: () => new Date(iso) });
  assert.equal(at('2026-12-01T16:00:00Z'), 'Good morning'); // 8:00
  assert.equal(at('2026-12-01T21:00:00Z'), 'Good afternoon'); // 13:00
  assert.equal(at('2026-12-02T03:00:00Z'), 'Good evening'); // 19:00
});

test('Today stays inside one request\'s budgets on three years of history', { timeout: 60_000 }, async () => {
  const { ctx } = await historyContext();
  const q0 = ctx.queries();
  const r0 = ctx.rows();
  const html = await home.render(ctx, new URL(`${ORIGIN}/`));
  const queries = ctx.queries() - q0;
  const rows = ctx.rows() - r0;
  if (process.env.BUDGET_REPORT) console.log(`Today: ${queries} queries, ${rows} rows`);
  assert.ok(queries <= 25, `${queries} queries`);
  assert.ok(queries <= FREE_QUERY_LIMIT);
  assert.ok(rows <= MAX_ROWS, `${rows} rows`);
  assert.match(html, /Continue watching/);
});
