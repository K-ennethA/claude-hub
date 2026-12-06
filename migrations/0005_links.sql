-- One record connected to another, with the kind of connection (docs/DATA-MODEL.md, section 2):
-- a visit `with` a person, a book `recommended_by` someone, a planned meal `of` a recipe. The
-- relation names are a fixed list in code (src/core/links.js).
--
-- Both ends are records, so deleting either one deletes the link (D1 enforces foreign keys).
-- The primary key finds what a record points to; idx_links_to finds what points at a record
-- ("everything with Sam"). Both also serve the cascades when records are deleted.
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
CREATE INDEX IF NOT EXISTS idx_links_to ON links (to_domain, to_id, rel);
