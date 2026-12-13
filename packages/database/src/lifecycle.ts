import type { DatabaseProvider } from '@fly-monitor/shared';
import { encryptSecret, decryptSecret } from '@fly-monitor/security';
import { LATEST_SCHEMA_VERSION } from './migrations.js';

export interface RetentionPolicy {
  metricsDays: number;
  jobsDays: number;
  auditDays: number;
  notificationLogsDays: number;
  systemLogsDays?: number;
}

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  metricsDays: 30,
  jobsDays: 90,
  auditDays: 180,
  notificationLogsDays: 60,
  systemLogsDays: 14,
};

export async function runRetentionCleanup(
  db: DatabaseProvider,
  policy: RetentionPolicy = DEFAULT_RETENTION_POLICY,
): Promise<Record<string, number>> {
  const cutoff = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const now = new Date().toISOString();

  const expiredSessions = await db.execute('DELETE FROM sessions WHERE expires_at < ?', [now]);
  const oldMetrics = await db.execute('DELETE FROM metrics_aggregates WHERE bucket_start < ?', [cutoff(policy.metricsDays)]);
  const oldJobs = await db.execute(
    "DELETE FROM jobs WHERE status IN ('succeeded', 'failed', 'cancelled', 'expired') AND updated_at < ?",
    [cutoff(policy.jobsDays)],
  );
  const oldAudits = await db.execute('DELETE FROM audit_logs WHERE created_at < ?', [cutoff(policy.auditDays)]);
  const oldNotifs = await db.execute('DELETE FROM notification_logs WHERE created_at < ?', [cutoff(policy.notificationLogsDays)]);
  const oldSystemLogs = await db
    .execute('DELETE FROM system_logs WHERE created_at < ?', [cutoff(policy.systemLogsDays ?? 14)])
    .catch(() => ({ changes: 0 }));

  return {
    sessionsDeleted: expiredSessions.changes,
    metricsDeleted: oldMetrics.changes,
    jobsDeleted: oldJobs.changes,
    auditLogsDeleted: oldAudits.changes,
    notificationLogsDeleted: oldNotifs.changes,
    systemLogsDeleted: oldSystemLogs.changes,
  };
}

const EXPORT_TABLES = [
  'users',
  'proxies',
  'accounts',
  'organizations',
  'account_organizations',
  'budgets',
  'automation_rules',
  'notification_channels',
  'billing_snapshots',
  'system_settings',
] as const;

export interface EncryptedBackupEnvelope {
  format: 'fly-monitor-backup-v1';
  schemaVersion: string;
  exportedAt: string;
  encryptedPayload: string;
}

export async function exportEncryptedBackup(
  db: DatabaseProvider,
  masterKey: string,
): Promise<EncryptedBackupEnvelope> {
  const tables: Record<string, unknown[]> = {};
  for (const table of EXPORT_TABLES) {
    tables[table] = await db.query(`SELECT * FROM ${table}`);
  }
  const encryptedPayload = await encryptSecret(JSON.stringify(tables), masterKey, 'backup-v1');
  return {
    format: 'fly-monitor-backup-v1',
    schemaVersion: LATEST_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    encryptedPayload,
  };
}

export async function restoreEncryptedBackup(
  db: DatabaseProvider,
  envelope: EncryptedBackupEnvelope,
  masterKey: string,
): Promise<{ tablesRestored: Record<string, number> }> {
  if (envelope.format !== 'fly-monitor-backup-v1') {
    throw new Error('Unsupported backup format');
  }
  const plaintext = await decryptSecret(envelope.encryptedPayload, masterKey);
  const tables = JSON.parse(plaintext) as Record<string, Array<Record<string, unknown>>>;
  const counts: Record<string, number> = {};

  for (const table of EXPORT_TABLES) {
    const rows = tables[table];
    if (!Array.isArray(rows) || rows.length === 0) {
      counts[table] = 0;
      continue;
    }
    let inserted = 0;
    for (const row of rows) {
      const cols = Object.keys(row);
      if (cols.length === 0) continue;
      const placeholders = cols.map(() => '?').join(', ');
      const values = cols.map((c) => row[c]);
      await db.execute(
        `INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`,
        values,
      );
      inserted++;
    }
    counts[table] = inserted;
  }

  return { tablesRestored: counts };
}
