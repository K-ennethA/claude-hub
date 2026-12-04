// A minimal Cloudflare D1 lookalike on top of node:sqlite, for fast tests without wrangler.
// Covers what Store uses: prepare().bind().all()/first()/run(), and exec().
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../core/store.js';

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

class Stmt {
  constructor(db, sql, args = []) {
    this.db = db;
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    return new Stmt(this.db, this.sql, args);
  }
  async all() {
    return { results: this.db.prepare(this.sql).all(...this.args).map((r) => ({ ...r })) };
  }
  async first(col) {
    const row = this.db.prepare(this.sql).get(...this.args);
    if (!row) return null;
    return col ? row[col] : { ...row };
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(info.changes) } };
  }
}

export class SqliteD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    for (const f of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      this.db.exec(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));
    }
  }
  prepare(sql) {
    return new Stmt(this.db, sql);
  }
  async exec(sql) {
    this.db.exec(sql);
  }
}

/**
 * A fresh in-memory store plus a tool context, for domain tests.
 * `now` can be fixed so date logic is deterministic.
 */
export function testContext({ now = new Date('2026-12-01T18:00:00Z'), timeZone = 'America/Los_Angeles', device = 'test' } = {}) {
  let current = now;
  const store = new Store(new SqliteD1(), { device, now: () => current });
  return {
    store,
    device,
    timeZone,
    now: () => current,
    setNow: (d) => { current = new Date(d); },
  };
}
