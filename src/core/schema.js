// The hub creates and updates its own tables on first use, so a fresh deploy (for example
// from the Deploy to Cloudflare button, which does not run migrations) works without any
// command-line step.
//
// The SQL below must match the files in /migrations (a test checks this). Progress is kept in
// wrangler's own `d1_migrations` table, so `wrangler d1 migrations apply` and this code agree
// on what has been applied and never run a migration twice.
//
// Every migration must be safe to run twice (CREATE ... IF NOT EXISTS), because two Worker
// instances starting at the same moment can both try it.

export const MIGRATIONS = [
  {
    name: '0001_records.sql',
    sql: `
CREATE TABLE IF NOT EXISTS records (
  domain     TEXT NOT NULL,
  id         TEXT NOT NULL,
  type       TEXT NOT NULL,
  date       TEXT,
  data       TEXT NOT NULL DEFAULT '{}',
  device     TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (domain, id)
);
CREATE INDEX IF NOT EXISTS idx_records_kind_date ON records (domain, type, date);
CREATE INDEX IF NOT EXISTS idx_records_updated ON records (domain, updated_at);`,
  },
  {
    name: '0002_hub.sql',
    sql: `
CREATE TABLE IF NOT EXISTS hub_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hub_keys (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  hash         TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL,
  last_used_at TEXT
);`,
  },
  {
    name: '0003_foundation.sql',
    sql: `
CREATE INDEX IF NOT EXISTS idx_records_when ON records (domain, type, COALESCE(date, created_at));
CREATE INDEX IF NOT EXISTS idx_records_timeline ON records (COALESCE(date, created_at));`,
  },
  {
    name: '0004_reads.sql',
    sql: `
CREATE INDEX IF NOT EXISTS idx_records_parent ON records (domain, json_extract(data, '$.parent')) WHERE json_extract(data, '$.parent') IS NOT NULL;`,
  },
  {
    name: '0005_links.sql',
    sql: `
CREATE TABLE IF NOT EXISTS links (
  from_domain TEXT NOT NULL,
  from_id     TEXT NOT NULL,
  rel         TEXT NOT NULL,
  to_domain   TEXT NOT NULL,
  to_id       TEXT NOT NULL,
  position    REAL,
  data        TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  PRIMARY KEY (from_domain, from_id, rel, to_domain, to_id),
  FOREIGN KEY (from_domain, from_id) REFERENCES records (domain, id) ON DELETE CASCADE,
  FOREIGN KEY (to_domain, to_id) REFERENCES records (domain, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_links_to ON links (to_domain, to_id, rel);`,
  },
  {
    name: '0006_food.sql',
    sql: `
CREATE TABLE IF NOT EXISTS food_stats (
  food_id    TEXT PRIMARY KEY,
  unit       TEXT,
  per_unit   TEXT NOT NULL DEFAULT '{}',
  portions   TEXT NOT NULL DEFAULT '[]',
  typical    REAL,
  min        REAL,
  max        REAL,
  times      INTEGER NOT NULL DEFAULT 0,
  last_eaten TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_food_stats_last ON food_stats (last_eaten);`,
  },
  {
    name: '0007_external_ids.sql',
    sql: `
CREATE TABLE IF NOT EXISTS external_ids (
  source TEXT NOT NULL,
  ext_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  id     TEXT NOT NULL,
  PRIMARY KEY (source, ext_id),
  FOREIGN KEY (domain, id) REFERENCES records (domain, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_external_ids_record ON external_ids (domain, id);`,
  },
  {
    name: '0008_changes.sql',
    sql: `
CREATE TABLE IF NOT EXISTS changes (
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  tx     TEXT NOT NULL,
  at     TEXT NOT NULL,
  actor  TEXT NOT NULL,
  tool   TEXT,
  op     TEXT NOT NULL,
  domain TEXT NOT NULL,
  id     TEXT NOT NULL,
  before TEXT,
  after  TEXT,
  undo   TEXT
);
CREATE INDEX IF NOT EXISTS idx_changes_record ON changes (domain, id, seq);
CREATE INDEX IF NOT EXISTS idx_changes_actor ON changes (actor, seq);
CREATE INDEX IF NOT EXISTS idx_changes_tx ON changes (tx);
CREATE INDEX IF NOT EXISTS idx_changes_undo ON changes (undo) WHERE undo IS NOT NULL;`,
  },
];

/** Statements of a migration file: comments removed, split on `;`. Enough for our plain DDL. */
export function splitSql(sql) {
  return sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

const TRACKING = `CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
)`;

/** Applies any migrations this database has not had yet. Returns the names it applied. */
export async function ensureSchema(db) {
  await db.prepare(TRACKING).run();
  const { results } = await db.prepare('SELECT name FROM d1_migrations').all();
  const done = new Set(results.map((r) => r.name));
  const applied = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.name)) continue;
    // One batch = one transaction: the tables and the bookkeeping row land together.
    await db.batch([
      ...splitSql(m.sql).map((s) => db.prepare(s)),
      db.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)').bind(m.name),
    ]);
    applied.push(m.name);
  }
  return applied;
}
