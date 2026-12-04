// "Is there a newer version?" for the setup page. Asks GitHub for the latest public release of
// the repository this hub came from, at most every 6 hours, and only when the owner opens /setup.
// Installing is done by the updater in the owner's GitHub copy (scripts/update.mjs).
import { VERSION, UPSTREAM } from '../version.js';
import { getSettings, setSetting } from './hub.js';

const CHECK_EVERY_MS = 6 * 3600_000;

function parse(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? '').trim());
  return m ? m.slice(1, 4).map(Number) : null;
}

export function isNewer(candidate, current) {
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function isMajorJump(candidate, current) {
  const a = parse(candidate);
  const b = parse(current);
  return Boolean(a && b && a[0] !== b[0]);
}

/**
 * @returns {Promise<{current: string, latest: object|null, available: boolean, major: boolean, repo: string}>}
 *   latest: { tag, url, published_at } or null if unknown (never checked, or GitHub unreachable)
 */
export async function updateStatus(db, { fetchImpl = fetch, now = new Date(), current = VERSION, upstream = UPSTREAM } = {}) {
  const settings = await getSettings(db);
  let cached = null;
  try {
    cached = settings.update_check ? JSON.parse(settings.update_check) : null;
  } catch {
    cached = null;
  }
  if (!cached || cached.upstream !== upstream || now.getTime() - Date.parse(cached.checked_at) > CHECK_EVERY_MS) {
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${upstream}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'claude-hub' },
        signal: AbortSignal.timeout(3000),
      });
      const r = res.status === 404 ? null : res.ok ? await res.json() : undefined;
      if (r !== undefined) {
        cached = { upstream, checked_at: now.toISOString(), latest: r ? { tag: r.tag_name, url: r.html_url, published_at: r.published_at } : null };
        await setSetting(db, 'update_check', JSON.stringify(cached));
      }
    } catch {
      // Offline or rate-limited: keep whatever we knew.
    }
  }
  const latest = cached?.latest || null;
  return {
    current: current,
    latest,
    available: Boolean(latest && isNewer(latest.tag, current)),
    major: Boolean(latest && isMajorJump(latest.tag, current)),
    repo: settings.repo_url || '',
  };
}

/** Accepts https://github.com/owner/name (with or without .git or a trailing slash). */
export function normalizeRepoUrl(text) {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(String(text || '').trim());
  return m ? `https://github.com/${m[1]}/${m[2]}` : null;
}
