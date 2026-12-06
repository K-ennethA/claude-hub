// Share links: the owner gives someone a private link (/s/<token>) to the meal plan and grocery
// list, without giving them the passphrase or anything else in the hub.
//
// Only a hash of each token is stored, so the database alone cannot be used to open a link.
// A link can be view-only (see the plan and list, send requests) or can edit (also tick off and
// add grocery items). Revoking deletes it.
//
// Records (domain 'shares'): link { name, hash, can_edit, scope: 'kitchen', last_used? }
// A link named for a person ("Mom") is linked `shared_with` that person (src/core/people.js).
import { newId } from '../core/store.js';
import { ToolError } from '../core/tools.js';
import { resolvePeople, linksTo, PEOPLE } from '../core/people.js';

const D = 'shares';
const enc = new TextEncoder();
export const TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hashToken(token) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`share:${token}`)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Makes a link. The token is returned once, to show the owner; only its hash is kept. */
export async function createShare(ctx, { name, canEdit }) {
  const clean = String(name ?? '').trim().slice(0, 40);
  if (!clean) throw new ToolError('Give the link a name, like who it is for.');
  const existing = await listShares(ctx);
  if (existing.length >= 20) throw new ToolError('At most 20 share links. Revoke one you no longer use.');
  const token = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const rec = { id: newId('sh_'), type: 'link', name: clean, hash: await hashToken(token), can_edit: Boolean(canEdit), scope: 'kitchen' };
  const who = await resolvePeople(ctx.store, [clean], { strict: false });
  const out = await ctx.store.commit({ put: { [PEOPLE]: who.put, [D]: [rec] }, link: linksTo([D, rec.id], 'shared_with', who.people) });
  return { link: out.put[D][0], token };
}

export function listShares(ctx) {
  return ctx.store.list(D, { type: 'link', all: true });
}

export async function revokeShare(ctx, id) {
  const link = await ctx.store.get(D, String(id ?? ''));
  return Boolean(link && link.type === 'link' && (await ctx.store.remove(D, link.id)));
}

/** The link a token opens, or null. Notes when it was last used (at most once an hour). */
export async function openShare(ctx, token) {
  if (!TOKEN_RE.test(String(token ?? ''))) return null;
  const hash = await hashToken(token);
  const link = (await listShares(ctx)).find((l) => l.hash === hash);
  if (!link) return null;
  const now = ctx.now();
  if (!link.last_used || now - Date.parse(link.last_used) > 3600_000) {
    await ctx.store.patch(D, link.id, { last_used: now.toISOString() });
  }
  return link;
}
