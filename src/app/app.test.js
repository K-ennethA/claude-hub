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

const record = async (e, domain, id) => {
  const r = await e.DB.prepare('SELECT data FROM records WHERE domain = ? AND id = ?').bind(domain, id).first();
  return r && JSON.parse(r.data);
};

test('books: edit a book (rename, clear fields, only what changed) and delete it', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  await post(e, '/books', { action: 'add', title: 'Dune', author: 'Frank Herbert', pages: '600', status: 'reading' }, cookie);
  await post(e, '/books', { action: 'add', title: "Ender's Game", author: 'Orson Scott Card', status: 'to_read' }, cookie);
  let html = await (await get(e, '/books', cookie)).text();
  const id = /name="action" value="edit"><input type="hidden" name="id" value="([^"]+)">\s*<div class="wide"><label for="be-title-[^"]+">Title<\/label><input [^>]*value="Dune"/.exec(html)[1];
  assert.match(html, /<details class="more" style="width:100%"><summary>Edit or delete<span class="sr"> Dune<\/span>/, 'folded away by default');
  // A name with an apostrophe still asks before deleting (the text is a JSON string in the handler).
  assert.ok(html.includes('return confirm(&#34;Delete Ender&#39;s Game? You can get it back by asking Claude to \\&#34;undo that\\&#34;.&#34;)'));

  // Fill in genres, notes and a rating first, then rename and clear some of it.
  let res = await post(e, '/books', { action: 'edit', id, title: 'Dune', author: 'Frank Herbert', pages: '600', status: 'reading', rating: '9', genres: 'sci-fi, classic', notes: 'Read with Sam\r\nslow start' }, cookie);
  assert.equal(res.headers.get('Location'), '/books#reading');
  let saved = await record(e, 'books', id);
  assert.equal(saved.rating, 9);
  assert.deepEqual(saved.genres, ['sci-fi', 'classic']);
  assert.equal(saved.notes, 'Read with Sam\nslow start');
  html = await (await get(e, '/books', cookie)).text();
  assert.ok(html.includes('value="sci-fi, classic"') && html.includes('>Read with Sam\nslow start</textarea>'), 'the form starts with what is saved');

  const before = (await e.DB.prepare('SELECT COUNT(*) n FROM changes').first()).n;
  await post(e, '/books', { action: 'edit', id, title: 'Dune', author: 'Frank Herbert', pages: '600', status: 'reading', rating: '9', genres: 'sci-fi, classic', notes: 'Read with Sam\nslow start' }, cookie);
  assert.equal((await e.DB.prepare('SELECT COUNT(*) n FROM changes').first()).n, before, 'nothing changed, nothing written');

  res = await post(e, '/books', { action: 'edit', id, title: 'Dune Messiah', author: '', pages: '256', status: 'finished', rating: '', genres: '', notes: '' }, cookie);
  assert.equal(res.headers.get('Location'), '/books#finished');
  saved = await record(e, 'books', id);
  assert.equal(saved.title, 'Dune Messiah');
  assert.equal(saved.pages, 256);
  assert.equal(saved.status, 'finished');
  assert.ok(saved.finished_date);
  for (const k of ['author', 'rating', 'notes']) assert.equal(saved[k], undefined, `${k} cleared`);
  assert.deepEqual(saved.genres || [], []);

  // Delete, back on the section it was in.
  res = await post(e, '/books', { action: 'delete', id, from: 'finished' }, cookie);
  assert.equal(res.headers.get('Location'), '/books#finished');
  assert.equal(await record(e, 'books', id), null);
  res = await post(e, '/books', { action: 'edit', id, title: 'Ghost' }, cookie);
  assert.match(await res.text(), /no longer in your library/);
});

