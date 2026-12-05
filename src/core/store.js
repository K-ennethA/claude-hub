// Storage over the generic `records` table. Works with Cloudflare D1 in production and with
// the node:sqlite D1 shim in tests (src/testing/sqlite-d1.js), so the same SQL is tested.
//
// A record as domains see it is a flat object:
//   { id, type, date?, ...fields, device, created_at, updated_at }
// `id`, `type`, `date` map to columns; every other field is stored in the JSON `data` column.
//
// Query budget: on Cloudflare's free plan one request may run at most 50 D1 queries, and a
// db.batch() counts as one. So writes of many rows go through putMany/removeMany, never a loop
// of put/remove. Tests count queries (see sqlite-d1.js) to keep tools inside the budget.

const COLUMNS = new Set(['id', 'type', 'date', 'device', 'created_at', 'updated_at', 'domain']);

// The day or time a record is about, falling back to when it was made. Indexed as an
// expression (migration 0003), so filters and sorting must use exactly this text.
const WHEN = 'COALESCE(date, created_at)';

const UPSERT = `INSERT INTO records (domain, id, type, date, data, device, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (domain, id) DO UPDATE SET
    type = excluded.type, date = excluded.date, data = excluded.data,
    device = excluded.device, updated_at = excluded.updated_at
  RETURNING *`;

export function newId(prefix = '') {
  const rand = crypto.getRandomValues(new Uint8Array(5));
  return prefix + Date.now().toString(36) + [...rand].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function rowToRecord(row) {
  if (!row) return null;
  let data = {};
  try {
    data = JSON.parse(row.data || '{}');
  } catch {
    /* corrupted row: keep columns only */
  }
  return {
    ...data,
    id: row.id,
    type: row.type,
    date: row.date ?? undefined,
    device: row.device ?? undefined,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function checkDomain(domain) {
  if (!/^[a-z][a-z0-9_]*$/.test(domain)) throw new Error(`bad domain name: ${domain}`);
}

/**
 * The smallest string greater than every string that starts with `s`, so that
 * `x < after(s)` means "x is s, starts with s, or sorts before it". This lets an inclusive
 * `until` day ("2026-12-05" includes "2026-12-05T21:30") use the index, unlike substr().
 */
export function after(s) {
  const str = String(s);
  if (!str) return str;
  return str.slice(0, -1) + String.fromCharCode(str.charCodeAt(str.length - 1) + 1);
}

/** A record with changes merged in, as patch() stores it: a field set to null is removed. */
export function mergeRecord(current, changes) {
  const { device, created_at, updated_at, ...base } = current;
  const merged = { ...base, ...changes, id: current.id };
  for (const [k, v] of Object.entries(merged)) if (v === null && k !== 'date') delete merged[k];
  return merged;
}

export class Store {
  /**
   * @param {D1Database} db   env.DB, or the sqlite shim in tests
   * @param {object} opts     { device: who is writing, now: () => Date }
   */
  constructor(db, { device = 'server', now = () => new Date() } = {}) {
    this.db = db;
    this.device = device;
    this.now = now;
  }

  #upsert(domain, record, ts) {
    checkDomain(domain);
    const { id = newId(), type, date, ...rest } = record;
    if (!type) throw new Error('record.type is required');
    const data = {};
    for (const [k, v] of Object.entries(rest)) if (!COLUMNS.has(k) && v !== undefined) data[k] = v;
    return this.db.prepare(UPSERT).bind(domain, String(id), type, date ?? null, JSON.stringify(data), this.device, ts, ts);
  }

  /** Insert or replace an entity. Returns the stored record. One query. */
  async put(domain, record) {
    const row = await this.#upsert(domain, record, this.now().toISOString()).first();
    return rowToRecord(row);
  }

  /** Insert or replace many entities in one transaction. One query. Returns the stored records. */
  async putMany(domain, records) {
    if (!records.length) return [];
    const ts = this.now().toISOString();
    const out = await this.db.batch(records.map((r) => this.#upsert(domain, r, ts)));
    return out.map((res) => rowToRecord(res.results?.[0]));
  }

  async get(domain, id) {
    checkDomain(domain);
    const row = await this.db.prepare('SELECT * FROM records WHERE domain = ? AND id = ?').bind(domain, String(id)).first();
    return rowToRecord(row);
  }

  /**
   * Records of a domain, newest first (by `date`, falling back to created_at).
   * @param {object} q { type?: string|string[], since?: 'YYYY-MM-DD', until?: 'YYYY-MM-DD', limit?: number }
   *   `until` is inclusive of the whole day when given as a date.
   */
  async list(domain, { type, since, until, limit = 100000 } = {}) {
    checkDomain(domain);
    const where = ['domain = ?'];
    const args = [domain];
    const types = type === undefined ? [] : [].concat(type);
    if (types.length) {
      where.push(`type IN (${types.map(() => '?').join(', ')})`);
      args.push(...types);
    }
    if (since) {
      where.push(`${WHEN} >= ?`);
      args.push(since);
    }
    if (until) {
      where.push(`${WHEN} < ?`);
      args.push(after(until));
    }
    args.push(limit);
    const { results } = await this.db
      .prepare(`SELECT * FROM records WHERE ${where.join(' AND ')} ORDER BY ${WHEN} DESC, created_at DESC, rowid DESC LIMIT ?`)
      .bind(...args)
      .all();
    return results.map(rowToRecord);
  }

  /** Merge changes into an existing record. A field set to null is removed. Two queries. */
  async patch(domain, id, changes) {
    const current = await this.get(domain, id);
    if (!current) return null;
    return this.put(domain, mergeRecord(current, changes));
  }

  /** Delete; returns true if something was removed. */
  async remove(domain, id) {
    checkDomain(domain);
    const res = await this.db.prepare('DELETE FROM records WHERE domain = ? AND id = ?').bind(domain, String(id)).run();
    return (res?.meta?.changes ?? 0) > 0;
  }

  /** Delete many in one transaction. One query. Returns how many were removed. */
  async removeMany(domain, ids) {
    checkDomain(domain);
    if (!ids.length) return 0;
    const del = 'DELETE FROM records WHERE domain = ? AND id = ?';
    const out = await this.db.batch(ids.map((id) => this.db.prepare(del).bind(domain, String(id))));
    return out.reduce((n, res) => n + (res?.meta?.changes ?? 0), 0);
  }
}
