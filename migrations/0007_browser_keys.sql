-- Public browser keys (vgb_...): safe to ship in a page, only valid from the allowed origins.
CREATE TABLE browser_keys (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  key_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  allowed_origins TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_browser_keys_project ON browser_keys(project_id);
