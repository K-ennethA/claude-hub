#!/usr/bin/env node
// Claude Hub updater. Runs inside each person's own GitHub copy of the hub
// (.github/workflows/update.yml): once a day, and whenever the owner clicks "Run workflow".
//
// It pulls; nobody can push into someone else's hub. Steps:
//   1. Read the latest release of the public repository this copy came from
//      (package.json "claudeHub.upstream").
//   2. Decide whether to install it (see decide(): turned off, pinned, major, waiting period).
//   3. Apply the changes between this copy's version and the release as a 3-way patch, so the
//      owner's own edits (and the database ids the Deploy button wrote into wrangler.jsonc)
//      are kept. Works even if the copy doesn't share git history with the original.
//   4. Run the tests. Only if they pass, commit and push: Cloudflare then redeploys the hub.
//   5. If anything goes wrong, change nothing and open an issue in the copy explaining why.
//
// Owner settings (GitHub: Settings → Secrets and variables → Actions → Variables):
//   HUB_AUTO_UPDATE=off        no automatic updates (running the workflow by hand still works)
//   HUB_PIN=1.4                stay on 1.4.x (or 1 for 1.x.x)
//   HUB_UPDATE_DELAY_DAYS=3    days to wait after a release before installing it (default 3;
//                              releases marked [security] install right away)
//   HUB_ALLOW_MAJOR=true       also install major versions automatically
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ---------- decisions (pure, tested) ----------

export function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? '').trim());
  return m ? m.slice(1, 4).map(Number) : null;
}

export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error(`not a version: ${!x ? a : b}`);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

const skip = (reason) => ({ action: 'skip', reason });

/**
 * @param {object} o
 * @param {string} o.current          this copy's version (package.json)
 * @param {{tag: string, body?: string, published_at: string}|null} o.release  latest upstream release
 * @param {boolean} [o.manual]        the owner ran the workflow by hand
 * @param {string}  [o.autoUpdate]    HUB_AUTO_UPDATE
 * @param {string}  [o.pin]           HUB_PIN
 * @param {number}  [o.delayDays]     HUB_UPDATE_DELAY_DAYS
 * @param {boolean} [o.allowMajor]    HUB_ALLOW_MAJOR or the "allow major" box
 */
export function decide({ current, release, now = new Date(), manual = false, autoUpdate = '', pin = '', delayDays = 3, allowMajor = false }) {
  const cur = parseVersion(current);
  if (!cur) return skip(`this copy's version "${current}" is not a release number, so it is left alone`);
  if (!release) return skip('no release has been published yet');
  const next = parseVersion(release.tag);
  if (!next) return skip(`the latest release "${release.tag}" is not a version tag`);
  const to = `v${next.join('.')}`;
  if (compareVersions(to, current) <= 0) return skip(`up to date (v${cur.join('.')})`);
  if (!manual && String(autoUpdate).trim().toLowerCase() === 'off') return skip(`${to} is available, but automatic updates are turned off (HUB_AUTO_UPDATE=off)`);
  const pinned = String(pin || '').trim().replace(/^v/, '').split('.').filter(Boolean);
  if (pinned.length && pinned.some((n, i) => String(next[i]) !== n)) return skip(`${to} is available, but this hub is pinned to ${pin}`);
  if (next[0] !== cur[0] && !allowMajor) {
    return skip(`${to} is a major update and may change how things work. To install it, run the workflow by hand with "Also install a major version" ticked`);
  }
  const security = /\[security\]/i.test(release.body || '');
  const ageDays = (now.getTime() - new Date(release.published_at).getTime()) / 86400000;
  const wait = Number.isFinite(Number(delayDays)) ? Number(delayDays) : 3;
  if (!manual && !security && ageDays < wait) {
    return skip(`${to} was released ${Math.max(0, ageDays).toFixed(1)} days ago; waiting ${wait} days in case it has problems`);
  }
  return { action: 'update', from: `v${cur.join('.')}`, to: release.tag, reason: `updating v${cur.join('.')} → ${to}${security ? ' (security fix)' : ''}` };
}

// ---------- wrangler.jsonc ----------
// The Deploy button writes each owner's own values into wrangler.jsonc (Worker name, database
// name and id, KV id), and owners may change vars. Those lines would clash with almost any
// upstream edit nearby, so this file gets special handling: take the new upstream file and
// carry the owner's values across. Only used when the owner changed nothing else in it.

const OWNER_KEYS = ['name', 'database_name', 'database_id', 'id'];

function quoted(key) {
  return new RegExp(`("${key}"\\s*:\\s*)"((?:[^"\\\\]|\\\\.)*)"`, 'g');
}

