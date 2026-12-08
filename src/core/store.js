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
//
// Every write is also logged in the `changes` table (migration 0008, src/core/changes.js): who
// (`actor`: the device, or `grant:<id>` for a share link), what (op, domain, id) and what it was
// before. The log rows are statements in the same batch as the write, each just before its own
// write, so they read the state before it in SQL: no extra query and no row sent to the Worker.
// The rows of one tool call share a `tx` (forCall), and are undone together.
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

// ---------- the changes log: SQL run just before each write, in the same batch ----------

/** A link row (alias `l`) as JSON: how links are kept in `before` and `after`. */
export const linkJson = (l) =>
  `json_object('fd', ${l}.from_domain, 'fi', ${l}.from_id, 'rel', ${l}.rel, 'td', ${l}.to_domain, 'ti', ${l}.to_id, 'pos', ${l}.position, 'data', json(${l}.data), 'at', ${l}.created_at)`;

/** A record row (alias `t`) as JSON, the `before` of a put or remove; with its links and outside ids for a remove. */
export const rowJson = (t, links = false) =>
  `json_object('type', ${t}.type, 'date', ${t}.date, 'data', CASE WHEN json_valid(${t}.data) THEN json(${t}.data) ELSE ${t}.data END, ` +
  `'device', ${t}.device, 'created_at', ${t}.created_at, 'updated_at', ${t}.updated_at` +
  (links
    ? `, 'links', json((SELECT json_group_array(${linkJson('lk')}) FROM links lk WHERE (lk.from_domain = ${t}.domain AND lk.from_id = ${t}.id) OR (lk.to_domain = ${t}.domain AND lk.to_id = ${t}.id)))` +
      `, 'ids', json((SELECT json_group_array(json_object('s', x.source, 'e', x.ext_id)) FROM external_ids x WHERE x.domain = ${t}.domain AND x.id = ${t}.id))`
    : '') +
  ')';

const LOG_COLS = 'tx, at, actor, tool, op, domain, id';
const LOG_PUT = `INSERT INTO changes (${LOG_COLS}, before) VALUES (?, ?, ?, ?, 'put', ?, ?,
  (SELECT ${rowJson('r')} FROM records r WHERE r.domain = ? AND r.id = ?))`;
const LOG_REMOVE = `INSERT INTO changes (${LOG_COLS}, before) SELECT ?, ?, ?, ?, 'remove', r.domain, r.id, ${rowJson('r', true)}
  FROM records r WHERE r.domain = ? AND r.id = ?`;
// A link written is logged unless it changes nothing: a `keep` link that exists, or the same
// position and data.
const LINK_PK = 'l.from_domain = ? AND l.from_id = ? AND l.rel = ? AND l.to_domain = ? AND l.to_id = ?';
const LOG_LINK = `INSERT INTO changes (${LOG_COLS}, before, after) SELECT ?, ?, ?, ?, 'link', ?, ?,
  (SELECT json_object('pos', l.position, 'data', json(l.data), 'at', l.created_at) FROM links l WHERE ${LINK_PK}), ?
  WHERE NOT EXISTS (SELECT 1 FROM links l WHERE ${LINK_PK} AND (? OR (l.position IS ? AND l.data = ?)))`;

export class Store {
  /**
   * @param {D1Database} db   env.DB, or the sqlite shim in tests
   * @param {object} opts
   *   device    who is writing: 'claude', 'web', an API key's device... (kept on each record)
   *   actor     who the changes log names (default: the device); 'grant:<id>' for a share link
   *   log       false: write no changes rows (backfills, which only derive data)
   *   tx, tool  set by forCall(): the tool call these writes belong to
   *   now       () => Date
   */
  constructor(db, { device = 'server', actor, now = () => new Date(), log = true, tx = null, tool = null } = {}) {
    this.db = db;
    this.device = device;
    this.actor = actor ?? device;
    this.now = now;
    this.log = log;
    this.tx = tx;
    this.tool = tool;
  }

  /** The same store for one tool call or page action: its writes share one `tx` in the log and are undone together. */
  forCall(tool, tx = newId('c')) {
    return new Store(this.db, { device: this.device, actor: this.actor, now: this.now, log: this.log, tx, tool });
  }

