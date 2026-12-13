import { AppError, type DatabaseProvider } from '@fly-monitor/shared';
import { applyBackupRestore, prepareBackupRestore, type EncryptedBackupEnvelope } from '@fly-monitor/database';

export const BACKUP_PART_BYTES = 256 * 1024;
const MAX_PARTS = 32;
type Receipt = { sha256: string; bytes: number; tablesRestored: Record<string, number> };

function validateUploadId(id: string): void {
  if (!/^[a-zA-Z0-9_-]{16,80}$/.test(id)) throw new AppError('BAD_REQUEST', 'Invalid restore upload ID', 400);
}

export class BackupUpload {
  constructor(private readonly db: DatabaseProvider, private readonly masterKey: string) {}

  async put(owner: string, id: string, index: number, bytes: Uint8Array): Promise<void> {
    validateUploadId(id);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_PARTS || !bytes.length || bytes.length > BACKUP_PART_BYTES) {
      throw new AppError('BAD_REQUEST', 'Invalid restore part index or size', 400);
    }
    let data = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      data += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    const payload = btoa(data);
    await this.db.execute(
      `INSERT INTO backup_restore_parts (owner_id, upload_id, part_index, payload)
       SELECT ?, ?, ?, ? WHERE NOT EXISTS (
         SELECT 1 FROM backup_restore_parts WHERE owner_id = ? AND upload_id = ? AND part_index = -1
       ) ON CONFLICT(owner_id, upload_id, part_index) DO NOTHING`,
      [owner, id, index, payload, owner, id],
    );
    const saved = await this.db.queryOne<{ matches: number }>(
      'SELECT payload = ? AS matches FROM backup_restore_parts WHERE owner_id = ? AND upload_id = ? AND part_index = ?',
      [payload, owner, id, index],
    );
    if (!saved?.matches) throw new AppError('CONFLICT', 'Restore part differs or upload is already committed', 409);
  }

  async commit(owner: string, id: string, manifest: { bytes: number; sha256: string }) {
    validateUploadId(id);
    const { bytes, sha256 } = manifest ?? {};
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > BACKUP_PART_BYTES * MAX_PARTS ||
        typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new AppError('BAD_REQUEST', 'Invalid restore upload manifest', 400);
    }
    const readReceipt = async () => {
      const row = await this.db.queryOne<{ payload: string }>(
        'SELECT payload FROM backup_restore_parts WHERE owner_id = ? AND upload_id = ? AND part_index = -1',
        [owner, id],
      );
      if (!row) return null;
      const receipt = JSON.parse(row.payload) as Receipt;
      if (receipt.sha256 !== sha256 || receipt.bytes !== bytes) {
        throw new AppError('CONFLICT', 'Restore upload was committed with a different manifest', 409);
      }
      return { tablesRestored: receipt.tablesRestored };
    };
    const prior = await readReceipt();
    if (prior) return { ...prior, replayed: true };

    const parts = await this.db.query<{ part_index: number; payload: string }>(
      `SELECT part_index, payload FROM backup_restore_parts
       WHERE owner_id = ? AND upload_id = ? AND part_index >= 0 ORDER BY part_index`,
      [owner, id],
    );
    const buffer = new Uint8Array(bytes);
    const partCount = Math.ceil(bytes / BACKUP_PART_BYTES);
    const incomplete = () => new AppError('CONFLICT', 'Restore parts are missing or have incorrect sizes', 409);
    if (parts.length !== partCount) {
      const completed = await readReceipt();
      if (completed) return { ...completed, replayed: true };
      throw incomplete();
    }
    for (const [index, part] of parts.entries()) {
      const offset = index * BACKUP_PART_BYTES;
      const partData = atob(part.payload);
      if (part.part_index !== index || partData.length !== Math.min(BACKUP_PART_BYTES, bytes - offset)) throw incomplete();
      for (let i = 0; i < partData.length; i++) buffer[offset + i] = partData.charCodeAt(i);
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
    if (Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') !== sha256) {
      throw new AppError('BAD_REQUEST', 'Restore upload checksum does not match', 400);
    }

    let envelope: EncryptedBackupEnvelope;
    try {
      envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
    } catch {
      throw new AppError('BAD_REQUEST', 'Invalid backup envelope JSON', 400);
    }
    const { statements, tablesRestored } = await prepareBackupRestore(this.db, envelope, this.masterKey);
    try {
      await applyBackupRestore(this.db, [
        {
          sql: 'INSERT INTO backup_restore_parts (owner_id, upload_id, part_index, payload) VALUES (?, ?, -1, ?)',
          params: [owner, id, JSON.stringify({ bytes, sha256, tablesRestored })],
        },
        ...statements,
        {
          sql: 'DELETE FROM backup_restore_parts WHERE owner_id = ? AND upload_id = ? AND part_index >= 0',
          params: [owner, id],
        },
      ]);
    } catch (err) {
      const completed = await readReceipt();
      if (completed) return { ...completed, replayed: true };
      throw err;
    }
    return { tablesRestored, replayed: false };
  }
}
