// The owner's side of share links on the pages (the kitchen page's Sharing section and the
// settings page): each link with what it lets them do and what was changed through it, with an
// Undo button per change. Grants themselves live in src/core/grants.js; guests' pages are
// shared.js and guest.js.
import { esc } from '../html.js';
import { listGrants, grantActor, grantPowers, SCOPES } from '../core/grants.js';
import { recentChanges, changeRows, describeChanges } from '../core/changes.js';
import { loadGroups } from '../core/lists.js';

/**
 * Grants (of one scope, or all) with the latest changes made through each, and the names of the
 * lists and trips they share. Up to four queries, none growing with the log.
 */
export async function grantsWithHistory(ctx, { scope, per = 3 } = {}) {
  const grants = await listGrants(ctx.store, { scope });
  const out = { grants, history: new Map(), targets: new Map() };
  if (!grants.length) return out;
  const [changes, groups] = await Promise.all([
    recentChanges(ctx.store.db, { actors: grants.map(grantActor), limit: Math.min(60, grants.length * per * 2) }),
    grants.some((g) => SCOPES[g.scope].target) ? loadGroups(ctx.store) : [],
  ]);
  for (const g of groups) out.targets.set(g.id, g.name);
  const rows = await changeRows(ctx.store.db, changes.map((c) => c.tx), { per: 2 });
  const lines = describeChanges(changes, rows, { grants: new Map(grants.map((g) => [g.id, g])), timeZone: ctx.timeZone });
  changes.forEach((c, i) => {
    const list = out.history.get(c.actor) || [];
    if (list.length < per) list.push(lines[i]);
    out.history.set(c.actor, list);
  });
  return out;
}

/** What a grant shares, for a person reading the page: "Comfort movies (list)" or "watchlist". */
export function grantWhat(g, targets) {
  return SCOPES[g.scope].target ? `${targets.get(g.target) || `a deleted ${g.scope}`} (${g.scope})` : SCOPES[g.scope].label;
}

/** The latest changes made through one link, each with an Undo button. `back` keeps the page's query. */
export function historyHtml(items, back) {
  if (!items?.length) return '';
  const row = (c) => `<li><div class="what">${esc(c.what.join('; ') || 'a change')}${c.more ? ` <span class="meta">+${c.more} more</span>` : ''}<div class="meta">${esc(c.when)}${c.undone ? ' · undone' : ''}</div></div>
${c.undone ? '' : `<form class="inline" method="post" onsubmit="return confirm('Undo this change?')"><input type="hidden" name="action" value="change_undo"><input type="hidden" name="id" value="${esc(c.id)}">${back !== undefined ? `<input type="hidden" name="back" value="${esc(back)}">` : ''}<button aria-label="Undo: ${esc(c.what[0] || 'this change')}">Undo</button></form>`}</li>`;
  return `<details class="more"><summary>What they changed lately (${items.length})</summary><ul class="rows">${items.map(row).join('')}</ul></details>`;
}

/** A grant's settings line: what they can do and when it was last opened. */
export function grantMeta(g) {
  return `${g.can_edit ? 'can edit' : 'view only'} · ${g.last_used ? `last opened ${g.last_used.slice(0, 10)}` : 'not opened yet'}`;
}

export { grantPowers };