function varsBlock(text) {
  return /("vars"\s*:\s*\{)([^}]*)(\})/.exec(text);
}

/** `target` with the owner's values (from `owner`) for the per-owner keys and existing vars. */
export function carryOwnerValues(owner, target) {
  let out = target;
  for (const key of OWNER_KEYS) {
    const values = [...owner.matchAll(quoted(key))].map((m) => m[2]);
    let i = 0;
    out = out.replace(quoted(key), (whole, pre) => (i < values.length ? `${pre}"${values[i++]}"` : whole));
  }
  const ov = varsBlock(owner);
  const tv = varsBlock(out);
  if (ov && tv) {
    const mine = Object.fromEntries([...ov[2].matchAll(/"([A-Za-z0-9_]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], m[2]]));
    const merged = tv[2].replace(/"([A-Za-z0-9_]+)"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (whole, k, sep) => (k in mine ? `"${k}"${sep}"${mine[k]}"` : whole));
    out = out.slice(0, tv.index) + tv[1] + merged + tv[3] + out.slice(tv.index + tv[0].length);
  }
  return out;
}

/**
 * New wrangler.jsonc for this copy, or null if the owner customised it beyond their own values
 * (then the normal 3-way merge decides, and a clash goes to the owner).
 */
export function mergeWranglerConfig({ owner, from, to }) {
  if (carryOwnerValues(owner, from) !== owner) return null;
  return carryOwnerValues(owner, to);
}

// ---------- the run ----------

const log = (...a) => console.log('[updater]', ...a);

function git(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

async function latestRelease(upstream, token) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'claude-hub-updater' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com/repos/${upstream}/releases/latest`, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${upstream}'s latest release`);
  const r = await res.json();
  return { tag: r.tag_name, body: r.body || '', published_at: r.published_at, url: r.html_url };
}

/** Opens an issue in this copy (once per title) so the owner hears about problems. */
function report(title, body) {
  log(`${title}\n${body}`);
  if (!process.env.GH_TOKEN || !process.env.GITHUB_REPOSITORY) return;
  try {
    const open = execFileSync('gh', ['issue', 'list', '--state', 'open', '--search', `"${title}" in:title`, '--json', 'title'], { encoding: 'utf8' });
    if (JSON.parse(open).some((i) => i.title === title)) return;
    execFileSync('gh', ['issue', 'create', '--title', title, '--body', body], { stdio: 'inherit' });
  } catch (err) {
    log(`Could not open an issue (are Issues turned on for this repository?): ${err.message}`);
  }
}

function runTests(cwd) {
  const custom = process.env.HUB_TEST_COMMAND; // for testing the updater itself
  if (custom) return execFileSync(custom, { cwd, shell: true, stdio: 'inherit' });
  execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  execFileSync('npm', ['test'], { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
}

/** Applies upstream's from→to changes to the working tree, tests, commits and pushes. */
export function apply({ cwd, upstream, upstreamUrl, from, to, releaseUrl, push = true }) {
  const opt = { cwd };
  git(['fetch', '--no-tags', '--depth=1', upstreamUrl, `+refs/tags/${from}:refs/hub/from`, `+refs/tags/${to}:refs/hub/to`], opt);

  const changed = git(['diff', '--name-only', 'refs/hub/from', 'refs/hub/to'], opt).split('\n').filter(Boolean);
  const workflowChanged = changed.some((f) => f.startsWith('.github/workflows/'));
  const clash = (files) => {
    git(['reset', '--hard', 'HEAD'], opt);
    return {
      ok: false,
      title: `Claude Hub update to ${to} needs your help`,
      body: `The update from ${from} to ${to} clashes with changes made in this copy, so nothing was changed and your hub keeps running ${from}.\n\nFiles that clash:\n${String(files).split('\n').filter(Boolean).map((f) => `- ${f}`).join('\n')}\n\nRelease notes: ${releaseUrl || to}`,
    };
  };
  const applyPatch = (name, pathspec) => {
    // A workflow's own token may not change workflow files, so those are left to the owner.
    const patch = execFileSync('git', ['diff', '--binary', 'refs/hub/from', 'refs/hub/to', '--', ...pathspec], { cwd, maxBuffer: 64 * 1024 * 1024 });
    if (!patch.length) return null;
    const patchFile = path.join(os.tmpdir(), `claude-hub-${to}-${name}.patch`);
    fs.writeFileSync(patchFile, patch);
    try {
      git(['apply', '--3way', '--index', patchFile], opt);
      return null;
    } catch (err) {
      return git(['diff', '--name-only', '--diff-filter=U'], opt) || String(err.stderr || err.message);
    }
  };

  const failed = applyPatch('code', ['.', ':(exclude).github/workflows', ':(exclude)wrangler.jsonc']);
  if (failed) return clash(failed);

  if (changed.includes('wrangler.jsonc')) {
    const configPath = path.join(cwd, 'wrangler.jsonc');
    const owner = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
    const merged = owner === null ? null : mergeWranglerConfig({
      owner,
      from: git(['show', 'refs/hub/from:wrangler.jsonc'], opt) + '\n',
      to: git(['show', 'refs/hub/to:wrangler.jsonc'], opt) + '\n',
    });
    if (merged !== null) {
      fs.writeFileSync(configPath, merged);
      git(['add', 'wrangler.jsonc'], opt);
    } else if (owner !== null) {
      // Customised: 3-way merge, with the owner's own values put into both upstream versions
      // first, so only real customisations can clash (not their ids sitting next to a change).
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hub-config-'));
      const base = path.join(tmp, 'base');
      const theirs = path.join(tmp, 'theirs');
      fs.writeFileSync(base, carryOwnerValues(owner, git(['show', 'refs/hub/from:wrangler.jsonc'], opt) + '\n'));
      fs.writeFileSync(theirs, carryOwnerValues(owner, git(['show', 'refs/hub/to:wrangler.jsonc'], opt) + '\n'));
      try {
        // Exit code = number of conflicts; 0 means a clean merge, written in place.
        execFileSync('git', ['merge-file', configPath, base, theirs], { cwd, stdio: 'pipe' });
      } catch {
        return clash('wrangler.jsonc');
      }
      git(['add', 'wrangler.jsonc'], opt);
    } else {
      const configFailed = applyPatch('config', ['wrangler.jsonc']);
      if (configFailed) return clash(configFailed);
    }
  }

  try {
    runTests(cwd);
  } catch {
    git(['reset', '--hard', 'HEAD'], opt);
    return {
      ok: false,
      title: `Claude Hub update to ${to} failed its tests`,
      body: `The tests failed after applying ${to}, so nothing was changed and your hub keeps running ${from}. The run's log (Actions tab) shows the failing test.\n\nRelease notes: ${releaseUrl || to}`,
    };
  }

  git(['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit', '--allow-empty', '-m', `Update Claude Hub to ${to}`, '-m', `From ${from}. Release notes: ${releaseUrl || to}`], opt);
  if (push) git(['push', 'origin', 'HEAD'], opt);
  return {
    ok: true,
    workflowChanged,
    title: workflowChanged ? `Claude Hub ${to}: please update the updater` : null,
    body: workflowChanged
      ? `Your hub was updated to ${to}. That release also changed the updater itself (.github/workflows/), which the updater may not change on its own. Copy the new files from https://github.com/${upstream}/tree/${to}/.github/workflows into this repository.`
      : null,
  };
}

async function main() {
  const cwd = process.cwd();
  const env = process.env;
  const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  const upstream = env.HUB_UPSTREAM || pkg.claudeHub?.upstream;
  if (!upstream) return log('No upstream repository in package.json (claudeHub.upstream); nothing to do.');
  if ((env.GITHUB_REPOSITORY || '').toLowerCase() === upstream.toLowerCase()) return log('This is the original repository; nothing to update.');

  const release = await latestRelease(upstream, env.GH_TOKEN);
  const d = decide({
    current: pkg.version,
    release,
    manual: env.MANUAL === 'true',
    autoUpdate: env.HUB_AUTO_UPDATE,
    pin: env.HUB_PIN,
    delayDays: env.HUB_UPDATE_DELAY_DAYS === undefined || env.HUB_UPDATE_DELAY_DAYS === '' ? 3 : Number(env.HUB_UPDATE_DELAY_DAYS),
    allowMajor: env.ALLOW_MAJOR === 'true' || String(env.HUB_ALLOW_MAJOR).toLowerCase() === 'true',
  });
  log(d.reason);
  if (d.action !== 'update') return;

  const result = apply({ cwd, upstream, upstreamUrl: env.HUB_UPSTREAM_URL || `https://github.com/${upstream}.git`, from: d.from, to: d.to, releaseUrl: release.url });
  if (result.title) report(result.title, result.body);
  if (!result.ok) process.exitCode = 1;
  else log(`Updated to ${d.to}. Cloudflare will redeploy the hub in a minute or two.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[updater]', err.message);
    process.exitCode = 1;
  });
}
