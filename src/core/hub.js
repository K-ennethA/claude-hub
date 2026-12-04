// Hub-level state: settings, API keys made on the setup page, and the owner's browser session.
import { newId } from './store.js';

const enc = new TextEncoder();

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time comparison of two strings (compares their hashes). */
export async function sameSecret(a, b) {
  if (!a || !b) return false;
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const ua = new Uint8Array(x);
  const ub = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}

// ---------- settings ----------

export async function getSettings(db) {
  const { results } = await db.prepare('SELECT key, value FROM hub_settings').all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

export async function setSetting(db, key, value) {
  await db
    .prepare('INSERT INTO hub_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .bind(key, String(value))
    .run();
}

export function validTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The owner's time zone: chosen on the setup page, else the TIMEZONE var, else UTC. */
export function timeZoneOf(settings, env) {
  if (validTimeZone(settings.timezone)) return settings.timezone;
  if (validTimeZone(env.TIMEZONE)) return env.TIMEZONE;
  return 'UTC';
}

// ---------- API keys ----------

/** Makes a key. The plain key is returned once; only its hash is stored. */
export async function createKey(db, name, now = new Date()) {
  const clean = String(name || '').trim().slice(0, 60) || 'Unnamed key';
  const key = 'hub_' + b64url(crypto.getRandomValues(new Uint8Array(24)));
  const id = newId('k_');
  await db
    .prepare('INSERT INTO hub_keys (id, name, hash, created_at) VALUES (?, ?, ?, ?)')
    .bind(id, clean, await sha256Hex(key), now.toISOString())
    .run();
  return { id, name: clean, key };
}

export async function listKeys(db) {
  const { results } = await db.prepare('SELECT id, name, created_at, last_used_at FROM hub_keys ORDER BY created_at DESC').all();
  return results;
}

export async function revokeKey(db, id) {
  const res = await db.prepare('DELETE FROM hub_keys WHERE id = ?').bind(String(id)).run();
  return (res?.meta?.changes ?? 0) > 0;
}

/**
 * Who a bearer token belongs to: the HUB_API_KEY secret, a key made on the setup page, or nobody.
 * Returns { id, name } or null.
 */
export async function checkKey(env, token, now = new Date()) {
  if (!token) return null;
  if (env.HUB_API_KEY && (await sameSecret(token, env.HUB_API_KEY))) return { id: 'env', name: 'HUB_API_KEY' };
  if (!token.startsWith('hub_')) return null;
  const row = await env.DB.prepare('SELECT id, name, last_used_at FROM hub_keys WHERE hash = ?').bind(await sha256Hex(token)).first();
  if (!row) return null;
  // Record use at most once an hour, to avoid a write on every request.
  const ts = now.toISOString();
  if (!row.last_used_at || ts.slice(0, 13) !== row.last_used_at.slice(0, 13)) {
    await env.DB.prepare('UPDATE hub_keys SET last_used_at = ? WHERE id = ?').bind(ts, row.id).run();
  }
  return { id: row.id, name: row.name };
}

// ---------- owner session (setup page) ----------

export const SESSION_COOKIE = 'hub_owner';
const SESSION_HOURS = 12;

async function sessionKey(passphrase) {
  // Derived from the passphrase: changing the passphrase signs everyone out.
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(`claude-hub session v1:${passphrase}`));
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function makeSession(passphrase, now = new Date()) {
  const exp = String(now.getTime() + SESSION_HOURS * 3600_000);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await sessionKey(passphrase), enc.encode(exp)));
  return `${exp}.${b64url(sig)}`;
}

export async function checkSession(passphrase, value, now = new Date()) {
  if (!passphrase || !value) return false;
  const [exp, sig] = String(value).split('.');
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < now.getTime()) return false;
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', await sessionKey(passphrase), enc.encode(exp)));
  return sameSecret(b64url(expected), sig);
}

export function readCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}
