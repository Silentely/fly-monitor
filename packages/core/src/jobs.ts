import {
  AppError,
  generateId,
  nowIso,
  safeJsonParse,
  type JobStatus,
  type RuntimeContext,
} from '@fly-monitor/shared';
import { assertSafeExternalUrl, decryptSecret, encryptSecret, redactSensitiveText } from '@fly-monitor/security';
import { runRetentionCleanup } from '@fly-monitor/database';
import type { ResourceSyncEngine } from './sync.js';
import type { BillingService } from './billing.js';
import type { MonitoringService } from './monitoring.js';
import type { ResourceBudgetManager } from './budget.js';
import type { SystemLogService } from './system-logs.js';
import { parseImageCheckRule, type ImageCheckRuleRow, type ImageUpdateService } from './image-update.js';

const TELEGRAM_SEVERITY_LABELS = {
  info: '信息',
  warning: '警告',
  critical: '严重',
  recovery: '恢复',
} as const;

const TELEGRAM_SEVERITY_ICONS = {
  info: 'ℹ️',
  warning: '⚠️',
  critical: '🚨',
  recovery: '✅',
} as const;

type NotificationSeverity = keyof typeof TELEGRAM_SEVERITY_LABELS;

export type TelegramNotificationField =
  | { label: string; value: string; code?: boolean }
  | { label: string; from: string | null; to: string; unknownLabel?: string };

export interface TelegramNotificationPayload {
  icon?: string;
  heading?: string;
  title?: string;
  body?: string;
  fields?: TelegramNotificationField[];
  note?: string;
}

function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatTelegramHtml(
  event: { severity: NotificationSeverity; title: string; body: string },
  telegram?: TelegramNotificationPayload,
): string {
  const icon = telegram?.icon ?? TELEGRAM_SEVERITY_ICONS[event.severity];
  const heading = telegram?.heading ?? TELEGRAM_SEVERITY_LABELS[event.severity];
  const header = `${icon} <b>Fly Monitor · ${escapeTelegramHtml(heading)}</b>`;

  if (telegram?.fields && telegram.fields.length > 0) {
    const lines = [header, ''];
    if (telegram.title) {
      lines.push(`<b>${escapeTelegramHtml(telegram.title)}</b>`);
    }
    for (const field of telegram.fields) {
      if ('to' in field) {
        const left = field.from
          ? `<code>${escapeTelegramHtml(field.from)}</code>`
          : escapeTelegramHtml(field.unknownLabel ?? '未知');
        const right = `<code>${escapeTelegramHtml(field.to)}</code>`;
        lines.push(`<b>${escapeTelegramHtml(field.label)}</b>：${left} → ${right}`);
      } else {
        const rendered = field.code
          ? `<code>${escapeTelegramHtml(field.value)}</code>`
          : escapeTelegramHtml(field.value);
        lines.push(`<b>${escapeTelegramHtml(field.label)}</b>：${rendered}`);
      }
    }
    if (telegram.note) {
      lines.push('', escapeTelegramHtml(telegram.note));
    }
    return lines.join('\n');
  }

  const title = telegram?.title ?? event.title;
  const body = telegram?.body ?? event.body;
  const lines = [header, '', `<b>${escapeTelegramHtml(title)}</b>`];
  if (body) lines.push(escapeTelegramHtml(body));
  return lines.join('\n');
}

export interface EnqueueJobInput {
  jobType: string;
  scopeKey?: string;
  idempotencyKey?: string;
  priority?: number;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
  runAfter?: string;
  coalesce?: boolean;
}

export class NotificationService {
  private readonly runtime: RuntimeContext;

  constructor(runtime: RuntimeContext) {
    this.runtime = runtime;
  }

  async listChannels() {
    const rows = await this.runtime.db.query<Record<string, unknown>>(
      `SELECT id, name, channel_type, account_id, event_types, cooldown_sec, quiet_hours_json, enabled, last_sent_at, last_error, created_at
       FROM notification_channels ORDER BY created_at DESC`,
    );
    return rows.map((r) => ({
      ...r,
      eventTypes: safeJsonParse<string[]>(String(r.event_types ?? '["*"]'), ['*']),
      quietHours: safeJsonParse<Record<string, string> | null>(r.quiet_hours_json as string | null, null),
      enabled: Boolean(r.enabled),
    }));
  }