test('shows and movies: edit a title and delete it with its watches', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  await post(e, '/media', { action: 'add', title: 'Severance', kind: 'tv', status: 'watching', platform: 'Apple TV+' }, cookie);
  await post(e, '/media', { action: 'add', title: 'Arrival', kind: 'movie', status: 'finished', rating: '9' }, cookie);
  let html = await (await get(e, '/media', cookie)).text();
  const editId = (name) => new RegExp(`name="action" value="edit"><input type="hidden" name="id" value="([^"]+)">\\s*<div class="wide"><label for="me-name-[^"]+">Name</label><input [^>]*value="${name}"`).exec(html)?.[1];
  const id = editId('Severance');
  assert.ok(id);
  assert.ok(editId('Arrival'), 'a watched movie can be edited from Recently watched');
  assert.equal(html.match(/<summary>Edit or delete/g).length, 2, 'one form per title');

  // Log two episodes, then edit: rename, change kind/year/status/rating/genres, clear platform and notes.
  await post(e, '/media', { action: 'episode', id, season: '1', episode: '1' }, cookie);
  await post(e, '/media', { action: 'episode', id, season: '1', episode: '2' }, cookie);
  let res = await post(e, '/media', { action: 'edit', id, name: 'Severance', kind: 'tv', year: '2022', status: 'watching', rating: '', genres: 'thriller, sci-fi', platform: 'Apple TV+', notes: 'Office horror' }, cookie);
  assert.equal(res.headers.get('Location'), '/media#watching');
  let saved = await record(e, 'media', id);
  assert.equal(saved.year, 2022);
  assert.deepEqual(saved.genres, ['thriller', 'sci-fi']);
  assert.equal(saved.notes, 'Office horror');
  assert.equal(saved.platform, 'Apple TV+');

  res = await post(e, '/media', { action: 'edit', id, name: 'Severance (US)', kind: 'tv', year: '2022', status: 'paused', rating: '8', genres: 'thriller, sci-fi', platform: '', notes: '' }, cookie);
  assert.equal(res.headers.get('Location'), '/media#watching');
  saved = await record(e, 'media', id);
  assert.equal(saved.name, 'Severance (US)');
  assert.equal(saved.status, 'paused');
  assert.equal(saved.rating, 8);
  assert.equal(saved.platform, undefined, 'platform cleared');
  assert.ok(!saved.notes, 'notes cleared');

  // The delete button says what goes with it.
  html = await (await get(e, '/media', cookie)).text();
  assert.ok(html.includes('Delete Severance (US) and its 2 watch logs? You can get them back by asking Claude to \\&#34;undo that\\&#34;.'));
  res = await post(e, '/media', { action: 'delete', id, from: 'paused' }, cookie);
  assert.equal(res.headers.get('Location'), '/media#watching');
  assert.equal(await record(e, 'media', id), null);
  const left = await e.DB.prepare("SELECT COUNT(*) n FROM records WHERE domain = 'media' AND type = 'watch'").first();
  assert.equal(left.n, 1, 'its watches go with it (Arrival keeps its own)');
  assert.match(await (await get(e, '/media', cookie)).text(), /Arrival/);

  // "Undo that" (the owner's last change) brings the title back with its watches, as the confirm says.
  const { Store } = await import('../core/store.js');
  const { lastChange, undoChange } = await import('../core/changes.js');
  await undoChange(new Store(e.DB).forCall('undo'), await lastChange(e.DB));
  assert.equal((await record(e, 'media', id)).name, 'Severance (US)');
  assert.equal((await e.DB.prepare("SELECT COUNT(*) n FROM records WHERE domain = 'media' AND type = 'watch'").first()).n, 3);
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

test('kitchen: edit a recipe (rename, ingredients, clear fields) and delete it with its cook logs', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  await post(e, '/kitchen', { action: 'recipe_add', name: 'Chili', ingredients: '2 lb ground beef\n1 onion', time_min: '75', cuisine: 'american', tags: 'one pot, meal prep' }, cookie);
  let html = await (await get(e, '/kitchen', cookie)).text();
  const id = /name="action" value="recipe_edit"><input type="hidden" name="id" value="([^"]+)"/.exec(html)[1];
  assert.ok(html.includes('>2 lb ground beef\n1 onion</textarea>'), 'the form starts with what is saved');
  assert.ok(html.includes('value="one pot, meal prep"'));

  let res = await post(e, '/kitchen', {
    action: 'recipe_edit', id, name: 'Beef chili', ingredients: '2 lb ground beef\n1 onion\n2 cans kidney beans', steps: 'Brown the beef\nSimmer 1 hour',
    time_min: '90', servings: '6', cuisine: 'tex-mex', tags: '', notes: 'Better the next day',
  }, cookie);
  assert.equal(res.headers.get('Location'), '/kitchen#recipes');
  const r = await e.DB.prepare("SELECT data FROM records WHERE domain = 'food' AND id = ?").bind(id).first();
  const saved = JSON.parse(r.data);
  assert.equal(saved.name, 'Beef chili');
  assert.deepEqual(saved.ingredients, ['2 lb ground beef', '1 onion', '2 cans kidney beans']);
  assert.deepEqual(saved.steps, ['Brown the beef', 'Simmer 1 hour']);
  assert.equal(saved.time_min, 90);
  assert.equal(saved.servings, 6);
  assert.deepEqual(saved.cuisine, ['tex-mex']);
  assert.deepEqual(saved.tags || [], [], 'an emptied field clears');
  assert.equal(saved.notes, 'Better the next day');
  assert.ok(saved.keys.some((k) => /bean/.test(k)), 'grocery keys follow the new ingredients');

  // Delete, with its cook logs.
  await post(e, '/kitchen', { action: 'cooked', recipe: id, rating: '8' }, cookie);
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /Delete Beef chili and its 1 cook log\? This cannot be undone\./);
  res = await post(e, '/kitchen', { action: 'recipe_remove', id }, cookie);
  assert.equal(res.headers.get('Location'), '/kitchen#recipes');
  const left = await e.DB.prepare("SELECT COUNT(*) n FROM records WHERE domain = 'food' AND type IN ('recipe', 'cook')").first();
  assert.equal(left.n, 0);

  // Editing a recipe that is gone says so instead of failing.
  res = await post(e, '/kitchen', { action: 'recipe_edit', id, name: 'Ghost' }, cookie);
  assert.match(await res.text(), /no longer exists/);
});

