// Share links of every scope, from the guest's side: each page shows its scope and nothing else,
// view links change nothing, edit links make only their scope's edits (logged as the link's, and
// undoable by the owner), and the limits hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from '../testing/sqlite-d1.js';
import { handleApp } from './index.js';
import { handleSetup } from '../setup.js';
import { toolContext } from '../core/context.js';
import { runTool } from '../core/tools.js';
import { TOOLS } from '../registry.js';
import { GUEST_WRITES_PER_HOUR, hashToken, grantsBackfill } from '../core/grants.js';
import { Store } from '../core/store.js';

const ORIGIN = 'https://hub.example.workers.dev';
const PASS = 'a long enough passphrase';

const get = (e, path, headers = {}) => handleApp(new Request(ORIGIN + path, { headers }), e);
function post(e, path, fields, { origin = ORIGIN, cookie } = {}) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (origin) headers.Origin = origin;
  if (cookie) headers.Cookie = cookie;
  return handleApp(new Request(ORIGIN + path, { method: 'POST', headers, body: typeof fields === 'string' ? fields : new URLSearchParams(fields) }), e);
}

// Words that must never show on a guest page that is not about them: other domains' records,
// people, ratings and notes.
const PRIVATE = ['Private Movie', 'PRIVATE-NOTE', 'Hidden Diary', 'Secret Spot', 'SECRET-PLACE', 'Zelda', 'Gift ideas', 'milk', 'rated', '/setup', '/kitchen', '/media'];

/** A hub with something in every scope, and a link of each kind. */
async function hub() {
  const e = { DB: new SqliteD1(), OWNER_PASSPHRASE: PASS, TIMEZONE: 'America/Los_Angeles' };
  const owner = await toolContext(e, 'claude');
  const call = (name, args) => runTool(TOOLS.get(name), args, owner);
  // In scope somewhere.
  await call('media_add_title', { title: 'Severance', kind: 'tv' });
  await call('media_add_title', { title: 'Paddington 2', kind: 'movie', status: 'finished', rating: 9, notes: 'PRIVATE-NOTE about it' });
  await call('books_add', { title: 'Piranesi', author: 'Susanna Clarke' });
  await call('hub_lists', { name: 'Comfort movies', kind: 'list', add: ['Paddington 2'] });
  await call('hub_lists', { name: 'Lisbon trip', kind: 'trip', date: '2030-05-01', end_date: '2030-05-05', place: 'Lisbon' });
  await call('food_add_place', { name: 'Time Out Market', list: ['Lisbon trip'] });
  // In no scope.
  await call('media_add_title', { title: 'Private Movie', kind: 'movie', status: 'finished', rating: 3, notes: 'PRIVATE-NOTE' });
  await call('books_add', { title: 'Hidden Diary', status: 'finished', rating: 9 });
  await call('food_add_place', { name: 'Secret Spot', notes: 'SECRET-PLACE note' });
  await call('food_log_visit', { place: 'Secret Spot', with: ['Zelda'], rating: 4 });
  await call('hub_lists', { name: 'Gift ideas', kind: 'list', add: ['book: Hidden Diary'] });
  await call('kitchen_groceries', { add: ['milk'] });

  const link = async (name, w, edit) => {
    const r = await call('hub_lists', { name, share: { with: w, edit } });
    assert.match(r.link, /^\/s\/[\w-]{32}$/);
    return r.link;
  };
  const links = {
    watchlist: { view: await link('watchlist', 'Sam'), edit: await link('watchlist', 'Mom', true) },
    reading: { view: await link('reading list', 'Sam'), edit: await link('reading list', 'Mom', true) },
    list: { view: await link('comfort movies', 'Sam'), edit: await link('comfort movies', 'Mom', true) },
    trip: { view: await link('Lisbon trip', 'Sam'), edit: await link('Lisbon trip', 'Mom', true) },
  };
  return { e, owner, call, links };
}

