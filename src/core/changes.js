// The changes log (migration 0008, docs/DATA-MODEL.md section 2): who changed what, and undo.
//
// Store writes the rows (src/core/store.js), in the same batch as each write. This module reads
// them, undoes a change and prunes old rows. Everything here is bounded SQL: the log is a log
// type (it grows with every write), so it is never loaded whole, and undo runs in SQL over the
// change's own rows, so undoing a big change (a place deleted with 180 visits) returns no rows to
// the Worker and costs one batch.
//
// A change is one `tx`: every row written by one tool call or page action (Store.forCall).
//
// Undo puts every record and link the change touched back as it was before it, and is itself
// logged as a change (`undo` = the tx undone), so it can be undone too (a redo). It is refused
// when it would not be safe:
//   - a record the change wrote is no longer as the change left it (compared with the next
//     change's `before` of it; with no later change, its updated_at must be the change's), or a
//     record it deleted exists again: undo the later change first. Later changes that were
//     undone leave the record as it was, so undoing several changes newest first works;
//   - it was already undone;
//   - it revoked a share link (a revoked link stays revoked);
//   - it is older than the log keeps whole.
// Links are put back only where both ends still exist.
import { linkJson, rowJson, newId, Store } from './store.js';
import { ToolError } from './tools.js';

export const KEEP_DAYS = 90;
export const KEEP_ROWS = 10_000;
const SCAN = 2000; // log rows scanned (in SQL) to find recent changes
const PRUNE_BATCH = 2000;

export const TX_RE = /^[a-z0-9_]{6,40}$/;

/** SQL and args for whose changes: { actors: ['grant:x', ...] }, { owner: true } or everyone. */
function whoSql({ actors, owner } = {}) {
  if (actors) return actors.length ? { sql: `actor IN (${actors.map(() => '?').join(', ')})`, args: actors } : { sql: '0', args: [] };
  if (owner) return { sql: "actor NOT LIKE 'grant:%'", args: [] };
  return { sql: '1', args: [] };
}

// Whether a change was undone (by an undo that was not itself undone).
const UNDONE = (tx) => `EXISTS (SELECT 1 FROM changes u WHERE u.undo = ${tx} AND NOT EXISTS (SELECT 1 FROM changes v WHERE v.undo = u.tx))`;

/**
 * The latest changes, newest first: [{ tx, at, actor, tool, undo, count, undone }]. One query,
 * over the latest 2,000 log rows of those actors.
 */
export async function recentChanges(db, { limit = 10, ...who } = {}) {
  const w = whoSql(who);
  const { results } = await db
    .prepare(
      `SELECT c.tx AS tx, MAX(c.seq) AS s, MIN(c.at) AS at, MAX(c.actor) AS actor, MAX(c.tool) AS tool, MAX(c.undo) AS undo, COUNT(*) AS n,
        ${UNDONE('c.tx')} AS undone
      FROM (SELECT seq, tx, at, actor, tool, undo FROM changes WHERE ${w.sql} ORDER BY seq DESC LIMIT ${SCAN}) c
      GROUP BY c.tx ORDER BY s DESC LIMIT ?`
    )
    .bind(...w.args, limit)
    .all();
  return results.map((r) => ({ tx: r.tx, at: r.at, actor: r.actor, tool: r.tool, undo: r.undo, count: r.n, undone: Boolean(r.undone) }));
}

/** The newest change of those actors that is not an undo and was not undone, or null. One query. */
export async function lastChange(db, who = { owner: true }) {
  const w = whoSql(who);
  const row = await db
    .prepare(
      `SELECT c.tx AS tx FROM (SELECT tx, MAX(seq) AS s FROM (SELECT seq, tx, undo FROM changes WHERE ${w.sql} ORDER BY seq DESC LIMIT ${SCAN})
        WHERE undo IS NULL GROUP BY tx) c WHERE NOT ${UNDONE('c.tx')} ORDER BY c.s DESC LIMIT 1`
    )
    .bind(...w.args)
    .first();
  return row?.tx ?? null;
}

