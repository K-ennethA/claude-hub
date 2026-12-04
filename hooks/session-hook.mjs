#!/usr/bin/env node
// Claude Code hook: reports session activity to Claude Hub's session index.
// Runs on SessionStart, UserPromptSubmit, Stop and SessionEnd (see install.mjs).
//
// - Reads the hook JSON from stdin, adds machine name, git branch and the app's session title,
//   and POSTs it to <url>/api/tools/sessions_record_event.
// - Never prints anything (hook stdout can be added to Claude's context) and always exits 0,
//   so a network problem can never block or slow a session. Failed sends are queued in
//   ~/.claude-hub/queue.jsonl and retried on the next event.
//
// Config: ~/.claude-hub/config.json  { "url": "https://…workers.dev", "apiKey": "…", "device": "leia" }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HUB_DIR = process.env.CLAUDE_HUB_HOME || path.join(os.homedir(), '.claude-hub');
const CONFIG = path.join(HUB_DIR, 'config.json');
const QUEUE = path.join(HUB_DIR, 'queue.jsonl');
const QUEUE_MAX = 500;
const EVENTS = { SessionStart: 'start', UserPromptSubmit: 'prompt', Stop: 'stop', SessionEnd: 'end' };

export function readConfig(file = CONFIG) {
  try {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return cfg.url && cfg.apiKey ? cfg : null;
  } catch {
    return null;
  }
}

/** Current branch for a directory, following worktree `.git` files. */
export function gitBranch(cwd) {
  let dir = cwd;
  for (let i = 0; dir && i < 40; i++) {
    const dotgit = path.join(dir, '.git');
    try {
      const st = fs.statSync(dotgit);
      let gitdir = dotgit;
      if (st.isFile()) {
        const m = fs.readFileSync(dotgit, 'utf8').match(/gitdir:\s*(.+)/);
        if (!m) return undefined;
        gitdir = path.resolve(dir, m[1].trim());
      }
      const head = fs.readFileSync(path.join(gitdir, 'HEAD'), 'utf8').trim();
      const ref = head.match(/^ref: refs\/heads\/(.+)$/);
      return ref ? ref[1] : head.slice(0, 12);
    } catch {
      /* keep walking up */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** Title and entrypoint the Claude app/CLI recorded for a running session, if any. */
export function sessionMeta(sessionId, sessionsDir = path.join(os.homedir(), '.claude', 'sessions')) {
  try {
    for (const f of fs.readdirSync(sessionsDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
        if (s.sessionId === sessionId) return { title: s.name || undefined, entrypoint: s.entrypoint || undefined };
      } catch {
        /* unreadable file */
      }
    }
  } catch {
    /* no sessions dir */
  }
  return {};
}

export function buildPayload(input, cfg, now = new Date()) {
  const event = EVENTS[input.hook_event_name];
  if (!event || !input.session_id) return null;
  const payload = {
    session_id: input.session_id,
    event,
    machine: cfg.device || os.hostname().toLowerCase(),
    at: now.toISOString(),
  };
  if (input.cwd) payload.cwd = input.cwd;
  if (event === 'prompt' && typeof input.prompt === 'string') payload.prompt = input.prompt.slice(0, 4000);
  const branch = input.cwd ? gitBranch(input.cwd) : undefined;
  if (branch) payload.branch = branch;
  const meta = sessionMeta(input.session_id);
  if (meta.title) payload.title = meta.title;
  if (meta.entrypoint) payload.entrypoint = meta.entrypoint;
  return payload;
}

async function send(cfg, payload, fetchImpl = fetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetchImpl(`${cfg.url.replace(/\/+$/, '')}/api/tools/sessions_record_event`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json', 'X-Hub-Device': payload.machine },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    // 4xx means the payload itself is bad: drop it rather than retry forever.
    return res.ok || (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function enqueue(payload, queueFile = QUEUE) {
  try {
    fs.mkdirSync(path.dirname(queueFile), { recursive: true });
    fs.appendFileSync(queueFile, JSON.stringify(payload) + '\n');
    const lines = fs.readFileSync(queueFile, 'utf8').split('\n').filter(Boolean);
    if (lines.length > QUEUE_MAX) fs.writeFileSync(queueFile, lines.slice(-QUEUE_MAX).join('\n') + '\n');
  } catch {
    /* nothing we can do */
  }
}

async function flushQueue(cfg, fetchImpl, queueFile = QUEUE) {
  let lines;
  try {
    lines = fs.readFileSync(queueFile, 'utf8').split('\n').filter(Boolean);
  } catch {
    return;
  }
  const left = [];
  let failed = false;
  for (let i = 0; i < lines.length; i++) {
    if (failed || i >= 50) {
      left.push(lines[i]);
      continue;
    }
    let p;
    try {
      p = JSON.parse(lines[i]);
    } catch {
      continue; // drop corrupt lines
    }
    if (!(await send(cfg, p, fetchImpl))) {
      failed = true;
      left.push(lines[i]);
    }
  }
  try {
    if (left.length) fs.writeFileSync(queueFile, left.join('\n') + '\n');
    else fs.rmSync(queueFile, { force: true });
  } catch {
    /* ignore */
  }
}

export async function run(stdinText, { cfg = readConfig(), fetchImpl = fetch, queueFile = QUEUE } = {}) {
  if (!cfg) return 'no-config';
  let input;
  try {
    input = JSON.parse(stdinText);
  } catch {
    return 'bad-input';
  }
  const payload = buildPayload(input, cfg);
  if (!payload) return 'ignored';
  if (await send(cfg, payload, fetchImpl)) {
    await flushQueue(cfg, fetchImpl, queueFile);
    return 'sent';
  }
  enqueue(payload, queueFile);
  return 'queued';
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  readStdin()
    .then((text) => run(text))
    .catch(() => {})
    .finally(() => process.exit(0));
}
