import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from './testing/sqlite-d1.js';
import { handleSetup } from './setup.js';
import { checkKey, getSettings } from './core/hub.js';
import { VERSION } from './version.js';

// Release tags relative to this build, so the test keeps working after each release.
const [MAJ, MIN] = VERSION.split('.').map(Number);
const CURRENT = `v${VERSION}`;
const MINOR_UP = `v${MAJ}.${MIN + 1}.0`;
const MAJOR_UP = `v${MAJ + 1}.0.0`;

const ORIGIN = 'https://hub.example.workers.dev';
const PASS = 'a long enough passphrase';

function env(extra = {}) {
  return { DB: new SqliteD1(), OWNER_PASSPHRASE: PASS, ...extra };
}

function post(fields, { cookie = '', origin = ORIGIN } = {}) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (origin) headers.Origin = origin;
  if (cookie) headers.Cookie = cookie;
  return new Request(`${ORIGIN}/setup`, { method: 'POST', headers, body: new URLSearchParams(fields) });
}

let latestTag = CURRENT;
const fakeFetch = async () => Response.json({ tag_name: latestTag, html_url: 'https://github.com/o/r/releases/x', published_at: '2026-12-01T00:00:00Z' });
const run = (req, e) => handleSetup(req, e, { wrongPassDelayMs: 0, fetchImpl: fakeFetch });

async function signIn(e) {
  const res = await run(post({ action: 'login', passphrase: PASS }), e);
  assert.equal(res.status, 303);
  const cookie = res.headers.get('Set-Cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Secure/);
  return cookie.split(';')[0];
}

test('an unclaimed hub only explains how to set a passphrase', async () => {
  const e = env({ OWNER_PASSPHRASE: undefined });
  for (const path of ['/', '/setup']) {
    const res = await run(new Request(ORIGIN + path), e);
    assert.equal(res.status, 503);
    assert.match(await res.text(), /OWNER_PASSPHRASE/);
  }
  // Nobody can claim it by posting.
  const res = await run(post({ action: 'login', passphrase: '' }), e);
  assert.equal(res.status, 503);
});

test('the home page says nothing about the owner', async () => {
  const res = await run(new Request(ORIGIN + '/'), env());
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.doesNotMatch(html, /mcp|key|timezone/i);
});

test('setup asks for the passphrase and rejects a wrong one', async () => {
  const e = env();
  const res = await run(new Request(`${ORIGIN}/setup`), e);
  assert.match(await res.text(), /Owner passphrase/);
  const bad = await run(post({ action: 'login', passphrase: 'nope' }), e);
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('Set-Cookie'), null);
});

test('forms from another site are refused', async () => {
  const e = env();
  const cookie = await signIn(e);
  assert.equal((await run(post({ action: 'create_key', name: 'x' }, { cookie, origin: 'https://evil.example' }), e)).status, 403);
  assert.equal((await run(post({ action: 'create_key', name: 'x' }, { cookie, origin: '' }), e)).status, 403);
});

test('signed in: shows the connector address, makes and revokes keys, saves the time zone', async () => {
  const e = env();
  const cookie = await signIn(e);

  const dash = await (await run(new Request(`${ORIGIN}/setup`, { headers: { Cookie: cookie } }), e)).text();
  assert.match(dash, new RegExp(`${ORIGIN}/mcp`));
  assert.match(dash, /No keys yet/);

  const made = await (await run(post({ action: 'create_key', name: 'iPhone Shortcuts' }, { cookie }), e)).text();
  const key = made.match(/<code id="newkey">(hub_[^<]+)<\/code>/)[1];
  assert.ok(await checkKey(e, key));
  assert.match(made, /claude mcp add --transport http/);

  const listed = await (await run(new Request(`${ORIGIN}/setup`, { headers: { Cookie: cookie } }), e)).text();
  assert.doesNotMatch(listed, new RegExp(key), 'a key is shown only once');
  const id = listed.match(/name="id" value="([^"]+)"/)[1];
  assert.equal((await run(post({ action: 'revoke_key', id }, { cookie }), e)).status, 303);
  assert.equal(await checkKey(e, key), null);

  assert.equal((await run(post({ action: 'timezone', timezone: 'Europe/Berlin' }, { cookie }), e)).status, 303);
  assert.equal((await getSettings(e.DB)).timezone, 'Europe/Berlin');
  assert.equal((await run(post({ action: 'timezone', timezone: 'Mars/Base' }, { cookie }), e)).status, 400);
});

test('actions need a session; signing out clears it', async () => {
  const e = env();
  const res = await run(post({ action: 'create_key', name: 'x' }), e);
  assert.equal(res.status, 401);
  const cookie = await signIn(e);
  const out = await run(post({ action: 'logout' }, { cookie }), e);
  assert.match(out.headers.get('Set-Cookie'), /Max-Age=0/);
});

test('weak passphrases get a warning', async () => {
  const e = env({ OWNER_PASSPHRASE: 'short' });
  const res = await run(post({ action: 'login', passphrase: 'short' }), e);
  const cookie = res.headers.get('Set-Cookie').split(';')[0];
  const dash = await (await run(new Request(`${ORIGIN}/setup`, { headers: { Cookie: cookie } }), e)).text();
  assert.match(dash, /shorter than 12/);
});

test('updates: shows the version, a newer release, and saves the GitHub copy', async () => {
  const e = env();
  const cookie = await signIn(e);
  const get = async () => (await run(new Request(`${ORIGIN}/setup`, { headers: { Cookie: cookie } }), e)).text();

  latestTag = CURRENT;
  assert.match(await get(), /up to date/);

  latestTag = MINOR_UP;
  await e.DB.prepare("DELETE FROM hub_settings WHERE key = 'update_check'").run();
  let html = await get();
  assert.ok(html.includes(`<b>${MINOR_UP}</b> is available`));
  assert.match(html, /add your GitHub copy below/);

  assert.equal((await run(post({ action: 'repo', repo: 'https://github.com/sam/claude-hub.git' }, { cookie }), e)).status, 303);
  html = await get();
  assert.ok(html.includes('href="https://github.com/sam/claude-hub/actions/workflows/update.yml"'));
  assert.equal((await run(post({ action: 'repo', repo: 'https://evil.example/x/y' }, { cookie }), e)).status, 400);

  latestTag = MAJOR_UP;
  await e.DB.prepare("DELETE FROM hub_settings WHERE key = 'update_check'").run();
  assert.match(await get(), /major update/);
  latestTag = CURRENT;
});