  /** [tx, at, actor, tool] for the log rows of one write. */
  #meta(ts) {
    return [this.tx ?? newId('c'), ts, this.actor, this.tool ?? null];
  }

  /** A put: its log row (when logging), then the upsert. */
  #putParts(domain, record, ts, m) {
    checkDomain(domain);
    const rec = record.id === undefined ? { ...record, id: newId() } : record;
    const id = String(rec.id);
    const parts = [];
    if (this.log) parts.push({ log: true, stmt: this.db.prepare(LOG_PUT).bind(...m, domain, id, domain, id) });
    parts.push({ kind: 'put', domain, stmt: this.#upsert(domain, rec, ts) });
    return parts;
  }

  #removeParts(domain, id, m) {
    checkDomain(domain);
    const parts = [];
    if (this.log) parts.push({ log: true, stmt: this.db.prepare(LOG_REMOVE).bind(...m, domain, String(id)) });
    parts.push({ kind: 'remove', domain, stmt: this.db.prepare('DELETE FROM records WHERE domain = ? AND id = ?').bind(domain, String(id)) });
    return parts;
  }

  /** Runs parts in one batch (one query). Returns the parts that are writes, each with its result. */
  async #exec(parts) {
    const res = await this.db.batch(parts.map((p) => p.stmt));
    return parts.map((p, i) => ({ ...p, res: res[i] })).filter((p) => !p.log);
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
    return (await this.putMany(domain, [record]))[0];
  }

  /** Insert or replace many entities in one transaction. One query. Returns the stored records. */
  async putMany(domain, records) {
    if (!records.length) return [];
    const ts = this.now().toISOString();
    const m = this.#meta(ts);
    const out = await this.#exec(records.flatMap((r) => this.#putParts(domain, r, ts, m)));
    return out.map((p) => rowToRecord(p.res.results?.[0]));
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
   * `text` as an array: records containing every word of any one of them (several names, one query).
   */
  async find(domain, { text, limit = 200, every = false, ...q } = {}) {
    const groups = Array.isArray(text) ? text.map(searchWords).filter((g) => g.length) : [searchWords(text)];
    const words = groups.flat();
    if (!words.length) return this.list(domain, { ...q, limit });
    const base = this.#query(domain, q);
    const all = Array.isArray(text) || every;
    base.where.push(`(${groups.map((g) => `(${g.map(() => 'instr(lower(data), ?) > 0').join(all ? ' AND ' : ' OR ')})`).join(' OR ')})`);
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
   *   days   true: also `days`, how many distinct days the group's records fall on (days logged).
   *   by: [a, b]  several keys (e.g. ['month', 'title_id']): one row per combination, `key` an array.
   *   by: 'parent.<field>'  group by a field of each record's parent (visits by their place's
   *          cuisine), looked up by primary key in SQL. An array field gives its JSON text as the key.
   *   { field, type, as }  in place of a field name in `sum`, `avg`, `min` or `max`: that total over
   *          the records of one type only, named `as` (default the field). Meals' first and last
   *          time per day, in the same query as the workouts of those days.
   */
  async group(domain, { by, sum = [], avg = [], min = [], max = [], values = [], days = false, each, top, rank, ...q } = {}) {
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
    const keyOf = (b) => {
      if (b === undefined) return "''";
      if (keys[b]) return keys[b];
      const ofParent = each === undefined && typeof b === 'string' && b.startsWith('parent.') ? b.slice(7) : undefined;
      if (ofParent === undefined) return field(b);
      if (!FIELD_RE.test(ofParent) || COLUMN_FIELDS.has(ofParent)) throw new Error(`bad field name: ${b}`);
      return `(SELECT json_extract(p.data, '$.${ofParent}') FROM records p WHERE p.domain = records.domain AND p.id = json_extract(records.data, '$.parent'))`;
    };
    const bys = Array.isArray(by) ? by : [by];
    const key = bys.map((b, i) => `${keyOf(b)} AS k${i || ''}`).join(', ');
    const groupBy = bys.map((_, i) => `k${i || ''}`).join(', ');
    const cols = ['COUNT(*) AS n'];
    if (days) cols.push(`COUNT(DISTINCT ${day}) AS d`);
    const aggs = [];
    for (const [fn, list] of Object.entries({ sum, avg, min, max, values })) {
      for (const f of list) {
        let col = field(f.field ?? f);
        if (f.type !== undefined) {
          if (each !== undefined || fn === 'values' || !/^[a-z_][a-z0-9_]*$/.test(f.type)) throw new Error(`bad typed aggregate: ${JSON.stringify(f)}`);
          col = `CASE WHEN type = '${f.type}' THEN ${col} END`;
        }
        const sql = fn === 'values' ? `json_group_array(DISTINCT ${col})` : `${fn.toUpperCase()}(${col})`;
        cols.push(`${sql} AS a${aggs.length}`);
        aggs.push([fn, f.as ?? f.field ?? f]);
      }
    }
    let order = `ORDER BY ${groupBy}`;
    const args = [...base.args];
    if (top !== undefined) {
      if (rank !== undefined && !sum.includes(rank)) throw new Error('rank must be one of the sum fields');
      order = `ORDER BY ${rank === undefined ? 'n' : `a${aggs.findIndex(([fn, f]) => fn === 'sum' && f === rank)}`} DESC, ${groupBy} LIMIT ?`;
      args.push(top);
    }
    const { results } = await this.db
      .prepare(`SELECT ${key}, ${cols.join(', ')} FROM ${from} GROUP BY ${groupBy} ${order}`)
      .bind(...args)
      .all();
    return results.map((row) => {
      const out = { key: Array.isArray(by) ? bys.map((_, i) => row[`k${i || ''}`]) : row.k, count: row.n };
      if (days) out.days = row.d;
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

  /** Delete; returns true if something was removed. One query. */
  async remove(domain, id) {
    return (await this.removeMany(domain, [id])) > 0;
  }

  /**
   * Puts and deletes together, in one transaction. One query.
   * Returns { put: stored records, removed: how many were deleted }.
   */
  async write(domain, { put = [], remove = [] } = {}) {
    checkDomain(domain);
    if (!put.length && !remove.length) return { put: [], removed: 0 };
    const ts = this.now().toISOString();
    const m = this.#meta(ts);
    const out = await this.#exec([...remove.flatMap((id) => this.#removeParts(domain, id, m)), ...put.flatMap((r) => this.#putParts(domain, r, ts, m))]);
    return {
      put: out.filter((p) => p.kind === 'put').map((p) => rowToRecord(p.res.results?.[0])),
      removed: out.filter((p) => p.kind === 'remove').reduce((n, p) => n + (p.res?.meta?.changes ?? 0), 0),
    };
  }

  /** Delete many in one transaction. One query. Returns how many were removed. */
  async removeMany(domain, ids) {
    checkDomain(domain);
    if (!ids.length) return 0;
    const m = this.#meta(this.now().toISOString());
    const out = await this.#exec(ids.flatMap((id) => this.#removeParts(domain, id, m)));
    return out.reduce((n, p) => n + (p.res?.meta?.changes ?? 0), 0);
  }

  // ---------- links and writes across domains ----------
  // A link is { from: [domain, id], rel, to: [domain, id], position?, data?, keep? }; `rel` is one
  // of RELS (src/core/links.js). Both ends must exist when it is written (foreign keys), so write
  // new records and their links together with commit(), which puts records first. Writing a link
  // that exists replaces its position and data, unless `keep: true`: then it is left as it is
  // (putting something on a list again keeps its place and note).

  /** A link written, after its log row. */
  #linkParts(l, ts, m) {
    const [fd, fi] = linkEnd(l.from, 'from');
    const [td, ti] = linkEnd(l.to, 'to');
    const rel = checkRel(l.rel);
    const pos = l.position ?? null;
    const data = JSON.stringify(l.data ?? {});
    const parts = [];
    if (this.log) {
      const after = JSON.stringify({ rel, td, ti, pos, data: l.data ?? {} });
      parts.push({ log: true, stmt: this.db.prepare(LOG_LINK).bind(...m, fd, fi, fd, fi, rel, td, ti, after, fd, fi, rel, td, ti, l.keep ? 1 : 0, pos, data) });
    }
    parts.push({ kind: 'link', stmt: this.db.prepare(l.keep ? LINK_INSERT : LINK_UPSERT).bind(fd, fi, rel, td, ti, pos, data, ts) });
    return parts;
  }

  /** { from?, to?, rel? }: the links of one record (either end), optionally of one relation; after a log row holding them. */
  #unlinkParts(u, m) {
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
    const sql = where.join(' AND ');
    const parts = [];
    if (this.log) {
      const [d, id] = linkEnd(u.from || u.to, 'unlink');
      parts.push({
        log: true,
        stmt: this.db.prepare(`INSERT INTO changes (${LOG_COLS}, before) SELECT ?, ?, ?, ?, 'unlink', ?, ?, b
          FROM (SELECT json_group_array(${linkJson('links')}) AS b, COUNT(*) AS n FROM links WHERE ${sql}) WHERE n > 0`).bind(...m, d, id, ...args),
      });
    }
    parts.push({ kind: 'unlink', stmt: this.db.prepare(`DELETE FROM links WHERE ${sql}`).bind(...args) });
    return parts;
  }

  /**
   * { from, to }: copies every link of record `from` onto record `to` (merging two people). Each
   * of the two copies is logged first with the links it is about to add, so undo removes just those.
   */
  #moveParts(mv, m) {
    const [fd, fi] = linkEnd(mv.from, 'from');
    const [td, ti] = linkEnd(mv.to, 'to');
    const cols = 'from_domain, from_id, rel, to_domain, to_id, position, data, created_at';
    const logMove = (copies, where, args) => ({
      log: true,
      stmt: this.db.prepare(`INSERT INTO changes (${LOG_COLS}, after) SELECT ?, ?, ?, ?, 'move', ?, ?, b
        FROM (SELECT json_group_array(${copies}) AS b, COUNT(*) AS n FROM links s WHERE ${where}) WHERE n > 0`).bind(...m, fd, fi, ...args),
    });
    const parts = [];
    if (this.log) {
      parts.push(logMove(
        "json_object('fd', ?, 'fi', ?, 'rel', s.rel, 'td', s.to_domain, 'ti', s.to_id)",
        'from_domain = ? AND from_id = ? AND NOT (to_domain = ? AND to_id = ?) AND NOT EXISTS (SELECT 1 FROM links e WHERE e.from_domain = ? AND e.from_id = ? AND e.rel = s.rel AND e.to_domain = s.to_domain AND e.to_id = s.to_id)',
        [td, ti, fd, fi, td, ti, td, ti],
      ));
    }
    parts.push({ kind: 'move', stmt: this.db.prepare(`INSERT INTO links (${cols}) SELECT ?, ?, rel, to_domain, to_id, position, data, created_at FROM links
        WHERE from_domain = ? AND from_id = ? AND NOT (to_domain = ? AND to_id = ?) ON CONFLICT DO NOTHING`).bind(td, ti, fd, fi, td, ti) });
    if (this.log) {
      parts.push(logMove(
        "json_object('fd', s.from_domain, 'fi', s.from_id, 'rel', s.rel, 'td', ?, 'ti', ?)",
        'to_domain = ? AND to_id = ? AND NOT (from_domain = ? AND from_id = ?) AND NOT EXISTS (SELECT 1 FROM links e WHERE e.from_domain = s.from_domain AND e.from_id = s.from_id AND e.rel = s.rel AND e.to_domain = ? AND e.to_id = ?)',
        [td, ti, fd, fi, td, ti, td, ti],
      ));
    }
    parts.push({ kind: 'move', stmt: this.db.prepare(`INSERT INTO links (${cols}) SELECT from_domain, from_id, rel, ?, ?, position, data, created_at FROM links
        WHERE to_domain = ? AND to_id = ? AND NOT (from_domain = ? AND from_id = ?) ON CONFLICT DO NOTHING`).bind(td, ti, fd, fi, td, ti) });
    return parts;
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
    const m = this.#meta(ts);
    const parts = [];
    for (const mv of move) parts.push(...this.#moveParts(mv, m));
    for (const [domain, ids] of Object.entries(remove)) for (const id of ids) parts.push(...this.#removeParts(domain, id, m));
    for (const [domain, recs] of Object.entries(put)) for (const r of recs) parts.push(...this.#putParts(domain, r, ts, m));
    for (const u of unlink) parts.push(...this.#unlinkParts(u, m));
    for (const l of uniqueLinks(link)) parts.push(...this.#linkParts(l, ts, m));
    for (const x of ids) parts.push({ kind: 'id', stmt: this.#extIdStmt(x) });
    for (const s of foodStats) parts.push({ kind: 'stats', stmt: this.#foodStatsStmt(s, ts) });
    const out = { put: Object.fromEntries(Object.keys(put).map((d) => [d, []])), removed: 0, unlinked: 0, linked: 0 };
    if (!parts.length) return out;
    for (const p of await this.#exec(parts)) {
      if (p.kind === 'put') out.put[p.domain].push(rowToRecord(p.res.results?.[0]));
      else if (p.kind === 'remove') out.removed += p.res?.meta?.changes ?? 0;
      else if (p.kind === 'unlink') out.unlinked += p.res?.meta?.changes ?? 0;
      else if (p.kind === 'link') out.linked++;
    }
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

/**
 * Links with one entry per link (from, rel, to), so each is written and logged once per batch:
 * a later entry replaces an earlier one, except that a `keep` entry never replaces a write.
 */
function uniqueLinks(links) {
  const byKey = new Map();
  for (const l of links) {
    const key = JSON.stringify([l.from, l.rel, l.to].map((x) => (Array.isArray(x) ? x.map(String) : x)));
    const prev = byKey.get(key);
    if (prev && l.keep && !prev.keep) continue;
    byKey.set(key, l);
  }
  return [...byKey.values()];
}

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