test('each share page shows its scope and nothing else', async () => {
  const { e, links } = await hub();
  const expect = {
    watchlist: { shows: ['Severance', 'Hi Sam', 'see the watchlist'], hides: ['Paddington 2', 'Piranesi', 'Time Out Market', 'Comfort movies'] },
    reading: { shows: ['Piranesi', 'Susanna Clarke'], hides: ['Severance', 'Paddington 2', 'Time Out Market'] },
    list: { shows: ['Comfort movies', 'Paddington 2'], hides: ['Severance', 'Piranesi', 'Time Out Market', 'PRIVATE-NOTE about'] },
    trip: { shows: ['Lisbon trip', 'Time Out Market'], hides: ['Severance', 'Piranesi', 'Paddington 2'] },
  };
  for (const [scope, { shows, hides }] of Object.entries(expect)) {
    const res = await get(e, links[scope].view);
    assert.equal(res.status, 200, scope);
    assert.equal(res.headers.get('X-Frame-Options'), 'DENY', `${scope}: not framed`);
    assert.equal(res.headers.get('Referrer-Policy'), 'same-origin');
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    const html = await res.text();
    for (const s of shows) assert.ok(html.includes(s), `${scope} shows ${s}`);
    for (const s of [...hides, ...PRIVATE]) assert.ok(!html.includes(s), `${scope} hides ${s}`);
    assert.ok(!html.includes('<form'), `${scope}: a view link has no forms`);
  }
});

test('view links change nothing', async () => {
  const { e, links } = await hub();
  for (const scope of Object.keys(links)) {
    const before = (await e.DB.prepare('SELECT COUNT(*) AS n FROM changes').first()).n;
    for (const action of ['add', 'seen']) assert.equal((await post(e, links[scope].view, { action, title: 'X', name: 'X' })).status, action === 'seen' && scope !== 'watchlist' ? 400 : 403, `${scope} ${action}`);
    assert.equal((await e.DB.prepare('SELECT COUNT(*) AS n FROM changes').first()).n, before, `${scope}: nothing written`);
  }
});

test('edit links make their scope\'s edits only, logged as theirs, and the owner can undo them', async () => {
  const { e, call, links } = await hub();

  // Watchlist: add a title, mark one watched; ids from outside the watchlist are refused.
  let res = await post(e, links.watchlist.edit, { action: 'add', title: 'Andor', kind: 'tv' });
  assert.equal(res.status, 303);
  let html = await (await get(e, links.watchlist.edit)).text();
  assert.ok(html.includes('Andor'));
  const [privateMovie] = (await e.DB.prepare("SELECT id FROM records WHERE domain = 'media' AND json_extract(data, '$.name') = 'Private Movie'").all()).results;
  const [list] = (await e.DB.prepare("SELECT id FROM records WHERE domain = 'lists' AND json_extract(data, '$.name') = 'Gift ideas'").all()).results;
  for (const id of [privateMovie.id, list.id, 'nope', '']) {
    res = await post(e, links.watchlist.edit, { action: 'seen', id });
    assert.equal(res.status, 400, `seen ${id}`);
    const page = await res.text();
    assert.ok(!page.includes('Private Movie') && !page.includes('Gift ideas'), 'the error names nothing outside the scope');
  }
  assert.equal((await e.DB.prepare('SELECT json_extract(data, \'$.status\') AS s FROM records WHERE id = ?').bind(privateMovie.id).first()).s, 'finished');
  const severance = /name="id" value="([^"]+)"><button aria-label="Watched Severance"/.exec(html)[1];
  assert.equal((await post(e, links.watchlist.edit, { action: 'seen', id: severance })).status, 303);
  html = await (await get(e, links.watchlist.edit)).text();
  assert.ok(!html.includes('Severance'), 'watched, so off the watchlist');
  assert.equal((await post(e, links.watchlist.edit, { action: 'check', id: severance })).status, 400, 'no kitchen actions here');
  assert.equal((await post(e, links.watchlist.edit, { action: '__proto__' })).status, 400);

  // A list: adds go to the shared list, whatever list the form names.
  res = await post(e, links.list.edit, { action: 'add', name: 'Dune', kind: 'book', list: list.id, target: list.id });
  assert.equal(res.status, 303);
  html = await (await get(e, links.list.edit)).text();
  assert.ok(html.includes('Dune'));
  const gift = await call('hub_lists', { name: 'Gift ideas' });
  assert.ok(!JSON.stringify(gift).includes('Dune'), 'not on the other list');

  // Reading list and trip.
  assert.equal((await post(e, links.reading.edit, { action: 'add', title: 'The Hobbit', author: 'J.R.R. Tolkien' })).status, 303);
  assert.ok((await (await get(e, links.reading.view)).text()).includes('The Hobbit'));
  assert.equal((await post(e, links.trip.edit, { action: 'add', name: 'Cervejaria Ramiro' })).status, 303);
  assert.ok((await (await get(e, links.trip.view)).text()).includes('Cervejaria Ramiro'));

  // Every guest write is in the log as Mom's links; the owner sees and undoes them.
  const actors = (await e.DB.prepare("SELECT DISTINCT actor FROM changes WHERE actor LIKE 'grant:%'").all()).results.map((r) => r.actor);
  assert.equal(actors.length, 4, 'one actor per link');
  const mine = await call('hub_changes', { by: 'Mom' });
  assert.equal(mine.by, "Mom's share links");
  assert.equal(mine.changes.length, 5);
  assert.ok(mine.changes.every((l) => l.includes('Mom (share link)')));
  const andor = mine.changes.find((l) => l.includes('Andor'));
  assert.ok(andor && mine.changes.at(-1) === andor, 'newest first');
  await call('hub_changes', { undo: andor.split(' ')[0] });
  html = await (await get(e, links.watchlist.edit)).text();
  assert.ok(!html.includes('Andor'), 'undone');
  assert.ok(html.includes('Hi Mom'));
  assert.equal((await e.DB.prepare("SELECT COUNT(*) AS n FROM records WHERE domain = 'media' AND json_extract(data, '$.name') = 'Andor'").first()).n, 0);
});

