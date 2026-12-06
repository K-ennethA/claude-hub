-- Who changed what, and what it was before (docs/DATA-MODEL.md, section 2): the owner through
-- Claude, the pages or an API key (`actor` is the device), or someone through a share link
-- (`grant:<id>`). Written by Store in the same batch as the change itself, one row per record or
-- link written; `tx` groups the rows of one tool call or page action, which are undone together.
--
--   op      put | remove (a record), link | unlink | move (links)
--   before  put/remove: the record before ({type, date, data, device, created_at, updated_at},
--           plus `links` for a remove, since deleting a record deletes its links); NULL for a new
--           record. link: the link before ({pos, data, at}) or NULL; unlink: the links deleted.
--   after   link: the link written ({rel, td, ti, pos, data}); move: the links copied. Records
--           keep no after-image: it is the next change's `before`, or the record itself.
--   undo    the tx this change undid, for the rows written by an undo.
--
-- Old rows are pruned (src/core/changes.js): after 90 days, and beyond the newest 10,000.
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
CREATE INDEX IF NOT EXISTS idx_changes_undo ON changes (undo) WHERE undo IS NOT NULL;
