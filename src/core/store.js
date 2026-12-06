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
//
// Reads ask for what the tool needs (docs/DATA-MODEL.md, section 3). Catalog types (things the
// owner has: titles, books, places, recipes) may be loaded whole with `all: true`. Log types
// (meals, watches, visits...) grow forever, so they are read by date window, limit, parent, or
// totals computed in SQL. Work done in SQL does not count toward the Worker's CPU limit.
import { fold } from './search.js';

const COLUMNS = new Set(['id', 'type', 'date', 'device', 'created_at', 'updated_at', 'domain']);

// Accent-insensitive search. SQLite's lower() only folds A-Z, so a record whose text has words
// that fold differently ("Phở" -> "pho") also stores those folded words in `data` under this key,
// written by put() and never returned. find() looks for folded query words in lower(data), so
// "pho" finds "Phở" and "phở" finds "Pho". The key has no two letters in a row, so no query word
// can match the key itself.
export const FOLD_KEY = '_f';

/** The folded forms of words in `json` that SQLite's lower() would not match, or undefined. */
export function foldedWords(json) {
  if (!/[^\x00-\x7f]/.test(json)) return undefined;
  const out = new Set();
  for (const w of json.match(/[\p{L}\p{N}\p{M}]+/gu) || []) {
    if (!/[^\x00-\x7f]/.test(w)) continue;
    const f = fold(w);
    if (f !== w.replace(/[A-Z]/g, (c) => c.toLowerCase())) out.add(f);
  }
  return out.size ? [...out].join(' ') : undefined;
}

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

const SELECT_COLUMNS = 'id, type, date, device, created_at, updated_at';

/** Columns plus all of `data`, or only the named JSON fields. */
function selectSql(fields) {
  if (!fields) return `${SELECT_COLUMNS}, data`;
  const pairs = fields.filter((f) => !COLUMN_FIELDS.has(f)).map((f) => {
    if (!/^[a-z_][a-z0-9_]*$/.test(f)) throw new Error(`bad field name: ${f}`);
    return `'${f}', data -> '$.${f}'`;
  });
  return `${SELECT_COLUMNS}, ${pairs.length ? `json_object(${pairs.join(', ')})` : "'{}'"} AS data`;
}

function orderSql(order) {
  const by = order?.by ?? 'when';
  const dir = order?.desc === false ? 'ASC' : 'DESC';
  if (by === 'when') return `${WHEN} ${dir}, created_at ${dir}, rowid ${dir}`;
  if (by === 'created') return `created_at ${dir}, rowid ${dir}`;
  return `${fieldSql(by)} ${dir}, ${WHEN} DESC, rowid DESC`;
}

/** A row as a record; with `fields`, missing fields (null in the projection) are left out. */
function toRecord(row, fields) {
  const rec = rowToRecord(row);
  if (fields && rec) for (const f of fields) if (rec[f] === null) delete rec[f];
  return rec;
}

function rowToRecord(row) {
  if (!row) return null;
  let data = {};
  try {
    data = JSON.parse(row.data || '{}');
  } catch {
    /* corrupted row: keep columns only */
  }
  delete data[FOLD_KEY];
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

// A field in where/order/fields/group: a column, or a path into the JSON data.
const FIELD_RE = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)*$/;
const COLUMN_FIELDS = new Set(['id', 'type', 'date', 'created_at', 'updated_at', 'device']);

function fieldSql(field) {
  if (field === 'when') return WHEN;
  if (!FIELD_RE.test(field)) throw new Error(`bad field name: ${field}`);
  if (COLUMN_FIELDS.has(field)) return field;
  return `json_extract(data, '$.${field}')`;
}