  async createChannel(input: {
    name: string;
    channelType: 'telegram' | 'discord' | 'webhook' | 'wecom' | 'in_app' | 'email';
    config: Record<string, unknown>;
    accountId?: string | null;
    eventTypes?: string[];
    cooldownSec?: number;
    quietHours?: { start: string; end: string; tz?: string } | null;
  }) {
    if (!input.name?.trim()) throw new AppError('BAD_REQUEST', 'Channel name is required', 400);
    const normalizedConfig: Record<string, unknown> = { ...input.config };
    if (input.channelType === 'email') {
      throw new AppError(
        'UNSUPPORTED_CAPABILITY',
        'Email notification channels are not configured in this runtime.',
        422,
      );
    }
    if (!['telegram', 'discord', 'webhook', 'wecom', 'in_app'].includes(input.channelType)) {
      throw new AppError('UNSUPPORTED_CAPABILITY', `Unsupported notification channel type: ${input.channelType}`, 422);
    }
    if (input.channelType === 'webhook' || input.channelType === 'discord' || input.channelType === 'wecom') {
      const url = String(normalizedConfig.webhookUrl ?? normalizedConfig.url ?? '').trim();
      if (!url) {
        throw new AppError('BAD_REQUEST', `Webhook URL is required for ${input.channelType} channel`, 400);
      }
      assertSafeExternalUrl(url);
      normalizedConfig.webhookUrl = url;
    } else if (input.channelType === 'telegram') {
      const botToken = String(normalizedConfig.botToken ?? '').trim();
      const chatId = String(normalizedConfig.chatId ?? '').trim();
      if (!botToken || !chatId) {
        throw new AppError('BAD_REQUEST', 'Telegram botToken and chatId are required', 400);
      }
      if (/\s/.test(botToken) || !botToken.includes(':')) {
        throw new AppError('BAD_REQUEST', 'Invalid Telegram botToken format', 400);
      }
      normalizedConfig.botToken = botToken;
      normalizedConfig.chatId = chatId;
    }

    let normalizedQuietHours: { start: string; end: string; tz: string } | null = null;
    if (input.quietHours) {
      const start = String(input.quietHours.start ?? '').trim();
      const end = String(input.quietHours.end ?? '').trim();
      const tz = input.quietHours.tz?.trim() || 'UTC';
      const startMin = parseHhMmMinutes(start);
      const endMin = parseHhMmMinutes(end);
      if (startMin === null || endMin === null || startMin === endMin) {
        throw new AppError(
          'BAD_REQUEST',
          'quietHours start and end must use HH:MM (24h) format and must not be identical.',
          400,
        );
      }
      try {
        new Intl.DateTimeFormat('en-GB', { timeZone: tz });
      } catch {
        throw new AppError('BAD_REQUEST', `Invalid quietHours timezone: "${tz}"`, 400);
      }
      normalizedQuietHours = { start, end, tz };
    }

    const id = generateId('ntf');
    const configEnc = await encryptSecret(JSON.stringify(normalizedConfig), this.runtime.masterEncryptionKey, 'v1');
    await this.runtime.db.execute(
      `INSERT INTO notification_channels (id, name, channel_type, config_enc, account_id, event_types, cooldown_sec, quiet_hours_json, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        id,
        input.name.trim(),
        input.channelType,
        configEnc,
        input.accountId || null,
        JSON.stringify(input.eventTypes ?? ['*']),
        Math.max(0, input.cooldownSec ?? 300),
        normalizedQuietHours ? JSON.stringify(normalizedQuietHours) : null,
      ],
    );
    return { id, name: input.name.trim(), channelType: input.channelType };
  }

  async dispatch({ telegram, bypassQuietHours, ...event }: {
    eventType: string;
    severity: NotificationSeverity;
    title: string;
    body: string;
    telegram?: TelegramNotificationPayload;
    dedupKey?: string;
    accountId?: string | null;
    channelIds?: string[];
    preferTelegram?: boolean;
    cooldownOverrideSec?: number;
    bypassQuietHours?: boolean;
  }): Promise<{
    sent: number;
    suppressed: number;
    failed: number;
    errors: Array<{ channelId: string; channelType: string; message: string }>;
  }> {
    const allChannels = await this.runtime.db.query<{
      id: string;
      channel_type: string;
      config_enc: string;
      account_id: string | null;
      event_types: string;
      cooldown_sec: number;
      quiet_hours_json: string | null;
    }>('SELECT * FROM notification_channels WHERE enabled = 1');

    const requestedIds =
      Array.isArray(event.channelIds) && event.channelIds.length > 0
        ? new Set(event.channelIds.map((id) => String(id).trim()).filter(Boolean))
        : null;

    const eligible = allChannels.filter((channel) => {
      if (requestedIds && !requestedIds.has(channel.id)) return false;
      if (channel.account_id && channel.account_id !== event.accountId) return false;
      const types = safeJsonParse<string[]>(channel.event_types, ['*']);
      return types.includes('*') || types.includes(event.eventType);
    });
    const telegramChannels = !requestedIds && event.preferTelegram
      ? eligible.filter((channel) => channel.channel_type === 'telegram') : [];
    const channels = telegramChannels.length ? telegramChannels : eligible;

    let sent = 0;
    let suppressed = 0;
    let failed = 0;
    const errors: Array<{ channelId: string; channelType: string; message: string }> = [];
    if (!channels.length && requestedIds) {
      return { sent, suppressed, failed: 1, errors: [{ channelId: '', channelType: '', message: 'No eligible notification channel' }] };
    }

    // Always store an in-app notification record if no external channel configured (when no specific channelIds forced)
    if (channels.length === 0 && !requestedIds) {
      const effectiveCooldown =
        event.cooldownOverrideSec !== undefined ? Math.max(0, event.cooldownOverrideSec) : 300;
      if (event.dedupKey && effectiveCooldown > 0 && event.severity !== 'recovery') {
        const since = new Date(Date.now() - effectiveCooldown * 1000).toISOString();
        const recent = await this.runtime.db.queryOne<{ id: string }>(
          `SELECT id FROM notification_logs WHERE channel_id IS NULL AND dedup_key = ? AND status IN ('sent', 'unread') AND created_at >= ? LIMIT 1`,
          [event.dedupKey, since],
        );
        if (recent) {
          return { sent: 0, suppressed: 1, failed: 0, errors };
        }
      }
      await this.runtime.db.execute(
        `INSERT INTO notification_logs (id, channel_id, event_type, dedup_key, severity, title, body, status)
         VALUES (?, NULL, ?, ?, ?, ?, ?, 'unread')`,
        [generateId('nlg'), event.eventType, event.dedupKey ?? null, event.severity, event.title, event.body],
      );
      return { sent: 1, suppressed: 0, failed: 0, errors };
    }

    for (const ch of channels) {
      if (
        !bypassQuietHours &&
        event.severity !== 'critical' &&
        event.severity !== 'recovery' &&
        ch.quiet_hours_json
      ) {
        const quietHours = safeJsonParse<{ start?: string; end?: string; tz?: string } | null>(
          ch.quiet_hours_json,
          null,
        );
        if (isInQuietHours(quietHours)) {
          suppressed++;
          continue;
        }
      }

      const effectiveCooldown =
        event.cooldownOverrideSec !== undefined
          ? Math.max(0, event.cooldownOverrideSec)
          : ch.cooldown_sec;

      if (event.dedupKey && effectiveCooldown > 0 && event.severity !== 'recovery') {
        const since = new Date(Date.now() - effectiveCooldown * 1000).toISOString();
        const recent = await this.runtime.db.queryOne<{ id: string }>(
          `SELECT id FROM notification_logs WHERE channel_id = ? AND dedup_key = ? AND status = 'sent' AND created_at >= ? LIMIT 1`,
          [ch.id, event.dedupKey, since],
        );
        if (recent) {
          suppressed++;
          continue;
        }
      }

      try {
        const cfg = JSON.parse(await decryptSecret(ch.config_enc, this.runtime.masterEncryptionKey)) as Record<string, string>;
        await this.sendToChannel(ch.channel_type, cfg, event, telegram);
        await this.runtime.db.execute(
          `INSERT INTO notification_logs (id, channel_id, event_type, dedup_key, severity, title, body, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'sent')`,
          [generateId('nlg'), ch.id, event.eventType, event.dedupKey ?? null, event.severity, event.title, event.body],
        );
        await this.runtime.db.execute('UPDATE notification_channels SET last_sent_at = ?, last_error = NULL WHERE id = ?', [
          nowIso(),
          ch.id,
        ]);
        sent++;
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const msg = redactSensitiveText(rawMsg).slice(0, 300);
        await this.runtime.db.execute(
          `INSERT INTO notification_logs (id, channel_id, event_type, dedup_key, severity, title, body, status, error_message)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'failed', ?)`,
          [generateId('nlg'), ch.id, event.eventType, event.dedupKey ?? null, event.severity, event.title, event.body, msg],
        );
        await this.runtime.db.execute('UPDATE notification_channels SET last_error = ? WHERE id = ?', [msg, ch.id]);
        errors.push({ channelId: ch.id, channelType: ch.channel_type, message: msg });
        failed++;
      }
    }

    return { sent, suppressed, failed, errors };
  }

  private async sendToChannel(
    type: string,
    cfg: Record<string, string>,
    event: { severity: NotificationSeverity; title: string; body: string; eventType: string },
    telegram?: TelegramNotificationPayload,
  ): Promise<void> {
    if (type === 'in_app') return;

    if (type === 'telegram') {
      const rawToken = String(cfg.botToken ?? '').trim();
      const colonIdx = rawToken.indexOf(':');
      const safeTokenSegment =
        colonIdx > 0
          ? `${encodeURIComponent(rawToken.slice(0, colonIdx))}:${encodeURIComponent(rawToken.slice(colonIdx + 1))}`
          : encodeURIComponent(rawToken);
      const url = `https://api.telegram.org/bot${safeTokenSegment}/sendMessage`;
      const res = await this.runtime.transport.request({
        url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: cfg.chatId,
          text: formatTelegramHtml(event, telegram),
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        }),
        timeoutMs: 10_000,
      });
      if (res.status >= 400) throw new Error(`Telegram error (${res.status})`);
      return;
    }

    if (type === 'discord') {
      const url = cfg.webhookUrl ?? cfg.url ?? '';
      assertSafeExternalUrl(url);
      const res = await this.runtime.transport.request({
        url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: `**[${event.severity.toUpperCase()}] ${event.title}**\n${event.body}` }),
        timeoutMs: 10_000,
      });
      if (res.status >= 400) throw new Error(`Discord webhook error (${res.status})`);
      return;
    }

    if (type === 'wecom') {
      const url = cfg.webhookUrl ?? cfg.url ?? '';
      assertSafeExternalUrl(url);
      const res = await this.runtime.transport.request({
        url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content: `[Fly Monitor] ${event.title}\n${event.body}` } }),
        timeoutMs: 10_000,
      });
      if (res.status >= 400) throw new Error(`WeCom webhook error (${res.status})`);
      return;
    }

    if (type === 'webhook') {
      const url = cfg.webhookUrl ?? cfg.url ?? '';
      assertSafeExternalUrl(url);
      const res = await this.runtime.transport.request({
        url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'fly-monitor', ...event, timestamp: nowIso() }),
        timeoutMs: 10_000,
      });
      if (res.status >= 400) throw new Error(`Webhook error (${res.status})`);
      return;
    }

    throw new AppError('UNSUPPORTED_CAPABILITY', `Unsupported notification channel type: ${type}`, 422);
  }
}

