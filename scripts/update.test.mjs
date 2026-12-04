import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseVersion, compareVersions, decide } from './update.mjs';
import { bump } from './release.mjs';
import { VERSION, UPSTREAM } from '../src/version.js';

const NOW = new Date('2026-12-10T12:00:00Z');
const rel = (tag, daysAgo = 10, body = '') => ({ tag, body, published_at: new Date(NOW - daysAgo * 86400000).toISOString() });
const d = (o) => decide({ now: NOW, current: '1.2.3', ...o });

test('version file matches package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, pkg.version);
  assert.equal(UPSTREAM, pkg.claudeHub.upstream);
});

test('versions parse and compare', () => {
  assert.deepEqual(parseVersion('v1.10.0'), [1, 10, 0]);
  assert.equal(parseVersion('1.2'), null);
  assert.equal(parseVersion('v1.2.3-beta'), null);
  assert.equal(compareVersions('v1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.2.3', 'v1.2.3'), 0);
  assert.equal(bump('1.2.3', 'patch'), '1.2.4');
  assert.equal(bump('1.2.3', 'minor'), '1.3.0');
  assert.equal(bump('1.2.3', 'major'), '2.0.0');
});

test('updates a minor release after the waiting period', () => {
  assert.deepEqual(d({ release: rel('v1.3.0') }), { action: 'update', from: 'v1.2.3', to: 'v1.3.0', reason: 'updating v1.2.3 → v1.3.0' });
});

test('skips when up to date, unreleased, or the version is unknown', () => {
  assert.equal(d({ release: rel('v1.2.3') }).action, 'skip');
  assert.equal(d({ release: rel('v1.0.0') }).action, 'skip');
  assert.equal(d({ release: null }).action, 'skip');
  assert.equal(d({ current: '1.2.3-dev', release: rel('v1.3.0') }).action, 'skip');
  assert.equal(d({ release: rel('latest') }).action, 'skip');
});

test('waits a few days, unless it is a security fix or run by hand', () => {
  assert.match(d({ release: rel('v1.2.4', 1) }).reason, /waiting 3 days/);
  assert.equal(d({ release: rel('v1.2.4', 1, 'Fixes [Security] issue') }).action, 'update');
  assert.equal(d({ release: rel('v1.2.4', 1), manual: true }).action, 'update');
  assert.equal(d({ release: rel('v1.2.4', 1), delayDays: 0 }).action, 'update');
});

test('respects off, pins and major versions', () => {
  assert.match(d({ release: rel('v1.3.0'), autoUpdate: 'OFF' }).reason, /turned off/);
  assert.equal(d({ release: rel('v1.3.0'), autoUpdate: 'off', manual: true }).action, 'update');
  assert.match(d({ release: rel('v1.3.0'), pin: '1.2' }).reason, /pinned/);
  assert.equal(d({ release: rel('v1.2.9'), pin: 'v1.2' }).action, 'update');
  assert.equal(d({ release: rel('v1.9.0'), pin: '1' }).action, 'update');
  assert.match(d({ release: rel('v2.0.0') }).reason, /major update/);
  assert.match(d({ release: rel('v2.0.0'), manual: true }).reason, /major update/);
  assert.equal(d({ release: rel('v2.0.0'), manual: true, allowMajor: true }).action, 'update');
});

test('wrangler.jsonc: owner values carried into the new upstream file', async () => {
  const { mergeWranglerConfig, carryOwnerValues } = await import('./update.mjs');
  const from = fs.readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  // What the Deploy button leaves in someone's copy: their own names and ids, and they set a zone.
  const owner = from
    .replace('"name": "claude-hub"', '"name": "sams-hub"')
    .replace(/"database_name": "[^"]*"/, '"database_name": "sams-hub-db"')
    .replace(/"database_id": "[^"]*"/, '"database_id": "1111-sam"')
    .replace(/"id": "[^"]*"/, '"id": "kv-sam"')
    .replace('"TIMEZONE": "UTC"', '"TIMEZONE": "Europe/London"');
  // The new release changes lines right next to those values, and adds a var.
  const to = from
    .replace(/"compatibility_date": "[^"]*"/, '"compatibility_date": "2027-01-15"')
    .replace('"TIMEZONE": "UTC"', '"TIMEZONE": "UTC",\n    "FEATURE_X": "on"')
    .replace('"migrations_dir": "migrations"', '"migrations_dir": "migrations",\n      "preview_database_id": "DB"');

  const merged = mergeWranglerConfig({ owner, from, to });
  assert.ok(merged);
  for (const s of ['"name": "sams-hub"', '"database_name": "sams-hub-db"', '"database_id": "1111-sam"', '"id": "kv-sam"', '"TIMEZONE": "Europe/London"', '"FEATURE_X": "on"', '"compatibility_date": "2027-01-15"', '"preview_database_id": "DB"']) {
    assert.ok(merged.includes(s), s);
  }
  assert.equal(carryOwnerValues(owner, from), owner);

  // Anything else changed by the owner: hand over to the normal merge instead of guessing.
  const customised = owner.replace('"workers_dev": true', '"workers_dev": false');
  assert.equal(mergeWranglerConfig({ owner: customised, from, to }), null);
});
