// The intake pages: /books/intake and /media/intake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1, FREE_QUERY_LIMIT } from '../testing/sqlite-d1.js';
import { handleSetup } from '../setup.js';
import { handleApp } from './index.js';
import { fieldKey } from './intake.js';
import { POPULAR_BOOKS } from '../domains/books/popular.js';
import { POPULAR_MEDIA } from '../domains/media/popular.js';
import { titleKey } from '../domains/books/index.js';
import { normalizeName } from '../domains/media/util.js';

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
function post(e, path, fields, cookie, origin = ORIGIN) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie };
  if (origin) headers.Origin = origin;
  return handleApp(new Request(ORIGIN + path, { method: 'POST', headers, body: new URLSearchParams(fields) }), e);
}
const rows = async (e, domain, type) => (await e.DB.prepare('SELECT id, data FROM records WHERE domain = ? AND type = ?').bind(domain, type).all()).results
  .map((r) => ({ id: r.id, ...JSON.parse(r.data) }));
const bk = (title) => fieldKey(titleKey(title));
const mk = (kind, name) => fieldKey(`${kind} ${normalizeName(name)}`);

test('popular lists: about 100 each, grouped, with unique keys and complete details', () => {
  const books = POPULAR_BOOKS.flatMap((g) => g.books);
  assert.ok(POPULAR_BOOKS.length >= 8 && books.length >= 90 && books.length <= 120);
  assert.equal(new Set(books.map((b) => bk(b.title))).size, books.length);
  for (const b of books) {
    assert.ok(b.title && b.author && Number.isInteger(b.year) && b.pages > 0 && b.genres.length, b.title);
    for (const g of b.genres) assert.equal(g, g.toLowerCase());
  }
  const media = POPULAR_MEDIA.flatMap((g) => g.titles);
  assert.ok(POPULAR_MEDIA.length >= 8 && media.length >= 90 && media.length <= 120);
  assert.equal(new Set(media.map((t) => mk(t.kind, t.name))).size, media.length);
  assert.ok(media.some((t) => t.kind === 'tv') && media.some((t) => t.kind === 'movie'));
  for (const t of media) {
    assert.ok(t.name && ['movie', 'tv'].includes(t.kind) && Number.isInteger(t.year) && t.runtime_min > 0 && t.genres.length, t.name);
    if (t.kind === 'tv') assert.ok(t.seasons >= 1, t.name);
  }
});

test('books intake: owner only, grouped by genre, linked from /books', async () => {
  const e = env();
  assert.match(await (await get(e, '/books/intake')).text(), /Owner passphrase/);
  const cookie = await signIn(e);
  assert.match(await (await get(e, '/books', cookie)).text(), /href="\/books\/intake"/);
  const res = await get(e, '/books/intake', cookie);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<a href="\/books" aria-current="page">/, 'the Books tab stays highlighted');
  for (const g of POPULAR_BOOKS) assert.ok(html.includes(`id="g-${g.id}"`), g.name);
  assert.equal((html.match(/<li class="pick">/g) || []).length, 100);
  assert.ok(html.includes('Harry Potter and the Sorcerer&#39;s Stone'), 'titles are escaped');
  assert.ok(html.includes(`name="s.${bk('Dune')}" value="recent"`));
  assert.ok(html.includes(`name="r.${bk('Dune')}"`));
  assert.equal((await post(e, '/books/intake', { action: 'save' }, cookie, 'https://evil.example')).status, 403);
});

