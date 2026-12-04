-- One generic table for every domain. Each row is one entity (a meal, a workout, a show, a
-- restaurant, a session...). Domain-specific fields live in `data` as JSON, so adding a
-- domain or a field never needs a migration.
CREATE TABLE IF NOT EXISTS records (
  domain     TEXT NOT NULL,            -- 'fitness' | 'media' | 'food' | 'sessions' | ...
  id         TEXT NOT NULL,            -- unique within the domain
  type       TEXT NOT NULL,            -- record kind within the domain, e.g. 'meal', 'title'
  date       TEXT,                     -- the day/time the record is ABOUT (YYYY-MM-DD or ISO), if any
  data       TEXT NOT NULL DEFAULT '{}', -- JSON object with the domain fields
  device     TEXT,                     -- who wrote it last: 'claude', 'iphone', a machine name
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (domain, id)
);

CREATE INDEX IF NOT EXISTS idx_records_kind_date ON records (domain, type, date);
CREATE INDEX IF NOT EXISTS idx_records_updated ON records (domain, updated_at);