function parseHhMmMinutes(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

export function isInQuietHours(
  quietHours: { start?: string; end?: string; tz?: string } | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!quietHours) return false;
  const startMin = parseHhMmMinutes(quietHours.start);
  const endMin = parseHhMmMinutes(quietHours.end);
  if (startMin === null || endMin === null || startMin === endMin) return false;

  const tz = quietHours.tz?.trim() || 'UTC';
  let currentMin: number;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const hour = Number(parts.find((p) => p.type === 'hour')?.value);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) return false;
    currentMin = hour * 60 + minute;
  } catch {
    return false;
  }

  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  // Overnight quiet window (e.g. 23:00 -> 07:00)
  return currentMin >= startMin || currentMin < endMin;
}

function payloadAccountId(payloadJson: string): string | null {
  const parsed = safeJsonParse<Record<string, unknown>>(payloadJson, {});
  return typeof parsed.accountId === 'string' && parsed.accountId.trim() ? parsed.accountId : null;
}

export const DEFAULT_JOB_LEASE_MS: Record<string, number> = {
  account_sync: 90_000,
  billing_sync: 90_000,
  metrics_sync: 120_000,
  image_check: 180_000,
  retention_cleanup: 120_000,
};

const JOB_DB_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const JOB_DB_TIME_AFTER = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)";
const ACTIVE_LEASE = `id = ? AND status = 'running' AND lease_owner = ? AND lease_expires_at > ${JOB_DB_NOW}`;

