-- Hot query path indexes for app lookups, billing schedule, notification cooldown, and job stats
CREATE INDEX IF NOT EXISTS idx_apps_app_name ON apps_snapshot(app_name);
CREATE INDEX IF NOT EXISTS idx_billing_org_synced ON billing_snapshots(organization_id, synced_at DESC);
CREATE INDEX IF NOT EXISTS idx_notification_logs_cooldown ON notification_logs(channel_id, dedup_key, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_status_updated ON jobs(status, updated_at);