test('sharing: a private link shows the plan and list, takes requests, and can be revoked', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  await post(e, '/kitchen', { action: 'recipe_add', name: 'Sopes', ingredients: '1 lb ground beef\n1 onion' }, cookie);
  await post(e, '/kitchen', { action: 'plan_add', date: '2030-01-01', recipe: 'Sopes' }, cookie);
  await post(e, '/kitchen', { action: 'grocery_add', item: 'milk' }, cookie);

  // Making a link shows it once, on the page itself (no redirect, so it is not in a URL).
  let res = await post(e, '/kitchen', { action: 'share_create', name: 'Mom <3', can_edit: '1' }, cookie);
  assert.equal(res.status, 200);
  let html = await res.text();
  const href = /<code id="share-url">([^<]+)<\/code>/.exec(html)[1];
  assert.ok(href.startsWith(`${ORIGIN}/s/`));
  const path = new URL(href).pathname;
  const token = path.slice(3);
  assert.ok(html.includes('Link for Mom &#60;3'));
  const rows = (await e.DB.prepare("SELECT data FROM records WHERE domain = 'shares'").all()).results;
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].data.includes(token), 'only a hash of the token is stored');

  // Without the owner's cookie, the link opens the shared page and nothing else.
  res = await get(e, path);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Referrer-Policy'), 'same-origin', 'the link never leaks to other sites, and forms keep their Origin');
  html = await res.text();
  assert.match(html, /Shared with Mom &#60;3/);
  assert.match(html, /<b>milk<\/b>/);
  assert.ok(!html.includes('href="/setup"') && !html.includes('href="/kitchen"'), 'no way into the owner pages');
  assert.equal((await get(e, '/s/' + 'x'.repeat(32))).status, 404);
  assert.equal((await get(e, '/s/short')).status, 404);
  assert.match(await (await get(e, '/kitchen')).text(), /Owner passphrase/, 'the link is not a sign-in');

  // They tick off milk, add eggs, and ask for something.
  const milk = /name="id" value="(gr_[^"]+)"/.exec(html)[1];
  res = await post(e, path, { action: 'check', id: milk });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), `${path}#groceries`);
  await post(e, path, { action: 'add', item: 'eggs' });
  await post(e, path, { action: 'request', text: 'Tacos on Friday?' });
  assert.equal((await post(e, path, { action: 'request', text: 'x' }, undefined, 'https://evil.example')).status, 403);
  assert.equal((await post(e, path, { action: 'request', text: '  ' })).status, 400);

  // The owner sees it all, and answers.
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /Requests \(1\)/);
  assert.match(html, /<b>Tacos on Friday\?<\/b>/);
  assert.match(html, /added by Mom &#60;3/);
  const rq = /name="action" value="request_resolve"><input type="hidden" name="id" value="(rq_[^"]+)"/.exec(html)[1];
  await post(e, '/kitchen', { action: 'request_resolve', id: rq, status: 'done', reply: 'Yes!' }, cookie);
  html = await (await get(e, path)).text();
  assert.match(html, /Tacos on Friday\?/);
  assert.match(html, /class="reply">Yes!/);

  // A view-only link cannot change the list.
  res = await post(e, '/kitchen', { action: 'share_create', name: 'Sam' }, cookie);
  const viewPath = new URL(/<code id="share-url">([^<]+)<\/code>/.exec(await res.text())[1]).pathname;
  html = await (await get(e, viewPath)).text();
  assert.ok(!html.includes('value="check"'));
  assert.equal((await post(e, viewPath, { action: 'add', item: 'cake' })).status, 403);
  assert.equal((await post(e, viewPath, { action: 'request', text: 'More veggies' })).status, 303);

  // Revoked links stop working.
  html = await (await get(e, '/kitchen', cookie)).text();
  for (const id of html.matchAll(/name="action" value="share_revoke"><input type="hidden" name="id" value="(sh_[^"]+)"/g)) {
    await post(e, '/kitchen', { action: 'share_revoke', id: id[1] }, cookie);
  }
  assert.equal((await get(e, path)).status, 404);
  assert.equal((await post(e, path, { action: 'add', item: 'x' })).status, 404);
});

