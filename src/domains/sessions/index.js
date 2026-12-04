// Index of Claude Code sessions across the owner's machines, fed by a Claude Code hook
// (hooks/session-hook.mjs) on each machine. Lets Claude answer "what was I working on",
// "continue the forge pathing thing" and pick the right machine + session to resume.
import { defineTool, ToolError } from '../../core/tools.js';
import { search } from '../../core/search.js';

const DOMAIN = 'sessions';
const TEXT_MAX = 400;

/** Strip obvious secrets before a prompt leaves the machine's control. */
export function redact(text) {
  return String(text ?? '')
    .replace(/\b(sk-[a-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, '[redacted]')
    .replace(/((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)\S+/gi, '$1[redacted]');
}

function clip(text, max = TEXT_MAX) {
  const t = redact(text).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** Project name from a working directory; worktrees count as their parent repo. */
export function projectFromCwd(cwd) {
  if (!cwd) return 'unknown';
  const parts = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  const wt = parts.lastIndexOf('worktrees');
  if (wt >= 2 && parts[wt - 1] === '.claude') return parts[wt - 2];
  if (parts.includes('scratch-workspaces') || parts.some((p) => /^scratch-\d{4}-\d{2}-\d{2}/.test(p))) return 'scratch';
  return parts[parts.length - 1] || 'unknown';
}

function worktreeFromCwd(cwd) {
  const parts = String(cwd ?? '').replace(/\\/g, '/').split('/');
  const wt = parts.lastIndexOf('worktrees');
  return wt >= 2 && parts[wt - 1] === '.claude' ? parts[wt + 1] : undefined;
}

function view(s) {
  return {
    id: s.id,
    title: s.title,
    project: s.project,
    machine: s.machine,
    cwd: s.cwd,
    branch: s.branch,
    worktree: s.worktree,
    status: s.status,
    first_prompt: s.first_prompt,
    last_prompt: s.last_prompt,
    prompts: s.prompts,
    last_active: s.last_active,
    started: s.started,
    tags: s.tags,
    archived: s.archived || undefined,
    resume: `cd "${s.cwd}" && claude --resume ${s.id}`,
  };
}

const recordEvent = defineTool({
  name: 'sessions_record_event',
  description:
    'Internal: called by the Claude Code hook on each machine when a session starts, gets a prompt, finishes a turn or ends. Not for conversational use.',
  input: {
    session_id: { type: 'string' },
    event: { type: 'string', enum: ['start', 'prompt', 'stop', 'end'] },
    machine: { type: 'string' },
    cwd: { type: 'string' },
    prompt: { type: 'string', description: 'The user prompt (UserPromptSubmit only)' },
    title: { type: 'string', description: 'Session title, if the app has named it' },
    branch: { type: 'string' },
    entrypoint: { type: 'string', description: 'cli, claude-desktop, …' },
    at: { type: 'string', description: 'ISO time of the event on the machine' },
  },
  required: ['session_id', 'event', 'machine'],
  handler: async (a, ctx) => {
    if (!/^[A-Za-z0-9_-]{6,80}$/.test(a.session_id)) throw new ToolError('session_id looks wrong');
    const at = a.at && !Number.isNaN(Date.parse(a.at)) ? new Date(a.at).toISOString() : ctx.now().toISOString();
    const cur = (await ctx.store.get(DOMAIN, a.session_id)) || { id: a.session_id, type: 'session', started: at, prompts: 0 };
    const next = { ...cur, machine: a.machine, date: at.slice(0, 10) };
    delete next.device; delete next.created_at; delete next.updated_at;
    if (a.cwd) {
      next.cwd = a.cwd;
      next.project = projectFromCwd(a.cwd);
      next.worktree = worktreeFromCwd(a.cwd);
    }
    if (a.branch) next.branch = a.branch;
    if (a.title) next.title = clip(a.title, 120);
    if (a.entrypoint) next.entrypoint = a.entrypoint;
    if (!cur.last_active || at >= cur.last_active) next.last_active = at;
    if (a.event === 'prompt' && a.prompt && !/^\s*<(command|local-command|system-reminder)/.test(a.prompt)) {
      const p = clip(a.prompt);
      if (p) {
        next.first_prompt ||= p;
        next.last_prompt = p;
        next.prompts = (cur.prompts || 0) + 1;
      }
    }
    next.status = a.event === 'end' ? 'ended' : a.event === 'stop' ? 'idle' : 'active';
    const saved = await ctx.store.put(DOMAIN, next);
    return { ok: true, id: saved.id, project: saved.project, status: saved.status };
  },
});

const find = defineTool({
  name: 'sessions_find',
  description:
    'Find Claude Code sessions across all of the owner\'s machines. Use for "what was I working on", "continue the X thing", "which machine has the Y session". ' +
    'query matches title, project, branch and prompts. Returns sessions newest first (or by relevance) with machine, project, last prompt, status and a resume command.',
  input: {
    query: { type: 'string', description: 'Free text, e.g. "forge kit pathing"' },
    project: { type: 'string' },
    machine: { type: 'string' },
    since: { type: 'string', description: 'YYYY-MM-DD' },
    active_only: { type: 'boolean', description: 'Only sessions not ended' },
    include_archived: { type: 'boolean' },
    limit: { type: 'integer' },
  },
  readOnly: true,
  handler: async (a, ctx) => {
    let all = await ctx.store.list(DOMAIN, { type: 'session', since: a.since });
    if (!a.include_archived) all = all.filter((s) => !s.archived);
    if (a.active_only) all = all.filter((s) => s.status !== 'ended');
    if (a.project) all = all.filter((s) => (s.project || '').toLowerCase().includes(a.project.toLowerCase()));
    if (a.machine) all = all.filter((s) => (s.machine || '').toLowerCase() === a.machine.toLowerCase());
    const hits = search(all, {
      query: a.query,
      fields: ['title', 'project', 'branch', 'worktree', 'first_prompt', 'last_prompt', 'tags', 'machine'],
      limit: Math.min(a.limit || 10, 50),
      sort: a.query ? 'relevance' : 'newest',
    });
    // Recency breaks relevance ties: compare by last_active within equal scores.
    hits.sort((x, y) => (y._score ?? 0) - (x._score ?? 0) || String(y.last_active).localeCompare(String(x.last_active)));
    return { count: hits.length, sessions: hits.map((s) => ({ ...view(s), score: s._score })) };
  },
});

const projects = defineTool({
  name: 'sessions_projects',
  description:
    'Group the owner\'s Claude Code sessions by project: which machines each project is on, how many sessions, when it was last active, and the latest session. Use for "what have I been working on lately".',
  input: { since: { type: 'string', description: 'YYYY-MM-DD; default all time' }, limit: { type: 'integer' } },
  readOnly: true,
  handler: async (a, ctx) => {
    const all = (await ctx.store.list(DOMAIN, { type: 'session', since: a.since })).filter((s) => !s.archived);
    const groups = new Map();
    for (const s of all) {
      const g = groups.get(s.project) || { project: s.project, machines: new Set(), sessions: 0, last_active: '', latest: null };
      g.machines.add(s.machine);
      g.sessions++;
      if (String(s.last_active) > g.last_active) {
        g.last_active = s.last_active;
        g.latest = view(s);
      }
      groups.set(s.project, g);
    }
    const out = [...groups.values()]
      .sort((x, y) => y.last_active.localeCompare(x.last_active))
      .slice(0, a.limit || 25)
      .map((g) => ({ ...g, machines: [...g.machines] }));
    return { count: out.length, projects: out };
  },
});

const update = defineTool({
  name: 'sessions_update',
  description: 'Rename, tag, add notes to, or archive (hide) a session in the index. Does not change the session itself.',
  input: {
    id: { type: 'string' },
    title: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
    archived: { type: 'boolean' },
  },
  required: ['id'],
  handler: async ({ id, ...changes }, ctx) => {
    const s = await ctx.store.patch(DOMAIN, id, changes);
    if (!s) throw new ToolError(`no session ${id}; use sessions_find to get the id`);
    return view(s);
  },
});

const remove = defineTool({
  name: 'sessions_remove',
  description: 'Delete a session from the index (the session on the machine is untouched).',
  input: { id: { type: 'string' } },
  required: ['id'],
  handler: async ({ id }, ctx) => ({ removed: await ctx.store.remove(DOMAIN, id) }),
});

export default {
  name: DOMAIN,
  description: 'Index of Claude Code sessions on all machines: find what was being worked on and where to resume it.',
  tools: [recordEvent, find, projects, update, remove],
};
