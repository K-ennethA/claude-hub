// Storage over the generic `records` table. Works with Cloudflare D1 in production and with
// the node:sqlite D1 shim in tests (src/testing/sqlite-d1.js), so the same SQL is tested.
//
// A record as domains see it is a flat object:
//   { id, type, date?, ...fields, device, created_at, updated_at }
// `id`, `type`, `date` map to columns; every other field is stored in the JSON `data` column.

const COLUMNS = new Set(['id', 'type', 'date', 'device', 'created_at', 'updated_at', 'domain']);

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

  /** Insert or replace an entity. Returns the stored record. */
  async put(domain, record) {
    checkDomain(domain);
    const { id = newId(), type, date, ...rest } = record;
    if (!type) throw new Error('record.type is required');
    const data = {};
    for (const [k, v] of Object.entries(rest)) if (!COLUMNS.has(k) && v !== undefined) data[k] = v;
    const ts = this.now().toISOString();
    await this.db
      .prepare(
        `INSERT INTO records (domain, id, type, date, data, device, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (domain, id) DO UPDATE SET
           type = excluded.type, date = excluded.date, data = excluded.data,
           device = excluded.device, updated_at = excluded.updated_at`
      )
      .bind(domain, String(id), type, date ?? null, JSON.stringify(data), this.device, ts, ts)
      .run();
    return this.get(domain, String(id));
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
      where.push('COALESCE(date, created_at) >= ?');
      args.push(since);
    }
    if (until) {
      where.push('substr(COALESCE(date, created_at), 1, ?) <= ?');
      args.push(until.length, until);
    }
    args.push(limit);
    const { results } = await this.db
      .prepare(`SELECT * FROM records WHERE ${where.join(' AND ')} ORDER BY COALESCE(date, created_at) DESC, created_at DESC, rowid DESC LIMIT ?`)
      .bind(...args)
      .all();
    return results.map(rowToRecord);
  }

  /** Merge changes into an existing record. A field set to null is removed. */
  async patch(domain, id, changes) {
    const current = await this.get(domain, id);
    if (!current) return null;
    const { device, created_at, updated_at, ...base } = current;
    const merged = { ...base, ...changes, id: current.id };
    for (const [k, v] of Object.entries(merged)) if (v === null && k !== 'date') delete merged[k];
    return this.put(domain, merged);
  }

  /** Delete; returns true if something was removed. */
  async remove(domain, id) {
    checkDomain(domain);
    const res = await this.db.prepare('DELETE FROM records WHERE domain = ? AND id = ?').bind(domain, String(id)).run();
    return (res?.meta?.changes ?? 0) > 0;
  }
}
