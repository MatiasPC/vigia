-- The backfill INSERT at the end creates one open issue per counted fingerprint, with created_at = first_seen so
-- nothing migrated reads as "new". (No comment may precede it: tests find it by its leading INSERT INTO issues.)
-- One row per (project, fingerprint): the issue a group of events belongs to, with its lifecycle.
CREATE TABLE issues (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  environment TEXT,
  service TEXT NOT NULL,
  component TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  severity_rank INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored')),
  source TEXT NOT NULL DEFAULT 'server',          -- 'browser' | 'server', from the first event
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  first_release TEXT,
  last_release TEXT,                              -- release of the event with the latest occurred_at that had one
  event_count INTEGER NOT NULL,
  regressed_at TEXT,
  regression_count INTEGER NOT NULL DEFAULT 0,
  resolved_at TEXT, resolved_by TEXT, resolution TEXT, resolved_release TEXT,
  ignored_reason TEXT, ignored_until TEXT,
  claimed_by TEXT, claim_expires_at TEXT,
  last_notified TEXT NOT NULL DEFAULT '{}',
  sample TEXT,                                    -- JSON IssueSample, <= ISSUE_SAMPLE_MAX_BYTES
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, fingerprint)
);
CREATE INDEX issues_project_last_seen ON issues (project_id, last_seen);
CREATE INDEX issues_project_created ON issues (project_id, created_at);

INSERT INTO issues (id, project_id, fingerprint, environment, service, component, type, title, severity_rank, status, source,
                    first_seen, last_seen, first_release, last_release, event_count, sample, created_at, updated_at)
SELECT
  'iss_' || lower(hex(randomblob(16))),
  agg.project_id,
  agg.fingerprint,
  latest.environment,
  latest.service,
  latest.component,
  latest.type,
  latest.message,
  agg.severity_rank,
  'open',
  CASE WHEN latest.component = 'client-error' OR EXISTS (
    SELECT 1 FROM events e
    WHERE e.project_id = agg.project_id AND e.fingerprint = agg.fingerprint
      AND CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.origin') END = 'client-error'
  ) THEN 'browser' ELSE 'server' END,
  agg.first_seen,
  agg.last_seen,
  (SELECT e.release FROM events e
    WHERE e.project_id = agg.project_id AND e.fingerprint = agg.fingerprint AND e.release IS NOT NULL
    ORDER BY e.occurred_at ASC LIMIT 1),
  (SELECT e.release FROM events e
    WHERE e.project_id = agg.project_id AND e.fingerprint = agg.fingerprint AND e.release IS NOT NULL
    ORDER BY e.occurred_at DESC LIMIT 1),
  agg.event_count,
  NULL,
  agg.first_seen,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM (
  SELECT project_id, fingerprint,
         MAX(severity_rank) AS severity_rank,
         MIN(first_at) AS first_seen,
         MAX(last_at) AS last_seen,
         SUM(count) AS event_count,
         MAX(hour) AS max_hour
  FROM event_counters
  GROUP BY project_id, fingerprint
) agg
JOIN event_counters latest
  ON latest.project_id = agg.project_id AND latest.fingerprint = agg.fingerprint AND latest.hour = agg.max_hour;
