import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { requireRuntimeSecret } from '@fly-monitor/core';
import { rotateStandaloneMasterKey } from '@fly-monitor/database';
import { NodeSqliteProvider } from '@fly-monitor/runtime-node';

async function rotate() {
  const previousKey = process.env.PREVIOUS_MASTER_ENCRYPTION_KEY;
  if (!previousKey) throw new Error('PREVIOUS_MASTER_ENCRYPTION_KEY is required');
  const nextKey = requireRuntimeSecret('MASTER_ENCRYPTION_KEY', process.env.MASTER_ENCRYPTION_KEY);
  const dataDir = process.env.DATA_DIR ?? resolve(process.cwd(), 'data');
  const dbPath = process.env.SQLITE_PATH ?? join(dataDir, 'fly-monitor.sqlite');
  if (!existsSync(dbPath)) throw new Error('The existing SQLite database was not found');
  const db = new NodeSqliteProvider(dbPath);
  try {
    const count = await rotateStandaloneMasterKey(db, previousKey, nextKey);
    console.log(`Re-encrypted ${count} stored credentials`);
  } finally {
    await db.close();
  }
}

rotate().catch((err: unknown) => {
  console.error('[fly-monitor] Master key rotation failed:', err instanceof Error ? err.message : 'Unknown error');
  process.exitCode = 1;
});
