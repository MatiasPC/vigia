-- Additive only. rate_limits rows also count browser-relayed events (metadata.origin "client-error"), which have a
-- per-minute limit and a daily budget of their own inside the project's (security audit A-M1).
ALTER TABLE rate_limits ADD COLUMN browser INTEGER NOT NULL DEFAULT 0;
