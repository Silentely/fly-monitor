import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { getCurrentSchemaVersion, LATEST_SCHEMA_VERSION, MIGRATIONS, runMigrations } from '../packages/database/src/index.js';
import { NodeSqliteProvider } from '../packages/runtime/node/src/index.js';

function normalizeSql(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*;\s*/g, '; ')
    .replace(/;\s*$/, '')
    .trim();
}

describe('Metrics scheduling index migration', () => {
  it('keeps migrations/ SQL files in exact parity with embedded MIGRATIONS', async () => {
    const migrationsDir = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrationsDir))
      .filter((name) => name.endsWith('.sql'))
      .sort();
    expect(files.map((name) => name.slice(0, 4))).toEqual(MIGRATIONS.map((m) => m.version));
    for (let i = 0; i < MIGRATIONS.length; i++) {
      if (i > 0) {
        expect(files[i]).toBe(`${MIGRATIONS[i]!.version}_${MIGRATIONS[i]!.name}.sql`);
      }
      const fileSql = await readFile(new URL(files[i]!, migrationsDir), 'utf8');
      expect(normalizeSql(fileSql), `SQL parity mismatch for ${files[i]}`).toBe(normalizeSql(MIGRATIONS[i]!.sql));
    }
    expect(LATEST_SCHEMA_VERSION).toBe(MIGRATIONS[MIGRATIONS.length - 1]!.version);
  });

  it('upgrades an existing standalone database without losing metric rows', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await db.execRaw(MIGRATIONS[0]!.sql);
      await db.execute("INSERT INTO schema_migrations (version, name) VALUES ('0001', 'initial_schema')");
      await db.execute("INSERT INTO accounts (id, name, token_enc) VALUES ('acc', 'Account', 'token')");
      await db.execute(
        "INSERT INTO metrics_aggregates (id, account_id, org_slug, app_name, bucket_start) VALUES ('metric', 'acc', 'org', 'app', '2026-11-01')",
      );

      expect(await runMigrations(db)).toEqual({
        applied: ['0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
        currentVersion: '0010',
      });
      expect(LATEST_SCHEMA_VERSION).toBe('0010');
      expect(await getCurrentSchemaVersion(db)).toBe('0010');
      expect(await db.query('SELECT id FROM metrics_aggregates')).toEqual([{ id: 'metric' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_metrics_org_created)'))
        .toMatchObject([{ name: 'org_slug' }, { name: 'created_at' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_apps_app_name)'))
        .toMatchObject([{ name: 'app_name' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_billing_org_synced)'))
        .toMatchObject([{ name: 'organization_id' }, { name: 'synced_at' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_notification_logs_cooldown)'))
        .toMatchObject([{ name: 'channel_id' }, { name: 'dedup_key' }, { name: 'status' }, { name: 'created_at' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_jobs_status_updated)'))
        .toMatchObject([{ name: 'status' }, { name: 'updated_at' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_jobs_scope_status)'))
        .toMatchObject([{ name: 'scope_key' }, { name: 'status' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_deployments_account_app_status)'))
        .toMatchObject([{ name: 'account_id' }, { name: 'app_name' }, { name: 'status' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_deployments_started_at)'))
        .toMatchObject([{ name: 'started_at' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_deployments_status_updated)'))
        .toMatchObject([{ name: 'status' }, { name: 'updated_at' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_system_logs_account_created)'))
        .toMatchObject([{ name: 'account_id' }, { name: 'created_at' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_billing_usage_synced_at)'))
        .toMatchObject([{ name: 'synced_at' }]);
      expect(await db.query<{ name: string }>('PRAGMA index_info(idx_api_tokens_revoked_at)'))
        .toMatchObject([{ name: 'revoked_at' }]);
      expect(await runMigrations(db)).toEqual({ applied: [], currentVersion: '0010' });
    } finally {
      await db.close();
    }
  });

  it('adds the same index through the versioned Cloudflare migration', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await db.execRaw(await readFile(new URL('../migrations/0001_initial.sql', import.meta.url), 'utf8'));
      await db.execRaw(await readFile(new URL('../migrations/0002_metrics_org_created.sql', import.meta.url), 'utf8'));
      await db.execRaw(await readFile(new URL('../migrations/0003_system_logs.sql', import.meta.url), 'utf8'));
      await db.execRaw(await readFile(new URL('../migrations/0009_hot_query_indexes.sql', import.meta.url), 'utf8'));
      await db.execRaw(await readFile(new URL('../migrations/0010_query_indexes.sql', import.meta.url), 'utf8'));

      expect(await db.query('PRAGMA index_info(idx_metrics_org_created)'))
        .toMatchObject([{ name: 'org_slug' }, { name: 'created_at' }]);
      expect(await db.query('PRAGMA index_info(idx_apps_app_name)'))
        .toMatchObject([{ name: 'app_name' }]);
      expect(await db.query('PRAGMA index_info(idx_billing_org_synced)'))
        .toMatchObject([{ name: 'organization_id' }, { name: 'synced_at' }]);
      expect(await db.query('PRAGMA index_info(idx_notification_logs_cooldown)'))
        .toMatchObject([{ name: 'channel_id' }, { name: 'dedup_key' }, { name: 'status' }, { name: 'created_at' }]);
      expect(await db.query('PRAGMA index_info(idx_jobs_status_updated)'))
        .toMatchObject([{ name: 'status' }, { name: 'updated_at' }]);
      expect(await db.query('PRAGMA index_info(idx_jobs_scope_status)'))
        .toMatchObject([{ name: 'scope_key' }, { name: 'status' }]);
      expect(await db.query('PRAGMA index_info(idx_deployments_account_app_status)'))
        .toMatchObject([{ name: 'account_id' }, { name: 'app_name' }, { name: 'status' }]);
      expect(await db.query('PRAGMA index_info(idx_deployments_started_at)'))
        .toMatchObject([{ name: 'started_at' }]);
      expect(await db.query('PRAGMA index_info(idx_deployments_status_updated)'))
        .toMatchObject([{ name: 'status' }, { name: 'updated_at' }]);
      expect(await db.query('PRAGMA index_info(idx_system_logs_account_created)'))
        .toMatchObject([{ name: 'account_id' }, { name: 'created_at' }]);
      expect(await db.query('PRAGMA index_info(idx_billing_usage_synced_at)'))
        .toMatchObject([{ name: 'synced_at' }]);
      expect(await db.query('PRAGMA index_info(idx_api_tokens_revoked_at)'))
        .toMatchObject([{ name: 'revoked_at' }]);
      expect(await db.query(
        'EXPLAIN QUERY PLAN SELECT MAX(created_at) FROM metrics_aggregates WHERE org_slug = ?',
        ['org'],
      )).toMatchObject([{ detail: expect.stringContaining('COVERING INDEX idx_metrics_org_created') }]);
    } finally {
      await db.close();
    }
  });
});
