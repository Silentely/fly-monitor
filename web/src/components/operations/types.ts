import type { Locale } from '../../lib/i18n';

export interface ImageCheckItemSummary {
  appName: string;
  accountId: string;
  image: string | null;
  currentDigest: string | null;
  latestDigest: string | null;
  updateAvailable: boolean;
  status: string;
  message?: string;
}

export interface ImageCheckLastSummary {
  ruleId?: string;
  ruleName?: string;
  checkedAt?: string;
  checkedCount?: number;
  updatesFound?: number;
  updatedCount?: number;
  notifiedCount?: number;
  suppressedCount?: number;
  unsupportedCount?: number;
  failedCount?: number;
  notificationFailedCount?: number;
  status?: string;
  items?: ImageCheckItemSummary[];
}

export interface ImageCheckConfigView {
  scopeType: 'all' | 'app';
  appNames: string[];
  intervalSec: number;
  mode: 'notify_only' | 'auto_update';
  channelIds: string[];
  cooldownSec: number;
}

export interface NotificationLogItem {
  id: string;
  channel_id: string | null;
  event_type: string;
  severity: string;
  title: string;
  body: string;
  status: string;
  error_message: string | null;
  created_at: string;
}

export function shortDigest(d: string | null | undefined): string {
  if (!d) return '—';
  if (d.startsWith('sha256:') && d.length > 19) return `${d.slice(0, 19)}…`;
  return d;
}

export function outcomeTone(
  locale: Locale,
  status: string,
  translate: (l: Locale, k: string) => string,
): { text: string; tone: 'ok' | 'info' | 'warn' | 'err' | 'neutral' } {
  switch (status) {
    case 'up_to_date':
      return { text: translate(locale, 'opsImgOutcomeUpToDate'), tone: 'ok' };
    case 'notified':
      return { text: translate(locale, 'opsImgOutcomeNotified'), tone: 'info' };
    case 'notified_suppressed':
      return { text: translate(locale, 'opsImgOutcomeSuppressed'), tone: 'neutral' };
    case 'notification_failed':
      return { text: translate(locale, 'opsImgOutcomeNotifyFailed'), tone: 'err' };
    case 'updated':
      return { text: translate(locale, 'opsImgOutcomeUpdated'), tone: 'ok' };
    case 'skipped_stopped':
      return { text: translate(locale, 'opsImgOutcomeSkippedStopped'), tone: 'warn' };
    case 'skipped_conflict':
      return { text: translate(locale, 'opsImgOutcomeSkippedConflict'), tone: 'warn' };
    case 'skipped_no_image':
      return { text: translate(locale, 'opsImgOutcomeSkippedNoImage'), tone: 'neutral' };
    case 'unsupported':
      return { text: translate(locale, 'opsImgOutcomeUnsupported'), tone: 'warn' };
    case 'update_failed':
      return { text: translate(locale, 'opsImgOutcomeUpdateFailed'), tone: 'err' };
    default:
      return { text: translate(locale, 'opsImgOutcomeError'), tone: 'err' };
  }
}