test('guest writes are limited: origin, size, rate, and revoking is immediate', async () => {
  const { e, call, links } = await hub();
  const path = links.reading.edit;
  assert.equal((await post(e, path, { action: 'add', title: 'X' }, { origin: 'https://evil.example' })).status, 403, 'other sites cannot post');
  assert.equal((await post(e, path, { action: 'add', title: 'X' }, { origin: null })).status, 403, 'nor can a form without an Origin');
  assert.equal((await post(e, path, `action=add&title=${'x'.repeat(5000)}`)).status, 413, 'bodies over 4 KB are refused');

  // Long text is cut, not stored whole.
  assert.equal((await post(e, path, { action: 'add', title: `${'Long '.repeat(80)}End` })).status, 303);
  const long = await e.DB.prepare("SELECT json_extract(data, '$.title') AS t FROM records WHERE domain = 'books' AND json_extract(data, '$.title') LIKE 'Long%'").first();
  assert.ok(long.t.length <= 200);

  // 60 changes an hour per link.
  const grant = (await e.DB.prepare("SELECT DISTINCT actor FROM changes WHERE actor LIKE 'grant:%'").first()).actor;
  const now = new Date().toISOString();
  for (let i = 0; i < GUEST_WRITES_PER_HOUR; i++) {
    await e.DB.prepare("INSERT INTO changes (tx, at, actor, op, domain, id) VALUES (?, ?, ?, 'put', 'books', 'x')").bind(`c_rate${i}`, now, grant).run();
  }
  const res = await post(e, path, { action: 'add', title: 'One too many' });
  assert.equal(res.status, 429);
  assert.match(await res.text(), /a lot of changes for one hour/);
  assert.equal((await post(e, links.reading.view.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')), { action: 'add', title: 'x' })).status, 404, 'a changed token opens nothing');

  // Revoked: the next request fails, read or write.
  await call('hub_lists', { name: 'reading list', unshare: 'Mom' });
  assert.equal((await get(e, path)).status, 404);
  assert.equal((await post(e, path, { action: 'add', title: 'X' })).status, 404);
  assert.equal((await get(e, links.reading.view)).status, 200, "Sam's link still works");
  assert.equal((await get(e, links.list.edit)).status, 200, "Mom's other links still work");

  // A list deleted under a link: the link opens nothing.
  await call('hub_lists', { name: 'Comfort movies', delete: true });
  assert.equal((await get(e, links.list.view)).status, 404);
});

test('links made before grants keep working, before and after the backfill', async () => {
  const e = { DB: new SqliteD1(), TIMEZONE: 'America/Los_Angeles' };
  const token = 'an-old-kitchen-link-token-from-phase-5';
  const store = new Store(e.DB, { log: false });
  await store.put('shares', { id: 'sh_old', type: 'link', name: 'Alex', hash: await hashToken(token), can_edit: true });
  let res = await get(e, `/s/${token}`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Shared with Alex/);
  await grantsBackfill.step({ store });
  const [rec] = await store.list('shares', { all: true });
  assert.equal(rec.type, 'grant');
  assert.equal(rec.scope, 'kitchen');
  assert.equal(rec.id, 'sh_old');
  res = await get(e, `/s/${token}`);
  assert.equal(res.status, 200);
  assert.equal((await post(e, `/s/${token}`, { action: 'add', item: 'eggs' })).status, 303);
});

test('settings: make links to anything, see what was changed through them, undo, revoke', async () => {
  const { e, links } = await hub();
  await post(e, links.list.edit, { action: 'add', name: 'Dune', kind: 'book' });
  const login = await handleSetup(new Request(`${ORIGIN}/setup`, {
    method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ action: 'login', passphrase: PASS }),
  }), e, { wrongPassDelayMs: 0 });
  const cookie = login.headers.get('Set-Cookie').split(';')[0];
  const setup = (fields) => handleSetup(new Request(`${ORIGIN}/setup`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) }), e);

  let res = await handleSetup(new Request(`${ORIGIN}/setup`, { headers: { Cookie: cookie } }), e);
  assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
  let html = await res.text();
  assert.match(html, /Mom<\/b><div class="meta">Comfort movies \(list\) · can edit/);
  assert.match(html, /Lisbon trip \(trip\)<\/option>/);
  assert.match(html, /What they changed lately \(1\)/);
  assert.ok(html.includes('Dune'));

  // Undo what Mom added; then make a link to the trip.
  const undo = /name="action" value="change_undo"><input type="hidden" name="id" value="([^"]+)"/.exec(html)[1];
  assert.equal((await setup({ action: 'change_undo', id: undo })).status, 303);
  assert.ok(!(await (await get(e, links.list.view)).text()).includes('Dune'));
  res = await setup({ action: 'change_undo', id: undo });
  assert.equal(res.status, 400, 'already undone');
  const trip = /<option value="(trip:[^"]+)">Lisbon trip/.exec(html)[1];
  html = await (await setup({ action: 'share_create', what: trip, name: 'Priya', can_edit: '1' })).text();
  const made = new URL(/<code id="share-url">([^<]+)<\/code>/.exec(html)[1]).pathname;
  assert.match(await (await get(e, made)).text(), /Hi Priya/);
  assert.equal((await setup({ action: 'share_create', what: 'list:li_nope', name: 'X' })).status, 400);

  // Revoke it from settings.
  const id = /value="share_revoke"><input type="hidden" name="id" value="([^"]+)"><button aria-label="Revoke the link for Priya"/.exec(html)[1];
  assert.equal((await setup({ action: 'share_revoke', id })).status, 303);
  assert.equal((await get(e, made)).status, 404);
});

