import type { DatabaseProvider } from '@fly-monitor/shared';

export interface Migration {
  version: string;
  name: string;
  sql: string;
  singleStatement?: boolean;
}

export const LATEST_SCHEMA_VERSION = '0010';

export const MIGRATIONS: Migration[] = [
  {
    version: '0001',
    name: 'initial_schema',
    sql: `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE IF NOT EXISTS key_versions (
  version TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  email TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  is_active INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  ip_address TEXT,
  user_agent TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL DEFAULT '["read"]',
  expires_at TEXT,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_user_id ON api_tokens(user_id);
CREATE TABLE IF NOT EXISTS proxies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  host TEXT,
  port INTEGER,
  username TEXT,
  password_enc TEXT,
  timeout_ms INTEGER NOT NULL DEFAULT 15000,
  status TEXT NOT NULL DEFAULT 'unknown',
  last_latency_ms INTEGER,
  last_checked_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT,
  token_enc TEXT NOT NULL,
  token_key_version TEXT NOT NULL DEFAULT 'v1',
  token_type TEXT NOT NULL DEFAULT 'unknown',
  token_scopes TEXT NOT NULL DEFAULT '[]',
  token_expires_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  tags TEXT NOT NULL DEFAULT '[]',
  group_name TEXT,
  notes TEXT,
  proxy_id TEXT REFERENCES proxies(id) ON DELETE SET NULL,
  sync_interval_sec INTEGER NOT NULL DEFAULT 300,
  billing_interval_sec INTEGER NOT NULL DEFAULT 3600,
  notify_policy TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  last_connected_at TEXT,
  last_synced_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_accounts_enabled ON accounts(enabled);
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  fly_org_slug TEXT NOT NULL UNIQUE,
  fly_org_id TEXT,
  name TEXT NOT NULL,
  org_type TEXT,
  billing_status TEXT,
  billed_by_parent INTEGER NOT NULL DEFAULT 0,
  plan_name TEXT,
  primary_account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE IF NOT EXISTS account_organizations (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  is_primary INTEGER NOT NULL DEFAULT 0,
  discovered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (account_id, organization_id)
);
CREATE TABLE IF NOT EXISTS apps_snapshot (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
  org_slug TEXT NOT NULL,
  app_name TEXT NOT NULL,
  fly_app_id TEXT,
  status TEXT NOT NULL DEFAULT 'unknown',
  hostname TEXT,
  machine_count INTEGER NOT NULL DEFAULT 0,
  running_machine_count INTEGER NOT NULL DEFAULT 0,
  current_image TEXT,
  current_digest TEXT,
  regions TEXT NOT NULL DEFAULT '[]',
  process_groups TEXT NOT NULL DEFAULT '[]',
  snapshot_hash TEXT,
  raw_meta TEXT NOT NULL DEFAULT '{}',
  sync_state TEXT NOT NULL DEFAULT 'synced',
  last_synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(org_slug, app_name)
);
CREATE INDEX IF NOT EXISTS idx_apps_account_id ON apps_snapshot(account_id);
CREATE INDEX IF NOT EXISTS idx_apps_org_slug ON apps_snapshot(org_slug);
CREATE TABLE IF NOT EXISTS machines_snapshot (
  id TEXT PRIMARY KEY,
  app_snapshot_id TEXT NOT NULL REFERENCES apps_snapshot(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  app_name TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  name TEXT,
  state TEXT NOT NULL DEFAULT 'unknown',
  region TEXT,
  instance_id TEXT,
  private_ip TEXT,
  image_ref TEXT,
  image_digest TEXT,
  cpus INTEGER,
  cpu_kind TEXT,
  memory_mb INTEGER,
  auto_stop TEXT,
  auto_start INTEGER,
  process_group TEXT,
  health_status TEXT DEFAULT 'unknown',
  config_json TEXT NOT NULL DEFAULT '{}',
  snapshot_hash TEXT,
  last_synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(app_name, machine_id)
);
CREATE INDEX IF NOT EXISTS idx_machines_app ON machines_snapshot(app_snapshot_id);
CREATE INDEX IF NOT EXISTS idx_machines_account ON machines_snapshot(account_id);
CREATE TABLE IF NOT EXISTS volumes_snapshot (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  app_name TEXT NOT NULL,
  volume_id TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT,
  size_gb INTEGER NOT NULL DEFAULT 0,
  region TEXT,
  zone TEXT,
  encrypted INTEGER NOT NULL DEFAULT 1,
  attached_machine_id TEXT,
  snapshot_retention INTEGER,
  last_synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(app_name, volume_id)
);
CREATE INDEX IF NOT EXISTS idx_volumes_account ON volumes_snapshot(account_id);
CREATE TABLE IF NOT EXISTS billing_snapshots (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  org_slug TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  plan_name TEXT,
  billing_status TEXT,
  billed_by_parent INTEGER NOT NULL DEFAULT 0,
  usage_cents INTEGER NOT NULL DEFAULT 0,
  credit_used_cents INTEGER NOT NULL DEFAULT 0,
  total_due_cents INTEGER NOT NULL DEFAULT 0,
  credit_balance_cents INTEGER NOT NULL DEFAULT 0,
  credits_json TEXT NOT NULL DEFAULT '[]',
  spend_alert_cents INTEGER,
  spend_alert_reached INTEGER NOT NULL DEFAULT 0,
  data_source TEXT NOT NULL DEFAULT 'unavailable',
  policy_version TEXT NOT NULL DEFAULT '2026-12',
  breakdown_json TEXT NOT NULL DEFAULT '{}',
  unavailable_fields TEXT NOT NULL DEFAULT '[]',
  synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(organization_id, period_start)
);
CREATE INDEX IF NOT EXISTS idx_billing_org ON billing_snapshots(organization_id);
CREATE TABLE IF NOT EXISTS billing_usage_entries (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  period_start TEXT NOT NULL,
  group_type TEXT NOT NULL,
  group_key TEXT NOT NULL,
  category TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 0,
  unit TEXT,
  amount_cents INTEGER NOT NULL DEFAULT 0,
  data_source TEXT NOT NULL DEFAULT 'official',
  synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_billing_usage_org_period ON billing_usage_entries(organization_id, period_start);
CREATE TABLE IF NOT EXISTS budgets (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  monthly_limit_cents INTEGER,
  monthly_traffic_gb REAL,
  alert_thresholds TEXT NOT NULL DEFAULT '[60,70,80,90]',
  triggered_thresholds TEXT NOT NULL DEFAULT '[]',
  current_period TEXT,
  protection_mode TEXT NOT NULL DEFAULT 'notify_only',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE IF NOT EXISTS metrics_aggregates (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  org_slug TEXT NOT NULL,
  app_name TEXT NOT NULL,
  machine_id TEXT,
  bucket_start TEXT NOT NULL,
  bucket_minutes INTEGER NOT NULL DEFAULT 15,
  cpu_avg_pct REAL,
  cpu_max_pct REAL,
  memory_avg_mb REAL,
  memory_max_mb REAL,
  disk_used_pct REAL,
  net_rx_bytes INTEGER NOT NULL DEFAULT 0,
  net_tx_bytes INTEGER NOT NULL DEFAULT 0,
  http_requests INTEGER NOT NULL DEFAULT 0,
  http_errors INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(app_name, machine_id, bucket_start, bucket_minutes)
);
CREATE INDEX IF NOT EXISTS idx_metrics_app_bucket ON metrics_aggregates(app_name, bucket_start);
CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  app_name TEXT NOT NULL,
  remote_deployment_id TEXT,
  deploy_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  source_ref TEXT,
  image_ref TEXT,
  image_digest TEXT,
  previous_image_ref TEXT,
  previous_image_digest TEXT,
  previous_config_json TEXT,
  diagnosis TEXT,
  error_message TEXT,
  triggered_by TEXT,
  idempotency_key TEXT UNIQUE,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  finished_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_deployments_app ON deployments(app_name, started_at);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  scope_key TEXT,
  idempotency_key TEXT UNIQUE,
  priority INTEGER NOT NULL DEFAULT 50,
  status TEXT NOT NULL DEFAULT 'pending',
  payload_json TEXT NOT NULL DEFAULT '{}',
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  lease_owner TEXT,
  lease_expires_at TEXT,
  run_after TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_jobs_status_priority ON jobs(status, priority, run_after);
CREATE INDEX IF NOT EXISTS idx_jobs_scope_key ON jobs(scope_key);
CREATE TABLE IF NOT EXISTS automation_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rule_type TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  scope_type TEXT NOT NULL DEFAULT 'app',
  scope_id TEXT,
  cron_expr TEXT,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  condition_json TEXT NOT NULL DEFAULT '{}',
  action_json TEXT NOT NULL DEFAULT '{}',
  priority INTEGER NOT NULL DEFAULT 50,
  timeout_sec INTEGER NOT NULL DEFAULT 60,
  retry_limit INTEGER NOT NULL DEFAULT 2,
  cooldown_sec INTEGER NOT NULL DEFAULT 300,
  dry_run INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  last_status TEXT,
  last_result TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE IF NOT EXISTS notification_channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  channel_type TEXT NOT NULL,
  config_enc TEXT NOT NULL,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  event_types TEXT NOT NULL DEFAULT '["*"]',
  cooldown_sec INTEGER NOT NULL DEFAULT 300,
  quiet_hours_json TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_sent_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE IF NOT EXISTS notification_logs (
  id TEXT PRIMARY KEY,
  channel_id TEXT REFERENCES notification_channels(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  dedup_key TEXT,
  severity TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sent',
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_notification_logs_dedup ON notification_logs(dedup_key, created_at);
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT,
  actor_username TEXT,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  account_id TEXT,
  status TEXT NOT NULL DEFAULT 'success',
  ip_address TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);
CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
`,
  },
  {
    version: '0002',
    name: 'metrics_org_created',
    sql: `CREATE INDEX IF NOT EXISTS idx_metrics_org_created ON metrics_aggregates(org_slug, created_at);`,
  },
  {
    version: '0003',
    name: 'system_logs',
    sql: `
CREATE TABLE IF NOT EXISTS system_logs (
  id TEXT PRIMARY KEY,
  level TEXT NOT NULL DEFAULT 'info',
  category TEXT NOT NULL DEFAULT 'system',
  message TEXT NOT NULL,
  account_id TEXT,
  org_slug TEXT,
  app_name TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_system_logs_created ON system_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_system_logs_level_created ON system_logs(level, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_system_logs_category_created ON system_logs(category, created_at DESC);
`,
  },
  {
    version: '0004',
    name: 'account_sync_progress',
    sql: `CREATE TABLE IF NOT EXISTS account_sync_progress (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  generation TEXT NOT NULL,
  org_slug TEXT,
  next_app_name TEXT,
  scan_error TEXT
);`,
  },
  {
    version: '0005',
    name: 'login_rate_limits',
    sql: `CREATE TABLE IF NOT EXISTS login_rate_limits (key TEXT PRIMARY KEY, minute INTEGER NOT NULL, hits INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_login_rate_limits_minute ON login_rate_limits(minute);`,
  },
  {
    version: '0006',
    name: 'backup_restore_parts',
    sql: `CREATE TABLE IF NOT EXISTS backup_restore_parts (
  owner_id TEXT NOT NULL,
  upload_id TEXT NOT NULL,
  part_index INTEGER NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (owner_id, upload_id, part_index)
);
CREATE INDEX IF NOT EXISTS idx_backup_restore_parts_created ON backup_restore_parts(created_at);`,
  },
  {
    version: '0007',
    name: 'cleanup_duplicate_jobs_and_orphans',
    sql: `DELETE FROM jobs
WHERE status IN ('pending', 'retry_scheduled')
  AND scope_key IS NOT NULL
  AND scope_key != ''
  AND id NOT IN (
    SELECT MIN(id)
    FROM jobs
    WHERE status IN ('pending', 'retry_scheduled')
      AND scope_key IS NOT NULL
      AND scope_key != ''
    GROUP BY job_type, scope_key
  );

DELETE FROM machines_snapshot
WHERE app_snapshot_id NOT IN (SELECT id FROM apps_snapshot);

DELETE FROM volumes_snapshot
WHERE app_name NOT IN (SELECT app_name FROM apps_snapshot);`,
  },
  {
    version: '0008',
    name: 'app_image_update_tag',
    sql: 'ALTER TABLE apps_snapshot ADD COLUMN image_update_tag TEXT;',
    singleStatement: true,
  },
  {
    version: '0009',
    name: 'hot_query_indexes',
    sql: `CREATE INDEX IF NOT EXISTS idx_apps_app_name ON apps_snapshot(app_name);
CREATE INDEX IF NOT EXISTS idx_billing_org_synced ON billing_snapshots(organization_id, synced_at DESC);
CREATE INDEX IF NOT EXISTS idx_notification_logs_cooldown ON notification_logs(channel_id, dedup_key, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_status_updated ON jobs(status, updated_at);`,
  },
  {
    version: '0010',
    name: 'query_indexes',
    sql: `CREATE INDEX IF NOT EXISTS idx_jobs_scope_status ON jobs(scope_key, status);
CREATE INDEX IF NOT EXISTS idx_deployments_account_app_status ON deployments(account_id, app_name, status);
CREATE INDEX IF NOT EXISTS idx_deployments_started_at ON deployments(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_deployments_status_updated ON deployments(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_system_logs_account_created ON system_logs(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_billing_usage_synced_at ON billing_usage_entries(synced_at);
CREATE INDEX IF NOT EXISTS idx_api_tokens_revoked_at ON api_tokens(revoked_at);`,
  },
];

export async function runMigrations(db: DatabaseProvider): Promise<{ applied: string[]; currentVersion: string }> {
  await db.execRaw(
    `CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));`,
  );

  const existing = await db.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version ASC');
  const appliedSet = new Set(existing.map((r) => r.version));
  const newlyApplied: string[] = [];

  for (const migration of MIGRATIONS) {
    if (appliedSet.has(migration.version)) continue;
    const record = {
      sql: 'INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)',
      params: [migration.version, migration.name],
    };
    if (migration.singleStatement) {
      await db.batch([{ sql: migration.sql }, record]);
    } else {
      await db.execRaw(migration.sql);
      await db.execute(record.sql, record.params);
    }
    newlyApplied.push(migration.version);
  }

  const latest = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? '0000';
  return { applied: newlyApplied, currentVersion: latest };
}

export async function getCurrentSchemaVersion(db: DatabaseProvider): Promise<string> {
  try {
    const row = await db.queryOne<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1');
    return row?.version ?? '0000';
  } catch {
    return '0000';
  }
}