// A record's name in its JSON (alias.col holds the data JSON).
const nameOf = (col) =>
  `CASE WHEN json_valid(${col}) THEN COALESCE(json_extract(${col}, '$.name'), json_extract(${col}, '$.title'), json_extract(${col}, '$.text'), json_extract(${col}, '$.title_name'), json_extract(${col}, '$.place_name')) END`;

/**
 * Rows of some changes, for describing them: one row per kind of thing changed (records of one
 * type put or removed, links of one rel...) with how many there were of that kind (`n`), records
 * before links and the rarest kind first, so a place deleted with its 16 visits reads as the
 * place, then the visits (and of deletes, the last first: a cascade deletes the place last). At most `per` kinds per change. Each record row has its state after
 * the change (`now`): the next change's `before` of that record, or the record as it is. One
 * query; the grouping is done in SQL, so a change of 500 rows returns `per` rows.
 */
export async function changeRows(db, txs, { per = 4 } = {}) {
  if (!txs.length) return new Map();
  const { results } = await db
    .prepare(
      `SELECT x.tx AS tx, x.op AS op, x.domain AS domain, x.id AS id, x.before AS before, x.after AS after, x.k AS k, x.kind AS kind, x.n AS n,
        CASE WHEN x.op = 'put' THEN COALESCE(
          (SELECT n.before FROM changes n WHERE n.domain = x.domain AND n.id = x.id AND n.seq > x.seq AND n.op IN ('put', 'remove') ORDER BY n.seq LIMIT 1),
          (SELECT ${rowJson('r')} FROM records r WHERE r.domain = x.domain AND r.id = x.id)) END AS now,
        (SELECT ${nameOf('r.data')} FROM records r WHERE r.domain = x.domain AND r.id = x.id) AS from_name,
        CASE WHEN x.op = 'link' THEN (SELECT ${nameOf('r.data')} FROM records r WHERE r.domain = json_extract(x.after, '$.td') AND r.id = json_extract(x.after, '$.ti')) END AS to_name
      FROM (SELECT g.*, ROW_NUMBER() OVER (PARTITION BY g.tx ORDER BY g.cls, g.n, CASE WHEN g.op = 'remove' THEN -g.seq ELSE g.seq END) AS k FROM (
          SELECT c.*, ROW_NUMBER() OVER (PARTITION BY c.tx, c.kind ORDER BY c.seq) AS gi, COUNT(*) OVER (PARTITION BY c.tx, c.kind) AS n FROM (
            SELECT c.*, CASE WHEN c.op IN ('put', 'remove') THEN 0 ELSE 1 END AS cls,
              CASE WHEN c.op IN ('put', 'remove') THEN c.op || ':' || COALESCE(json_extract(c.before, '$.type'), (SELECT r.type FROM records r WHERE r.domain = c.domain AND r.id = c.id),
                (SELECT json_extract(c2.before, '$.type') FROM changes c2 WHERE c2.domain = c.domain AND c2.id = c.id AND c2.before IS NOT NULL LIMIT 1), c.domain)
                WHEN c.op = 'link' THEN 'link:' || json_extract(c.after, '$.rel') ELSE c.op END AS kind
            FROM changes c WHERE c.tx IN (${txs.map(() => '?').join(', ')})) c) g
        WHERE g.gi = 1) x
      WHERE x.k <= ? ORDER BY x.tx, x.k`
    )
    .bind(...txs, per)
    .all();
  const out = new Map();
  for (const r of results) out.set(r.tx, [...(out.get(r.tx) || []), r]);
  return out;
}

// ---------------------------------------------------------------- describing a change

// Fields that are bookkeeping, not something the owner changed.
const NOISE = new Set(['_f', 'keys', 'words', 'index', 'parent', 'watch_count', 'last_watched', 'visit_count', 'last_visit', 'avg_rating', 'cook_count', 'last_cooked', 'last_used', 'hash']);

