import { useRef, useState } from 'react';
import { UploadCloud } from 'lucide-react';
import { clearApiCache, formatBytes } from '../../lib/api';
import {
  BACKUP_PART_BYTES,
  DEFAULT_DIRECT_BACKUP_BYTES,
  restoreBackupFile,
  type BackupRestoreProgress,
} from '../../lib/backup';
import { t, type Locale } from '../../lib/i18n';
import { AnimatedProgressBar, Modal, useToast } from '../ui';
import { MetricNumber } from '../ui/MetricNumber';

export function BackupRestoreModal({
  open,
  onClose,
  locale,
  onRestored,
}: {
  open: boolean;
  onClose: () => void;
  locale: Locale;
  onRestored: () => Promise<void>;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [ack, setAck] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [progress, setProgress] = useState<BackupRestoreProgress | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const toast = useToast();

  const resetAndClose = () => {
    if (restoring) return;
    setFile(null);
    setAck(false);
    setProgress(null);
    onClose();
  };

  const handleFilePick = (picked: File | null | undefined) => {
    if (!picked) return;
    setFile(picked);
  };

  const handleRestore = async () => {
    if (!file || !ack || restoring) return;
    setRestoring(true);
    setProgress({ stage: 'restoring', uploadedParts: 0, totalParts: 1 });
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const res = await restoreBackupFile(bytes, {
        maxDirectBytes: DEFAULT_DIRECT_BACKUP_BYTES,
        onProgress: setProgress,
      });
      const tableEntries = Object.entries(res.tablesRestored ?? {});
      const totalRows = tableEntries.reduce((sum, [, cnt]) => sum + Number(cnt || 0), 0);
      clearApiCache();
      toast.success(
        t(locale, 'diagRestoreSuccess', {
          tables: tableEntries.length,
          rows: totalRows,
        }),
      );
      setFile(null);
      setAck(false);
      setProgress(null);
      onClose();
      await onRestored();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoring(false);
    }
  };

  const totalParts = file ? Math.ceil(file.size / BACKUP_PART_BYTES) : 1;
  const isChunked = Boolean(file && file.size > DEFAULT_DIRECT_BACKUP_BYTES);
  const modeLabel = isChunked
    ? t(locale, 'diagRestoreModeChunked', { parts: totalParts })
    : t(locale, 'diagRestoreModeDirect');

  const stageLabel =
    progress?.stage === 'hashing'
      ? t(locale, 'diagRestoreStageHashing')
      : progress?.stage === 'uploading'
        ? t(locale, 'diagRestoreStageUploading', {
            done: progress.uploadedParts,
            total: progress.totalParts,
          })
        : progress?.stage === 'committing'
          ? t(locale, 'diagRestoreStageCommitting')
          : t(locale, 'diagRestoreStageRestoring');

  const progressPct =
    progress && progress.totalParts > 0
      ? progress.stage === 'committing'
        ? 95
        : Math.max(8, Math.round((progress.uploadedParts / progress.totalParts) * 90))
      : 0;

  return (
    <Modal
      open={open}
      onClose={resetAndClose}
      title={t(locale, 'diagRestoreTitle')}
      description={t(locale, 'diagRestoreDesc')}
      size="md"
      busy={restoring}
      closeLabel={t(locale, 'close')}
      footer={
        <>
          <button type="button" className="btn" onClick={resetAndClose} disabled={restoring}>
            {t(locale, 'cancel')}
          </button>
          <button
            type="button"
            className="btn btn-danger-solid"
            onClick={() => void handleRestore()}
            disabled={!file || !ack || restoring}
          >
            {restoring ? t(locale, 'submitting') : t(locale, 'diagRestoreSubmitBtn')}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={(e) => handleFilePick(e.target.files?.[0])}
        />

        <div
          role="button"
          tabIndex={0}
          className={`dropzone ${dragging ? 'dragging' : ''}`}
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            handleFilePick(e.dataTransfer.files?.[0]);
          }}
        >
          <UploadCloud size={22} color="var(--accent)" style={{ marginBottom: 6 }} />
          <div style={{ fontSize: 13, fontWeight: 500 }}>
            {file
              ? t(locale, 'diagRestoreFileSelected', {
                  name: file.name,
                  size: formatBytes(file.size, locale),
                  mode: modeLabel,
                })
              : t(locale, 'diagRestoreDropHint')}
          </div>
        </div>

        {restoring && progress && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12, color: 'var(--text-secondary)' }}>
              <span>{stageLabel}</span>
              <span className="mono" style={{ fontWeight: 600 }}>
                <MetricNumber value={progressPct} suffix="%" />
              </span>
            </div>
            <AnimatedProgressBar value={progressPct} active ariaLabel={stageLabel} />
          </div>
        )}

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
            disabled={restoring}
          />
          <span>{t(locale, 'diagRestoreAckLabel')}</span>
        </label>
      </div>
    </Modal>
  );
}
