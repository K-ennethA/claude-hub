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
//
// Links (the `links` table, section 2 of the plan) connect two records across domains: a visit
// `with` a person, a planned meal `of` a recipe. They are written with `commit` in the same batch
// as the records they connect, and read with `related`, `relatedMany` and `linkCounts`.
import { fold } from './search.js';
import { checkRel } from './links.js';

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

/** Columns plus all of `data`, or only the named JSON fields. `t`: the records table's alias in a join. */
function selectSql(fields, t = '') {
  const p = t ? `${t}.` : '';
  const columns = t ? SELECT_COLUMNS.split(', ').map((c) => `${p}${c} AS ${c}`).join(', ') : SELECT_COLUMNS;
  if (!fields) return `${columns}, ${p}data AS data`;
  const pairs = fields.filter((f) => !COLUMN_FIELDS.has(f)).map((f) => {
    if (!/^[a-z_][a-z0-9_]*$/.test(f)) throw new Error(`bad field name: ${f}`);
    return `'${f}', ${p}data -> '$.${f}'`;
  });
  return `${columns}, ${pairs.length ? `json_object(${pairs.join(', ')})` : "'{}'"} AS data`;
}

/**
 * ORDER BY for `order`: { by, desc = true, rank? } or an array of them (the first sorts first).
 * `rank` sorts by a list of values instead of the field itself: ['high', '*', 'low'] puts high
 * first and low last, '*' standing for every other value, missing included.
 */
function orderSql(order) {
  if (Array.isArray(order)) {
    if (!order.length) return orderSql();
    return [...order.map((o) => orderKey(o)), `${WHEN} DESC`, 'rowid DESC'].join(', ');
  }
  const by = order?.by ?? 'when';
  const dir = order?.desc === false ? 'ASC' : 'DESC';
  if (by === 'when') return `${WHEN} ${dir}, created_at ${dir}, rowid ${dir}`;
  if (by === 'created') return `created_at ${dir}, rowid ${dir}`;
  return `${orderKey(order)}, ${WHEN} DESC, rowid DESC`;
}

