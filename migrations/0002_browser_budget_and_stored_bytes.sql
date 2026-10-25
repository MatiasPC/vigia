-- Additive only. rate_limits rows also count browser-relayed events (metadata.origin "client-error"), which have a
-- per-minute limit and a daily budget of their own inside the project's (security audit A-M1).
ALTER TABLE rate_limits ADD COLUMN browser INTEGER NOT NULL DEFAULT 0;
-- The project's day row (`day:YYYY-MM-DD`) also sums the bytes of the events stored that UTC day, which are capped
-- per project and day (security audit A-M2). Other rows keep 0.
ALTER TABLE rate_limits ADD COLUMN stored_bytes INTEGER NOT NULL DEFAULT 0;