export interface JobEngineOptions {
  leaseTtlByType?: Record<string, number>;
  defaultLeaseMs?: number;
  leaseRenewIntervalMs?: number;
  systemLogs?: SystemLogService;
}

export class PersistentJobEngine {
  private readonly runtime: RuntimeContext;
  private readonly sync: ResourceSyncEngine;
  private readonly billing: BillingService;
  private readonly budget: ResourceBudgetManager;
  private readonly monitoring?: MonitoringService;
  private readonly imageUpdate?: ImageUpdateService;
  private readonly systemLogs?: SystemLogService;
  private readonly leaseTtlByType: Record<string, number>;
  private readonly defaultLeaseMs: number;
  private readonly leaseRenewIntervalMs?: number;

  constructor(
    runtime: RuntimeContext,
    sync: ResourceSyncEngine,
    billing: BillingService,
    budget: ResourceBudgetManager,
    monitoring?: MonitoringService,
    imageUpdate?: ImageUpdateService,
    options?: JobEngineOptions,
  ) {
    this.runtime = runtime;
    this.sync = sync;
    this.billing = billing;
    this.budget = budget;
    this.monitoring = monitoring;
    this.imageUpdate = imageUpdate;
    this.systemLogs = options?.systemLogs;
    this.leaseTtlByType = { ...DEFAULT_JOB_LEASE_MS, ...(options?.leaseTtlByType ?? {}) };
    this.defaultLeaseMs = options?.defaultLeaseMs ?? 60_000;
    this.leaseRenewIntervalMs = options?.leaseRenewIntervalMs;
  }

  getLeaseDurationMs(jobType: string): number {
    const ttl = this.leaseTtlByType[jobType];
    if (typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0) {
      return ttl;
    }
    return this.defaultLeaseMs;
  }

  private async renewLease(jobId: string, leaseToken: string, leaseMs: number): Promise<void> {
    const res = await this.runtime.db.execute(
      `UPDATE jobs
       SET lease_expires_at = ${JOB_DB_TIME_AFTER}, updated_at = ${JOB_DB_NOW}
       WHERE ${ACTIVE_LEASE}`,
      [`+${leaseMs / 1000} seconds`, jobId, leaseToken],
    );
    if (res.changes > 0) this.budget.recordDbWrite(1);
  }

  async enqueue(input: EnqueueJobInput): Promise<{ id: string; deduplicated: boolean }> {
    if (input.idempotencyKey) {
      const existing = await this.runtime.db.queryOne<{ id: string }>(
        'SELECT id FROM jobs WHERE idempotency_key = ?',
        [input.idempotencyKey],
      );
      if (existing) return { id: existing.id, deduplicated: true };
    }

    const id = generateId('job');
    const now = nowIso();
    const inserted = await this.runtime.db.execute(
      `INSERT INTO jobs (
         id, job_type, scope_key, idempotency_key, priority, status, payload_json,
         max_attempts, run_after, created_at, updated_at
       ) SELECT ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM jobs WHERE ? = 1 AND job_type = ? AND scope_key = ?
           AND status IN ('pending', 'running', 'retry_scheduled')
         ) ON CONFLICT(idempotency_key) DO NOTHING`,
      [
        id,
        input.jobType,
        input.scopeKey ?? null,
        input.idempotencyKey ?? null,
        input.priority ?? 50,
        JSON.stringify(input.payload ?? {}),
        input.maxAttempts ?? 3,
        input.runAfter ?? now,
        now,
        now,
        input.coalesce ? 1 : 0,
        input.jobType,
        input.scopeKey ?? null,
      ],
    );
    if (!inserted.changes) {
      const existing = await this.runtime.db.queryOne<{ id: string }>(
        `SELECT id FROM jobs WHERE idempotency_key = ? OR (
           job_type = ? AND scope_key = ? AND status IN ('pending', 'running', 'retry_scheduled')
         ) LIMIT 1`,
        [input.idempotencyKey ?? null, input.jobType, input.scopeKey ?? null],
      );
      return { id: existing?.id ?? id, deduplicated: true };
    }
    this.budget.recordDbWrite(1);
    return { id, deduplicated: false };
  }