test('books intake: one save adds read and to-read books, updates what is there, and stays within the query limit', async () => {
  const e = env();
  const cookie = await signIn(e);
  // Already in the library: Dune on the list, Piranesi finished with a rating, plus a sequel that must not match "Dune".
  await post(e, '/books', { action: 'add', title: 'Dune', status: 'to_read' }, cookie);
  await post(e, '/books', { action: 'add', title: 'Dune Messiah', status: 'to_read' }, cookie);
  await post(e, '/books', { action: 'add', title: 'Piranesi', author: 'Susanna Clarke', status: 'finished', rating: '7' }, cookie);

  let html = await (await get(e, '/books/intake', cookie)).text();
  assert.ok(html.includes(`name="s.${bk('Dune')}" value="want" checked`), 'Dune shows as on the list');
  assert.ok(!html.includes(`name="s.${bk('Piranesi')}"`), 'a finished book shows its status, not the choices');
  assert.match(html, /In your library<\/span>Finished/);
  assert.ok(html.includes(`name="r.${bk('Piranesi')}" aria-label="Rate Piranesi"><option value="">Rating</option>`));
  assert.match(html, /<option value="7" selected>/);

  const fields = {
    action: 'save',
    [`s.${bk('Dune')}`]: 'recent', [`r.${bk('Dune')}`]: '9', // on the list -> read
    [`s.${bk('1984')}`]: 'earlier', [`r.${bk('1984')}`]: '8',
    [`s.${bk('The Hobbit')}`]: 'recent',
    [`s.${bk('Project Hail Mary')}`]: 'want',
    [`s.${bk('Gone Girl')}`]: 'want', [`r.${bk('Gone Girl')}`]: '3', // a rating on a to-read book is ignored
    [`r.${bk('Sapiens')}`]: '6', // a rating alone counts as read
    [`s.${bk('Piranesi')}`]: 'want', [`r.${bk('Piranesi')}`]: '9', // finished stays finished; rating changes
    [`s.${bk('Educated')}`]: '',
  };
  const before = e.DB.queries;
  const res = await post(e, '/books/intake', fields, cookie);
  const used = e.DB.queries - before;
  assert.equal(res.status, 200);
  assert.ok(used <= 6, `save + page used ${used} queries`);
  assert.ok(used < FREE_QUERY_LIMIT);
  html = await res.text();
  assert.match(html, /<div class="flash" role="status">Added 4 read, 2 to read\. Updated 1 rating\.<\/div>/);

  const books = await rows(e, 'books', 'book');
  const by = (t) => books.filter((b) => b.title === t);
  assert.equal(by('Dune').length, 1, 'not duplicated');
  assert.equal(books.length, 3 + 5);
  const dune = by('Dune')[0];
  assert.equal(dune.status, 'finished');
  assert.equal(dune.rating, 9);
  assert.match(dune.finished_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(dune.date_estimated, true);
  assert.equal(dune.author, 'Frank Herbert', 'details filled in from the list');
  assert.equal(dune.pages, 617);
  assert.ok(dune.genres.includes('sci-fi'));
  assert.equal(by('Dune Messiah')[0].status, 'to_read', 'a sequel is not taken for Dune');

  const orwell = by('1984')[0];
  assert.equal(orwell.status, 'finished');
  assert.equal(orwell.rating, 8);
  assert.equal(orwell.finished_date, undefined, 'a while ago: no date, so not in this year');
  assert.ok(orwell.tags.includes('read before hub'));
  assert.equal(orwell.author, 'George Orwell');

  assert.equal(by('The Hobbit')[0].rating, undefined);
  assert.equal(by('Project Hail Mary')[0].status, 'to_read');
  assert.equal(by('Gone Girl')[0].status, 'to_read');
  assert.equal(by('Gone Girl')[0].rating, undefined);
  assert.equal(by('Sapiens')[0].status, 'finished');
  assert.equal(by('Sapiens')[0].rating, 6);
  assert.equal(by('Piranesi')[0].status, 'finished');
  assert.equal(by('Piranesi')[0].rating, 9);
  assert.equal(by('Educated').length, 0);

  // The page shows the saved state, and this year's count only has the "recently" books.
  assert.match(html, /In your library<\/span>Finished around/);
  assert.match(html, /In your library<\/span>Read before the hub/);
  const main = await (await get(e, '/books', cookie)).text();
  assert.match(main, /3 books finished this year/);

  // Saving the same form again changes nothing.
  const again = await (await post(e, '/books/intake', { ...fields, [`s.${bk('Dune')}`]: '', [`s.${bk('1984')}`]: '', [`s.${bk('The Hobbit')}`]: '', [`s.${bk('Project Hail Mary')}`]: 'want', [`s.${bk('Gone Girl')}`]: 'want' }, cookie)).text();
  assert.match(again, /Nothing new to save/);
  assert.equal((await rows(e, 'books', 'book')).length, 8);
});

test('books intake: a bad rating is shown as a problem, nothing saved', async () => {
  const e = env();
  const cookie = await signIn(e);
  const res = await post(e, '/books/intake', { action: 'save', [`s.${bk('Dune')}`]: 'recent', [`r.${bk('Dune')}`]: '11' }, cookie);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /role="alert"/);
  assert.equal((await rows(e, 'books', 'book')).length, 0);
});

