import { AppError, type BatchStatement, type DatabaseProvider } from '@fly-monitor/shared';
import { encryptSecret, decryptSecret } from '@fly-monitor/security';
import { LATEST_SCHEMA_VERSION } from './migrations.js';

export interface RetentionPolicy {
  metricsDays: number;
  jobsDays: number;
  auditDays: number;
  notificationLogsDays: number;
  systemLogsDays?: number;
  deploymentsDays?: number;
  revokedTokensDays?: number;
  billingUsageDays?: number;
}

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  metricsDays: 30,
  jobsDays: 90,
  auditDays: 180,
  notificationLogsDays: 60,
  systemLogsDays: 14,
  deploymentsDays: 90,
  revokedTokensDays: 90,
  billingUsageDays: 180,
};

export async function runRetentionCleanup(
  db: DatabaseProvider,
  policy: RetentionPolicy = DEFAULT_RETENTION_POLICY,
): Promise<Record<string, number>> {
  const cutoff = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const now = new Date().toISOString();

  const expiredSessions = await db.execute('DELETE FROM sessions WHERE expires_at < ?', [now]);
  await db.execute('DELETE FROM login_rate_limits WHERE minute < ?', [Math.floor(Date.now() / 60_000) - 1]);
  await db.execute('DELETE FROM backup_restore_parts WHERE created_at < ?', [cutoff(1)]);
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
  const oldDeployments = await db
    .execute(
      `DELETE FROM deployments
       WHERE id IN (
         SELECT id FROM deployments
         WHERE status IN ('succeeded', 'failed', 'cancelled') AND updated_at < ?
         LIMIT 1000
       )`,
      [cutoff(policy.deploymentsDays ?? 90)],
    )
    .catch(() => ({ changes: 0 }));
  const oldRevokedTokens = await db
    .execute(
      `DELETE FROM api_tokens
       WHERE id IN (
         SELECT id FROM api_tokens
         WHERE revoked_at IS NOT NULL AND revoked_at < ?
         LIMIT 1000
       )`,
      [cutoff(policy.revokedTokensDays ?? 90)],
    )
    .catch(() => ({ changes: 0 }));
  const oldBillingUsage = await db
    .execute(
      `DELETE FROM billing_usage_entries
       WHERE id IN (
         SELECT id FROM billing_usage_entries
         WHERE synced_at < ?
         LIMIT 1000
       )`,
      [cutoff(policy.billingUsageDays ?? 180)],
    )
    .catch(() => ({ changes: 0 }));
  await db.maintenance?.().catch(() => {});

  return {
    sessionsDeleted: expiredSessions.changes,
    metricsDeleted: oldMetrics.changes,
    jobsDeleted: oldJobs.changes,
    auditLogsDeleted: oldAudits.changes,
    notificationLogsDeleted: oldNotifs.changes,
    systemLogsDeleted: oldSystemLogs.changes,
    deploymentsDeleted: oldDeployments.changes,
    revokedTokensDeleted: oldRevokedTokens.changes,
    billingUsageDeleted: oldBillingUsage.changes,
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
  const { statements, tablesRestored } = await prepareBackupRestore(db, envelope, masterKey);
  await applyBackupRestore(db, statements);
  return { tablesRestored };
}

export async function prepareBackupRestore(
  db: DatabaseProvider,
  envelope: EncryptedBackupEnvelope,
  masterKey: string,
): Promise<{ statements: BatchStatement[]; tablesRestored: Record<string, number> }> {
  if (envelope?.format !== 'fly-monitor-backup-v1') {
    throw new AppError('BAD_REQUEST', 'Unsupported backup format', 400);
  }
  if (!/^\d{4}$/.test(envelope.schemaVersion) || envelope.schemaVersion > LATEST_SCHEMA_VERSION) {
    throw new AppError('BAD_REQUEST', 'Unsupported backup schema version', 400);
  }
  const plaintext = await decryptSecret(envelope.encryptedPayload, masterKey);
  let tables: unknown;
  try {
    tables = JSON.parse(plaintext);
  } catch {
    throw new AppError('BAD_REQUEST', 'Invalid backup payload', 400);
  }
  if (!isRecord(tables)) {
    throw new AppError('BAD_REQUEST', 'Invalid backup payload', 400);
  }
  const counts: Record<string, number> = {};
  const statements: BatchStatement[] = [];

  for (const table of EXPORT_TABLES) {
    const rows = tables[table];
    if (rows === undefined || (Array.isArray(rows) && rows.length === 0)) {
      counts[table] = 0;
      continue;
    }
    if (!Array.isArray(rows)) {
      throw new AppError('BAD_REQUEST', `Invalid backup rows for ${table}`, 400);
    }
    const schema = await db.query<{ name: string; pk: number }>(`PRAGMA table_info("${table}")`);
    const primaryKey = schema.filter((col) => col.pk > 0).sort((a, b) => a.pk - b.pk).map((col) => col.name);
    const knownColumns = new Set(schema.map((col) => col.name));
    if (primaryKey.length === 0) {
      throw new AppError('INTERNAL_ERROR', `Cannot restore without a primary key for ${table}`, 500);
    }
    for (const row of rows) {
      if (!isRecord(row) || primaryKey.some((key) => typeof row[key] !== 'string' || row[key] === '')) {
        throw new AppError('BAD_REQUEST', `Invalid backup primary key for ${table}`, 400);
      }
      const columns = Object.keys(row);
      const values = Object.values(row);
      if (columns.some((col) => !knownColumns.has(col)) || values.some((value) =>
        value !== null && typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value)),
      )) {
        throw new AppError('BAD_REQUEST', `Invalid backup columns or values for ${table}`, 400);
      }
      const updates = columns.filter((col) => !primaryKey.includes(col)).map((col) => `"${col}" = excluded."${col}"`);
      const conflictAction = updates.length ? `DO UPDATE SET ${updates.join(', ')}` : 'DO NOTHING';
      statements.push({
        sql: `INSERT INTO "${table}" (${columns.map((col) => `"${col}"`).join(', ')})
              VALUES (${columns.map(() => '?').join(', ')})
              ON CONFLICT (${primaryKey.map((col) => `"${col}"`).join(', ')}) ${conflictAction}`,
        params: values,
      });
    }
    counts[table] = rows.length;
  }

  return { statements, tablesRestored: counts };
}

export async function applyBackupRestore(db: DatabaseProvider, statements: BatchStatement[]): Promise<void> {
  try {
    await db.batch(statements);
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
      throw new AppError('CONFLICT', 'A unique backup value already belongs to a different record', 409);
    }
    throw err;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