  async recoverExpiredLeases(): Promise<number> {
    const res = await this.runtime.db.execute(
      `UPDATE jobs
       SET status = CASE WHEN attempts >= max_attempts THEN 'expired' ELSE 'retry_scheduled' END,
           lease_owner = NULL,
           lease_expires_at = NULL,
           error_message = COALESCE(error_message, 'Lease expired before completion'),
           updated_at = ${JOB_DB_NOW}
       WHERE status = 'running' AND lease_expires_at <= ${JOB_DB_NOW}`,
    );
    if (res.changes > 0) {
      this.budget.recordDbWrite(1);
      await this.systemLogs?.warn('jobs', `Recovered ${res.changes} expired job lease(s)`, {
        details: { recovered: res.changes },
      });
    }
    return res.changes;
  }

  async pruneDuplicatePendingJobs(): Promise<number> {
    const res = await this.runtime.db.execute(
      `DELETE FROM jobs
       WHERE status IN ('pending', 'retry_scheduled')
         AND scope_key IS NOT NULL
         AND scope_key != ''
         AND id NOT IN (
           SELECT MIN(id)
           FROM jobs
           WHERE status IN ('pending', 'retry_scheduled')
             AND scope_key IS NOT NULL
             AND scope_key != ''
           GROUP BY job_type, scope_key
         )`,
    );
    if (res.changes > 0) {
      this.budget.recordDbWrite(1);
      await this.systemLogs?.info('jobs', `Pruned ${res.changes} duplicate pending job(s)`, {
        details: { pruned: res.changes },
      });
    }
    return res.changes;
  }

  async processBatch(maxJobs = 3): Promise<{ processed: number; recovered: number }> {
    const recovered = await this.recoverExpiredLeases();
    await this.budget.loadPersistedDbWrites();
    if (!this.budget.canRunBackgroundSync()) {
      await this.systemLogs?.warn(
        'jobs',
        'Skipped background job batch because daily DB write budget reached 85% threshold',
        { details: this.budget.getStats() },
      );
      return { processed: 0, recovered };
    }

    const now = nowIso();
    const candidates = await this.runtime.db.query<{
      id: string;
      job_type: string;
      scope_key: string | null;
      payload_json: string;
      attempts: number;
      max_attempts: number;
    }>(
      `SELECT id, job_type, scope_key, payload_json, attempts, max_attempts
       FROM jobs
       WHERE status IN ('pending', 'retry_scheduled') AND run_after <= ?
         AND NOT EXISTS (
           SELECT 1 FROM jobs AS active
           WHERE active.scope_key = NULLIF(jobs.scope_key, '') AND active.status = 'running'
         )
       ORDER BY priority - MAX(0, (unixepoch('now') - unixepoch(run_after)) / 15), created_at ASC
       LIMIT ?`,
      [now, maxJobs],
    );

    let processed = 0;
    try {
      for (const job of candidates) {
        const leaseMs = this.getLeaseDurationMs(job.job_type);
        const leaseToken = generateId('lease');
        // Check scope and the selected attempt inside the same write that claims the lease.
        const claimed = await this.runtime.db.execute(
          `UPDATE jobs SET status = 'running', lease_owner = ?, lease_expires_at = ${JOB_DB_TIME_AFTER},
             attempts = attempts + 1, started_at = COALESCE(started_at, ${JOB_DB_NOW}), updated_at = ${JOB_DB_NOW}
           WHERE id = ? AND status IN ('pending', 'retry_scheduled') AND attempts = ? AND run_after <= ${JOB_DB_NOW}
             AND NOT EXISTS (
               SELECT 1 FROM jobs AS active
               WHERE active.scope_key = NULLIF(jobs.scope_key, '') AND active.status = 'running'
             )`,
          [leaseToken, `+${leaseMs / 1000} seconds`, job.id, job.attempts],
        );
        if (claimed.changes === 0) continue;
        this.budget.recordDbWrite(1);

        processed++;
        const renewEveryMs =
          this.leaseRenewIntervalMs ?? Math.max(10_000, Math.floor(leaseMs / 3));
        let heartbeat: ReturnType<typeof setInterval> | null = null;
        if (renewEveryMs > 0) {
          heartbeat = setInterval(() => {
            void this.renewLease(job.id, leaseToken, leaseMs).catch(() => {});
          }, renewEveryMs);
          if (typeof heartbeat === 'object' && 'unref' in heartbeat && typeof heartbeat.unref === 'function') {
            heartbeat.unref();
          }
        }

        try {
          const payload = safeJsonParse<Record<string, unknown>>(job.payload_json, {});
          const result = await this.executeJob(job.job_type, payload);
          const completed = await this.runtime.db.execute(
            `UPDATE jobs SET status = 'succeeded', result_json = ?, lease_owner = NULL,
               lease_expires_at = NULL, finished_at = ${JOB_DB_NOW}, updated_at = ${JOB_DB_NOW}
             WHERE ${ACTIVE_LEASE}`,
            [JSON.stringify(result), job.id, leaseToken],
          );
          if (completed.changes > 0) {
            this.budget.recordDbWrite(1);
            if (
              job.job_type === 'metrics_sync' ||
              job.job_type === 'retention_cleanup' ||
              job.job_type === 'image_check'
            ) {
              await this.systemLogs?.info('jobs', `Job "${job.job_type}" (${job.id}) succeeded`, {
                accountId: payloadAccountId(job.payload_json),
                details: {
                  jobId: job.id,
                  jobType: job.job_type,
                  scopeKey: job.scope_key,
                },
              });
            }
          }
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const msg = redactSensitiveText(rawMsg).slice(0, 500);
          const nextStatus: JobStatus = job.attempts + 1 >= job.max_attempts ? 'failed' : 'retry_scheduled';
          const backoffMs = Math.min(300_000, 15_000 * Math.pow(2, job.attempts));
          const failed = await this.runtime.db.execute(
            `UPDATE jobs SET status = ?, error_message = ?, lease_owner = NULL, lease_expires_at = NULL,
               run_after = ${JOB_DB_TIME_AFTER}, updated_at = ${JOB_DB_NOW}
             WHERE ${ACTIVE_LEASE}`,
            [nextStatus, msg, `+${backoffMs / 1000} seconds`, job.id, leaseToken],
          );
          if (failed.changes === 0) continue;
          this.budget.recordDbWrite(1);
          await this.systemLogs?.error('jobs', `Job "${job.job_type}" (${job.id}) ${nextStatus}: ${msg}`, {
            accountId: typeof payloadAccountId(job.payload_json) === 'string' ? payloadAccountId(job.payload_json) : null,
            details: {
              jobId: job.id,
              jobType: job.job_type,
              scopeKey: job.scope_key,
              attempt: job.attempts + 1,
              maxAttempts: job.max_attempts,
              nextStatus,
              error: msg,
            },
          });
        } finally {
          if (heartbeat) clearInterval(heartbeat);
        }
      }
    } finally {
      await this.budget.flushDbWrites();
    }

    return { processed, recovered };
  }

