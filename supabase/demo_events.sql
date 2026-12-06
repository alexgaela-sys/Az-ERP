-- Aggregate counters for the public demo link. One row per day/kind/source;
-- no visitor identifier of any kind is stored.
CREATE TABLE IF NOT EXISTS demo_events (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind, source)
);
