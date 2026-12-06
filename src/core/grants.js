// Grants: what the owner shares, with whom, and whether they can change it.
//
// A grant is a capability URL (/s/<token>): whoever has the link can open what it grants, with
// no account and no passphrase. Only a hash of the token is stored, so the database alone cannot
// open a link, and a token is shown once, when it is made. Revoking deletes the grant: the link
// stops working on the next request.
//
// Records (domain 'shares', a catalog of at most 20):
//   grant { name (who it is for), hash, scope, target? (a list or trip id), can_edit, last_used? }
// Scopes (SCOPES): the kitchen (this week's meal plan and the grocery list), the watchlist, the
// reading list, one list, or one trip or occasion. Each guest page (src/app/shared.js,
// src/app/guest.js) reads only its scope and offers only its scope's edits; every guest write
// goes through the same tools as the owner's, logged in `changes` as `grant:<id>`.
// A grant is linked `shared_with` the person it is named for (src/core/people.js).
//
// Before phase 6 these were type `link` records, kitchen only. The `hub-share-grants` backfill
// turns them into grants with the same id and hash, so links already sent keep working; until it
// has run, both types are read.
import { newId, Store } from './store.js';
import { ToolError } from './tools.js';
import { resolvePeople, linksTo, PEOPLE, personKey } from './people.js';
import { changesSince } from './changes.js';

export const GRANTS = 'shares';
export const MAX_GRANTS = 20;
/** Guest writes allowed per grant per hour (tool calls through the page). */
export const GUEST_WRITES_PER_HOUR = 60;
export const TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;

/** What each scope shows and what an edit link may do. */
export const SCOPES = {
  kitchen: { label: 'meal plan & groceries', view: 'see this week\'s meals and the grocery list, and send requests', edit: 'tick off and add groceries' },
  watchlist: { label: 'watchlist', view: 'see the watchlist', edit: 'add titles and mark them watched' },
  reading: { label: 'reading list', view: 'see the reading list', edit: 'add books' },
  list: { label: 'list', view: 'see the list', edit: 'add things to it', target: true },
  trip: { label: 'trip', view: 'see what is on the trip', edit: 'suggest places for it', target: true },
};

