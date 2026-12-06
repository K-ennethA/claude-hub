// hub_changes: who changed what, across the whole hub, and "undo that".
//
// One tool for history and undo, rather than an `undo` argument on every write tool: a change
// can span domains (a visit with new people and a trip, a place deleted with its visits), the
// owner says "undo that" without knowing which tool made it, and "what did Mom change through
// her link?" is a question about the log, not about one domain. Every tool is described in every
// conversation, so one small tool costs less than an argument on twenty.
//
// Reads: the share links (a catalog, for names), then the latest changes (one query over the
// newest 2,000 log rows) and their first rows (one query). Undo adds three queries and one batch
// (src/core/changes.js). Answers are one short line per change.
import { defineTool, ToolError } from '../../core/tools.js';
import { recentChanges, lastChange, changeRows, describeChanges, undoChange, TX_RE } from '../../core/changes.js';
import { listGrants, grantsFor, grantActor } from '../../core/grants.js';

/** One change as a line: "<id> 2026-12-01 18:04 Mom (share link) kitchen_groceries: what; what (+2 more)". */
export function changeLine(c) {
  const flags = [c.undone ? 'undone' : '', c.undoes ? `undid ${c.undoes}` : ''].filter(Boolean).join(', ');
  return `${c.id} ${c.when} ${c.by}${c.tool ? ` ${c.tool}` : ''}: ${c.what.join('; ') || 'nothing left to show'}${c.more ? ` (+${c.more} more)` : ''}${flags ? ` [${flags}]` : ''}`;
}

/** Whose changes `by` means: 'owner', a share link by name or id, or everyone. */
function whoOf(by, grants) {
  if (by === undefined || by === null || by === '' || /^(all|everyone|anyone)$/i.test(by)) return { who: {}, label: undefined };
  if (/^(owner|me|you|claude|myself)$/i.test(by)) return { who: { owner: true }, label: 'the owner' };
  const found = grantsFor(grants, by);
  if (found.length) return { who: { actors: found.map(grantActor) }, label: `${found[0].name}'s share link${found.length > 1 ? 's' : ''}` };
  if (/^grant:[\w-]+$/.test(by)) return { who: { actors: [by] }, label: 'a revoked share link' };
  const names = [...new Set(grants.map((g) => g.name))];
  throw new ToolError(`No share link for "${by}".${names.length ? ` Links: ${names.join(', ')}.` : ''} by can also be "owner".`);
}

export const changes = defineTool({
  name: 'hub_changes',
  description:
    'Recent changes to the hub, newest first: who made each (the owner through Claude, the pages or an API key, or someone through a share link), when, and what changed. ' +
    'Use for "what did Mom change on the list?" (by: "Mom"), "what did I just log?", and "undo that". ' +
    'undo: "last" undoes the owner\'s last change (or the last of `by`), or pass a change id from this list. An undo puts back everything that change touched ' +
    '(records, their people and trip links, a deletion with what went with it) and is itself a change: undo its id to redo. ' +
    'It is refused when something it touched was changed since (undo the later change first). Changes are kept 90 days.',
  input: {
    by: { type: 'string', description: 'Whose changes: "owner", or a share link by who it is for ("Mom") or its id. Default: everyone.' },
    undo: { type: 'string', description: '"last" or a change id to undo.' },
    limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Changes listed (default 10).' },
  },
  handler: async (args, ctx) => {
    const db = ctx.store.db;
    const grants = await listGrants(ctx.store);
    const byId = new Map(grants.map((g) => [g.id, g]));
    const { who, label } = whoOf(args.by, grants);
    const opts = { grants: byId, timeZone: ctx.timeZone };

    if (args.undo !== undefined) {
      const wanted = String(args.undo).trim();
      const tx = /^last$/i.test(wanted) ? await lastChange(db, args.by === undefined ? { owner: true } : who) : wanted;
      if (!tx) throw new ToolError(`Nothing to undo${label ? ` from ${label}` : ''} in the last 90 days.`);
      if (!TX_RE.test(tx)) throw new ToolError(`"${wanted}" is not a change id: call hub_changes to list them.`);
      const done = await undoChange(ctx.store, tx);
      const [line] = describeChanges([{ ...done, count: 0 }], await changeRows(db, [tx], { per: 3 }), opts);
      return {
        undone: changeLine({ ...line, more: undefined }),
        note: `Undone as change ${ctx.store.tx}: undo that id to redo it.`,
      };
    }

    const limit = args.limit ?? 10;
    const found = await recentChanges(db, { ...who, limit: limit + 1 });
    const shown = found.slice(0, limit);
    const rows = await changeRows(db, shown.map((c) => c.tx), { per: 3 });
    return {
      by: label,
      changes: describeChanges(shown, rows, opts).map(changeLine),
      more: found.length > limit ? `showing the latest ${limit}; pass limit (up to 30) for more` : undefined,
      note: shown.length ? 'Ids start each line: pass one as undo to undo that change.' : `No changes${label ? ` from ${label}` : ''} in the last 90 days.`,
    };
  },
});
