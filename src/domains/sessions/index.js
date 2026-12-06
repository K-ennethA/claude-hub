// Index of Claude Code sessions across the owner's machines, fed by a Claude Code hook
// (hooks/session-hook.mjs) on each machine. Lets Claude answer "what was I working on",
// "continue the forge pathing thing" and pick the right machine + session to resume.
import { defineTool, ToolError } from '../../core/tools.js';
import { search, fold } from '../../core/search.js';
import { foldBackfill } from '../../core/backfill.js';
import { recap } from './recap.js';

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

/** A session as a short row for lists: prompts clipped, the folder only inside `resume`. */
function brief(s) {
  const first = s.first_prompt ? clip(s.first_prompt, 140) : undefined;
  const last = s.last_prompt ? clip(s.last_prompt, 140) : undefined;
  return clean({
    id: s.id,
    title: s.title,
    project: s.project,
    machine: s.machine,
    branch: s.branch,
    worktree: s.worktree,
    status: s.status,
    first_prompt: first,
    last_prompt: last !== first ? last : undefined,
    prompts: s.prompts,
    last_active: s.last_active,
    tags: s.tags,
    archived: s.archived || undefined,
    resume: s.cwd ? `cd "${s.cwd}" && claude --resume ${s.id}` : undefined,
  });
}

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));

// Sessions are a log: never loaded whole. A field set to false is stored as missing, so "not
// archived" is `archived: null` in SQL (the sessions-archived-false backfill fixes older rows).
const NOT_ARCHIVED = { archived: null };

const find = defineTool({
  name: 'sessions_find',
  description:
    'Find Claude Code sessions across all of the owner\'s machines. Use for "what was I working on", "continue the X thing", "which machine has the Y session". ' +
    'query matches title, project, branch and prompts. Without a query: the most recently active sessions. Returns { count, total?, sessions } ' +
    'newest first (or by relevance), each with machine, project, status, prompts (clipped) and a resume command. Default limit 10.',
  input: {
    query: { type: 'string', description: 'Free text, e.g. "forge kit pathing"' },
    project: { type: 'string' },
    machine: { type: 'string' },
    since: { type: 'string', description: 'YYYY-MM-DD' },
    active_only: { type: 'boolean', description: 'Only sessions not ended' },
    include_archived: { type: 'boolean' },
    limit: { type: 'integer', description: 'Default 10, at most 50.' },
  },
  readOnly: true,
  handler: async (a, ctx) => {
    const limit = Math.min(Math.max(1, a.limit || 10), 50);
    const where = {
      ...(a.include_archived ? {} : NOT_ARCHIVED),
      ...(a.active_only ? { status: { ne: 'ended' } } : {}),
      ...(a.machine ? { machine: { eqi: a.machine } } : {}),
    };
    const q = { type: 'session', since: a.since, where };
    const project = a.project ? fold(a.project) : undefined;
    const inProject = (s) => !project || fold(s.project).includes(project);

    if (!a.query && !project) {
      // The most recently active sessions, and how many there are in all.
      const [rows, total] = await Promise.all([
        ctx.store.list(DOMAIN, { ...q, order: { by: 'last_active' }, limit }),
        ctx.store.count(DOMAIN, q),
      ]);
      return clean({ count: rows.length, total: total > rows.length ? total : undefined, sessions: rows.map(brief) });
    }
    // Text search: SQL keeps sessions containing a word of the query (or the project), newest
    // first, at most 200; code ranks them.
    const pool = (await ctx.store.find(DOMAIN, { ...q, text: [a.query, a.project].filter(Boolean).join(' '), limit: 200 })).filter(inProject);
    const hits = search(pool, {
      query: a.query,
      fields: ['title', 'project', 'branch', 'worktree', 'first_prompt', 'last_prompt', 'tags', 'machine'],
      limit: pool.length,
      sort: a.query ? 'relevance' : 'newest',
    });
    // Recency breaks relevance ties: compare by last_active within equal scores.
    hits.sort((x, y) => (y._score ?? 0) - (x._score ?? 0) || String(y.last_active).localeCompare(String(x.last_active)));
    const shown = hits.slice(0, limit);
    return clean({
      count: shown.length,
      total: hits.length > shown.length ? hits.length : undefined,
      sessions: shown.map((s) => clean({ ...brief(s), score: s._score })),
    });
  },
});