function orderKey({ by, desc, rank } = {}) {
  const col = by === 'created' ? 'created_at' : fieldSql(by ?? 'when');
  if (!rank) return `${col} ${desc === false ? 'ASC' : 'DESC'}`;
  const rest = rank.includes('*') ? rank.indexOf('*') : rank.length;
  const whens = rank.map((v, i) => {
    if (v === '*') return '';
    if (!/^[\w -]{1,40}$/.test(String(v))) throw new Error(`bad rank value: ${v}`);
    return ` WHEN '${v}' THEN ${i}`;
  });
  return `CASE ${col}${whens.join('')} ELSE ${rest} END ASC`;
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
 *   hasAny: [..]          the field is an array containing any of these
 *   exists: bool          the field is present (not null)
 *   eqi: 'text'           equals, ignoring case
 *   contains: 'text'      a text field contains this, ignoring case (A-Z only: use find() for accents)
 *   has_contains: 'text'  the field is an array with an element containing this, ignoring case
 *                         (genre "comedy" matches "dark comedy")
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
      } else if (op === 'hasAny') {
        if (!v.length) out.where.push('0');
        else {
          out.where.push(`EXISTS (SELECT 1 FROM json_each(data, '$.${field}') WHERE value IN (${v.map(() => '?').join(', ')}))`);
          out.args.push(...v);
        }
      } else if (op === 'exists') {
        out.where.push(`${col} IS ${v ? 'NOT ' : ''}NULL`);
      } else if (op === 'eqi') {
        out.where.push(`lower(${col}) = lower(?)`);
        out.args.push(v);
      } else if (op === 'contains') {
        out.where.push(`instr(lower(${col}), lower(?)) > 0`);
        out.args.push(v);
      } else if (op === 'has_contains') {
        out.where.push(`EXISTS (SELECT 1 FROM json_each(data, '$.${field}') WHERE instr(lower(value), lower(?)) > 0)`);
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

  #query(domain, { type, since, until, where, parent, parentWhere }) {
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
    if (parentWhere && Object.keys(parentWhere).length) {
      // Filters on each record's parent (a watch's title), looked up by primary key. Inside the
      // subquery, `data` is the parent's: the alias hides the outer table's columns there.
      const sub = { where: [], args: [] };
      whereSql(parentWhere, sub);
      out.where.push(`EXISTS (SELECT 1 FROM records p WHERE p.domain = records.domain AND p.id = json_extract(records.data, '$.parent') AND ${sub.where.join(' AND ')})`);
      out.args.push(...sub.args);
    }
    return out;
  }

  /**
   * Records of a domain, newest first (by `date`, falling back to created_at).
   * @param {object} q
   *   type     string or array of types
   *   since, until  'YYYY-MM-DD' (or ISO); `until` includes that whole day
   *   where    filters on fields, run in SQL (see whereSql)
   *   parentWhere  the same filters on each record's parent (watches of titles rated 8+)
   *   order    { by: field | 'when' | 'created', desc = true, rank? }, or an array; default newest first
   *   fields   only these fields of the JSON data (columns always come back)
   *   limit    default 50. `all: true` returns every match: only for catalog types.
   */
  async list(domain, { type, since, until, where, parent, parentWhere, order, fields, limit = 50, all = false } = {}) {
    const q = this.#query(domain, { type, since, until, where, parent, parentWhere });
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
   * `every: true` keeps only records containing every word (a name looked up exactly).
   */
  async find(domain, { text, limit = 200, every = false, ...q } = {}) {
    const words = searchWords(text);
    if (!words.length) return this.list(domain, { ...q, limit });
    const base = this.#query(domain, q);
    base.where.push(`(${words.map(() => 'instr(lower(data), ?) > 0').join(every ? ' AND ' : ' OR ')})`);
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
   *   each   an array field of the records (e.g. 'items'): group its elements instead, so `by`
   *          and the totals name fields of each element (calories per food over meal items).
   *          The other filters still apply to the records.
   *   top    only the N biggest groups, by the sum of `rank` (one of the `sum` fields) or else by
   *          count, biggest first: a bounded answer however many groups there are.
   */
  async group(domain, { by, sum = [], avg = [], min = [], max = [], values = [], each, top, rank, ...q } = {}) {
    const base = this.#query(domain, q);
    const day = `substr(${WHEN}, 1, 10)`;
    const keys = { day, week: `date(${day}, '-6 days', 'weekday 1')`, month: `substr(${WHEN}, 1, 7)`, year: `substr(${WHEN}, 1, 4)` };
    let field = fieldSql;
    let from = `records WHERE ${base.where.join(' AND ')}`;
    if (each !== undefined) {
      if (!/^[a-z_][a-z0-9_]*$/.test(each)) throw new Error(`bad field name: ${each}`);
      // A subquery, so the records' columns don't clash with json_each's (id, type, key...).
      from = `(SELECT * FROM records WHERE ${base.where.join(' AND ')}) r, json_each(r.data, '$.${each}') e`;
      field = (f) => {
        if (!FIELD_RE.test(f)) throw new Error(`bad field name: ${f}`);
        return `json_extract(e.value, '$.${f}')`;
      };
    }
    const key = by === undefined ? "''" : keys[by] ?? field(by);
    const cols = ['COUNT(*) AS n'];
    const aggs = [];
    for (const [fn, list] of Object.entries({ sum, avg, min, max, values })) {
      for (const f of list) {
        const sql = fn === 'values' ? `json_group_array(DISTINCT ${field(f)})` : `${fn.toUpperCase()}(${field(f)})`;
        cols.push(`${sql} AS a${aggs.length}`);
        aggs.push([fn, f]);
      }
    }
    let order = 'ORDER BY k';
    const args = [...base.args];
    if (top !== undefined) {
      if (rank !== undefined && !sum.includes(rank)) throw new Error('rank must be one of the sum fields');
      order = `ORDER BY ${rank === undefined ? 'n' : `a${aggs.findIndex(([fn, f]) => fn === 'sum' && f === rank)}`} DESC, k LIMIT ?`;
      args.push(top);
    }
    const { results } = await this.db
      .prepare(`SELECT ${key} AS k, ${cols.join(', ')} FROM ${from} GROUP BY k ${order}`)
      .bind(...args)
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

  // ---------- links and writes across domains ----------
  // A link is { from: [domain, id], rel, to: [domain, id], position?, data?, keep? }; `rel` is one
  // of RELS (src/core/links.js). Both ends must exist when it is written (foreign keys), so write
  // new records and their links together with commit(), which puts records first. Writing a link
  // that exists replaces its position and data, unless `keep: true`: then it is left as it is
  // (putting something on a list again keeps its place and note).

  #linkStmt(l, ts) {
    const [fd, fi] = linkEnd(l.from, 'from');
    const [td, ti] = linkEnd(l.to, 'to');
    return this.db.prepare(l.keep ? LINK_INSERT : LINK_UPSERT).bind(fd, fi, checkRel(l.rel), td, ti, l.position ?? null, JSON.stringify(l.data ?? {}), ts);
  }

  /** { from?, to?, rel? }: the links of one record (either end), optionally of one relation. */
  #unlinkStmt(u) {
    const where = [];
    const args = [];
    for (const end of ['from', 'to']) {
      if (!u[end]) continue;
      const [d, id] = linkEnd(u[end], end);
      where.push(`${end}_domain = ? AND ${end}_id = ?`);
      args.push(d, id);
    }
    if (!where.length) throw new Error('unlink needs from or to');
    if (u.rel !== undefined) {
      where.push('rel = ?');
      args.push(checkRel(u.rel));
    }
    return this.db.prepare(`DELETE FROM links WHERE ${where.join(' AND ')}`).bind(...args);
  }

  /** { from, to }: copies every link of record `from` onto record `to` (merging two people). */
  #moveStmts(m) {
    const [fd, fi] = linkEnd(m.from, 'from');
    const [td, ti] = linkEnd(m.to, 'to');
    const cols = 'from_domain, from_id, rel, to_domain, to_id, position, data, created_at';
    return [
      this.db.prepare(`INSERT INTO links (${cols}) SELECT ?, ?, rel, to_domain, to_id, position, data, created_at FROM links
        WHERE from_domain = ? AND from_id = ? AND NOT (to_domain = ? AND to_id = ?) ON CONFLICT DO NOTHING`).bind(td, ti, fd, fi, td, ti),
      this.db.prepare(`INSERT INTO links (${cols}) SELECT from_domain, from_id, rel, ?, ?, position, data, created_at FROM links
        WHERE to_domain = ? AND to_id = ? AND NOT (from_domain = ? AND from_id = ?) ON CONFLICT DO NOTHING`).bind(td, ti, fd, fi, td, ti),
    ];
  }

  /**
   * Records of several domains and their links, in one transaction. One query.
   *   move    [{ from, to }]          copy all links of one record onto another (runs first)
   *   remove  { domain: [ids] }       delete records (their links go with them)
   *   put     { domain: [records] }   insert or replace records
   *   unlink  [{ from?, to?, rel? }]  delete links
   *   link    [link]                  insert or update links (runs last, so new records exist)
   *   ids     [{ source, ext_id, to: [domain, id] }]  outside ids (external_ids); an id that
   *           already names a record keeps it (first wins), so imports never move one
   *   foodStats [row]                 upsert rows of the derived food_stats table (see foodStats())
   * Returns { put: { domain: stored records }, removed, unlinked, linked }.
   */
  async commit({ move = [], remove = {}, put = {}, unlink = [], link = [], ids = [], foodStats = [] } = {}) {
    const ts = this.now().toISOString();
    const parts = [];
    for (const m of move) for (const s of this.#moveStmts(m)) parts.push(['move', null, s]);
    for (const [domain, ids] of Object.entries(remove)) {
      checkDomain(domain);
      for (const id of ids) parts.push(['remove', domain, this.db.prepare('DELETE FROM records WHERE domain = ? AND id = ?').bind(domain, String(id))]);
    }
    for (const [domain, recs] of Object.entries(put)) for (const r of recs) parts.push(['put', domain, this.#upsert(domain, r, ts)]);
    for (const u of unlink) parts.push(['unlink', null, this.#unlinkStmt(u)]);
    for (const l of link) parts.push(['link', null, this.#linkStmt(l, ts)]);
    for (const x of ids) parts.push(['id', null, this.#extIdStmt(x)]);
    for (const s of foodStats) parts.push(['stats', null, this.#foodStatsStmt(s, ts)]);
    const out = { put: Object.fromEntries(Object.keys(put).map((d) => [d, []])), removed: 0, unlinked: 0, linked: 0 };
    if (!parts.length) return out;
    const res = await this.db.batch(parts.map((p) => p[2]));
    parts.forEach(([kind, domain], i) => {
      if (kind === 'put') out.put[domain].push(rowToRecord(res[i].results?.[0]));
      else if (kind === 'remove') out.removed += res[i]?.meta?.changes ?? 0;
      else if (kind === 'unlink') out.unlinked += res[i]?.meta?.changes ?? 0;
      else if (kind === 'link') out.linked++;
    });
    return out;
  }

  #extIdStmt({ source, ext_id, to }) {
    const [d, id] = linkEnd(to, 'to');
    if (!/^[a-z][a-z0-9_]*$/.test(String(source))) throw new Error(`bad id source: ${source}`);
    if (ext_id === undefined || ext_id === null || ext_id === '') throw new Error('ext_id is required');
    return this.db
      .prepare('INSERT INTO external_ids (source, ext_id, domain, id) VALUES (?, ?, ?, ?) ON CONFLICT (source, ext_id) DO NOTHING')
      .bind(source, String(ext_id), d, id);
  }

  /**
   * The records some outside ids name: `refs` are [source, ext_id] pairs (an ISBN, a TMDB id).
   * Returns a Map from "source:ext_id" to [domain, id]. One query (a batch for over 45 pairs).
   */
  async findExternal(refs) {
    const unique = [...new Map(refs.filter((r) => r?.[1] !== undefined && r[1] !== null && r[1] !== '').map(([s, x]) => [`${s}:${x}`, [s, String(x)]])).values()];
    const out = new Map();
    if (!unique.length) return out;
    const stmts = [];
    for (let i = 0; i < unique.length; i += 45) {
      const c = unique.slice(i, i + 45);
      stmts.push(this.db.prepare(`SELECT source, ext_id, domain, id FROM external_ids WHERE (source, ext_id) IN (VALUES ${c.map(() => '(?, ?)').join(', ')})`).bind(...c.flat()));
    }
    const results = stmts.length === 1 ? [(await stmts[0].all()).results] : (await this.db.batch(stmts)).map((r) => r.results);
    for (const row of results.flat()) out.set(`${row.source}:${row.ext_id}`, [row.domain, row.id]);
    return out;
  }

  /** The outside ids of one record: { source: ext_id }. One query. */
  async externalIdsOf(domain, id) {
    checkDomain(domain);
    const { results } = await this.db.prepare('SELECT source, ext_id FROM external_ids WHERE domain = ? AND id = ?').bind(domain, String(id)).all();
    return Object.fromEntries(results.map((r) => [r.source, r.ext_id]));
  }

  /**
   * Every link of one relation, optionally only from / to one domain: the adaptations, or the
   * books in series. For relations a record has at most a few of; at most `limit` (500) rows, no
   * join unless `fields` asks for fields of the record linked to. One query.
   * Returns [{ from: [domain, id], to: [domain, id], position?, data?, record? }].
   */
  async linksOf({ rel, from, to, fields, limit = 500 }) {
    const where = ['l.rel = ?'];
    const args = [checkRel(rel)];
    for (const [end, d] of [['from', from], ['to', to]]) {
      if (d === undefined) continue;
      checkDomain(d);
      where.push(`l.${end}_domain = ?`);
      args.push(d);
    }
    const join = fields ? ` JOIN records r ON r.domain = l.to_domain AND r.id = l.to_id` : '';
    const cols = `l.from_domain, l.from_id, l.to_domain, l.to_id, l.position, l.data AS link_data${fields ? `, ${selectSql(fields, 'r')}` : ''}`;
    const { results } = await this.db.prepare(`SELECT ${cols} FROM links l${join} WHERE ${where.join(' AND ')} LIMIT ?`).bind(...args, limit).all();
    return results.map((row) => {
      const out = { from: [row.from_domain, row.from_id], to: [row.to_domain, row.to_id] };
      if (row.position !== null && row.position !== undefined) out.position = row.position;
      if (row.link_data && row.link_data !== '{}') out.data = JSON.parse(row.link_data);
      if (fields) out.record = toRecord(row, fields);
      return out;
    });
  }

  // ---------- food_stats: what the owner's meals say about each food ----------
  // Derived from meal logs (docs/DATA-MODEL.md, section 2) and rebuildable from them: one row per
  // `food` record, { food_id, unit, per_unit: {calories, ...}, portions: [{amount, date, meal_id}],
  // typical, min, max, times, last_eaten }. Written with commit({ foodStats }) in the same batch as
  // the meal; a row with times 0 is deleted.

  #foodStatsStmt(s, ts) {
    if (!s?.food_id) throw new Error('food stats need food_id');
    if (!(s.times > 0)) return this.db.prepare('DELETE FROM food_stats WHERE food_id = ?').bind(String(s.food_id));
    return this.db
      .prepare(`INSERT INTO food_stats (food_id, unit, per_unit, portions, typical, min, max, times, last_eaten, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (food_id) DO UPDATE SET unit = excluded.unit, per_unit = excluded.per_unit, portions = excluded.portions,
          typical = excluded.typical, min = excluded.min, max = excluded.max, times = excluded.times,
          last_eaten = excluded.last_eaten, updated_at = excluded.updated_at`)
      .bind(String(s.food_id), s.unit ?? null, JSON.stringify(s.per_unit ?? {}), JSON.stringify(s.portions ?? []),
        s.typical ?? null, s.min ?? null, s.max ?? null, s.times, s.last_eaten ?? null, ts);
  }

  /** food_stats rows of some foods, as a Map from food id. One query (a few past 90 ids). */
  async foodStats(ids) {
    const unique = [...new Set(ids.filter((x) => x != null).map(String))];
    const out = new Map();
    if (!unique.length) return out;
    const stmts = [];
    for (let i = 0; i < unique.length; i += 90) {
      const c = unique.slice(i, i + 90);
      stmts.push(this.db.prepare(`SELECT * FROM food_stats WHERE food_id IN (${c.map(() => '?').join(', ')})`).bind(...c));
    }
    const results = stmts.length === 1 ? [(await stmts[0].all()).results] : (await this.db.batch(stmts)).map((r) => r.results);
    for (const row of results.flat()) out.set(row.food_id, foodStatsRow(row));
    return out;
  }

  /** food_stats rows eaten since a day, most often eaten first. One query. */
  async listFoodStats({ since, minTimes = 1, limit = 50 } = {}) {
    const where = ['times >= ?'];
    const args = [minTimes];
    if (since) {
      where.push('last_eaten >= ?');
      args.push(since);
    }
    const { results } = await this.db
      .prepare(`SELECT * FROM food_stats WHERE ${where.join(' AND ')} ORDER BY times DESC, last_eaten DESC LIMIT ?`)
      .bind(...args, limit)
      .all();
    return results.map(foodStatsRow);
  }

  /**
   * A unit of work: a store whose reads go to this one and whose writes are kept, to be written
   * together by apply() as one commit (one query, one transaction). Lets one tool reuse another
   * tool's handler and write both its records and its own in one batch: fitness_log_meal logs a
   * restaurant visit this way. Writes return the records as they will be stored, but nothing is
   * in the database until apply(), so a handler run on it must not read its own writes.
   */
  stage() {
    return new Staged(this);
  }

  /** Insert or update links. One query. Returns how many were written. */
  async link(links) {
    if (!links.length) return 0;
    return (await this.commit({ link: links })).linked;
  }

  /** Delete links: each spec is { from?, to?, rel? }. One query. Returns how many were deleted. */
  async unlink(...specs) {
    if (!specs.length) return 0;
    return (await this.commit({ unlink: specs })).unlinked;
  }

  /** SQL for the records linked to some records of one domain (see related()). */
  #relatedSql(domain, ids, { rel, dir = 'both', domains, type, since, until, fields }) {
    checkDomain(domain);
    const list = (v) => (v === undefined ? [] : [].concat(v));
    const rels = list(rel).map(checkRel);
    const others = list(domains);
    others.forEach(checkDomain);
    const types = list(type);
    const marks = (xs) => xs.map(() => '?').join(', ');
    if (!['out', 'in', 'both'].includes(dir)) throw new Error(`bad dir: ${dir}`);
    const parts = [];
    const args = [];
    for (const d of dir === 'both' ? ['out', 'in'] : [dir]) {
      const [self, other] = d === 'out' ? ['from', 'to'] : ['to', 'from'];
      const where = [`l.${self}_domain = ?`, `l.${self}_id IN (${marks(ids)})`];
      args.push(domain, ...ids);
      if (rels.length) {
        where.push(`l.rel IN (${marks(rels)})`);
        args.push(...rels);
      }
      if (others.length) {
        where.push(`l.${other}_domain IN (${marks(others)})`);
        args.push(...others);
      }
      if (types.length) {
        where.push(`r.type IN (${marks(types)})`);
        args.push(...types);
      }
      if (since) {
        where.push(`${R_WHEN} >= ?`);
        args.push(since);
      }
      if (until) {
        where.push(`${R_WHEN} < ?`);
        args.push(after(until));
      }
      parts.push(
        `SELECT '${d}' AS dir, l.${self}_domain AS of_domain, l.${self}_id AS of_id, l.rel AS rel, l.position AS position, l.data AS link_data, ` +
          `COALESCE(l.position, 9e15) AS sort_pos, l.created_at AS linked_at, ` +
          `r.domain AS domain, ${R_WHEN} AS sort_when, ${selectSql(fields, 'r')} ` +
          `FROM links l JOIN records r ON r.domain = l.${other}_domain AND r.id = l.${other}_id WHERE ${where.join(' AND ')}`
      );
    }
    return { sql: parts.join(' UNION ALL '), args };
  }

  /**
   * Records linked to one record, newest first (by `date`, else created_at). One query.
   * Each comes back as the other record plus `domain`, `rel`, `dir` ('out': this record points at
   * it; 'in': it points at this one) and `position` / `link` (the link's data) when set.
   *   rel      a relation or array of them      dir     'out' | 'in' | 'both' (default)
   *   domains  the other record's domain(s)     type    its type(s)
   *   since, until, fields, limit (default 50)  as in list()
   *   order    'position': in the links' order instead (a list's items: by position, then the
   *            ones without a position in the order they were linked)
   */
  async related(domain, id, { limit = 50, order, ...q } = {}) {
    const { sql, args } = this.#relatedSql(domain, [String(id)], q);
    const by = order === 'position' ? 'sort_pos, linked_at, sort_when' : 'sort_when DESC, created_at DESC';
    const { results } = await this.db.prepare(`${sql} ORDER BY ${by} LIMIT ?`).bind(...args, limit).all();
    return results.map((row) => relatedRecord(row, q.fields));
  }

  /**
   * related() for many records at once, e.g. the people of a page of history rows. One query.
   * `refs` are [domain, id] pairs (any domains). Returns a Map from "domain:id" to its related
   * records. Meant for links each record has a few of (rel 'with', dir 'out'); at most 500 rows
   * per 40 records.
   */
  async relatedMany(refs, q = {}) {
    const byDomain = new Map();
    for (const r of refs) {
      const [d, id] = linkEnd(r, 'ref');
      byDomain.set(d, [...new Set([...(byDomain.get(d) || []), id])]);
    }
    const size = q.dir === 'both' || q.dir === undefined ? 20 : 40; // bound parameters per statement stay under D1's 100
    const stmts = [];
    for (const [d, ids] of byDomain) {
      for (let i = 0; i < ids.length; i += size) {
        const { sql, args } = this.#relatedSql(d, ids.slice(i, i + size), q);
        stmts.push(this.db.prepare(`${sql} ORDER BY sort_when DESC LIMIT 500`).bind(...args));
      }
    }
    const out = new Map();
    if (!stmts.length) return out;
    const results = stmts.length === 1 ? [(await stmts[0].all()).results] : (await this.db.batch(stmts)).map((r) => r.results);
    for (const row of results.flat()) {
      const key = `${row.of_domain}:${row.of_id}`;
      out.set(key, [...(out.get(key) || []), relatedRecord(row, q.fields)]);
    }
    return out;
  }

  /**
   * How many links each record of `domain` has, computed in SQL: e.g. how often each person
   * was linked to, and when last. One query (a few for over 80 ids).
   *   ids      only these records (default: all of the domain that have links)
   *   dir      'in' (default: links pointing at them) or 'out'
   *   rel, since, until (the other record's date)
   *   by       any of 'id', 'rel', 'domain', 'type' (of the other record); default ['id']
   * Returns [{ id?, rel?, domain?, type?, count, last }], `last` being the newest date.
   */
  async linkCounts(domain, { ids, dir = 'in', rel, since, until, by = ['id'] } = {}) {
    checkDomain(domain);
    if (!['out', 'in'].includes(dir)) throw new Error(`bad dir: ${dir}`);
    const [self, other] = dir === 'out' ? ['from', 'to'] : ['to', 'from'];
    const cols = { id: `l.${self}_id`, rel: 'l.rel', domain: 'r.domain', type: 'r.type' };
    for (const b of by) if (!cols[b]) throw new Error(`bad linkCounts by: ${b}`);
    const keys = by.map((b) => `${cols[b]} AS ${b}`);
    const rels = rel === undefined ? [] : [].concat(rel).map(checkRel);
    const chunks = ids === undefined ? [null] : [];
    const unique = ids === undefined ? [] : [...new Set(ids.map(String))];
    for (let i = 0; i < unique.length; i += 80) chunks.push(unique.slice(i, i + 80));
    if (!chunks.length) return [];
    const stmts = chunks.map((chunk) => {
      const where = [`l.${self}_domain = ?`];
      const args = [domain];
      if (chunk) {
        where.push(`l.${self}_id IN (${chunk.map(() => '?').join(', ')})`);
        args.push(...chunk);
      }
      if (rels.length) {
        where.push(`l.rel IN (${rels.map(() => '?').join(', ')})`);
        args.push(...rels);
      }
      if (since) {
        where.push(`${R_WHEN} >= ?`);
        args.push(since);
      }
      if (until) {
        where.push(`${R_WHEN} < ?`);
        args.push(after(until));
      }
      return this.db
        .prepare(
          `SELECT ${[...keys, 'COUNT(*) AS n', `MAX(${R_WHEN}) AS last`].join(', ')} FROM links l ` +
            `JOIN records r ON r.domain = l.${other}_domain AND r.id = l.${other}_id WHERE ${where.join(' AND ')}` +
            (by.length ? ` GROUP BY ${by.map((b) => cols[b]).join(', ')}` : '')
        )
        .bind(...args);
    });
    const results = stmts.length === 1 ? [(await stmts[0].all()).results] : (await this.db.batch(stmts)).map((r) => r.results);
    return results.flat().filter((row) => row.n > 0).map(({ n, last, ...k }) => ({ ...k, count: n, last }));
  }

  /**
   * WHERE for timeline(): a date range over chosen [domain, type] pairs of every domain.
   * `unlinked: { rel, to: [domain, id] }` leaves out records that already have that link (with
   * `to` omitted: that relation to anything), e.g. what happened during a trip but isn't on it.
   */
  #timelineWhere(kinds, since, until, unlinked) {
    if (!kinds?.length) throw new Error('timeline needs kinds: [[domain, type], ...]');
    const where = [`(domain, type) IN (VALUES ${kinds.map(() => '(?, ?)').join(', ')})`];
    const args = [];
    for (const [d, t] of kinds) {
      checkDomain(d);
      args.push(d, t);
    }
    if (since) {
      where.unshift(`${WHEN} >= ?`);
      args.unshift(since);
    }
    if (until) {
      where.splice(since ? 1 : 0, 0, `${WHEN} < ?`);
      args.splice(since ? 1 : 0, 0, after(until));
    }
    if (unlinked) {
      const cond = ['l.from_domain = records.domain', 'l.from_id = records.id', 'l.rel = ?'];
      args.push(checkRel(unlinked.rel));
      if (unlinked.to) {
        const [td, ti] = linkEnd(unlinked.to, 'unlinked.to');
        cond.push('l.to_domain = ?', 'l.to_id = ?');
        args.push(td, ti);
      }
      where.push(`NOT EXISTS (SELECT 1 FROM links l WHERE ${cond.join(' AND ')})`);
    }
    return { where, args };
  }

  /**
   * Records of several domains in a date range, newest first: the timeline. One query, on the
   * idx_records_timeline index. `kinds` is a list of [domain, type]; each record also gets
   * `domain`. fields and limit (default 50) as in list(); `unlinked` as in #timelineWhere.
   */
  async timeline({ kinds, since, until, unlinked, fields, limit = 50 } = {}) {
    const q = this.#timelineWhere(kinds, since, until, unlinked);
    const { results } = await this.db
      .prepare(`SELECT domain, ${selectSql(fields)} FROM records WHERE ${q.where.join(' AND ')} ORDER BY ${orderSql()} LIMIT ?`)
      .bind(...q.args, limit)
      .all();
    return results.map((row) => ({ ...toRecord(row, fields), domain: row.domain }));
  }

  /** How many records of each [domain, type] fall in a date range. One query. Returns [{ domain, type, count }]. */
  async timelineTotals({ kinds, since, until, unlinked } = {}) {
    const q = this.#timelineWhere(kinds, since, until, unlinked);
    const { results } = await this.db
      .prepare(`SELECT domain, type, COUNT(*) AS n FROM records WHERE ${q.where.join(' AND ')} GROUP BY domain, type`)
      .bind(...q.args)
      .all();
    return results.map((r) => ({ domain: r.domain, type: r.type, count: r.n }));
  }
}

// ---------- links: helpers ----------

const LINK_UPSERT = `INSERT INTO links (from_domain, from_id, rel, to_domain, to_id, position, data, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (from_domain, from_id, rel, to_domain, to_id) DO UPDATE SET position = excluded.position, data = excluded.data`;
const LINK_INSERT = `INSERT INTO links (from_domain, from_id, rel, to_domain, to_id, position, data, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`;

// WHEN for the records table joined as `r`.
const R_WHEN = 'COALESCE(r.date, r.created_at)';

/** A link end or record reference: [domain, id], checked. */
function linkEnd(end, what) {
  if (!Array.isArray(end) || end.length !== 2 || end[1] === undefined || end[1] === null || end[1] === '') {
    throw new Error(`${what} must be [domain, id]`);
  }
  checkDomain(end[0]);
  return [end[0], String(end[1])];
}

/** A row of related(): the other record, with which link led to it. */
function relatedRecord(row, fields) {
  const rec = toRecord(row, fields);
  rec.domain = row.domain;
  rec.rel = row.rel;
  rec.dir = row.dir;
  if (row.position !== null && row.position !== undefined) rec.position = row.position;
  if (row.link_data && row.link_data !== '{}') {
    try {
      rec.link = JSON.parse(row.link_data);
    } catch {
      /* ignore a corrupted link */
    }
  }
  return rec;
}

/** A food_stats row with its JSON parsed. */
function foodStatsRow(row) {
  const parse = (s, d) => {
    try {
      return JSON.parse(s);
    } catch {
      return d;
    }
  };
  return {
    food_id: row.food_id, unit: row.unit ?? undefined, per_unit: parse(row.per_unit, {}), portions: parse(row.portions, []),
    typical: row.typical ?? undefined, min: row.min ?? undefined, max: row.max ?? undefined, times: row.times,
    last_eaten: row.last_eaten ?? undefined, updated_at: row.updated_at,
  };
}

// ---------- units of work ----------

// Reads a staged store passes through. Listed rather than forwarded wholesale, so a write method
// added to Store later fails loudly on a staged store instead of writing outside the batch.
const READS = ['get', 'getMany', 'list', 'latest', 'children', 'find', 'group', 'runs', 'count', 'related', 'relatedMany', 'linkCounts', 'timeline', 'timelineTotals', 'foodStats', 'listFoodStats', 'findExternal', 'externalIdsOf', 'linksOf'];

/** See Store.stage(). */
export class Staged {
  constructor(store) {
    this.store = store;
    this.device = store.device;
    this.now = store.now;
    this.pending = { move: [], remove: {}, put: {}, unlink: [], link: [], ids: [], foodStats: [] };
    for (const m of READS) this[m] = (...args) => store[m](...args);
  }

  /** A record as put() would return it (timestamps are the time of staging). */
  #stage(domain, r) {
    checkDomain(domain);
    if (!r?.type) throw new Error('record.type is required');
    const rec = { ...r, id: String(r.id ?? newId()) };
    (this.pending.put[domain] ||= []).push(rec);
    const ts = this.now().toISOString();
    const out = { ...rec, device: this.device, created_at: ts, updated_at: ts };
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
  }

  async put(domain, record) {
    return this.#stage(domain, record);
  }

  async putMany(domain, records) {
    return records.map((r) => this.#stage(domain, r));
  }

  async patch(domain, id, changes) {
    const current = await this.store.get(domain, id);
    return current ? this.#stage(domain, mergeRecord(current, changes)) : null;
  }

  async remove(domain, id) {
    return (await this.removeMany(domain, [id])) > 0;
  }

  async removeMany(domain, ids) {
    checkDomain(domain);
    (this.pending.remove[domain] ||= []).push(...ids.map(String));
    return ids.length;
  }

  async write(domain, { put = [], remove = [] } = {}) {
    await this.removeMany(domain, remove);
    return { put: await this.putMany(domain, put), removed: remove.length };
  }

  async commit({ move = [], remove = {}, put = {}, unlink = [], link = [], ids = [], foodStats = [] } = {}) {
    this.pending.move.push(...move);
    let removed = 0;
    for (const [domain, ids] of Object.entries(remove)) removed += await this.removeMany(domain, ids);
    const out = { put: {}, removed, unlinked: 0, linked: link.length };
    for (const [domain, recs] of Object.entries(put)) out.put[domain] = recs.map((r) => this.#stage(domain, r));
    this.pending.unlink.push(...unlink);
    this.pending.link.push(...link);
    this.pending.ids.push(...ids);
    this.pending.foodStats.push(...foodStats);
    return out;
  }

  async link(links) {
    this.pending.link.push(...links);
    return links.length;
  }

  async unlink(...specs) {
    this.pending.unlink.push(...specs);
    return 0;
  }

  /** Writes everything staged, plus `more` (commit()'s arguments), in one batch. Returns commit()'s result. */
  async apply(more = {}) {
    await this.commit(more);
    const out = await this.store.commit(this.pending);
    this.pending = { move: [], remove: {}, put: {}, unlink: [], link: [], ids: [], foodStats: [] };
    return out;
  }
}
