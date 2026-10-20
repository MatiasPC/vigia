CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  url TEXT,
  repo_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE ingest_tokens (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  token_hash TEXT UNIQUE NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE components (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  service TEXT NOT NULL,
  component TEXT NOT NULL,
  description TEXT,
  paths TEXT NOT NULL DEFAULT '[]',
  documented INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, service, component)
);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  service TEXT NOT NULL,
  component TEXT NOT NULL,
  type TEXT NOT NULL,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  stack TEXT,
  ref TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  environment TEXT,
  release TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX events_project_time ON events (project_id, occurred_at);
CREATE INDEX events_fingerprint_time ON events (fingerprint, occurred_at);

CREATE TABLE event_counters (
  fingerprint TEXT NOT NULL,
  hour TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT,
  service TEXT NOT NULL,
  component TEXT NOT NULL,
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  severity_rank INTEGER NOT NULL,
  count INTEGER NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  PRIMARY KEY (fingerprint, hour)
);
CREATE INDEX event_counters_project_hour ON event_counters (project_id, hour);

CREATE TABLE rate_limits (
  project_id TEXT NOT NULL,
  minute TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (project_id, minute)
);
