// A minimal Cloudflare D1 lookalike on top of node:sqlite, for fast tests without wrangler.
// Covers what Store uses: prepare().bind().all()/first()/run(), batch() and exec().
//
// Like D1 it enforces foreign keys, and it counts queries the way D1 bills them against the
// per-request limit (a batch is one query), so tests can check a tool stays inside the budget.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../core/store.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

/** D1's limit on queries per request on the free plan. */
export const FREE_QUERY_LIMIT = 50;

const returnsRows = (sql) => /^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);

class Stmt {
  constructor(d1, sql, args = []) {
    this.d1 = d1;
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    return new Stmt(this.d1, this.sql, args);
  }
  _all() {
    return this.d1.db.prepare(this.sql).all(...this.args).map((r) => ({ ...r }));
  }
  _run() {
    if (returnsRows(this.sql)) {
      const results = this._all();
      return { success: true, results, meta: { changes: results.length } };
    }
    const info = this.d1.db.prepare(this.sql).run(...this.args);
    return { success: true, results: [], meta: { changes: Number(info.changes) } };
  }
  async all() {
    this.d1.queries++;
    return { results: this._all() };
  }
  async first(col) {
    this.d1.queries++;
    const [row] = this._all();
    if (!row) return null;
    return col ? row[col] : row;
  }
  async run() {
    this.d1.queries++;
    return this._run();
  }
}

export class SqliteD1 {
  /** @param {{migrate?: boolean}} [opts] migrate=false gives an empty database */
  constructor({ migrate = true } = {}) {
    this.db = new DatabaseSync(':memory:');
    this.db.exec('PRAGMA foreign_keys = ON');
    /** Queries run so far, counted as D1 counts them against the per-request limit. */
    this.queries = 0;
    if (migrate) for (const f of migrationFiles()) this.db.exec(readMigration(f));
  }
  prepare(sql) {
    return new Stmt(this, sql);
  }
  async exec(sql) {
    this.queries++;
    this.db.exec(sql);
  }
  /** Like D1: all statements in one transaction, counted as one query. */
  async batch(stmts) {
    this.queries++;
    this.db.exec('BEGIN');
    try {
      const out = stmts.map((s) => s._run());
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

export function migrationFiles() {
  return fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
}

export function readMigration(name) {
  return fs.readFileSync(path.join(MIGRATIONS, name), 'utf8');
}

/**
 * A fresh in-memory store plus a tool context, for domain tests.
 * `now` can be fixed so date logic is deterministic. `queries()` counts D1 queries so far.
 */
export function testContext({ now = new Date('2026-12-01T18:00:00Z'), timeZone = 'America/Los_Angeles', device = 'test' } = {}) {
  let current = now;
  const db = new SqliteD1();
  const store = new Store(db, { device, now: () => current });
  return {
    store,
    device,
    timeZone,
    now: () => current,
    setNow: (d) => { current = new Date(d); },
    queries: () => db.queries,
  };
}
