import { apiRequest, apiUploadPart } from './api';

export const BACKUP_PART_BYTES = 256 * 1024;
export const MAX_BACKUP_PARTS = 32;
export const MAX_BACKUP_BYTES = BACKUP_PART_BYTES * MAX_BACKUP_PARTS;
export const DEFAULT_DIRECT_BACKUP_BYTES = 200 * 1024;

export interface BackupRestoreProgress {
  stage: 'hashing' | 'uploading' | 'committing' | 'restoring';
  uploadedParts: number;
  totalParts: number;
}

export function generateRestoreUploadId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `res_${hex}`;
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function restoreBackupFile(
  bytes: Uint8Array,
  opts?: {
    maxDirectBytes?: number;
    onProgress?: (p: BackupRestoreProgress) => void;
    signal?: AbortSignal;
  },
): Promise<{ tablesRestored: Record<string, number> }> {
  if (bytes.byteLength < 1) {
    throw new Error('Backup file is empty');
  }
  if (bytes.byteLength > MAX_BACKUP_BYTES) {
    throw new Error(`Backup file exceeds maximum supported size (${MAX_BACKUP_BYTES} bytes)`);
  }

  const maxDirect = opts?.maxDirectBytes ?? DEFAULT_DIRECT_BACKUP_BYTES;
  if (bytes.byteLength <= maxDirect) {
    opts?.onProgress?.({ stage: 'restoring', uploadedParts: 0, totalParts: 1 });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const envelope = JSON.parse(text) as Record<string, unknown>;
    return apiRequest<{ tablesRestored: Record<string, number> }>('/api/v1/system/backup/restore', {
      method: 'POST',
      body: envelope,
      signal: opts?.signal,
    });
  }

  const totalParts = Math.ceil(bytes.byteLength / BACKUP_PART_BYTES);
  opts?.onProgress?.({ stage: 'hashing', uploadedParts: 0, totalParts });
  const sha256 = await sha256HexBytes(bytes);
  const uploadId = generateRestoreUploadId();

  for (let idx = 0; idx < totalParts; idx++) {
    const start = idx * BACKUP_PART_BYTES;
    const end = Math.min(bytes.byteLength, start + BACKUP_PART_BYTES);
    const chunk = bytes.subarray(start, end);
    opts?.onProgress?.({ stage: 'uploading', uploadedParts: idx, totalParts });
    await apiUploadPart(
      `/api/v1/system/backup/restore/uploads/${encodeURIComponent(uploadId)}/parts/${idx}`,
      chunk,
      opts?.signal,
    );
    opts?.onProgress?.({ stage: 'uploading', uploadedParts: idx + 1, totalParts });
  }

  opts?.onProgress?.({ stage: 'committing', uploadedParts: totalParts, totalParts });
  return apiRequest<{ tablesRestored: Record<string, number> }>(
    `/api/v1/system/backup/restore/uploads/${encodeURIComponent(uploadId)}/commit`,
    {
      method: 'POST',
      body: { bytes: bytes.byteLength, sha256 },
      signal: opts?.signal,
    },
  );
}
