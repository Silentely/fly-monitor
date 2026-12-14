import { useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { t, type Locale } from '../../lib/i18n';
import { CopyButton } from '../ui';
import type { LogEntry } from './types';

export function AppLogsTab({
  locale,
  logs,
  logsNextToken,
  busy,
  onLoadLogs,
}: {
  locale: Locale;
  logs: LogEntry[];
  logsNextToken: string | null;
  busy: boolean;
  onLoadLogs: (append: boolean) => void;
}) {
  const [filterText, setFilterText] = useState('');
  const [levelFilter, setLevelFilter] = useState('all');
  const [autoPoll, setAutoPoll] = useState(false);

  useEffect(() => {
    if (!autoPoll) return;
    const timer = window.setInterval(() => {
      onLoadLogs(false);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoPoll, onLoadLogs]);

  const filteredLogs = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return logs.filter((l) => {
      if (levelFilter !== 'all' && l.level.toLowerCase() !== levelFilter) return false;
      if (!q) return true;
      return (
        l.message.toLowerCase().includes(q) ||
        l.region.toLowerCase().includes(q) ||
        l.level.toLowerCase().includes(q)
      );
    });
  }, [logs, filterText, levelFilter]);

  const rawText = useMemo(
    () =>
      filteredLogs
        .map((l) => `${l.timestamp} [${l.region}] [${l.level}] ${l.message}`)
        .join('\n'),
    [filteredLogs],
  );

  return (
    <div>
      <div
        style={{
          marginBottom: 10,
          display: 'flex',
          gap: 8,
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="button" className="btn btn-sm" onClick={() => onLoadLogs(false)} disabled={busy}>
            <RefreshCw size={12} className={busy ? 'icon-spin' : ''} /> {t(locale, 'appsPollLogsBtn')}
          </button>
          {logsNextToken && (
            <button type="button" className="btn btn-sm" onClick={() => onLoadLogs(true)} disabled={busy}>
              {t(locale, 'appsLogsLoadMoreBtn')}
            </button>
          )}
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
            <input type="checkbox" checked={autoPoll} onChange={(e) => setAutoPoll(e.target.checked)} />
            <span>{t(locale, 'appsLogsAutoPoll')}</span>
          </label>
        </div>

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <select
            className="select"
            style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value)}
          >
            <option value="all">{t(locale, 'appsLogsLevelAll')}</option>
            <option value="error">ERROR</option>
            <option value="warn">WARN</option>
            <option value="info">INFO</option>
          </select>
          <div style={{ position: 'relative', width: 190 }}>
            <Search size={12} style={{ position: 'absolute', left: 8, top: 8, color: 'var(--text-muted)' }} />
            <input
              className="input"
              style={{ padding: '4px 8px 4px 26px', fontSize: 12 }}
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder={t(locale, 'appsLogsSearchPlaceholder')}
            />
          </div>
          {filteredLogs.length > 0 && (
            <CopyButton
              value={rawText}
              label={t(locale, 'copy')}
              copiedLabel={t(locale, 'copied')}
              toastMessage={t(locale, 'copyDone')}
            />
          )}
        </div>
      </div>

      <pre className="code-block mono" style={{ maxHeight: 420 }}>
        {filteredLogs.length === 0 ? (
          t(locale, 'appsLogsEmpty')
        ) : (
          filteredLogs.map((l, idx) => {
            const lvl = l.level.toLowerCase();
            const color =
              lvl === 'error'
                ? 'var(--status-err)'
                : lvl === 'warn'
                  ? 'var(--status-warn)'
                  : undefined;
            return (
              <div key={l.id || idx} style={{ color }}>
                {`${l.timestamp} [${l.region}] [${l.level}] ${l.message}`}
              </div>
            );
          })
        )}
      </pre>
    </div>
  );
}