const parse = (s) => {
  if (s === null || s === undefined) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

const short = (v, n = 32) => {
  if (v === undefined || v === null) return '-';
  const s = typeof v === 'object' ? (Array.isArray(v) ? v.map((x) => (typeof x === 'object' ? '…' : x)).join(', ') : '{…}') : String(v);
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

/** A record's name from its data: name, title, text, or what a log row is about. */
export function recordName(rec) {
  const d = rec?.data && typeof rec.data === 'object' ? rec.data : rec || {};
  const items = Array.isArray(d.items) ? d.items.map((i) => i?.name).filter(Boolean).slice(0, 2).join(', ') : '';
  return d.name || d.title || d.text || d.title_name || d.place_name || items || d.kind || (d.weight !== undefined ? `${d.weight}` : '') || '';
}

/** What changed between two record states, as "field: old → new" (at most 3 fields). */
function diff(before, after) {
  const a = before?.data || {};
  const b = after?.data || {};
  const out = [];
  if ((before?.date ?? null) !== (after?.date ?? null)) out.push(`date: ${short(before?.date)} → ${short(after?.date)}`);
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])]) {
    if (NOISE.has(k) || JSON.stringify(a[k]) === JSON.stringify(b[k])) continue;
    out.push(b[k] === true && a[k] === undefined ? k : `${k}: ${short(a[k])} → ${short(b[k])}`);
  }
  return out.length > 3 ? [...out.slice(0, 3), `+${out.length - 3} more fields`] : out;
}

/** One row of a change as a short line. */
export function describeRow(r) {
  const before = parse(r.before);
  if (r.op === 'put') {
    const now = parse(r.now);
    const rec = now || before;
    const label = `${rec?.type || r.domain} "${short(recordName(rec) || r.id, 40)}"`;
    if (!before) return `added ${label}`;
    if (!now) return `changed ${label}`;
    const d = diff(before, now);
    return d.length ? `${label}: ${d.join('; ')}` : `saved ${label} (no change)`;
  }
  if (r.op === 'remove') {
    const n = before?.links?.length || 0;
    return `removed ${before?.type || r.domain} "${short(recordName(before) || r.id, 40)}"${n ? ` and its ${n} link${n === 1 ? '' : 's'}` : ''}`;
  }
  const from = short(r.from_name || `${r.domain}:${r.id}`, 30);
  if (r.op === 'link') {
    const after = parse(r.after) || {};
    const to = short(r.to_name || `${after.td}:${after.ti}`, 30);
    return before ? `${from} ${after.rel} ${to}: link updated` : `${from} ${after.rel} ${to}`;
  }
  if (r.op === 'unlink') {
    const links = Array.isArray(before) ? before : [];
    const rels = [...new Set(links.map((l) => l.rel))].join('/');
    return `${from}: removed ${links.length} ${rels} link${links.length === 1 ? '' : 's'}`;
  }
  if (r.op === 'move') {
    const n = (parse(r.after) || []).length;
    return `${from}: ${n} link${n === 1 ? '' : 's'} moved over`;
  }
  return `${r.op} ${r.domain}:${r.id}`;
}

/** Who made a change, for people: "Claude", "the pages", or the share link's name. */
export function actorLabel(actor, grants = new Map()) {
  const a = String(actor ?? '');
  if (a.startsWith('grant:')) {
    const g = grants.get(a.slice(6));
    return g ? `${g.name} (share link)` : 'a revoked share link';
  }
  return { claude: 'Claude', 'claude-code': 'Claude Code', web: 'the pages', api: 'the API', share: 'a share link' }[a] || a;
}

