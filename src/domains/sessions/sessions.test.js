import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import sessions, { projectFromCwd, redact } from './index.js';
import { buildPayload, gitBranch, run } from '../../../hooks/session-hook.mjs';
import { mergeHooks } from '../../../hooks/install.mjs';

const tool = (n) => sessions.tools.find((t) => t.name === n);
const ev = (ctx, args) => runTool(tool('sessions_record_event'), args, ctx);

test('projectFromCwd groups worktrees and scratch folders', () => {
  assert.equal(projectFromCwd('C:\\Users\\k\\git\\forge'), 'forge');
  assert.equal(projectFromCwd('C:\\Users\\k\\git\\forge\\.claude\\worktrees\\kit-head-path-774826'), 'forge');
  assert.equal(projectFromCwd('/Users/k/code/dungeon-diver/'), 'dungeon-diver');
  assert.equal(projectFromCwd('C:\\x\\scratch-workspaces\\abc\\scratch-2026-12-02-178275'), 'scratch');
});

test('redact strips obvious secrets', () => {
  assert.equal(redact('use sk-ant-abcdefghijklmnopqrstuv now'), 'use [redacted] now');
  assert.equal(redact('password: hunter22'), 'password: [redacted]');
});

test('record events build one session entry', async () => {
  const ctx = testContext();
  const cwd = 'C:\\Users\\k\\git\\forge\\.claude\\worktrees\\kit-head-path-774826';
  await ev(ctx, { session_id: 'sess-aaaaaa', event: 'start', machine: 'leia', cwd, branch: 'kit-head-path' });
  await ev(ctx, { session_id: 'sess-aaaaaa', event: 'prompt', machine: 'leia', cwd, prompt: 'fix the kit head pathing bug' });
  await ev(ctx, { session_id: 'sess-aaaaaa', event: 'prompt', machine: 'leia', cwd, prompt: '<system-reminder>ignore</system-reminder>' });
  await ev(ctx, { session_id: 'sess-aaaaaa', event: 'prompt', machine: 'leia', cwd, prompt: 'now add tests' });
  await ev(ctx, { session_id: 'sess-aaaaaa', event: 'stop', machine: 'leia', cwd, title: 'Forge: kit head pathing' });
  const s = await ctx.store.get('sessions', 'sess-aaaaaa');
  assert.equal(s.project, 'forge');
  assert.equal(s.worktree, 'kit-head-path-774826');
  assert.equal(s.first_prompt, 'fix the kit head pathing bug');
  assert.equal(s.last_prompt, 'now add tests');
  assert.equal(s.prompts, 2);
  assert.equal(s.status, 'idle');
  assert.equal(s.title, 'Forge: kit head pathing');
  await assert.rejects(ev(ctx, { session_id: 'x', event: 'start', machine: 'leia' }), /session_id/);
});

test('find and projects across machines', async () => {
  const ctx = testContext();
  await ev(ctx, { session_id: 'sess-forge1', event: 'prompt', machine: 'leia', cwd: 'C:\\git\\forge', prompt: 'kit head pathing', at: '2026-11-30T10:00:00Z' });
  await ev(ctx, { session_id: 'sess-dd0001', event: 'prompt', machine: 'macbook', cwd: '/Users/k/dungeon-diver', prompt: 'passives types refactor', at: '2026-12-01T10:00:00Z' });
  await ev(ctx, { session_id: 'sess-forge2', event: 'end', machine: 'macbook', cwd: '/Users/k/forge', at: '2026-11-01T10:00:00Z' });

  const found = await runTool(tool('sessions_find'), { query: 'pathing forge' }, ctx);
  assert.equal(found.sessions[0].id, 'sess-forge1');
  assert.match(found.sessions[0].resume, /claude --resume sess-forge1/);

  const recent = await runTool(tool('sessions_find'), {}, ctx);
  assert.deepEqual(recent.sessions.map((s) => s.id), ['sess-dd0001', 'sess-forge1', 'sess-forge2']);
  assert.equal((await runTool(tool('sessions_find'), { active_only: true }, ctx)).count, 2);
  assert.equal((await runTool(tool('sessions_find'), { machine: 'macbook' }, ctx)).count, 2);

  const p = await runTool(tool('sessions_projects'), {}, ctx);
  assert.deepEqual(p.projects.map((g) => g.project), ['dungeon-diver', 'forge']);
  assert.deepEqual(p.projects[1].machines.sort(), ['leia', 'macbook']);

  await runTool(tool('sessions_update'), { id: 'sess-forge2', archived: true }, ctx);
  assert.equal((await runTool(tool('sessions_find'), {}, ctx)).count, 2);
  assert.equal((await runTool(tool('sessions_remove'), { id: 'sess-forge2' }, ctx)).removed, true);
});

test('hook: payload, branch detection, queue on failure', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hook-'));
  const repo = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feature/x\n');
  fs.mkdirSync(path.join(repo, 'sub'));
  assert.equal(gitBranch(path.join(repo, 'sub')), 'feature/x');

  const cfg = { url: 'https://hub.example/', apiKey: 'k', device: 'leia' };
  const p = buildPayload({ hook_event_name: 'UserPromptSubmit', session_id: 'sess-123456', cwd: repo, prompt: 'hi' }, cfg);
  assert.equal(p.event, 'prompt');
  assert.equal(p.branch, 'feature/x');
  assert.equal(buildPayload({ hook_event_name: 'PreToolUse', session_id: 's' }, cfg), null);

  const queueFile = path.join(tmp, 'queue.jsonl');
  const input = JSON.stringify({ hook_event_name: 'Stop', session_id: 'sess-123456', cwd: repo });
  const down = async () => { throw new Error('offline'); };
  assert.equal(await run(input, { cfg, fetchImpl: down, queueFile }), 'queued');
  assert.equal(fs.readFileSync(queueFile, 'utf8').trim().split('\n').length, 1);

  const sent = [];
  const up = async (url, init) => { sent.push([url, JSON.parse(init.body)]); return { ok: true, status: 200 }; };
  assert.equal(await run(input, { cfg, fetchImpl: up, queueFile }), 'sent');
  assert.equal(sent.length, 2, 'sends the new event and flushes the queued one');
  assert.equal(sent[0][0], 'https://hub.example/api/tools/sessions_record_event');
  assert.equal(fs.existsSync(queueFile), false);
  assert.equal(await run('{}', { cfg: null }), 'no-config');
});

test('installer merges hooks without touching others, and uninstalls cleanly', () => {
  const existing = { theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } };
  const installed = mergeHooks(existing);
  assert.equal(installed.theme, 'dark');
  assert.equal(installed.hooks.Stop.length, 2);
  assert.equal(installed.hooks.SessionStart.length, 1);
  assert.equal(mergeHooks(installed).hooks.Stop.length, 2, 'idempotent');
  const removed = mergeHooks(installed, { remove: true });
  assert.deepEqual(removed, existing);
});