  private async executeJob(jobType: string, payload: Record<string, unknown>): Promise<unknown> {
    if (jobType === 'account_sync') {
      const accountId = String(payload.accountId ?? '');
      return this.sync.syncAccount(accountId);
    }
    if (jobType === 'billing_sync') {
      const result = await this.billing.syncOrganizationBilling(String(payload.accountId ?? ''), String(payload.orgSlug ?? ''));
      if (!result.ok) throw new AppError('UPSTREAM_ERROR', result.error ?? 'Billing sync failed', 502);
      return result;
    }
    if (jobType === 'metrics_sync') {
      if (!this.monitoring) {
        return { skipped: true, reason: 'MonitoringService not attached to job engine' };
      }
      const bucketMinutes = Number(payload.bucketMinutes ?? 15);
      return this.monitoring.syncOrganizationMetrics(
        String(payload.accountId ?? ''),
        String(payload.orgSlug ?? ''),
        Number.isFinite(bucketMinutes) ? bucketMinutes : 15,
      );
    }
    if (jobType === 'image_check') {
      if (!this.imageUpdate) {
        return { skipped: true, reason: 'ImageUpdateService not attached to job engine' };
      }
      const ruleId = String(payload.ruleId ?? '');
      if (!ruleId) {
        return { skipped: true, reason: 'Missing ruleId for image_check job' };
      }
      return this.imageUpdate.runImageCheckRule(ruleId);
    }
    if (jobType === 'retention_cleanup') {
      return runRetentionCleanup(this.runtime.db);
    }
    return { skipped: true, reason: `No handler registered for ${jobType}` };
  }

  async scheduleDueAccountSyncs(maxEnqueue?: number): Promise<number> {
    if (maxEnqueue !== undefined && maxEnqueue <= 0) return 0;
    const accounts = await this.runtime.db.query<{
      id: string;
      sync_interval_sec: number;
      last_synced_at: string | null;
      continuation: string | null;
    }>(`SELECT a.id, a.sync_interval_sec, a.last_synced_at, p.generation AS continuation
        FROM accounts a
        LEFT JOIN account_sync_progress p ON p.account_id = a.id AND p.org_slug IS NOT NULL
        WHERE a.enabled = 1 AND NOT EXISTS (
          SELECT 1 FROM jobs j WHERE j.scope_key = 'account:' || a.id
            AND j.job_type = 'account_sync' AND j.status IN ('pending', 'running', 'retry_scheduled')
        )
        ORDER BY CASE WHEN p.org_slug IS NOT NULL THEN 0 ELSE 1 END, COALESCE(a.last_synced_at, '') ASC`);

    let enqueued = 0;
    const nowMs = Date.now();
    for (const acc of accounts) {
      if (maxEnqueue !== undefined && enqueued >= maxEnqueue) break;
      const lastMs = acc.last_synced_at ? new Date(acc.last_synced_at).getTime() : 0;
      if (acc.continuation || nowMs - lastMs >= acc.sync_interval_sec * 1000) {
        const bucket = Math.floor(nowMs / (acc.sync_interval_sec * 1000));
        const res = await this.enqueue({
          jobType: 'account_sync',
          scopeKey: `account:${acc.id}`,
          idempotencyKey: acc.continuation
            ? `sync:${acc.id}:continue:${acc.continuation}:${bucket}`
            : `sync:${acc.id}:${bucket}`,
          priority: 50,
          coalesce: true,
          payload: { accountId: acc.id },
        });
        if (!res.deduplicated) enqueued++;
      }
    }
    return enqueued;
  }

