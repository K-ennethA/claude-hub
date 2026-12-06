-- Food memory (docs/DATA-MODEL.md, section 2): what the owner's meal logs say about each food.
-- A food's identity and the owner's corrections are `food` records in `records`; this table is
-- derived from meal logs (each meal item names its food) and can be dropped and rebuilt at any
-- time. One row per food: the nutrition per unit, the last ~20 portions, the usual portion and
-- range, how often it was eaten and when last. idx_food_stats_last finds recently eaten foods.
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
CREATE INDEX IF NOT EXISTS idx_food_stats_last ON food_stats (last_eaten);
