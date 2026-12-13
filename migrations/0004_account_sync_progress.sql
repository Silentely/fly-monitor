CREATE TABLE IF NOT EXISTS account_sync_progress (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  generation TEXT NOT NULL,
  org_slug TEXT,
  next_app_name TEXT,
  scan_error TEXT
);
