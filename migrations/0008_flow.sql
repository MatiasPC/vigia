-- Additive only. The error flow: webhooks that start a Claude Code routine, and the verdicts its agent records.
-- format: 'standard' (signed Standard Webhooks) or 'claude-routine' (auth_token is that routine's bearer token).
-- daily_*_cap NULL means no cap.
ALTER TABLE webhooks ADD COLUMN format TEXT NOT NULL DEFAULT 'standard' CHECK (format IN ('standard', 'claude-routine'));
ALTER TABLE webhooks ADD COLUMN auth_token TEXT;
ALTER TABLE webhooks ADD COLUMN daily_issue_cap INTEGER;
ALTER TABLE webhooks ADD COLUMN daily_monitor_cap INTEGER;

-- One row per analysis; the highest rowid of an issue is its current verdict. ignored_until is set when the verdict
-- silenced the issue. Rows are deleted with their issue.
CREATE TABLE issue_triage (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL CHECK (verdict IN ('real', 'noise', 'unclear')),
  summary TEXT NOT NULL,
  cause TEXT,
  next_step TEXT,
  session_url TEXT,
  ignored_until TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX issue_triage_by_issue ON issue_triage (issue_id);
