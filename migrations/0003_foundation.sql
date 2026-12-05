-- Indexes on "the day a record is about", COALESCE(date, created_at), which is what every date
-- filter and sort uses. The 0001 index on the bare `date` column cannot serve those queries,
-- so date ranges read every row of a type. Store.list must use exactly this expression.
CREATE INDEX IF NOT EXISTS idx_records_when ON records (domain, type, COALESCE(date, created_at));

-- Everything in a date range across all domains: the timeline and the year in review.
CREATE INDEX IF NOT EXISTS idx_records_timeline ON records (COALESCE(date, created_at));