const enc = new TextEncoder();

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function hashToken(token) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`share:${token}`)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Compares two hex hashes in time that does not depend on where they differ. */
export function sameHash(a, b) {
  const x = String(a ?? '');
  const y = String(b ?? '');
  let diff = x.length ^ y.length;
  for (let i = 0; i < 64; i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}

/** A grant as the hub uses it; a pre-phase-6 kitchen `link` reads as a kitchen grant. */
function asGrant(r) {
  return { ...r, scope: SCOPES[r.scope] ? r.scope : 'kitchen', can_edit: Boolean(r.can_edit) };
}

/** Every grant (a small catalog). One query. */
export async function listGrants(store, { scope } = {}) {
  const all = (await store.list(GRANTS, { type: ['grant', 'link'], all: true })).map(asGrant);
  return scope ? all.filter((g) => g.scope === scope) : all;
}

/** The changes-log actor of a grant. */
export const grantActor = (g) => `grant:${g.id}`;

/**
 * Makes a grant. The token is returned once, to show the owner; only its hash is kept.
 * `target` is the list or trip record for those scopes.
 */
export async function createGrant(ctx, { name, scope = 'kitchen', target, canEdit = false }) {
  const clean = String(name ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!clean) throw new ToolError('Say who the link is for, like "Mom".');
  if (!SCOPES[scope]) throw new ToolError(`Unknown scope ${scope}: one of ${Object.keys(SCOPES).join(', ')}.`);
  if (SCOPES[scope].target && !target?.id) throw new ToolError(`A ${scope} link needs the ${scope} it shares.`);
  const existing = await listGrants(ctx.store);
  if (existing.length >= MAX_GRANTS) throw new ToolError(`At most ${MAX_GRANTS} share links. Revoke one you no longer use.`);
  const token = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const rec = { id: newId('sh_'), type: 'grant', name: clean, hash: await hashToken(token), scope, can_edit: Boolean(canEdit) };
  if (target) rec.target = String(target.id);
  const who = await resolvePeople(ctx.store, [clean], { strict: false });
  const out = await ctx.store.commit({ put: { [PEOPLE]: who.put, [GRANTS]: [rec] }, link: linksTo([GRANTS, rec.id], 'shared_with', who.people) });
  return { grant: asGrant(out.put[GRANTS][0]), token };
}

/** Deletes grants by id. Returns how many were deleted. One query. */
export async function revokeGrants(ctx, ids) {
  const want = new Set(ids.map(String));
  const found = (await listGrants(ctx.store)).filter((g) => want.has(g.id));
  if (!found.length) return 0;
  return ctx.store.removeMany(GRANTS, found.map((g) => g.id));
}

/** Grants named for someone ("Mom", any case or accent) or with that id. */
export function grantsFor(grants, who) {
  const w = String(who ?? '').trim();
  const byId = grants.filter((g) => g.id === w || `grant:${g.id}` === w);
  if (byId.length) return byId;
  const k = personKey(w);
  return k ? grants.filter((g) => personKey(g.name) === k) : [];
}

/**
 * The grant a token opens, or null. Every grant's hash is compared, each in constant time, so
 * the time taken says nothing about which hash came close. Notes when it was last used, at most
 * once an hour, without logging that as a change.
 */
export async function openGrant(ctx, token) {
  if (!TOKEN_RE.test(String(token ?? ''))) return null;
  const hash = await hashToken(token);
  let found = null;
  for (const g of await listGrants(ctx.store)) if (sameHash(g.hash, hash) && !found) found = g;
  if (!found) return null;
  const now = ctx.now();
  if (!found.last_used || now - Date.parse(found.last_used) > 3600_000) {
    const quiet = new Store(ctx.store.db, { device: ctx.store.device, now: ctx.now, log: false });
    const { device, created_at, updated_at, ...rec } = found;
    await quiet.put(GRANTS, { ...rec, last_used: now.toISOString() });
  }
  return found;
}

/** Whether a guest may write now: under GUEST_WRITES_PER_HOUR changes in the last hour. One query. */
export async function guestMayWrite(ctx, grant) {
  const since = new Date(ctx.now().getTime() - 3600_000).toISOString();
  return (await changesSince(ctx.store.db, grantActor(grant), since)) < GUEST_WRITES_PER_HOUR;
}

/** "Mom: Comfort movies (list), can edit, last opened 2026-11-30"; with what: false, without what it shares. */
export function grantLine(g, targetName, { what = true } = {}) {
  const shares = SCOPES[g.scope].target ? `${targetName || `a deleted ${g.scope}`} (${g.scope})` : SCOPES[g.scope].label;
  return `${g.name}: ${what ? `${shares}, ` : ''}${g.can_edit ? 'can edit' : 'view only'}, ${g.last_used ? `last opened ${g.last_used.slice(0, 10)}` : 'not opened yet'}`;
}

/** What a grant lets someone do, in words. */
export const grantPowers = (g) => (g.can_edit ? `${SCOPES[g.scope].view}, and ${SCOPES[g.scope].edit}` : SCOPES[g.scope].view);

// ---------------------------------------------------------------- the backfill

/**
 * Share links made before phase 6 (type `link`, kitchen only) become grants with the same id,
 * hash and settings, so links already sent keep working. A catalog of at most 20: one step.
 */
export const grantsBackfill = {
  name: 'hub-share-grants',
  async step({ store }) {
    const old = await store.list(GRANTS, { type: 'link', all: true });
    await store.putMany(GRANTS, old.map(({ device, created_at, updated_at, ...r }) => ({ ...r, type: 'grant', scope: SCOPES[r.scope] ? r.scope : 'kitchen', can_edit: Boolean(r.can_edit) })));
    return { done: true };
  },
};