const projects = defineTool({
  name: 'sessions_projects',
  description:
    'Group the owner\'s Claude Code sessions by project: how many sessions, when it was last active, which machines it is on, and the latest session. ' +
    'Use for "what have I been working on lately". Most recently active first; default 10 projects. Returns { count, total, projects }.',
  input: { since: { type: 'string', description: 'YYYY-MM-DD; default all time' }, limit: { type: 'integer', description: 'Default 10.' } },
  readOnly: true,
  handler: async (a, ctx) => {
    const q = { type: 'session', since: a.since, where: NOT_ARCHIVED };
    const limit = Math.max(1, a.limit || 10);
    // Counts and last activity per project, and per machine, in SQL.
    const [byProject, byMachine] = await Promise.all([
      ctx.store.group(DOMAIN, { ...q, by: 'project', max: ['last_active'] }),
      ctx.store.group(DOMAIN, { ...q, by: 'machine' }),
    ]);
    const top = byProject.sort((x, y) => String(y.max.last_active ?? '').localeCompare(String(x.max.last_active ?? ''))).slice(0, limit);
    const names = top.map((g) => g.key).filter((k) => k !== null);
    // Which projects each machine has (a few machines, so one small query each), and the latest
    // session of each project: the one whose last_active is that project's latest.
    const machines = byMachine.map((g) => g.key).filter((k) => k !== null).slice(0, 10);
    const [perMachine, latest] = await Promise.all([
      Promise.all(machines.map((m) => ctx.store.group(DOMAIN, { ...q, where: { ...q.where, machine: m, project: { in: names } }, by: 'project' }))),
      ctx.store.list(DOMAIN, {
        ...q,
        where: { ...q.where, project: { in: names }, last_active: { in: top.map((g) => g.max.last_active).filter(Boolean) } },
        order: { by: 'last_active' },
        fields: ['title', 'project', 'machine', 'status', 'last_prompt', 'cwd'],
        limit: names.length * 2,
      }),
    ]);
    const onMachines = new Map();
    perMachine.forEach((rows, i) => rows.forEach((r) => onMachines.set(r.key, [...(onMachines.get(r.key) || []), machines[i]])));
    const latestOf = new Map();
    for (const s of latest) if (!latestOf.has(s.project)) latestOf.set(s.project, s);
    const out = top.map((g) => {
      const s = latestOf.get(g.key);
      return clean({
        project: g.key ?? 'unknown',
        sessions: g.count,
        last_active: g.max.last_active,
        machines: onMachines.get(g.key),
        latest: s && clean({ id: s.id, title: s.title, machine: s.machine, status: s.status, last_prompt: s.last_prompt && clip(s.last_prompt, 100) }),
      });
    });
    return { count: out.length, total: byProject.length, projects: out };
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
    if (changes.archived === false) changes.archived = null; // stored as missing, see NOT_ARCHIVED
    const s = await ctx.store.patch(DOMAIN, id, changes);
    if (!s) throw new ToolError(`no session ${id}; use sessions_find to get the id`);
    return clean({ ...brief(s), cwd: s.cwd, notes: s.notes });
  },
});

const remove = defineTool({
  name: 'sessions_remove',
  description: 'Delete a session from the index (the session on the machine is untouched).',
  input: { id: { type: 'string' } },
  required: ['id'],
  handler: async ({ id }, ctx) => ({ removed: await ctx.store.remove(DOMAIN, id) }),
});

/** Older rows may say `archived: false`; store it as missing so `archived: null` means "not archived". */
export const archivedFalseBackfill = {
  name: 'sessions-archived-false',
  async step({ store }) {
    const rows = await store.list(DOMAIN, { type: 'session', where: { archived: 0 }, limit: 200 });
    await store.putMany(DOMAIN, rows.map(({ device, created_at, updated_at, archived, ...r }) => r));
    return rows.length < 200 ? { done: true } : {};
  },
};

export default {
  name: DOMAIN,
  description: 'Index of Claude Code sessions on all machines: find what was being worked on and where to resume it.',
  tools: [recordEvent, find, projects, update, remove],
  backfills: [archivedFalseBackfill, foldBackfill('sessions-search-fold', DOMAIN)],
  // On the hub timeline (src/domains/hub): one line a day.
  recap, // a month or year in review (recap.js)
  timeline: [{ type: 'session', label: 'Claude Code sessions', daily: {}, line: (g) => `Claude Code: ${g.count} session${g.count === 1 ? '' : 's'}` }],
};