  async scheduleDueBillingSyncs(maxEnqueue?: number): Promise<number> {
    if (maxEnqueue !== undefined && maxEnqueue <= 0) return 0;
    const rows = await this.runtime.db.query<{
      organization_id: string;
      org_slug: string;
      account_id: string;
      billing_interval_sec: number;
      last_billing_synced_at: string | null;
    }>(
      `SELECT
         o.id AS organization_id,
         o.fly_org_slug AS org_slug,
         a.id AS account_id,
         a.billing_interval_sec AS billing_interval_sec,
         (SELECT MAX(bs.synced_at) FROM billing_snapshots bs WHERE bs.organization_id = o.id) AS last_billing_synced_at
       FROM organizations o
       JOIN account_organizations ao ON ao.organization_id = o.id
       JOIN accounts a ON a.id = ao.account_id
       WHERE a.enabled = 1 AND NOT EXISTS (
         SELECT 1 FROM jobs j WHERE j.scope_key = 'billing:' || o.fly_org_slug
           AND j.job_type = 'billing_sync' AND j.status IN ('pending', 'running', 'retry_scheduled')
       )
       ORDER BY
         CASE WHEN (SELECT MAX(bs.synced_at) FROM billing_snapshots bs WHERE bs.organization_id = o.id) IS NULL THEN 0 ELSE 1 END,
         CASE WHEN o.primary_account_id = a.id THEN 0 ELSE 1 END,
         ao.is_primary DESC,
         a.created_at ASC`,
    );

    const seenOrgs = new Set<string>();
    const nowMs = Date.now();
    let enqueued = 0;

    for (const row of rows) {
      if (maxEnqueue !== undefined && enqueued >= maxEnqueue) break;
      if (seenOrgs.has(row.organization_id)) continue;
      seenOrgs.add(row.organization_id);

      const intervalSec = Math.max(300, Number(row.billing_interval_sec || 3600));
      const lastMs = row.last_billing_synced_at ? new Date(row.last_billing_synced_at).getTime() : 0;
      if (nowMs - lastMs >= intervalSec * 1000) {
        const bucket = Math.floor(nowMs / (intervalSec * 1000));
        const res = await this.enqueue({
          jobType: 'billing_sync',
          scopeKey: `billing:${row.org_slug}`,
          idempotencyKey: `billing:${row.org_slug}:${bucket}`,
          // Never-synced orgs share priority 50 with account_sync so subsequent sync ticks cannot starve them
          priority: row.last_billing_synced_at ? 55 : 50,
          coalesce: true,
          payload: { accountId: row.account_id, orgSlug: row.org_slug },
        });
        if (!res.deduplicated) enqueued++;
      }
    }

    return enqueued;
  }

  async scheduleDueMetricsSyncs(intervalSec = 900, maxEnqueue?: number): Promise<number> {
    if (!this.monitoring) return 0;
    if (maxEnqueue !== undefined && maxEnqueue <= 0) return 0;

    const clampedInterval = Math.max(300, Math.round(intervalSec));
    const bucketMinutes = Math.max(5, Math.min(60, Math.round(clampedInterval / 60)));
    const rows = await this.runtime.db.query<{
      org_slug: string;
      account_id: string;
      last_metrics_synced_at: string | null;
    }>(
      `SELECT
         s.org_slug AS org_slug,
         MIN(s.account_id) AS account_id,
         (SELECT MAX(m.created_at) FROM metrics_aggregates m WHERE m.org_slug = s.org_slug) AS last_metrics_synced_at
       FROM apps_snapshot s
       JOIN accounts a ON a.id = s.account_id
       WHERE a.enabled = 1 AND NOT EXISTS (
         SELECT 1 FROM jobs j WHERE j.scope_key = 'metrics:' || s.org_slug
           AND j.job_type = 'metrics_sync' AND j.status IN ('pending', 'running', 'retry_scheduled')
       )
       GROUP BY s.org_slug`,
    );

    const nowMs = Date.now();
    let enqueued = 0;
    for (const row of rows) {
      if (maxEnqueue !== undefined && enqueued >= maxEnqueue) break;
      const lastMs = row.last_metrics_synced_at ? new Date(row.last_metrics_synced_at).getTime() : 0;
      if (nowMs - lastMs >= clampedInterval * 1000) {
        const bucket = Math.floor(nowMs / (clampedInterval * 1000));
        const res = await this.enqueue({
          jobType: 'metrics_sync',
          scopeKey: `metrics:${row.org_slug}`,
          idempotencyKey: `metrics:${row.org_slug}:${bucket}`,
          priority: 60,
          coalesce: true,
          payload: { accountId: row.account_id, orgSlug: row.org_slug, bucketMinutes },
        });
        if (!res.deduplicated) enqueued++;
      }
    }

    return enqueued;
  }

  async scheduleDueImageChecks(maxEnqueue?: number): Promise<number> {
    if (!this.imageUpdate) return 0;
    if (maxEnqueue !== undefined && maxEnqueue <= 0) return 0;

    const rules = await this.runtime.db.query<ImageCheckRuleRow>(
      `SELECT * FROM automation_rules a WHERE a.enabled = 1 AND a.rule_type = 'auto_image_update'
       AND NOT EXISTS (
         SELECT 1 FROM jobs j WHERE j.scope_key = 'image_check:' || a.id
           AND j.job_type = 'image_check' AND j.status IN ('pending', 'running', 'retry_scheduled')
       )`,
    );

    const nowMs = Date.now();
    let enqueued = 0;
    for (const row of rules) {
      if (maxEnqueue !== undefined && enqueued >= maxEnqueue) break;
      const spec = parseImageCheckRule(row);
      const lastMs = row.last_run_at ? new Date(row.last_run_at).getTime() : 0;
      if (nowMs - lastMs >= spec.intervalSec * 1000) {
        const bucket = Math.floor(nowMs / (spec.intervalSec * 1000));
        const res = await this.enqueue({
          jobType: 'image_check',
          scopeKey: `image_check:${row.id}`,
          idempotencyKey: `image_check:${row.id}:${bucket}`,
          priority: 65,
          coalesce: true,
          payload: { ruleId: row.id },
        });
        if (!res.deduplicated) enqueued++;
      }
    }
    return enqueued;
  }

