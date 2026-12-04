import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from '../testing/sqlite-d1.js';
import { updateStatus, isNewer, isMajorJump, normalizeRepoUrl } from './updates.js';

function fakeGitHub(tag, { status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (status !== 200) return new Response('{}', { status });
    return Response.json({ tag_name: tag, html_url: `https://github.com/o/r/releases/tag/${tag}`, published_at: '2026-12-01T00:00:00Z' });
  };
  return { fetchImpl, calls };
}

test('version comparisons', () => {
  assert.equal(isNewer('v1.2.0', '1.1.9'), true);
  assert.equal(isNewer('v1.2.0', '1.2.0'), false);
  assert.equal(isNewer('nonsense', '1.2.0'), false);
  assert.equal(isMajorJump('v2.0.0', '1.9.0'), true);
  assert.equal(isMajorJump('v1.9.0', '1.0.0'), false);
});

test('reports an available update and caches the check for 6 hours', async () => {
  const db = new SqliteD1();
  const gh = fakeGitHub('v0.2.0');
  const now = new Date('2026-12-03T10:00:00Z');
  const s = await updateStatus(db, { fetchImpl: gh.fetchImpl, now, current: '0.1.0', upstream: 'o/r' });
  assert.equal(s.available, true);
  assert.equal(s.major, false);
  assert.equal(s.latest.tag, 'v0.2.0');
  assert.equal(gh.calls[0], 'https://api.github.com/repos/o/r/releases/latest');

  await updateStatus(db, { fetchImpl: gh.fetchImpl, now: new Date('2026-12-03T15:00:00Z'), current: '0.1.0', upstream: 'o/r' });
  assert.equal(gh.calls.length, 1, 'cached');
  await updateStatus(db, { fetchImpl: gh.fetchImpl, now: new Date('2026-12-03T17:00:00Z'), current: '0.1.0', upstream: 'o/r' });
  assert.equal(gh.calls.length, 2, 'rechecked after 6 hours');
});

test('up to date, major, no releases, and GitHub unreachable', async () => {
  const now = new Date('2026-12-03T10:00:00Z');
  const up = await updateStatus(new SqliteD1(), { fetchImpl: fakeGitHub('v0.1.0').fetchImpl, now, current: '0.1.0', upstream: 'o/r' });
  assert.equal(up.available, false);
  assert.ok(up.latest);

  const major = await updateStatus(new SqliteD1(), { fetchImpl: fakeGitHub('v1.0.0').fetchImpl, now, current: '0.9.0', upstream: 'o/r' });
  assert.equal(major.major, true);

  const none = await updateStatus(new SqliteD1(), { fetchImpl: fakeGitHub('', { status: 404 }).fetchImpl, now, current: '0.1.0', upstream: 'o/r' });
  assert.equal(none.latest, null);

  const down = await updateStatus(new SqliteD1(), { fetchImpl: async () => { throw new Error('offline'); }, now, current: '0.1.0', upstream: 'o/r' });
  assert.equal(down.latest, null);
  assert.equal(down.available, false);
});

test('GitHub copy address', () => {
  assert.equal(normalizeRepoUrl('https://github.com/sam/claude-hub.git/'), 'https://github.com/sam/claude-hub');
  assert.equal(normalizeRepoUrl(' https://github.com/sam/my.hub '), 'https://github.com/sam/my.hub');
  assert.equal(normalizeRepoUrl('https://evil.example/sam/claude-hub'), null);
  assert.equal(normalizeRepoUrl('javascript:alert(1)'), null);
  assert.equal(normalizeRepoUrl('https://github.com/sam'), null);
});
