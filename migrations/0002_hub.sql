-- Hub-level settings (time zone, ...) and the API keys made on the setup page.
CREATE TABLE IF NOT EXISTS hub_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hub_keys (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,          -- what the key is for, e.g. 'iPhone Shortcuts'
  hash         TEXT NOT NULL UNIQUE,   -- SHA-256 of the key; the key itself is shown once and never stored
  created_at   TEXT NOT NULL,
  last_used_at TEXT
);