  async scheduleDueRetentionCleanup(maxEnqueue?: number): Promise<number> {
    if (maxEnqueue !== undefined && maxEnqueue <= 0) return 0;
    const dayKey = new Date().toISOString().slice(0, 10);
    const res = await this.enqueue({
      jobType: 'retention_cleanup',
      scopeKey: 'system:retention',
      idempotencyKey: `retention:${dayKey}`,
      priority: 90,
      coalesce: true,
      payload: {},
    });
    return res.deduplicated ? 0 : 1;
  }

  async scheduleDueJobs(opts?: { metricsIntervalSec?: number; maxEnqueue?: number }): Promise<{
    total: number;
    accountSyncs: number;
    billingSyncs: number;
    metricsSyncs: number;
    imageChecks: number;
    retentionCleanups: number;
  }> {
    const cap =
      opts?.maxEnqueue !== undefined && Number.isFinite(opts.maxEnqueue)
        ? Math.max(0, Math.floor(opts.maxEnqueue))
        : undefined;

    if (cap === undefined) {
      const accountSyncs = await this.scheduleDueAccountSyncs();
      const billingSyncs = await this.scheduleDueBillingSyncs();
      const metricsSyncs = await this.scheduleDueMetricsSyncs(opts?.metricsIntervalSec);
      const imageChecks = await this.scheduleDueImageChecks();
      const retentionCleanups = await this.scheduleDueRetentionCleanup();
      return {
        total: accountSyncs + billingSyncs + metricsSyncs + imageChecks + retentionCleanups,
        accountSyncs,
        billingSyncs,
        metricsSyncs,
        imageChecks,
        retentionCleanups,
      };
    }

    if (cap === 0) {
      return {
        total: 0,
        accountSyncs: 0,
        billingSyncs: 0,
        metricsSyncs: 0,
        imageChecks: 0,
        retentionCleanups: 0,
      };
    }

    const counts = {
      accountSyncs: 0,
      billingSyncs: 0,
      metricsSyncs: 0,
      imageChecks: 0,
      retentionCleanups: 0,
    };

    const schedulers: Array<{ key: keyof typeof counts; run: (limit: number) => Promise<number> }> = [
      { key: 'accountSyncs', run: (limit) => this.scheduleDueAccountSyncs(limit) },
      { key: 'billingSyncs', run: (limit) => this.scheduleDueBillingSyncs(limit) },
      { key: 'metricsSyncs', run: (limit) => this.scheduleDueMetricsSyncs(opts?.metricsIntervalSec, limit) },
      { key: 'imageChecks', run: (limit) => this.scheduleDueImageChecks(limit) },
      { key: 'retentionCleanups', run: (limit) => this.scheduleDueRetentionCleanup(limit) },
    ];

    let remaining = cap;
    // Pass 1: fair per-type base quota so high-volume job types (e.g. account_sync) cannot starve other job types
    const baseQuota = Math.max(1, Math.floor(cap / schedulers.length));
    for (const s of schedulers) {
      if (remaining <= 0) break;
      const quota = Math.min(baseQuota, remaining);
      const added = await s.run(quota);
      counts[s.key] += added;
      remaining = Math.max(0, remaining - added);
    }

    // Pass 2: redistribute any unused budget across remaining due jobs
    if (remaining > 0) {
      for (const s of schedulers) {
        if (remaining <= 0) break;
        const added = await s.run(remaining);
        counts[s.key] += added;
        remaining = Math.max(0, remaining - added);
      }
    }

    return {
      total:
        counts.accountSyncs +
        counts.billingSyncs +
        counts.metricsSyncs +
        counts.imageChecks +
        counts.retentionCleanups,
      ...counts,
    };
  }

  async getStats(): Promise<{ pending: number; running: number; failed24h: number; oldestReadyAgeSec: number | null }> {
    const since24h = new Date(Date.now() - 86_400_000).toISOString();
    const row = await this.runtime.db.queryOne<{ pending: number; running: number; failed24h: number; oldestReadyAgeSec: number | null }>(
      `SELECT
         SUM(CASE WHEN status IN ('pending', 'retry_scheduled', 'waiting') THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
         SUM(CASE WHEN status = 'failed' AND updated_at >= ? THEN 1 ELSE 0 END) AS failed24h,
         MAX(CASE WHEN status IN ('pending', 'retry_scheduled') AND run_after <= ${JOB_DB_NOW}
             THEN unixepoch('now') - unixepoch(run_after) END) AS oldestReadyAgeSec
       FROM jobs`,
      [since24h],
    );
    return {
      pending: Number(row?.pending ?? 0),
      running: Number(row?.running ?? 0),
      failed24h: Number(row?.failed24h ?? 0),
      oldestReadyAgeSec: row?.oldestReadyAgeSec ?? null,
    };
  }
}
