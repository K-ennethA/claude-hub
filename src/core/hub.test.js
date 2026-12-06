import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1, migrationFiles, readMigration } from '../testing/sqlite-d1.js';
import { MIGRATIONS, ensureSchema, splitSql } from './schema.js';
import { createKey, listKeys, revokeKey, checkKey, makeSession, checkSession, getSettings, setSetting, timeZoneOf, validTimeZone } from './hub.js';

const norm = (sql) => splitSql(sql).map((s) => s.replace(/\s+/g, ' '));

test('schema.js matches the migration files', () => {
  assert.deepEqual(MIGRATIONS.map((m) => m.name), migrationFiles());
  for (const m of MIGRATIONS) assert.deepEqual(norm(m.sql), norm(readMigration(m.name)), m.name);
});

test('ensureSchema builds an empty database and is safe to repeat', async () => {
  const db = new SqliteD1({ migrate: false });
  assert.deepEqual(await ensureSchema(db), ['0001_records.sql', '0002_hub.sql', '0003_foundation.sql', '0004_reads.sql', '0005_links.sql', '0006_food.sql', '0007_external_ids.sql', '0008_changes.sql']);
  assert.deepEqual(await ensureSchema(db), []);
  await db.prepare("INSERT INTO hub_settings (key, value) VALUES ('a', 'b')").run();
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM records').first()).n, 0);
});

test('ensureSchema only adds what wrangler has not applied', async () => {
  // A hub first set up with `wrangler d1 migrations apply`, before 0002 existed.
  const db = new SqliteD1({ migrate: false });
  db.db.exec(readMigration('0001_records.sql'));
  db.db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP); INSERT INTO d1_migrations (name) VALUES ('0001_records.sql');");
  assert.deepEqual(await ensureSchema(db), ['0002_hub.sql', '0003_foundation.sql', '0004_reads.sql', '0005_links.sql', '0006_food.sql', '0007_external_ids.sql', '0008_changes.sql']);
});

test('keys: created once, checked by hash, revocable', async () => {
  const db = new SqliteD1();
  const env = { DB: db };
  const k = await createKey(db, '  iPhone Shortcuts ');
  assert.match(k.key, /^hub_[A-Za-z0-9_-]{32}$/);
  assert.equal(k.name, 'iPhone Shortcuts');
  const stored = await db.prepare('SELECT * FROM hub_keys').first();
  assert.notEqual(stored.hash, k.key);
  assert.ok(!JSON.stringify(stored).includes(k.key));

  assert.deepEqual(await checkKey(env, k.key, new Date('2026-12-03T10:00:00Z')), { id: k.id, name: 'iPhone Shortcuts' });
  assert.equal((await listKeys(db))[0].last_used_at, '2026-12-03T10:00:00.000Z');
  assert.equal(await checkKey(env, k.key + 'x'), null);
  assert.equal(await checkKey(env, 'not-a-key'), null);
  assert.equal(await checkKey(env, ''), null);

  assert.equal(await revokeKey(db, k.id), true);
  assert.equal(await checkKey(env, k.key), null);
});

test('keys: the HUB_API_KEY secret still works', async () => {
  const env = { DB: new SqliteD1(), HUB_API_KEY: 'legacy-secret' };
  assert.deepEqual(await checkKey(env, 'legacy-secret'), { id: 'env', name: 'HUB_API_KEY' });
  assert.equal(await checkKey(env, 'legacy-secreT'), null);
});

test('owner session: signed, expires, dies when the passphrase changes', async () => {
  const now = new Date('2026-12-03T10:00:00Z');
  const s = await makeSession('correct horse battery', now);
  assert.equal(await checkSession('correct horse battery', s, now), true);
  assert.equal(await checkSession('another passphrase!!', s, now), false);
  assert.equal(await checkSession('correct horse battery', s, new Date('2026-12-04T10:00:00Z')), false);
  const [exp, sig] = s.split('.');
  assert.equal(await checkSession('correct horse battery', `${Number(exp) + 1000}.${sig}`, now), false);
  assert.equal(await checkSession('correct horse battery', 'garbage', now), false);
});

test('time zone: setup page choice, then TIMEZONE var, then UTC', async () => {
  const db = new SqliteD1();
  assert.equal(timeZoneOf(await getSettings(db), { TIMEZONE: 'America/Los_Angeles' }), 'America/Los_Angeles');
  await setSetting(db, 'timezone', 'Europe/London');
  assert.equal(timeZoneOf(await getSettings(db), { TIMEZONE: 'America/Los_Angeles' }), 'Europe/London');
  assert.equal(timeZoneOf({}, { TIMEZONE: 'Not/AZone' }), 'UTC');
  assert.equal(validTimeZone('Asia/Tokyo'), true);
  assert.equal(validTimeZone('<script>'), false);
});
