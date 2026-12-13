import { describe, expect, it } from 'vitest';
import { exportEncryptedBackup, restoreEncryptedBackup, runMigrations } from '../packages/database/src/index.js';
import { NodeSqliteProvider } from '../packages/runtime/node/src/index.js';

const key = 'backup-restore-regression-test-key';

describe('encrypted backup restore', () => {
  it('updates existing parents and preserves data that the backup does not include', async () => {
    const db = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(db);
      await db.execute("INSERT INTO users (id, username, password_hash) VALUES ('usr', 'admin', 'hash')");
      await db.execute("INSERT INTO accounts (id, name, token_enc) VALUES ('acc', 'Original', 'encrypted')");
      await db.execute("INSERT INTO organizations (id, fly_org_slug, name) VALUES ('org', 'org', 'Organization')");
      await db.execute("INSERT INTO account_organizations (account_id, organization_id) VALUES ('acc', 'org')");
      const backup = await exportEncryptedBackup(db, key);

      await db.execute("UPDATE accounts SET name = 'Changed' WHERE id = 'acc'");
      await db.execute("INSERT INTO apps_snapshot (id, account_id, app_name, organization_id, org_slug) VALUES ('app', 'acc', 'app', 'org', 'org')");
      await db.execute("INSERT INTO api_tokens (id, user_id, name, token_prefix, token_hash) VALUES ('tok', 'usr', 'token', 'prefix', 'hash')");

      await expect(restoreEncryptedBackup(db, backup, key)).resolves.toMatchObject({
        tablesRestored: { accounts: 1, account_organizations: 1 },
      });
      expect(await db.query('SELECT name FROM accounts')).toEqual([{ name: 'Original' }]);
      expect(await db.query('SELECT organization_id FROM apps_snapshot')).toEqual([{ organization_id: 'org' }]);
      expect(await db.query('SELECT id FROM api_tokens')).toEqual([{ id: 'tok' }]);
    } finally {
      await db.close();
    }
  });

  it('rolls back earlier changes if a unique name belongs to another record', async () => {
    const source = new NodeSqliteProvider(':memory:');
    const target = new NodeSqliteProvider(':memory:');
    try {
      await runMigrations(source);
      await runMigrations(target);
      await source.execute("INSERT INTO accounts (id, name, token_enc) VALUES ('acc', 'From backup', 'encrypted')");
      await source.execute("INSERT INTO organizations (id, fly_org_slug, name) VALUES ('source-org', 'shared', 'Source')");
      await target.execute("INSERT INTO accounts (id, name, token_enc) VALUES ('acc', 'Before restore', 'encrypted')");
      await target.execute("INSERT INTO organizations (id, fly_org_slug, name) VALUES ('target-org', 'shared', 'Target')");

      const backup = await exportEncryptedBackup(source, key);
      await expect(restoreEncryptedBackup(target, backup, key)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await target.query('SELECT name FROM accounts')).toEqual([{ name: 'Before restore' }]);
      expect(await target.query('SELECT id FROM organizations')).toEqual([{ id: 'target-org' }]);
    } finally {
      await source.close();
      await target.close();
    }
  });
});
