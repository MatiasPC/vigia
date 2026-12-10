-- The final statement, UPDATE issues, closes the issues that external uptime reporters opened (service 'uptime'): the hub owns uptime now.
-- Keep it the last statement, starting with UPDATE issues and with no comment before it: tests find it by that prefix.
-- Uptime monitors the hub checks itself (one row per project and name) and the incidents they open.
CREATE TABLE monitors (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  interval_minutes INTEGER NOT NULL CHECK (interval_minutes IN (1, 5, 15, 30, 60)),
  slot INTEGER NOT NULL,
  expect_status INTEGER,
  timeout_ms INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'unknown' CHECK (state IN ('unknown', 'up', 'down')),
  suspect_at TEXT,
  last_change_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  disabled_at TEXT,
  UNIQUE (project_id, name)
);

CREATE TABLE monitor_incidents (
  id TEXT PRIMARY KEY,
  monitor_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  down_at TEXT NOT NULL,
  up_at TEXT,
  reason TEXT NOT NULL
);
CREATE INDEX monitor_incidents_project_down ON monitor_incidents (project_id, down_at);
CREATE INDEX monitor_incidents_monitor_down ON monitor_incidents (monitor_id, down_at);
UPDATE issues SET status = 'resolved', resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), resolved_by = 'migration', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE service = 'uptime' AND status = 'open';