/** "2026-12-01 10:02" in the owner's time zone. */
export function localTime(at, timeZone = 'UTC') {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return String(at ?? '');
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

// What the other rows of a kind are: "visits", "in_list links".
const moreOf = (r) => {
  const [op, what] = String(r.kind ?? '').split(':');
  if (!what) return 'like it';
  return op === 'link' ? `${what} links` : /(ss|sh|ch|x)$/.test(what) ? `${what}es` : /s$/.test(what) ? what : /[^aeiou]y$/.test(what) ? `${what.slice(0, -1)}ies` : `${what}s`;
};

/**
 * Changes as short lines, newest first, from recentChanges() and changeRows():
 *   { id, when, by, tool, what: [lines], more?, undone?, undoes? }
 */
export function describeChanges(changes, rows, { grants, timeZone } = {}) {
  return changes.map((c) => {
    const kinds = rows.get(c.tx) || [];
    const lines = kinds.map((r) => `${describeRow(r)}${r.n > 1 ? ` (+${r.n - 1} more ${moreOf(r)})` : ''}`);
    const out = { id: c.tx, when: localTime(c.at, timeZone), by: actorLabel(c.actor, grants), tool: c.tool || undefined, what: lines };
    const shown = kinds.reduce((n, r) => n + (r.n || 1), 0);
    if (c.count > shown) out.more = c.count - shown;
    if (c.undo) out.undoes = c.undo;
    if (c.undone) out.undone = true;
    return out;
  });
}

// ---------------------------------------------------------------- undo

// The rows of change ?1, as SQL: each record it touched with its state before the change (its
// first row for that record), the links it created, and the links to put back.
const FIRST = `SELECT c.domain AS domain, c.id AS id, c.before AS before FROM changes c
  WHERE c.tx = ?1 AND c.op IN ('put', 'remove')
    AND NOT EXISTS (SELECT 1 FROM changes e WHERE e.tx = ?1 AND e.domain = c.domain AND e.id = c.id AND e.op IN ('put', 'remove') AND e.seq < c.seq)`;
const CREATED = `SELECT c.domain, c.id, json_extract(c.after, '$.rel'), json_extract(c.after, '$.td'), json_extract(c.after, '$.ti')
    FROM changes c WHERE c.tx = ?1 AND c.op = 'link' AND c.before IS NULL
  UNION ALL SELECT json_extract(j.value, '$.fd'), json_extract(j.value, '$.fi'), json_extract(j.value, '$.rel'), json_extract(j.value, '$.td'), json_extract(j.value, '$.ti')
    FROM changes c, json_each(c.after) j WHERE c.tx = ?1 AND c.op = 'move'`;
const LINK_FIELDS = (j) =>
  `json_extract(${j}, '$.fd'), json_extract(${j}, '$.fi'), json_extract(${j}, '$.rel'), json_extract(${j}, '$.td'), json_extract(${j}, '$.ti'), ` +
  `json_extract(${j}, '$.pos'), json_extract(${j}, '$.data'), json_extract(${j}, '$.at')`;
// The earliest state of each link (bare columns of a MIN() aggregate come from its row).
const WANT = `SELECT fd, fi, rel, td, ti, pos, data, at, MIN(seq) AS seq FROM (
    SELECT c.domain AS fd, c.id AS fi, json_extract(c.after, '$.rel') AS rel, json_extract(c.after, '$.td') AS td, json_extract(c.after, '$.ti') AS ti,
      json_extract(c.before, '$.pos') AS pos, json_extract(c.before, '$.data') AS data, json_extract(c.before, '$.at') AS at, c.seq AS seq
      FROM changes c WHERE c.tx = ?1 AND c.op = 'link' AND c.before IS NOT NULL
    UNION ALL SELECT ${LINK_FIELDS('j.value')}, c.seq FROM changes c, json_each(c.before) j WHERE c.tx = ?1 AND c.op = 'unlink'
    UNION ALL SELECT ${LINK_FIELDS('j.value')}, c.seq FROM changes c, json_each(c.before, '$.links') j WHERE c.tx = ?1 AND c.op = 'remove'
  ) GROUP BY fd, fi, rel, td, ti`;
const ENDS = 'EXISTS (SELECT 1 FROM records x WHERE x.domain = w.fd AND x.id = w.fi) AND EXISTS (SELECT 1 FROM records y WHERE y.domain = w.td AND y.id = w.ti)';
const LINK_KEY = 'l.from_domain = w.fd AND l.from_id = w.fi AND l.rel = w.rel AND l.to_domain = w.td AND l.to_id = w.ti';
const UNDO_COLS = 'tx, at, actor, tool, op, domain, id, before';

// Binds: ?1 the change undone, ?2 now, then for log rows ?3 the undo's tx, ?4 actor, ?5 tool.
const UNDO_SQL = [
  // Links the change made: log, then delete.
  `INSERT INTO changes (${UNDO_COLS}, undo) SELECT ?3, ?2, ?4, ?5, 'unlink', l.from_domain, l.from_id, json_array(${linkJson('l')}), ?1
    FROM links l WHERE (l.from_domain, l.from_id, l.rel, l.to_domain, l.to_id) IN (${CREATED})`,
  `DELETE FROM links WHERE (from_domain, from_id, rel, to_domain, to_id) IN (${CREATED})`,
  // Records: log their state now, then put back the ones that existed and delete the new ones.
  `INSERT INTO changes (${UNDO_COLS}, undo) SELECT ?3, ?2, ?4, ?5, CASE WHEN f.before IS NULL THEN 'remove' ELSE 'put' END, f.domain, f.id,
    CASE WHEN f.before IS NULL THEN (SELECT ${rowJson('r', true)} FROM records r WHERE r.domain = f.domain AND r.id = f.id)
      ELSE (SELECT ${rowJson('r')} FROM records r WHERE r.domain = f.domain AND r.id = f.id) END, ?1
    FROM (${FIRST}) f WHERE f.before IS NOT NULL OR EXISTS (SELECT 1 FROM records r WHERE r.domain = f.domain AND r.id = f.id)`,
  `INSERT INTO records (domain, id, type, date, data, device, created_at, updated_at)
    SELECT f.domain, f.id, json_extract(f.before, '$.type'), json_extract(f.before, '$.date'), json_extract(f.before, '$.data'),
      json_extract(f.before, '$.device'), json_extract(f.before, '$.created_at'), ?2
    FROM (${FIRST}) f WHERE f.before IS NOT NULL
    ON CONFLICT (domain, id) DO UPDATE SET type = excluded.type, date = excluded.date, data = excluded.data, device = excluded.device,
      created_at = excluded.created_at, updated_at = excluded.updated_at`,
  `DELETE FROM records WHERE (domain, id) IN (SELECT f.domain, f.id FROM (${FIRST}) f WHERE f.before IS NULL)`,
  // Outside ids (ISBN, TMDB...) of records it deleted: they went with the record.
  `INSERT OR IGNORE INTO external_ids (source, ext_id, domain, id)
    SELECT json_extract(e.value, '$.s'), json_extract(e.value, '$.e'), f.domain, f.id FROM (${FIRST}) f, json_each(f.before, '$.ids') e
    WHERE f.before IS NOT NULL`,
  // Links it changed, deleted, or that went with a deleted record: log, then put back.
  `INSERT INTO changes (${UNDO_COLS}, after, undo) SELECT ?3, ?2, ?4, ?5, 'link', w.fd, w.fi,
    (SELECT json_object('pos', l.position, 'data', json(l.data), 'at', l.created_at) FROM links l WHERE ${LINK_KEY}),
    json_object('rel', w.rel, 'td', w.td, 'ti', w.ti, 'pos', w.pos, 'data', json(COALESCE(w.data, '{}'))), ?1
    FROM (${WANT}) w WHERE ${ENDS}`,
  `INSERT INTO links (from_domain, from_id, rel, to_domain, to_id, position, data, created_at)
    SELECT w.fd, w.fi, w.rel, w.td, w.ti, w.pos, COALESCE(w.data, '{}'), COALESCE(w.at, ?2) FROM (${WANT}) w WHERE ${ENDS}
    ON CONFLICT (from_domain, from_id, rel, to_domain, to_id) DO UPDATE SET position = excluded.position, data = excluded.data`,
];
// How many binds each statement takes (?1.. in order).
const UNDO_BINDS = [5, 1, 5, 2, 1, 1, 5, 2];

/** What the log knows about one change, for checking an undo. One query. */
async function changeInfo(db, tx) {
  return db
    .prepare(
      `SELECT COUNT(*) AS n, MIN(seq) AS first, MIN(at) AS at, MAX(actor) AS actor, MAX(tool) AS tool, MAX(undo) AS undo,
        SUM(op = 'remove' AND domain = 'shares') AS revokes, (SELECT MIN(seq) FROM changes) AS oldest,
        (SELECT u.tx FROM changes u WHERE u.undo = ?1 AND NOT EXISTS (SELECT 1 FROM changes v WHERE v.undo = u.tx) LIMIT 1) AS undone_by
      FROM changes WHERE tx = ?1`
    )
    .bind(tx)
    .first();
}

/** Records the change wrote that are no longer as it left them. One query, at most 3 rows. */
async function conflicts(db, tx) {
  const { results } = await db
    .prepare(
      `SELECT t.domain AS domain, t.id AS id, ${nameOf('r.data')} AS name,
        (SELECT x.tx FROM changes x WHERE x.domain = t.domain AND x.id = t.id AND x.seq > t.seq AND x.op IN ('put', 'remove') ORDER BY x.seq DESC LIMIT 1) AS later
      FROM (SELECT c.domain, c.id, c.op, c.at, c.seq,
          (SELECT n.before FROM changes n WHERE n.domain = c.domain AND n.id = c.id AND n.seq > c.seq AND n.op IN ('put', 'remove') ORDER BY n.seq LIMIT 1) AS nb,
          EXISTS (SELECT 1 FROM changes n WHERE n.domain = c.domain AND n.id = c.id AND n.seq > c.seq AND n.op IN ('put', 'remove')) AS has_next
        FROM changes c WHERE c.tx = ?1 AND c.op IN ('put', 'remove')
          AND NOT EXISTS (SELECT 1 FROM changes e WHERE e.tx = ?1 AND e.domain = c.domain AND e.id = c.id AND e.op IN ('put', 'remove') AND e.seq > c.seq)) t
      LEFT JOIN records r ON r.domain = t.domain AND r.id = t.id
      WHERE (t.op = 'remove' AND r.id IS NOT NULL)
        OR (t.op = 'put' AND (r.id IS NULL
          OR (t.has_next AND NOT COALESCE(r.type = json_extract(t.nb, '$.type') AND r.date IS json_extract(t.nb, '$.date')
            AND (CASE WHEN json_valid(r.data) THEN json(r.data) END) = json_extract(t.nb, '$.data'), 0))
          OR (NOT t.has_next AND r.updated_at != t.at)))
      LIMIT 3`
    )
    .bind(tx)
    .all();
  return results;
}

/**
 * Data a domain derives from its records and keeps outside them (food memory's food_stats) is
 * not in the log, so undo can't put it back. Such a domain declares `undone(store, records)` on
 * its default export (src/registry.js adds it here); after an undo it gets the records of its
 * domain the change touched, each { id, was, now } (before and after the undo, null when absent),
 * and a store that does not log, since what it writes is derived.
 */
export const afterUndo = new Map();

/** The records of hooked domains that change `tx` touched, as they are now. Two queries at most. */
async function touchedRecords(store, tx) {
  const domains = [...afterUndo.keys()];
  const { results } = await store.db
    .prepare(`SELECT DISTINCT domain, id FROM changes WHERE tx = ? AND op IN ('put', 'remove') AND domain IN (${domains.map(() => '?').join(', ')}) LIMIT 500`)
    .bind(tx, ...domains)
    .all();
  const out = new Map();
  for (const r of results) out.set(r.domain, [...(out.get(r.domain) || []), r.id]);
  for (const [domain, ids] of out) {
    const was = new Map((await store.getMany(domain, ids)).map((r) => [r.id, r]));
    out.set(domain, ids.map((id) => ({ id, was: was.get(id) ?? null })));
  }
  return out;
}

/** Calls each hooked domain with its records before and after the undo. */
async function updateDerived(store, derived) {
  const quiet = new Store(store.db, { device: store.device, now: store.now, log: false });
  for (const [domain, records] of derived) {
    const now = new Map((await quiet.getMany(domain, records.map((r) => r.id))).map((r) => [r.id, r]));
    await afterUndo.get(domain)(quiet, records.map((r) => ({ ...r, now: now.get(r.id) ?? null })));
  }
}

/**
 * Undoes change `tx` with `store` (whose tx, actor and tool the undo is logged under). Throws a
 * ToolError when it is not safe (see the top of this file). Four queries: the change, its
 * conflicts, a check of the log's oldest row (in the first), and one batch for the undo itself.
 * Returns { tx, at, actor, tool }: the change undone.
 */
export async function undoChange(store, tx, { keepDays = KEEP_DAYS } = {}) {
  const db = store.db;
  if (!TX_RE.test(String(tx ?? ''))) throw new ToolError(`"${tx}" is not a change id: hub_changes lists them.`);
  const info = await changeInfo(db, tx);
  if (!info?.n) throw new ToolError(`No change ${tx}: changes are kept ${keepDays} days.`);
  if (info.undone_by) throw new ToolError(`Change ${tx} was already undone (by ${info.undone_by}). To redo it, undo ${info.undone_by}.`);
  if (info.revokes) throw new ToolError('That change revoked a share link, and a revoked link stays revoked: make a new link instead.');
  const now = store.now();
  if (Date.parse(info.at) < now.getTime() - (keepDays - 1) * 86400_000 || (info.first <= info.oldest && info.oldest > 1)) {
    throw new ToolError(`Change ${tx} is too old to undo safely: the log keeps changes whole for ${keepDays - 1} days.`);
  }
  const blocked = await conflicts(db, tx);
  if (blocked.length) {
    const what = blocked.map((b) => `${b.name ? `"${b.name}"` : `${b.domain}:${b.id}`}${b.later ? ` (by change ${b.later})` : ''}`).join(', ');
    throw new ToolError(`Not undone: ${what} changed since. Undo the later change first, or change it back by hand.`);
  }
  const derived = afterUndo.size ? await touchedRecords(store, tx) : null;
  const u = [tx, now.toISOString(), store.tx || newId('c'), store.actor, store.tool ?? null];
  await db.batch(UNDO_SQL.map((sql, i) => db.prepare(sql).bind(...u.slice(0, UNDO_BINDS[i]))));
  if (derived) await updateDerived(store, derived);
  return { tx, at: info.at, actor: info.actor, tool: info.tool, undo: info.undo };
}

// ---------------------------------------------------------------- guests and pruning

/** How many changes `actor` made since `since` (ISO), counting at most its latest 300 rows. One query. */
export async function changesSince(db, actor, since) {
  const row = await db
    .prepare('SELECT COUNT(DISTINCT tx) AS n FROM (SELECT tx, at FROM changes WHERE actor = ? ORDER BY seq DESC LIMIT 300) WHERE at >= ?')
    .bind(actor, since)
    .first();
  return row?.n ?? 0;
}

/**
 * Deletes the oldest log rows that are past `days` or beyond the newest `rows`, at most 2,000 per
 * call (it reads only those in SQL). Returns how many were deleted.
 */
export async function pruneChanges(db, { now = new Date(), days = KEEP_DAYS, rows = KEEP_ROWS } = {}) {
  const cutoff = new Date(now.getTime() - days * 86400_000).toISOString();
  const res = await db
    .prepare(
      `DELETE FROM changes WHERE seq IN (SELECT seq FROM (SELECT seq, at FROM changes ORDER BY seq LIMIT ${PRUNE_BATCH})
        WHERE at < ? OR seq <= (SELECT MAX(seq) FROM changes) - ?)`
    )
    .bind(cutoff, rows)
    .run();
  return res?.meta?.changes ?? 0;
}

let lastPrune = 0;

/** For the Worker: prune in the background, at most once an hour per instance. `CHANGES_KEEP_DAYS` sets the days. */
export function pruneInBackground(env, ctx) {
  const t = Date.now();
  if (t - lastPrune < 3600_000) return;
  lastPrune = t;
  const days = Number(env.CHANGES_KEEP_DAYS) >= 7 ? Number(env.CHANGES_KEEP_DAYS) : KEEP_DAYS;
  const work = pruneChanges(env.DB, { days }).catch((err) => console.error(`pruning changes failed: ${err?.message || err}`));
  if (ctx?.waitUntil) ctx.waitUntil(work);
}
