CREATE TABLE IF NOT EXISTS backup_restore_parts (
  owner_id TEXT NOT NULL,
  upload_id TEXT NOT NULL,
  part_index INTEGER NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (owner_id, upload_id, part_index)
);
CREATE INDEX IF NOT EXISTS idx_backup_restore_parts_created ON backup_restore_parts(created_at);