test('an add naming something the owner has only puts it on the list or trip: its fields stay theirs', async () => {
  const { e, owner, call, links } = await hub();
  await call('books_add', { title: 'Dune', author: 'Frank Herbert', status: 'finished', rating: 9, recommended_by: 'Zelda' });
  const snapshot = async () => {
    const [secret] = await owner.store.list('food', { type: 'place', where: { name: 'Secret Spot' } });
    const [dune] = await owner.store.list('books', { type: 'book', where: { title: 'Dune' } });
    const [priv] = await owner.store.list('media', { type: 'title', where: { name: 'Private Movie' } });
    const recs = owner.store.db.db.prepare("SELECT from_id, to_id FROM links WHERE rel = 'recommended_by' ORDER BY from_id").all().map((r) => ({ ...r }));
    return { secret: { notes: secret.notes, status: secret.status }, dune: { status: dune.status, rating: dune.rating }, priv: { status: priv.status, rating: priv.rating }, recs };
  };
  const before = await snapshot();
  // Through the list's edit link: an existing movie, book and restaurant go on the list, unchanged.
  for (const [kind, name] of [['movie', 'Private Movie'], ['book', 'Dune'], ['place', 'Secret Spot']]) {
    assert.equal((await post(e, links.list.edit, { action: 'add', name, kind })).status, 303, name);
  }
  // Through the trip's edit link and the watchlist's: the same.
  assert.equal((await post(e, links.trip.edit, { action: 'add', name: 'Secret Spot', kind: 'place' })).status, 303);
  assert.equal((await post(e, links.watchlist.edit, { action: 'add', title: 'Private Movie', kind: 'movie' })).status, 303);
  assert.deepEqual(await snapshot(), before, 'ratings, notes, status and who recommended them are unchanged');
  const list = await call('hub_lists', { name: 'Comfort movies' });
  assert.ok(['Private Movie', 'Dune', 'Secret Spot'].every((n) => list.items.some((l) => l.includes(n))), 'all three are on the list');
  // A new name is still added, recommended by the guest; a place to go goes to places.
  assert.equal((await post(e, links.trip.edit, { action: 'add', name: 'Belem Tower', kind: 'spot' })).status, 303);
  const [tower] = await owner.store.list('places', { type: 'place' });
  assert.equal(tower.name, 'Belem Tower');
  assert.equal(tower.category, 'landmark');
  assert.ok(owner.store.db.db.prepare("SELECT 1 FROM links WHERE rel = 'recommended_by' AND from_id = ?").get(tower.id), 'recommended by Mom');
  assert.ok(owner.store.db.db.prepare("SELECT 1 FROM links WHERE rel = 'part_of' AND from_id = ?").get(tower.id), 'on the trip');
});