test('imports: a big export goes in pieces, each inside the query budget, and the page continues without JavaScript', async () => {
  const { ROWS_PER_REQUEST } = await import('./imports.js');
  const { Store } = await import('../core/store.js');
  const e = env();
  const { cookie } = await signIn(e);
  const html = await (await get(e, '/books/import', cookie)).text();
  assert.match(html, /enctype="multipart\/form-data"/);
  assert.match(html, /Goodreads/);
  assert.match(await (await get(e, '/media/import', cookie)).text(), /diary\.csv/);

  const header = 'Book Id,Title,Author,ISBN,ISBN13,My Rating,Binding,Number of Pages,Original Publication Year,Date Read,Date Added,Bookshelves,Exclusive Shelf,Read Count';
  const lines = [header];
  const n = ROWS_PER_REQUEST * 2 + 30;
  for (let i = 1; i <= n; i++) lines.push(`${i},"Generic Book ${i}, Part ${i % 7}",Author ${i % 40},,,${i % 6},Paperback,${200 + i},${1950 + (i % 70)},2024/01/${String(1 + (i % 28)).padStart(2, '0')},2023/12/01,"${i % 3 ? 'fantasy' : 'mystery, owned'}",${i % 4 ? 'read' : 'to-read'},1`);
  const file = new File([lines.join('\n')], 'goodreads_library_export.csv', { type: 'text/csv' });
  const send = (fields) => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    body.set('file', file);
    return handleApp(new Request(`${ORIGIN}/books/import`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie }, body }), e);
  };

  let fields = { action: 'import', offset: '0' };
  let pieces = 0;
  for (;;) {
    const q0 = e.DB.queries;
    const res = await send(fields);
    assert.equal(res.status, 200);
    assert.ok(e.DB.queries - q0 <= 25, `${e.DB.queries - q0} queries in one piece`);
    const page = await res.text();
    pieces++;
    if (/data-done="1"/.test(page)) {
      assert.equal(/Import finished.<\/b> ([^<]*?) <a/.exec(page)?.[1], `${n} books: ${n} added.`);
      break;
    }
    // The next piece's form works without JavaScript: the same fields, plus the file again.
    assert.match(page, /Pick the same file again/);
    const state = /data-state="([^"]+)"/.exec(page)[1].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(c));
    fields = { action: 'import', ...Object.fromEntries(new URLSearchParams(state)) };
  }
  assert.equal(pieces, 3);
  const store = new Store(e.DB);
  assert.equal((await store.list('books', { type: 'book', all: true, fields: [] })).length, n);

  // A file that is not an export is refused on the page.
  const bad = new FormData();
  bad.set('action', 'import');
  bad.set('file', new File(['Name,Calories\nToast,90\n'], 'food.csv'));
  const res = await handleApp(new Request(`${ORIGIN}/books/import`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie }, body: bad }), e);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /doesn&#39;t look like|doesn't look like/);
});

test('kitchen: potential deals and swap ideas, taken or dismissed from the page', async () => {
  const e = env();
  const { cookie } = await signIn(e);
  const { Store } = await import('../core/store.js');
  const { runTool } = await import('../core/tools.js');
  const { TOOLS } = await import('../registry.js');
  const now = () => new Date();
  const ctx = { store: new Store(e.DB, { device: 'claude', now }), device: 'claude', timeZone: 'America/Los_Angeles', now };
  const call = (name, args) => runTool(TOOLS.get(name), args, ctx);
  await call('kitchen_save_deals', { store: 'Superior', deals: ['Pork Loin Center Cut Chops | $2.99 lb', 'Beef Tripe | $1.99 lb', 'Superior Ranch Ground Beef 85% | $7.69 ea'] });
  await call('kitchen_suggest_swaps', { suggest: [{ day: 'today', meal: 'dinner', text: 'Pork chops with rice instead', deal: 'Superior: $2.99 lb' }] });

  let html = await (await get(e, '/kitchen', cookie)).text();
  assert.match(html, /Potential deals/);
  assert.match(html, /<b>Pork Loin Center Cut Chops<\/b>/);
  assert.doesNotMatch(html, /<b>Beef Tripe<\/b>/, 'offal is not a meat deal');
  assert.match(html, /Priced per item, so not compared by weight: Superior Ranch Ground Beef 85%/);
  assert.match(html, /You could swap/);
  assert.match(html, /Pork chops with rice instead/);
  const id = /name="action" value="swap_resolve"><input type="hidden" name="id" value="(sw_[^"]+)"/.exec(html)[1];
  const res = await post(e, '/kitchen', { action: 'swap_resolve', id, status: 'dismissed' }, cookie);
  assert.equal(res.headers.get('Location'), '/kitchen#plan');
  html = await (await get(e, '/kitchen', cookie)).text();
  assert.doesNotMatch(html, /You could swap/);
});
