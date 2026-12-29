CREATE INDEX IF NOT EXISTS idx_jobs_scope_status ON jobs(scope_key, status);
CREATE INDEX IF NOT EXISTS idx_deployments_account_app_status ON deployments(account_id, app_name, status);
CREATE INDEX IF NOT EXISTS idx_deployments_started_at ON deployments(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_deployments_status_updated ON deployments(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_system_logs_account_created ON system_logs(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_billing_usage_synced_at ON billing_usage_entries(synced_at);
CREATE INDEX IF NOT EXISTS idx_api_tokens_revoked_at ON api_tokens(revoked_at);
