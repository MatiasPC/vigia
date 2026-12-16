-- The upsert replaces this marker on every conflict. RETURNING reads the
-- transition from this write even if two batches share a timestamp.
ALTER TABLE issues ADD COLUMN last_transition TEXT;
ALTER TABLE issues ADD COLUMN escalated_at TEXT;