const OPS = { eq: '=', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' };

/**
 * SQL for a `where` object. Each key is a field; each value is a plain value (equals), null
 * (missing), or an object of operators:
 *   eq ne gt gte lt lte   compare
 *   in: [..]              one of
 *   has: x                the field is an array containing x
 *   exists: bool          the field is present (not null)
 *   eqi: 'text'           equals, ignoring case
 */
function whereSql(where, out) {
  for (const [field, cond] of Object.entries(where || {})) {
    const col = fieldSql(field);
    if (cond === null) {
      out.where.push(`${col} IS NULL`);
      continue;
    }
    if (typeof cond !== 'object' || Array.isArray(cond)) {
      out.where.push(`${col} = ?`);
      out.args.push(cond);
      continue;
    }
    for (const [op, v] of Object.entries(cond)) {
      if (v === undefined) continue;
      if (OPS[op]) {
        out.where.push(`${col} ${OPS[op]} ?`);
        out.args.push(v);
      } else if (op === 'in') {
        if (!v.length) out.where.push('0');
        else {
          out.where.push(`${col} IN (${v.map(() => '?').join(', ')})`);
          out.args.push(...v);
        }
      } else if (op === 'has') {
        out.where.push(`EXISTS (SELECT 1 FROM json_each(data, '$.${field}') WHERE value = ?)`);
        out.args.push(v);
      } else if (op === 'exists') {
        out.where.push(`${col} IS ${v ? 'NOT ' : ''}NULL`);
      } else if (op === 'eqi') {
        out.where.push(`lower(${col}) = lower(?)`);
        out.args.push(v);
      } else {
        throw new Error(`unknown where operator: ${op}`);
      }
    }
  }
}

/** Words of a search text for the SQL prefilter: folded (no case, no accents), plurals trimmed so "tacos" finds "taco". */
export function searchWords(text) {
  const words = fold(text || '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2);
  return [...new Set(words.map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)))];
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
    for (const [k, v] of Object.entries(rest)) if (!COLUMNS.has(k) && k !== FOLD_KEY && v !== undefined) data[k] = v;
    let json = JSON.stringify(data);
    const folded = foldedWords(json);
    if (folded) json = JSON.stringify({ ...data, [FOLD_KEY]: folded });
    return this.db.prepare(UPSERT).bind(domain, String(id), type, date ?? null, json, this.device, ts, ts);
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

  /** Records by id, in the order asked; missing ids are skipped. One query. */
  async getMany(domain, ids, { fields } = {}) {
    checkDomain(domain);
    const unique = [...new Set(ids.filter((x) => x != null).map(String))];
    if (!unique.length) return [];
    const chunks = [];
    for (let i = 0; i < unique.length; i += 90) chunks.push(unique.slice(i, i + 90));
    const stmts = chunks.map((c) =>
      this.db.prepare(`SELECT ${selectSql(fields)} FROM records WHERE domain = ? AND id IN (${c.map(() => '?').join(', ')})`).bind(domain, ...c),
    );
    const results = stmts.length === 1 ? [(await stmts[0].all()).results] : (await this.db.batch(stmts)).map((r) => r.results);
    const byId = new Map(results.flat().map((row) => [row.id, toRecord(row, fields)]));
    return unique.map((id) => byId.get(id)).filter(Boolean);
  }

  #query(domain, { type, since, until, where, parent }) {
    checkDomain(domain);
    const out = { where: ['domain = ?'], args: [domain] };
    const types = type === undefined ? [] : [].concat(type);
    if (types.length) {
      out.where.push(`type IN (${types.map(() => '?').join(', ')})`);
      out.args.push(...types);
    }
    if (since) {
      out.where.push(`${WHEN} >= ?`);
      out.args.push(since);
    }
    if (until) {
      out.where.push(`${WHEN} < ?`);
      out.args.push(after(until));
    }
    if (parent !== undefined) {
      out.where.push(`json_extract(data, '$.parent') = ?`);
      out.args.push(String(parent));
    }
    whereSql(where, out);
    return out;
  }

  /**
   * Records of a domain, newest first (by `date`, falling back to created_at).
   * @param {object} q
   *   type     string or array of types
   *   since, until  'YYYY-MM-DD' (or ISO); `until` includes that whole day
   *   where    filters on fields, run in SQL (see whereSql)
   *   order    { by: field | 'when' | 'created', desc = true }; default newest first
   *   fields   only these fields of the JSON data (columns always come back)
   *   limit    default 50. `all: true` returns every match: only for catalog types.
   */
  async list(domain, { type, since, until, where, parent, order, fields, limit = 50, all = false } = {}) {
    const q = this.#query(domain, { type, since, until, where, parent });
    let sql = `SELECT ${selectSql(fields)} FROM records WHERE ${q.where.join(' AND ')} ORDER BY ${orderSql(order)}`;
    if (!all) {
      sql += ' LIMIT ?';
      q.args.push(limit);
    }
    const { results } = await this.db.prepare(sql).bind(...q.args).all();
    return results.map((row) => toRecord(row, fields));
  }

  /** The newest record: by `date` (by: 'when', default) or by when it was logged (by: 'created'). */
  async latest(domain, { by = 'when', ...q } = {}) {
    const [rec] = await this.list(domain, { ...q, order: { by }, limit: 1 });
    return rec ?? null;
  }

  /** Records that belong to one record (their `parent`): a title's watches, a place's visits. */
  async children(domain, parent, q = {}) {
    return this.list(domain, { ...q, parent });
  }

  /**
   * Text search, first pass: records containing any word of `text` (ignoring case and accents,
   * plurals trimmed), newest first, up to `limit` (default 200). Rank them in code with search().
   */
  async find(domain, { text, limit = 200, ...q } = {}) {
    const words = searchWords(text);
    if (!words.length) return this.list(domain, { ...q, limit });
    const base = this.#query(domain, q);
    base.where.push(`(${words.map(() => 'instr(lower(data), ?) > 0').join(' OR ')})`);
    base.args.push(...words);
    const { results } = await this.db
      .prepare(`SELECT ${selectSql(q.fields)} FROM records WHERE ${base.where.join(' AND ')} ORDER BY ${orderSql(q.order)} LIMIT ?`)
      .bind(...base.args, limit)
      .all();
    return results.map((row) => toRecord(row, q.fields));
  }

  /**
   * Totals computed in SQL. `by`: 'day' | 'week' (starting Monday) | 'month' | 'year' | a field,
   * or omitted for one row over everything. `count` is always included; `sum`, `avg`, `min`,
   * `max` take arrays of fields; `values` too, for each field's distinct values as an array (one
   * row instead of one per record: the keys on a grocery list). Returns
   * [{ key, count, sum: {f}, avg: {f}, min: {f}, max: {f}, values: {f: [..]} }], oldest key first.
   */
  async group(domain, { by, sum = [], avg = [], min = [], max = [], values = [], ...q } = {}) {
    const base = this.#query(domain, q);
    const day = `substr(${WHEN}, 1, 10)`;
    const keys = { day, week: `date(${day}, '-6 days', 'weekday 1')`, month: `substr(${WHEN}, 1, 7)`, year: `substr(${WHEN}, 1, 4)` };
    const key = by === undefined ? "''" : keys[by] ?? fieldSql(by);
    const cols = ['COUNT(*) AS n'];
    const aggs = [];
    for (const [fn, list] of Object.entries({ sum, avg, min, max, values })) {
      for (const field of list) {
        const sql = fn === 'values' ? `json_group_array(DISTINCT ${fieldSql(field)})` : `${fn.toUpperCase()}(${fieldSql(field)})`;
        cols.push(`${sql} AS a${aggs.length}`);
        aggs.push([fn, field]);
      }
    }
    const { results } = await this.db
      .prepare(`SELECT ${key} AS k, ${cols.join(', ')} FROM records WHERE ${base.where.join(' AND ')} GROUP BY k ORDER BY k`)
      .bind(...base.args)
      .all();
    return results.map((row) => {
      const out = { key: row.k, count: row.n };
      aggs.forEach(([fn, field], i) => {
        const v = row[`a${i}`];
        (out[fn] ||= {})[field] = fn === 'values' ? JSON.parse(v).filter((x) => x !== null) : v;
      });
      return out;
    });
  }

  /**
   * Runs of consecutive days with at least one matching record (streaks), found in SQL over all
   * of history: two rows come back however long it is. Takes the filters of list().
   * Returns { longest, last } (each { first, last, days }), or null when nothing matches:
   * `longest` is the longest run (the most recent of equal ones), `last` the most recent run.
   */
  async runs(domain, q = {}) {
    const base = this.#query(domain, q);
    const { results } = await this.db
      .prepare(
        `WITH d AS (SELECT DISTINCT substr(${WHEN}, 1, 10) AS day FROM records WHERE ${base.where.join(' AND ')}),
        r AS (SELECT MIN(day) AS first_day, MAX(day) AS last_day, COUNT(*) AS days
          FROM (SELECT day, julianday(day) - ROW_NUMBER() OVER (ORDER BY day) AS island FROM d) GROUP BY island)
        SELECT 'longest' AS k, * FROM (SELECT * FROM r ORDER BY days DESC, last_day DESC LIMIT 1)
        UNION ALL SELECT 'last' AS k, * FROM (SELECT * FROM r ORDER BY last_day DESC LIMIT 1)`
      )
      .bind(...base.args)
      .all();
    if (!results.length) return null;
    const run = (k) => {
      const row = results.find((x) => x.k === k);
      return { first: row.first_day, last: row.last_day, days: row.days };
    };
    return { longest: run('longest'), last: run('last') };
  }

  /** How many records match. One query. */
  async count(domain, q = {}) {
    const [row] = await this.group(domain, q);
    return row?.count ?? 0;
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

  /**
   * Puts and deletes together, in one transaction. One query.
   * Returns { put: stored records, removed: how many were deleted }.
   */
  async write(domain, { put = [], remove = [] } = {}) {
    checkDomain(domain);
    if (!put.length && !remove.length) return { put: [], removed: 0 };
    const ts = this.now().toISOString();
    const del = 'DELETE FROM records WHERE domain = ? AND id = ?';
    const out = await this.db.batch([
      ...remove.map((id) => this.db.prepare(del).bind(domain, String(id))),
      ...put.map((r) => this.#upsert(domain, r, ts)),
    ]);
    return {
      put: out.slice(remove.length).map((res) => rowToRecord(res.results?.[0])),
      removed: out.slice(0, remove.length).reduce((n, res) => n + (res?.meta?.changes ?? 0), 0),
    };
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
