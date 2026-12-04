#!/usr/bin/env node
// Installs the session hook on this machine (Windows, macOS or Linux):
//   1. copies session-hook.mjs to ~/.claude-hub/
//   2. writes ~/.claude-hub/config.json with the hub URL, API key and device name
//   3. adds the hook to ~/.claude/settings.json (backed up first; existing hooks are kept)
//
// Usage:
//   node hooks/install.mjs --url https://claude-hub.<you>.workers.dev --key <HUB_API_KEY> [--device leia]
//   node hooks/install.mjs --uninstall
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB_DIR = path.join(os.homedir(), '.claude-hub');
const HOOK_DEST = path.join(HUB_DIR, 'session-hook.mjs');
const SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'];
const MARKER = 'claude-hub/session-hook.mjs';
// Forward slashes work for node on every OS and survive both bash and PowerShell.
const COMMAND = `node "${HOOK_DEST.replace(/\\/g, '/')}"`;

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

function isOurs(entry) {
  return (entry?.hooks || []).some((h) => String(h.command || '').replace(/\\/g, '/').includes('.claude-hub/session-hook.mjs') || String(h.command || '').includes(MARKER));
}

export function mergeHooks(settings, { remove = false } = {}) {
  const out = { ...settings, hooks: { ...(settings.hooks || {}) } };
  for (const ev of EVENTS) {
    const kept = (out.hooks[ev] || []).filter((e) => !isOurs(e));
    if (!remove) kept.push({ hooks: [{ type: 'command', command: COMMAND, async: true, timeout: 10 }] });
    if (kept.length) out.hooks[ev] = kept;
    else delete out.hooks[ev];
  }
  if (!Object.keys(out.hooks).length) delete out.hooks;
  return out;
}

/** Confirms the URL and key work before anything is installed. */
async function checkConnection(url, apiKey) {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/tools/sessions_find`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: '{"limit":1}',
    });
    if (res.status === 401) return 'the hub rejected the API key (check it matches HUB_API_KEY)';
    if (!res.ok) return `the hub answered HTTP ${res.status}`;
    return null;
  } catch (err) {
    return `could not reach ${url}: ${err.message}`;
  }
}

async function main() {
  const uninstall = process.argv.includes('--uninstall');
  let settings = {};
  if (fs.existsSync(SETTINGS)) {
    const text = fs.readFileSync(SETTINGS, 'utf8');
    try {
      settings = JSON.parse(text);
    } catch {
      console.error(`${SETTINGS} is not valid JSON; fix it first. Nothing was changed.`);
      process.exit(1);
    }
    fs.copyFileSync(SETTINGS, `${SETTINGS}.bak-claude-hub`);
  }

  if (!uninstall) {
    const url = arg('url');
    const apiKey = arg('key');
    if (!url || !apiKey) {
      console.error('Usage: node hooks/install.mjs --url <hub url> --key <HUB_API_KEY> [--device <name>]');
      process.exit(1);
    }
    const problem = await checkConnection(url, apiKey);
    if (problem) {
      console.error(`Not installed: ${problem}.`);
      process.exit(1);
    }
    console.log('Connection check passed.');
    const device = (arg('device') || os.hostname()).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    fs.mkdirSync(HUB_DIR, { recursive: true });
    fs.copyFileSync(path.join(HERE, 'session-hook.mjs'), HOOK_DEST);
    fs.writeFileSync(path.join(HUB_DIR, 'config.json'), JSON.stringify({ url: url.replace(/\/+$/, ''), apiKey, device }, null, 2) + '\n', { mode: 0o600 });
    console.log(`Hook copied to ${HOOK_DEST}; config written for device "${device}".`);
  }

  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
  fs.writeFileSync(SETTINGS, JSON.stringify(mergeHooks(settings, { remove: uninstall }), null, 2) + '\n');
  console.log(`${uninstall ? 'Removed hooks from' : 'Added hooks to'} ${SETTINGS} (backup: settings.json.bak-claude-hub).`);
  if (uninstall) console.log(`You can delete ${HUB_DIR} too.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
