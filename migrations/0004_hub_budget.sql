-- Additive only. One daily event budget shared by every project (the hub's), so the whole account stays inside D1
-- Free's daily row writes. One row per UTC day and key: `events` counts the day's accepted events (all projects),
-- `exceptions` is reserved for later tasks, and `over` marks the day the budget ran out (claimed once, so the
-- budget alert goes out once a day). The daily purge deletes past days (services/retention.ts).
CREATE TABLE hub_usage (
  day TEXT NOT NULL,
  key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, key)
);