test('media intake: grouped titles, linked from /media', async () => {
  const e = env();
  assert.match(await (await get(e, '/media/intake')).text(), /Owner passphrase/);
  const cookie = await signIn(e);
  assert.match(await (await get(e, '/media', cookie)).text(), /href="\/media\/intake"/);
  const html = await (await get(e, '/media/intake', cookie)).text();
  assert.match(html, /<a href="\/media" aria-current="page">/);
  for (const g of POPULAR_MEDIA) assert.ok(html.includes(`id="g-${g.id}"`), g.name);
  assert.equal((html.match(/<li class="pick">/g) || []).length, 100);
  assert.ok(html.includes(`name="s.${mk('tv', 'Breaking Bad')}" value="watching"`), 'shows can be in progress');
  assert.ok(!html.includes(`name="s.${mk('movie', 'Inception')}" value="watching"`), 'movies cannot');
});

test('media intake: one save adds seen, watching and watchlist titles without logging viewings', async () => {
  const e = env();
  const cookie = await signIn(e);
  await post(e, '/media', { action: 'add', title: 'Severance', kind: 'tv', status: 'watchlist' }, cookie);
  await post(e, '/media', { action: 'add', title: 'Arrival', kind: 'movie', status: 'finished', rating: '9' }, cookie);
  await post(e, '/media', { action: 'add', title: 'The Office', kind: 'tv', status: 'watching' }, cookie);

  let html = await (await get(e, '/media/intake', cookie)).text();
  assert.ok(html.includes(`name="s.${mk('tv', 'Severance')}" value="want" checked`));
  assert.ok(!html.includes(`name="s.${mk('tv', 'The Office')}"`));
  assert.match(html, /In your library<\/span>Watching/);
  const watchesBefore = (await rows(e, 'media', 'watch')).length;

  const fields = {
    action: 'save',
    [`s.${mk('tv', 'Severance')}`]: 'recent', [`r.${mk('tv', 'Severance')}`]: '10',
    [`s.${mk('movie', 'Inception')}`]: 'earlier', [`r.${mk('movie', 'Inception')}`]: '8',
    [`s.${mk('movie', 'The Matrix')}`]: 'recent',
    [`s.${mk('tv', 'Breaking Bad')}`]: 'watching',
    [`s.${mk('movie', 'Up')}`]: 'want',
    [`s.${mk('movie', 'Inception')}x`]: 'recent', // unknown fields are ignored
    [`r.${mk('tv', 'The Office')}`]: '9', // rating an in-progress show
  };
  const before = e.DB.queries;
  const res = await post(e, '/media/intake', fields, cookie);
  const used = e.DB.queries - before;
  assert.equal(res.status, 200);
  assert.ok(used <= 6, `save + page used ${used} queries`);
  html = await res.text();
  assert.match(html, /Added 3 seen, 1 watching, 1 to watch\. Updated 1 rating\./);

  const titles = await rows(e, 'media', 'title');
  const by = (n) => titles.filter((t) => t.name === n);
  assert.equal(titles.length, 3 + 4);
  assert.equal(by('Severance').length, 1);
  const sev = by('Severance')[0];
  assert.equal(sev.status, 'finished');
  assert.equal(sev.rating, 10);
  assert.equal(sev.date_estimated, true);
  assert.match(sev.finished_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(sev.seasons, 2);
  assert.ok(sev.genres.includes('sci-fi'));
  const inc = by('Inception')[0];
  assert.equal(inc.kind, 'movie');
  assert.equal(inc.year, 2010);
  assert.equal(inc.runtime_min, 148);
  assert.equal(inc.finished_date, undefined);
  assert.ok(inc.tags.includes('seen before hub'));
  assert.equal(inc.rating, 8);
  assert.equal(by('Breaking Bad')[0].status, 'watching');
  assert.ok(by('Breaking Bad')[0].started_date);
  assert.equal(by('Up')[0].status, 'watchlist');
  assert.equal(by('The Office')[0].status, 'watching');
  assert.equal(by('The Office')[0].rating, 9);
  for (const n of ['Severance', 'Inception', 'The Matrix', 'Breaking Bad', 'Up']) assert.equal(by(n)[0].watch_count, undefined, 'no viewings invented');
  assert.equal((await rows(e, 'media', 'watch')).length, watchesBefore);
});

test('a wrong passphrase keeps the page being signed in to', async () => {
  const e = env();
  const res = await handleSetup(new Request(`${ORIGIN}/setup`, {
    method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ action: 'login', passphrase: 'wrong one', next: '/books/intake' }),
  }), e, { wrongPassDelayMs: 0 });
  const html = await res.text();
  assert.match(html, /Wrong passphrase/);
  assert.match(html, /name="next" value="\/books\/intake"/);
});
