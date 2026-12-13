import { decryptSecret, encryptSecret } from '@fly-monitor/security';
import type { BatchStatement, DatabaseProvider } from '@fly-monitor/shared';

const CREDENTIAL_COLUMNS = [
  ['accounts', 'token_enc'],
  ['proxies', 'password_enc'],
  ['notification_channels', 'config_enc'],
] as const;

// Run offline with the standalone server stopped. Prepare all ciphertext before changing any rows.
export async function rotateStandaloneMasterKey(db: DatabaseProvider, previousKey: string, nextKey: string): Promise<number> {
  if (db.dialect !== 'sqlite') throw new Error('Offline master key rotation requires Standalone SQLite');
  if (previousKey === nextKey) throw new Error('The new master key must differ from the previous key');
  const statements: BatchStatement[] = [];
  for (const [table, column] of CREDENTIAL_COLUMNS) {
    const rows = await db.query<{ id: string; ciphertext: string }>(
      `SELECT id, ${column} AS ciphertext FROM ${table} WHERE ${column} IS NOT NULL`,
    );
    for (const row of rows) {
      const plaintext = await decryptSecret(row.ciphertext, previousKey);
      const version = row.ciphertext.slice(0, row.ciphertext.indexOf(':'));
      statements.push({
        sql: `UPDATE ${table} SET ${column} = ? WHERE id = ?`,
        params: [await encryptSecret(plaintext, nextKey, version), row.id],
      });
    }
  }
  await db.batch(statements);
  return statements.length;
}
