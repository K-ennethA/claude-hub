-- A record's id in the outside world (docs/DATA-MODEL.md, section 2): a book's ISBN or Goodreads
-- id, a movie's TMDB or IMDb id. One outside id names one record, so imports are idempotent (the
-- same ISBN never makes two books). TMDB ids are kept as "movie/603" or "tv/1399", since TMDB
-- numbers movies and shows separately.
--
-- Deleting the record deletes its ids (D1 enforces foreign keys). idx_external_ids_record lists a
-- record's ids and serves that cascade.
CREATE TABLE IF NOT EXISTS external_ids (
  source TEXT NOT NULL,
  ext_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  id     TEXT NOT NULL,
  PRIMARY KEY (source, ext_id),
  FOREIGN KEY (domain, id) REFERENCES records (domain, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_external_ids_record ON external_ids (domain, id);
