import {
  AppError,
  generateId,
  nowIso,
  safeJsonParse,
  type AccountTransport,
  type RuntimeContext,
} from '@fly-monitor/shared';
import { redactSensitiveText } from '@fly-monitor/security';
import type { AccountService } from './accounts.js';
import type { AuthService } from './auth.js';
import { assertMachineSettledState, assertNoActiveDeployment, selectEligibleMachines } from './deployment-state.js';
import type { NotificationService } from './jobs.js';
import type { SystemLogService } from './system-logs.js';
import {
  buildPinnedImageRef,
  isDigestUpToDate,
  parseImageReference,
  recoverImageTag,
  resolveLatestImageDigest,
  type MachineImageReference,
  type DockerHubFallbackDetails,
  type RegistryCredentials,
  type ResolvedImageDigest,
} from './registry.js';

export type ImageCheckMode = 'notify_only' | 'auto_update';
export type ImageCheckScopeType = 'all' | 'app';

const WORKER_IMAGE_CHECK_SUBREQUESTS = 40;
const WORKER_MIN_SUBREQUESTS_PER_APP = 6;

class ImageCheckSubrequestBudgetError extends AppError {
  constructor() {
    super('BUDGET_EXCEEDED', 'Image check subrequest budget reached for this Worker execution', 429);
    this.name = 'ImageCheckSubrequestBudgetError';
  }
}

export interface ImageCheckRuleRow {
  id: string;
  name: string;
  rule_type: string;
  enabled: number;
  scope_type: string;
  scope_id: string | null;
  cron_expr: string | null;
  timezone: string;
  condition_json: string;
  action_json: string;
  cooldown_sec: number;
  dry_run: number;
  last_run_at: string | null;
  last_status: string | null;
  last_result: string | null;
}

export interface ImageCheckRuleSpec {
  id: string;
  name: string;
  enabled: boolean;
  scopeType: ImageCheckScopeType;
  appNames: string[];
  intervalSec: number;
  mode: ImageCheckMode;
  channelIds: string[];
  cooldownSec: number;
  dryRun: boolean;
  notifyOnUpdate: boolean;
}

export interface ImageCheckAppOutcome {
  appName: string;
  accountId: string;
  image: string | null;
  currentDigest: string | null;
  latestDigest: string | null;
  isMultiArch?: boolean;
  updateAvailable: boolean;
  status:
    | 'up_to_date'
    | 'notified'
    | 'notified_suppressed'
    | 'notification_failed'
    | 'updated'
    | 'skipped_stopped'
    | 'skipped_conflict'
    | 'skipped_no_image'
    | 'unsupported'
    | 'update_failed'
    | 'error';
  deploymentId?: string | null;
  notification?: {
    sent: number;
    suppressed: number;
    failed: number;
    errors?: string[];
  };
  message?: string;
}

export interface ImageCheckRuleRunSummary {
  ruleId: string;
  ruleName: string;
  mode: ImageCheckMode;
  effectiveMode: ImageCheckMode;
  checkedAt: string;
  checkedCount: number;
  updatesFound: number;
  updatedCount: number;
  notifiedCount: number;
  suppressedCount: number;
  unsupportedCount: number;
  skippedCount: number;
  failedCount: number;
  notificationFailedCount: number;
  status: 'succeeded' | 'partial_error' | 'failed';
  items: ImageCheckAppOutcome[];
}

export interface PullLatestParams {
  appName: string;
  accountId: string;
  deployType?: 'pull_latest' | 'image';
  triggeredBy: string;
  actor?: { id?: string; username: string };
  replace?: boolean;
  idempotencyKey?: string;
  registryCredentials?: RegistryCredentials;
  useCache?: boolean;
  signal?: AbortSignal;
  transport?: AccountTransport;
  /**
   * When true (used by automated background updates), respect user-stopped or
   * auto-stopped apps: skip rolling update if all machines are stopped/suspended,
   * and pass skip_launch: true for individual stopped/suspended machines.
   */
  respectStoppedState?: boolean;
  /**
   * When true, wait for each updated machine (whose launch is not skipped)
   * to reach "settled" during multi-machine or single-machine rollouts.
   */
  waitForSettled?: boolean;
  /** Per-machine wait timeout in seconds (clamped to 5..30). */
  waitTimeoutSec?: number;
  /**
   * Optional already-resolved digest from image_check to avoid duplicate registry calls.
   */
  preResolved?: ResolvedImageDigest;
}

export interface PullLatestResult {
  id?: string;
  updated: boolean;
  mode?: 'machines_rolling_image';
  reason?: string;
  skippedStopped?: boolean;
  image: string;
  previousDigest?: string | null;
  digest: string;
  isMultiArch: boolean;
  updatedMachines: string[];
}

const DEFAULT_INTERVAL_SEC = 3600;
const MIN_INTERVAL_SEC = 300;
const MAX_INTERVAL_SEC = 86_400 * 7;
const DEFAULT_COOLDOWN_SEC = 3600;
const MIN_COOLDOWN_SEC = 60;
const MAX_COOLDOWN_SEC = 86_400 * 7;

function uniqueTrimmedStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

export function clampIntervalSec(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_INTERVAL_SEC;
  return Math.max(MIN_INTERVAL_SEC, Math.min(MAX_INTERVAL_SEC, Math.round(num)));
}

export function clampCooldownSec(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return DEFAULT_COOLDOWN_SEC;
  return Math.max(MIN_COOLDOWN_SEC, Math.min(MAX_COOLDOWN_SEC, Math.round(num)));
}

export function intervalToCronLabel(intervalSec: number): string {
  const mins = Math.round(intervalSec / 60);
  if (mins < 60) return `*/${Math.max(5, mins)} * * * *`;
  const hours = Math.round(intervalSec / 3600);
  if (hours <= 1) return '0 * * * *';
  if (hours < 24) return `0 */${hours} * * *`;
  return '0 0 * * *';
}

export function parseImageCheckRule(row: ImageCheckRuleRow): ImageCheckRuleSpec {
  const cond = safeJsonParse<Record<string, unknown>>(row.condition_json, {});
  const act = safeJsonParse<Record<string, unknown>>(row.action_json, {});

  const scopeType: ImageCheckScopeType = row.scope_type === 'all' ? 'all' : 'app';
  const appNames = uniqueTrimmedStrings([
    ...(Array.isArray(cond.appNames) ? cond.appNames : []),
    ...(row.scope_id ? row.scope_id.split(',') : []),
  ]);

  const rawMode = String(act.mode ?? 'notify_only');
  const mode: ImageCheckMode = rawMode === 'auto_update' ? 'auto_update' : 'notify_only';
  const channelIds = uniqueTrimmedStrings(act.channelIds);
  const intervalSec = clampIntervalSec(cond.intervalSec ?? DEFAULT_INTERVAL_SEC);
  const cooldownSec = clampCooldownSec(row.cooldown_sec ?? DEFAULT_COOLDOWN_SEC);
  const notifyOnUpdate = act.notifyOnUpdate === undefined ? true : Boolean(act.notifyOnUpdate);

  return {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    scopeType,
    appNames,
    intervalSec,
    mode,
    channelIds,
    cooldownSec,
    dryRun: Boolean(row.dry_run),
    notifyOnUpdate,
  };
}

export function validateAndNormalizeImageCheckRuleInput(input: {
  scopeType?: string;
  scopeId?: string | null;
  condition?: Record<string, unknown>;
  action?: Record<string, unknown>;
  cooldownSec?: number;
  cronExpr?: string;
  dryRun?: boolean;
}): {
  scopeType: ImageCheckScopeType;
  scopeId: string | null;
  cronExpr: string;
  condition: Record<string, unknown>;
  action: Record<string, unknown>;
  cooldownSec: number;
  dryRun: boolean;
} {
  const scopeType: ImageCheckScopeType = input.scopeType === 'all' ? 'all' : 'app';
  const cond = input.condition ?? {};
  const act = input.action ?? {};

  const appNames =
    scopeType === 'app'
      ? uniqueTrimmedStrings([
          ...(Array.isArray(cond.appNames) ? cond.appNames : []),
          ...(input.scopeId ? input.scopeId.split(',') : []),
        ])
      : [];

  const rawMode = act.mode ?? 'notify_only';
  if (rawMode !== 'notify_only' && rawMode !== 'auto_update') {
    throw new AppError('BAD_REQUEST', 'Image check rule mode must be "notify_only" or "auto_update".', 400);
  }
  const mode: ImageCheckMode = rawMode;

  // Security guard (§8/§13/§19): auto_update is OFF by default and MUST be scoped to explicit apps
  if (mode === 'auto_update') {
    if (scopeType !== 'app' || appNames.length === 0) {
      throw new AppError(
        'BAD_REQUEST',
        'Auto-update mode requires explicit app scope (scopeType="app" and at least one appName).',
        400,
      );
    }
  } else if (scopeType === 'app' && appNames.length === 0) {
    throw new AppError('BAD_REQUEST', 'Please specify at least one target app when scopeType is "app".', 400);
  }

  const intervalSec = clampIntervalSec(cond.intervalSec ?? DEFAULT_INTERVAL_SEC);
  const cooldownSec = clampCooldownSec(input.cooldownSec ?? DEFAULT_COOLDOWN_SEC);
  const channelIds = uniqueTrimmedStrings(act.channelIds);
  const notifyOnUpdate = act.notifyOnUpdate === undefined ? true : Boolean(act.notifyOnUpdate);
  const dryRun = input.dryRun === undefined ? false : Boolean(input.dryRun);

  return {
    scopeType,
    scopeId: scopeType === 'app' ? appNames[0] ?? null : null,
    cronExpr: input.cronExpr?.trim() || intervalToCronLabel(intervalSec),
    condition: {
      intervalSec,
      appNames,
    },
    action: {
      mode,
      channelIds,
      notifyOnUpdate,
    },
    cooldownSec,
    dryRun,
  };
}

const DIGEST_RE = /^([a-z0-9_+.-]+):([a-f0-9]{16,})$/i;
const SHORT_DIGEST_TAIL_LENGTH = 8;

function shortDigest(digest: string | null | undefined): string {
  const trimmed = digest?.trim();
  if (!trimmed) return 'unknown';
  const match = DIGEST_RE.exec(trimmed);
  if (match) {
    return `${match[1]}:…${match[2]!.slice(-SHORT_DIGEST_TAIL_LENGTH)}`;
  }
  return trimmed;
}

function shortenImageDigest(image: string): string {
  const trimmed = image.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) return trimmed;
  const base = trimmed.slice(0, atIdx);
  const digest = trimmed.slice(atIdx + 1);
  if (!DIGEST_RE.test(digest)) return trimmed;
  return `${base}@${shortDigest(digest)}`;
}

function shortDigestHex(digest: string | null | undefined): string | null {
  if (!digest) return null;
  const trimmed = digest.trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(':');
  const hex = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
  return hex.length > 12 ? hex.slice(0, 12) : hex;
}

function stripImageDigest(image: string): string {
  const trimmed = image.trim();
  const atIdx = trimmed.indexOf('@');
  return atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
}

function truncateTelegramError(message: string, maxLen = 500): string {
  if (message.length <= maxLen) return message;
  return `${message.slice(0, maxLen - 1)}…`;
}

export class ImageUpdateService {
  private readonly runtime: RuntimeContext;
  private readonly accounts: AccountService;
  private readonly notifications: NotificationService;
  private readonly auth?: AuthService;

  constructor(
    runtime: RuntimeContext,
    accounts: AccountService,
    notifications: NotificationService,
    auth?: AuthService,
    private readonly systemLogs?: SystemLogService,
  ) {
    this.runtime = runtime;
    this.accounts = accounts;
    this.notifications = notifications;
    this.auth = auth;
  }

  private async logDockerHubFallback(accountId: string, appName: string, details: DockerHubFallbackDetails): Promise<void> {
    await this.systemLogs?.write({
      level: details.outcome === 'resolved' ? 'info' : 'warn',
      category: 'deploy',
      message: `Docker Hub tag lookup for ${details.repository}:${details.tag}: ${details.registryHost} HTTP ${details.registryStatus}; ${details.fallbackHost} ${details.fallbackStatus === null ? details.outcome : `HTTP ${details.fallbackStatus} (${details.outcome})`}`,
      accountId,
      appName,
      details: { ...details },
    });
  }

  private async writeAuditSafe(entry: {
    actor?: { id?: string; username: string };
    action: string;
    resourceType: string;
    resourceId?: string;
    accountId?: string;
    status?: 'success' | 'failure';
    details?: Record<string, unknown>;
  }): Promise<void> {
    if (this.auth) {
      await this.auth.writeAudit({
        actor: entry.actor
          ? {
              id: entry.actor.id ?? 'system',
              username: entry.actor.username,
              email: null,
              role: 'admin',
              authType: 'api_token',
              scopes: ['*'],
            }
          : null,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId,
        accountId: entry.accountId,
        status: entry.status,
        details: entry.details,
      });
      return;
    }

    await this.runtime.db.execute(
      `INSERT INTO audit_logs (id, actor_user_id, actor_username, action, resource_type, resource_id, account_id, status, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        generateId('aud'),
        entry.actor?.id ?? null,
        entry.actor?.username ?? 'system',
        entry.action,
        entry.resourceType,
        entry.resourceId ?? null,
        entry.accountId ?? null,
        entry.status ?? 'success',
        JSON.stringify(entry.details ?? {}),
      ],
    );
  }

  /**
   * Shared pull_latest rolling image update flow used by both manual HTTP deploys
   * and automated image_check auto-update rules.
   */
  async pullLatestForApp(params: PullLatestParams): Promise<PullLatestResult> {
    const { appName, accountId } = params;
    const db = this.runtime.db;
    const deployType = params.deployType ?? 'pull_latest';
    const existing = params.idempotencyKey
      ? await db.queryOne<{
          id: string;
          account_id: string;
          app_name: string;
          deploy_type: string;
          status: string;
          image_ref: string | null;
          image_digest: string | null;
          previous_image_ref: string | null;
          previous_image_digest: string | null;
          remote_deployment_id: string | null;
          updated_at: string;
        }>(
          `SELECT id, account_id, app_name, deploy_type, status, image_ref, image_digest,
                  previous_image_ref, previous_image_digest, remote_deployment_id, updated_at
           FROM deployments WHERE idempotency_key = ?`,
          [params.idempotencyKey],
        )
      : null;
    if (existing) {
      if (existing.account_id !== accountId || existing.app_name !== appName || existing.deploy_type !== deployType) {
        throw new AppError('CONFLICT', 'The idempotency key belongs to a different deployment', 409);
      }
      if (existing.status === 'succeeded') {
        return {
          id: existing.id,
          updated: false,
          reason: 'idempotent_replay',
          image: existing.image_ref ?? '',
          previousDigest: existing.previous_image_digest,
          digest: existing.image_digest ?? '',
          isMultiArch: false,
          updatedMachines: [],
        };
      }
      if (existing.status !== 'failed') {
        throw new AppError('CONFLICT', `Deployment ${existing.id} cannot be retried in its current state`, 409);
      }
    }
    const activeTransport = params.transport ?? this.runtime.transport;
    const { client } = await this.accounts.createFlyClient(accountId, activeTransport);
    await assertNoActiveDeployment(db, client, accountId, appName, params.replace);
    const prevApp = await db.queryOne<{ current_image: string | null; current_digest: string | null; image_update_tag: string | null }>(
      'SELECT current_image, current_digest, image_update_tag FROM apps_snapshot WHERE account_id = ? AND app_name = ? LIMIT 1',
      [accountId, appName],
    );

    const machines = selectEligibleMachines((await client.listMachines(appName)).data ?? []);
    if (machines.length === 0) {
      throw new AppError('BAD_REQUEST', `App "${appName}" has no active machines to update.`, 400);
    }

    const firstMachine = machines[0] as {
      config?: { image?: string };
      image_ref?: MachineImageReference;
    };
    const currentImage = existing?.previous_image_ref ?? (firstMachine?.config?.image?.trim() || prevApp?.current_image?.trim() || '');
    if (!currentImage) {
      throw new AppError(
        'BAD_REQUEST',
        `App "${appName}" has no recorded container image; specify an explicit image reference first.`,
        400,
      );
    }

    const recordedImage = existing?.image_ref ?? recoverImageTag(
      currentImage, firstMachine.image_ref, prevApp?.current_image, prevApp?.current_digest,
    );
    const parsed = parseImageReference(recordedImage);
    const configuredTag = existing ? null : prevApp?.image_update_tag;
    const imageToCheck = configuredTag ? `${parsed.repositoryRef}:${configuredTag}` : recordedImage;

    // Only the upstream Machine can confirm that its previous update took effect.
    const machineDigests: Array<string | null> = machines.map((m) => {
      const cfg = (m.config ?? {}) as { image?: string };
      const imgRef = (m.image_ref ?? {}) as { digest?: string };
      let fromConfig: string | null = null;
      if (cfg.image) {
        try {
          fromConfig = parseImageReference(cfg.image).digest;
        } catch {
          fromConfig = null;
        }
      }
      return imgRef.digest ?? fromConfig;
    });
    const knownDigests = machineDigests.filter((d): d is string => Boolean(d));

    const resolved =
      params.preResolved ??
      (await (async () => {
        const authCtx = await this.accounts.getAccountAuthContext(accountId);
        return resolveLatestImageDigest({
          image: imageToCheck,
          transport: activeTransport,
          proxy: authCtx.proxy,
          cache: this.runtime.cache,
          bypassCache: !params.useCache,
          flyResolver: { accountId, appName, resolve: (image) => client.resolveImageForApp(appName, image, params.signal) },
          // Never leak Fly.io API token to non-Fly registries
          flyToken: parsed.registry === 'registry.fly.io' ? authCtx.token : undefined,
          registryCredentials: params.registryCredentials ?? (parsed.registry === 'docker.io' ? this.runtime.dockerHubCredentials : undefined),
          onDockerHubFallback: (details) => this.logDockerHubFallback(accountId, appName, details),
          maxResponseBytes: this.runtime.budget.maxResponseBytes,
          signal: params.signal,
          currentDigests: knownDigests,
        });
      })());

    if (resolved.registry !== parsed.registry || resolved.repository !== parsed.repository || resolved.tag !== (configuredTag ?? parsed.tag)) {
      throw new AppError('CONFLICT', 'The configured image or tag changed during the update check. Try again.', 409);
    }

    if (existing && (!existing.image_ref || existing.image_digest !== resolved.digest)) {
      throw new AppError('CONFLICT', 'The idempotency key targets a different image digest', 409);
    }
    const pendingMachines = machines.filter((_, index) => !isDigestUpToDate(machineDigests[index], resolved));
    const allUpToDate = pendingMachines.length === 0;

    if (allUpToDate && !existing) {
      await this.writeAuditSafe({
        actor: params.actor ?? { username: params.triggeredBy },
        action: 'deployment.pull_latest_noop',
        resourceType: 'app',
        resourceId: appName,
        accountId,
        details: {
          image: currentImage,
          digest: resolved.digest,
          isMultiArch: resolved.isMultiArch,
          reason: 'already latest',
        },
      });

      return {
        updated: false,
        reason: 'already latest',
        image: currentImage,
        digest: resolved.digest,
        isMultiArch: resolved.isMultiArch,
        updatedMachines: [],
      };
    }

    // Respect user-stopped / auto-stop state during automated background updates
    if (params.respectStoppedState && !allUpToDate) {
      const hasRunningMachine = machines.some((m) => {
        const st = String(m.state ?? '').toLowerCase();
        return st === 'started' || st === 'starting';
      });
      if (!hasRunningMachine) {
        await this.writeAuditSafe({
          actor: params.actor ?? { username: params.triggeredBy },
          action: 'deployment.pull_latest_skipped_stopped',
          resourceType: 'app',
          resourceId: appName,
          accountId,
          details: {
            image: currentImage,
            digest: resolved.digest,
            reason: 'all machines stopped or suspended',
          },
        });
        return {
          updated: false,
          skippedStopped: true,
          reason: 'app_stopped',
          image: currentImage,
          digest: resolved.digest,
          isMultiArch: resolved.isMultiArch,
          updatedMachines: [],
        };
      }
    }

    const depId = existing?.id ?? generateId('dep');
    const now = nowIso();
    const targetImage = existing?.image_ref ?? resolved.deploymentImage ?? buildPinnedImageRef({ ...parsed, tag: resolved.tag }, resolved.digest);
    const previousDigest = existing ? existing.previous_image_digest : prevApp?.current_digest ?? knownDigests[0] ?? null;
    const claimGuard = `(? = 1 OR NOT EXISTS (
      SELECT 1 FROM deployments WHERE account_id = ? AND app_name = ? AND status IN ('pending', 'running')
    ))`;
    const claimParams = [params.replace ? 1 : 0, accountId, appName];
    const claim = existing
      ? await db.execute(
          `UPDATE deployments SET status = 'running', error_message = NULL, finished_at = NULL, updated_at = ?
           WHERE id = ? AND status = 'failed' AND updated_at = ? AND ${claimGuard}`,
          [now, existing.id, existing.updated_at, ...claimParams],
        )
      : await db.execute(
          `INSERT INTO deployments (
             id, account_id, app_name, remote_deployment_id, deploy_type, status, source_ref,
             image_ref, image_digest, previous_image_ref, previous_image_digest, triggered_by, idempotency_key, started_at, updated_at
           ) SELECT ?, ?, ?, NULL, ?, 'running', NULL, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${claimGuard}
           ON CONFLICT(idempotency_key) DO NOTHING`,
          [
            depId, accountId, appName, deployType, targetImage, resolved.digest, prevApp?.current_image ?? currentImage,
            previousDigest, params.triggeredBy, params.idempotencyKey ?? null, now, now, ...claimParams,
          ],
        );
    if (!claim.changes) {
      throw new AppError('CONFLICT', `Another deployment is already in progress for ${appName}`, 409);
    }

    const updatedMachines: string[] = [];
    const previousMachineIds = existing?.remote_deployment_id?.startsWith('machines:')
      ? existing.remote_deployment_id.slice('machines:'.length).split(',').filter(Boolean)
      : [];
    const completedMachines = () => [...new Set([...previousMachineIds, ...updatedMachines])];
    const waitTimeoutSec = Math.max(
      5,
      Math.min(30, Math.round(params.waitTimeoutSec ?? (machines.length > 4 ? 10 : 15))),
    );
    if (this.runtime.capabilities.runtime === 'cloudflare') {
      const estimatedCalls = pendingMachines.length * (params.waitForSettled ? 5 : 3);
      if (estimatedCalls > 34) {
        const err = new AppError(
          'BUDGET_EXCEEDED',
          `Rolling update across ${pendingMachines.length} pending machines exceeds the Cloudflare Worker subrequest budget. Use Docker Standalone or Fly CLI for large rollouts.`,
          429,
        );
        const failedAt = nowIso();
        await db.execute(
          `UPDATE deployments SET status = 'failed', error_message = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
          [err.message, failedAt, failedAt, depId],
        );
        throw err;
      }
    }
    try {
      for (let i = 0; i < pendingMachines.length; i++) {
        const m = pendingMachines[i]!;
        const mId = String(m.id ?? '');
        const cfg = (m.config ?? {}) as Record<string, unknown>;
        if (!mId) continue;
        const mState = String(m.state ?? '').toLowerCase();
        const skipLaunch =
          Boolean(params.respectStoppedState) && (mState === 'stopped' || mState === 'suspended');

        let nonce: string | undefined;
        let updatedInstanceId: string | undefined;
        try {
          const lease = await client.acquireLease(appName, mId, 30);
          nonce = lease.data.data?.nonce;
          const updateRes = await client.updateMachine(
            appName,
            mId,
            {
              region: typeof m.region === 'string' ? m.region : undefined,
              ...(skipLaunch ? { skip_launch: true } : {}),
              config: { ...cfg, image: targetImage },
            },
            nonce,
          );
          updatedInstanceId = typeof updateRes.data?.instance_id === 'string' ? updateRes.data.instance_id : undefined;
          updatedMachines.push(mId);
        } finally {
          if (nonce) {
            await client.releaseLease(appName, mId, nonce).catch(() => {});
          }
        }
        if (params.waitForSettled && !skipLaunch) {
          const waitRes = await client.waitMachine(appName, mId, 'settled', updatedInstanceId, waitTimeoutSec);
          assertMachineSettledState(mId, waitRes.data, 'started');
        }
      }

      // On retry, verify already-updated machines actually settled as started rather than assuming success from digest alone.
      if (existing && params.waitForSettled) {
        const pendingSet = new Set(pendingMachines);
        for (const m of machines) {
          if (pendingSet.has(m)) continue;
          const mId = String(m.id ?? '');
          if (!mId) continue;
          const mState = String(m.state ?? '').trim().toLowerCase();
          if (Boolean(params.respectStoppedState) && (mState === 'stopped' || mState === 'suspended')) {
            continue;
          }
          if (mState === 'failed' || mState === 'destroyed' || mState === 'archived') {
            assertMachineSettledState(mId, { state: mState }, 'started');
          }
          if (mState !== 'started') {
            const instanceId = typeof m.instance_id === 'string' ? m.instance_id : undefined;
            const waitRes = await client.waitMachine(appName, mId, 'settled', instanceId, waitTimeoutSec);
            assertMachineSettledState(mId, waitRes.data, 'started');
          }
        }
      }

      const finishedAt = nowIso();
      await db.batch([
        {
          sql: `UPDATE deployments SET status = 'succeeded', remote_deployment_id = ?, error_message = NULL,
                  finished_at = ?, updated_at = ? WHERE id = ?`,
          params: [`machines:${completedMachines().join(',')}`, finishedAt, finishedAt, depId],
        },
        {
          sql: 'UPDATE apps_snapshot SET current_image = ?, current_digest = ?, updated_at = ? WHERE account_id = ? AND app_name = ?',
          params: [targetImage, resolved.digest, finishedAt, accountId, appName],
        },
        ...completedMachines().map((id) => ({
          sql: `UPDATE machines_snapshot SET image_ref = ?, image_digest = ?, updated_at = ?
                WHERE account_id = ? AND app_name = ? AND machine_id = ?`,
          params: [targetImage, resolved.digest, finishedAt, accountId, appName, id],
        })),
      ]);
    } catch (err) {
      const errMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
      const failedAt = nowIso();
      const done = completedMachines();
      await db.batch([
        {
          sql: `UPDATE deployments SET status = 'failed', remote_deployment_id = ?, error_message = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
          params: [done.length > 0 ? `machines:${done.join(',')}` : null, errMsg, failedAt, failedAt, depId],
        },
        ...done.map((id) => ({
          sql: `UPDATE machines_snapshot SET image_ref = ?, image_digest = ?, updated_at = ?
                WHERE account_id = ? AND app_name = ? AND machine_id = ?`,
          params: [targetImage, resolved.digest, failedAt, accountId, appName, id],
        })),
      ]);
      await this.writeAuditSafe({
        actor: params.actor ?? { username: params.triggeredBy },
        action: 'deployment.pull_latest',
        resourceType: 'app',
        resourceId: appName,
        accountId,
        status: 'failure',
        details: { depId, image: targetImage, digest: resolved.digest, updatedMachines, error: errMsg },
      });
      throw err;
    }

    await this.runtime.cache.delete('overview:summary');

    await this.writeAuditSafe({
      actor: params.actor ?? { username: params.triggeredBy },
      action: 'deployment.pull_latest',
      resourceType: 'app',
      resourceId: appName,
      accountId,
      details: {
        depId,
        image: targetImage,
        previousDigest,
        digest: resolved.digest,
        isMultiArch: resolved.isMultiArch,
        updatedMachines,
      },
    });

    return {
      id: depId,
      updated: updatedMachines.length > 0,
      mode: 'machines_rolling_image',
      ...(allUpToDate ? { reason: 'already latest' } : {}),
      image: targetImage,
      previousDigest,
      digest: resolved.digest,
      isMultiArch: resolved.isMultiArch,
      updatedMachines,
    };
  }

  /**
   * Execute an image_check automation rule: check enabled accounts' apps_snapshot
   * against remote OCI/Fly registry digests and notify or auto-update per rule policy.
   */
  async runImageCheckRule(ruleId: string): Promise<ImageCheckRuleRunSummary | { skipped: true; reason: string }> {
    const row = await this.runtime.db.queryOne<ImageCheckRuleRow>(
      `SELECT * FROM automation_rules WHERE id = ? AND rule_type = 'auto_image_update' LIMIT 1`,
      [ruleId],
    );
    if (!row) {
      return { skipped: true, reason: `Image check rule ${ruleId} not found` };
    }

    const rule = parseImageCheckRule(row);
    if (!rule.enabled) {
      return { skipped: true, reason: `Image check rule ${ruleId} is disabled` };
    }

    // Security double-check: auto_update is only permitted when explicitly enabled, not dry_run,
    // and explicitly restricted to scopeType='app' with concrete appNames.
    const canAutoUpdate =
      rule.mode === 'auto_update' &&
      !rule.dryRun &&
      rule.scopeType === 'app' &&
      rule.appNames.length > 0;
    const effectiveMode: ImageCheckMode = canAutoUpdate ? 'auto_update' : 'notify_only';

    const runtimeMaxApps = this.runtime.capabilities.runtime === 'cloudflare' ? 6 : 50;
    const maxApps = Math.max(1, Math.min(this.runtime.budget.maxRecordsPerBatch, runtimeMaxApps));
    const allowedAppsSet = rule.scopeType === 'app' ? new Set(rule.appNames) : null;
    const scope = allowedAppsSet ? JSON.stringify([...allowedAppsSet].sort()) : null;
    const previous = safeJsonParse<{ scanScope?: string | null; nextAppId?: string } | null>(row.last_result, null);
    const cursor = previous?.scanScope === scope ? previous?.nextAppId ?? '' : '';
    const apps = await this.runtime.db.query<{
      id: string;
      account_id: string;
      app_name: string;
      current_image: string | null;
      current_digest: string | null;
      image_update_tag: string | null;
      running_machine_count: number;
    }>(
      `SELECT s.id, s.account_id, s.app_name, s.current_image, s.current_digest, s.image_update_tag, s.running_machine_count
       FROM apps_snapshot s
       JOIN accounts a ON a.id = s.account_id
       WHERE a.enabled = 1 AND s.id > ?
         AND (? IS NULL OR s.app_name IN (SELECT value FROM json_each(?)))
       ORDER BY s.id
       LIMIT ?`,
      [cursor, scope, scope, maxApps + 1],
    );

    const targetApps = apps.slice(0, maxApps);

    const items: ImageCheckAppOutcome[] = [];
    let updatesFound = 0;
    let updatedCount = 0;
    let notifiedCount = 0;
    let suppressedCount = 0;
    let unsupportedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let notificationFailedCount = 0;

    // Cache auth contexts, Fly clients, and resolved digests per account during this run
    const authCtxCache = new Map<string, Awaited<ReturnType<AccountService['getAccountAuthContext']>>>();
    const flyClientCache = new Map<string, Awaited<ReturnType<AccountService['createFlyClient']>>['client']>();
    const runDigestCache = new Map<string, ResolvedImageDigest>();

    const isCloudflare = this.runtime.capabilities.runtime === 'cloudflare';
    let remainingSubrequests = WORKER_IMAGE_CHECK_SUBREQUESTS;
    const baseTransport = this.runtime.transport;
    const budgetedTransport: AccountTransport = isCloudflare
      ? {
          supportedProtocols: baseTransport.supportedProtocols,
          testProxy: baseTransport.testProxy.bind(baseTransport),
          request: (req) => baseTransport.request({
            ...req,
            reserveSubrequests: (count) => {
              if (count > remainingSubrequests) throw new ImageCheckSubrequestBudgetError();
              remainingSubrequests -= count;
            },
          }),
        }
      : baseTransport;

    // Pre-fetch machines_snapshot in chunks to avoid N+1 SQL queries per app
    const machinesByAppKey = new Map<string, Array<{ image_digest: string | null; image_ref: string | null }>>();
    const uniqueAppNames = Array.from(new Set(targetApps.map((a) => a.app_name)));
    for (let offset = 0; offset < uniqueAppNames.length; offset += 50) {
      const chunk = uniqueAppNames.slice(offset, offset + 50);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = await this.runtime.db.query<{
        account_id: string;
        app_name: string;
        image_digest: string | null;
        image_ref: string | null;
      }>(
        `SELECT account_id, app_name, image_digest, image_ref FROM machines_snapshot WHERE app_name IN (${placeholders})`,
        chunk,
      );
      for (const m of rows) {
        const key = `${m.account_id}\0${m.app_name}`;
        let list = machinesByAppKey.get(key);
        if (!list) {
          list = [];
          machinesByAppKey.set(key, list);
        }
        list.push({ image_digest: m.image_digest, image_ref: m.image_ref });
      }
    }

    const startedAt = Date.now();
    const timeBudgetMs = Math.max(5_000, this.runtime.budget.maxTaskExecutionMs - 2_000);
    let processedApps = 0;
    let lastProcessedAppId: string | undefined;
    let budgetExhausted = false;

    for (const app of targetApps) {
      if (
        processedApps > 0 &&
        (Date.now() - startedAt >= timeBudgetMs || (isCloudflare && remainingSubrequests < WORKER_MIN_SUBREQUESTS_PER_APP))
      ) {
        budgetExhausted = true;
        break;
      }

      const currentImage = app.current_image?.trim() || '';
      if (!currentImage) {
        skippedCount++;
        items.push({
          appName: app.app_name,
          accountId: app.account_id,
          image: null,
          currentDigest: app.current_digest,
          latestDigest: null,
          updateAvailable: false,
          status: 'skipped_no_image',
          message: 'No container image recorded in apps_snapshot.',
        });
        processedApps++;
        lastProcessedAppId = app.id;
        continue;
      }

      // Collect known digests from apps_snapshot + pre-fetched machines_snapshot (zero upstream calls)
      const machineRows = machinesByAppKey.get(`${app.account_id}\0${app.app_name}`) ?? [];
      const localDigests: string[] = [];
      for (const m of machineRows) {
        let d = m.image_digest?.trim() || null;
        if (!d && m.image_ref) {
          try {
            d = parseImageReference(m.image_ref).digest;
          } catch {
            d = null;
          }
        }
        if (d) localDigests.push(d);
      }
      if (localDigests.length === 0 && app.current_digest?.trim()) {
        localDigests.push(app.current_digest.trim());
      }

      let appBudgetExceeded = false;
      try {
        const parsed = parseImageReference(currentImage);
        let authCtx = authCtxCache.get(app.account_id);
        if (!authCtx) {
          authCtx = await this.accounts.getAccountAuthContext(app.account_id);
          authCtxCache.set(app.account_id, authCtx);
        }
        let flyClient = flyClientCache.get(app.account_id);
        if (!flyClient) {
          flyClient = (await this.accounts.createFlyClient(app.account_id, budgetedTransport)).client;
          flyClientCache.set(app.account_id, flyClient);
        }

        const targetImageRef = app.image_update_tag ? `${parsed.repositoryRef}:${app.image_update_tag}` : currentImage;
        const proxyKey = authCtx.proxy?.id ?? '';
        const runCacheKey = parsed.registry === 'registry.fly.io'
          ? `${app.account_id}\0${app.app_name}\0${proxyKey}\0${targetImageRef}`
          : `${app.account_id}\0${proxyKey}\0${targetImageRef}`;
        const cachedInRun = runDigestCache.get(runCacheKey);
        const canReuseCached = Boolean(
          cachedInRun &&
          (!cachedInRun.isMultiArch ||
            cachedInRun.platformDigests.length > 0 ||
            (localDigests.length > 0 && localDigests.every((d) => isDigestUpToDate(d, cachedInRun)))),
        );
        const resolved = canReuseCached
          ? cachedInRun!
          : await resolveLatestImageDigest({
              image: targetImageRef,
              transport: budgetedTransport,
              proxy: authCtx.proxy,
              cache: this.runtime.cache,
              bypassCache: true,
              writeCache: false,
              flyResolver: {
                accountId: app.account_id,
                appName: app.app_name,
                resolve: (image) => flyClient.resolveImageForApp(app.app_name, image),
              },
              flyToken: parsed.registry === 'registry.fly.io' ? authCtx.token : undefined,
              registryCredentials: parsed.registry === 'docker.io' ? this.runtime.dockerHubCredentials : undefined,
              onDockerHubFallback: (details) => this.logDockerHubFallback(app.account_id, app.app_name, details),
              maxResponseBytes: this.runtime.budget.maxResponseBytes,
              currentDigests: localDigests,
            });
        if (!canReuseCached) {
          runDigestCache.set(runCacheKey, resolved);
        }

        const upToDate =
          localDigests.length > 0 && localDigests.every((d) => isDigestUpToDate(d, resolved));
        const idempotencyKey = effectiveMode === 'auto_update' && allowedAppsSet?.has(app.app_name)
          ? `auto_img:${rule.id}:${app.app_name}:${resolved.digest}`
          : null;
        // A partial rollout can have changed the only Machine present in the local snapshot.
        const failedRollout = upToDate && idempotencyKey && await this.runtime.db.queryOne(
          `SELECT id FROM deployments WHERE account_id = ? AND app_name = ? AND idempotency_key = ? AND status = 'failed'`,
          [app.account_id, app.app_name, idempotencyKey],
        );

        if (upToDate && !failedRollout) {
          items.push({
            appName: app.app_name,
            accountId: app.account_id,
            image: currentImage,
            currentDigest: app.current_digest ?? localDigests[0] ?? null,
            latestDigest: resolved.digest,
            isMultiArch: resolved.isMultiArch,
            updateAvailable: false,
            status: 'up_to_date',
          });
          continue;
        }

        updatesFound++;
        const currentDigestDisplay = app.current_digest ?? localDigests[0] ?? null;
        const currentDigestText = shortDigest(currentDigestDisplay);
        const latestDigestText = shortDigest(resolved.digest);
        const currentDigestHex = shortDigestHex(currentDigestDisplay);
        const latestDigestHex = shortDigestHex(resolved.digest) ?? latestDigestText;
        const currentImageDisplay = stripImageDigest(currentImage);
        const dedupKey = `image_update:${app.app_name}:${resolved.digest}`;

        if (idempotencyKey) {
          try {
            const deployRes = await this.pullLatestForApp({
              appName: app.app_name,
              accountId: app.account_id,
              deployType: 'pull_latest',
              triggeredBy: `automation:${rule.id}`,
              actor: { id: rule.id, username: `automation:${rule.name}` },
              idempotencyKey,
              useCache: true,
              respectStoppedState: true,
              preResolved: resolved,
              transport: budgetedTransport,
            });

            if (deployRes.skippedStopped) {
              skippedCount++;
              const ntf = await this.notifications.dispatch({
                eventType: 'image.update_available',
                severity: 'info',
                title: `New image detected for ${app.app_name} (auto-update skipped: app stopped)`,
                body: `Image: ${shortenImageDigest(currentImage)}\nCurrent: ${currentDigestText}\nLatest: ${latestDigestText}\nSkipped auto-update to respect stopped/auto-stop state.`,
                telegram: {
                  icon: '⏭️',
                  heading: '已跳过自动更新',
                  fields: [
                    { label: '应用', value: app.app_name, code: true },
                    { label: '镜像', value: currentImageDisplay, code: true },
                    { label: '摘要', from: currentDigestHex, to: latestDigestHex },
                    { label: '原因', value: '应用当前已停止，保留停止/自动停止状态' },
                    { label: '规则', value: rule.name, code: true },
                  ],
                },
                dedupKey: `${dedupKey}:stopped`,
                accountId: app.account_id,
                channelIds: rule.channelIds,
                preferTelegram: true,
                cooldownOverrideSec: rule.cooldownSec,
              });
              if (ntf.failed > 0) notificationFailedCount += ntf.failed;
              items.push({
                appName: app.app_name,
                accountId: app.account_id,
                image: currentImage,
                currentDigest: currentDigestDisplay,
                latestDigest: resolved.digest,
                isMultiArch: resolved.isMultiArch,
                updateAvailable: true,
                status: 'skipped_stopped',
                notification: {
                  sent: ntf.sent,
                  suppressed: ntf.suppressed,
                  failed: ntf.failed,
                  errors: ntf.errors.map((e) => e.message),
                },
                message: 'Skipped auto-update because all machines are stopped or suspended.',
              });
              continue;
            }

            if (deployRes.updated) {
              updatedCount++;
            }

            let ntfSummary: ImageCheckAppOutcome['notification'];
            if (rule.notifyOnUpdate && deployRes.updated) {
              const ntf = await this.notifications.dispatch({
                eventType: 'image.auto_updated',
                severity: 'info',
                title: `Auto-updated ${app.app_name} to latest image`,
                body: `Image: ${shortenImageDigest(deployRes.image || currentImage)}\nPrevious: ${currentDigestText}\nLatest: ${latestDigestText}\nMachines updated: ${deployRes.updatedMachines.length}`,
                telegram: {
                  icon: '✅',
                  heading: '自动更新完成',
                  fields: [
                    { label: '应用', value: app.app_name, code: true },
                    { label: '镜像', value: stripImageDigest(deployRes.image || currentImage), code: true },
                    { label: '摘要', from: currentDigestHex, to: latestDigestHex },
                    { label: '机器', value: `已更新 ${deployRes.updatedMachines.length} 台` },
                    { label: '规则', value: rule.name, code: true },
                  ],
                },
                dedupKey: `${dedupKey}:updated`,
                accountId: app.account_id,
                channelIds: rule.channelIds,
                preferTelegram: true,
                cooldownOverrideSec: rule.cooldownSec,
              });
              if (ntf.sent > 0) notifiedCount++;
              if (ntf.suppressed > 0 && ntf.sent === 0) suppressedCount++;
              if (ntf.failed > 0) notificationFailedCount += ntf.failed;
              ntfSummary = {
                sent: ntf.sent,
                suppressed: ntf.suppressed,
                failed: ntf.failed,
                errors: ntf.errors.map((e) => e.message),
              };
            }

            items.push({
              appName: app.app_name,
              accountId: app.account_id,
              image: deployRes.image || currentImage,
              currentDigest: currentDigestDisplay,
              latestDigest: resolved.digest,
              isMultiArch: resolved.isMultiArch,
              updateAvailable: true,
              status: deployRes.updated ? 'updated' : 'up_to_date',
              deploymentId: deployRes.id ?? null,
              notification: ntfSummary,
              message: deployRes.reason,
            });
          } catch (deployErr) {
            if (deployErr instanceof ImageCheckSubrequestBudgetError || (deployErr instanceof AppError && deployErr.code === 'BUDGET_EXCEEDED')) {
              throw deployErr;
            }
            if (deployErr instanceof AppError && deployErr.code === 'CONFLICT') {
              skippedCount++;
              items.push({
                appName: app.app_name,
                accountId: app.account_id,
                image: currentImage,
                currentDigest: currentDigestDisplay,
                latestDigest: resolved.digest,
                isMultiArch: resolved.isMultiArch,
                updateAvailable: true,
                status: 'skipped_conflict',
                message: redactSensitiveText(deployErr.message),
              });
              continue;
            }

            failedCount++;
            const errMsg = redactSensitiveText(deployErr instanceof Error ? deployErr.message : String(deployErr));
            const ntf = await this.notifications.dispatch({
              eventType: 'image.auto_update_failed',
              severity: 'warning',
              title: `Auto-update failed for ${app.app_name}`,
              body: `Image: ${shortenImageDigest(currentImage)}\nTarget digest: ${latestDigestText}\nError: ${errMsg}`,
              telegram: {
                icon: '⚠️',
                heading: '自动更新失败',
                fields: [
                  { label: '应用', value: app.app_name, code: true },
                  { label: '镜像', value: currentImageDisplay, code: true },
                  { label: '目标摘要', value: latestDigestHex, code: true },
                  { label: '规则', value: rule.name, code: true },
                  { label: '错误', value: truncateTelegramError(errMsg), code: true },
                ],
              },
              dedupKey: `${dedupKey}:failed`,
              accountId: app.account_id,
              channelIds: rule.channelIds,
              preferTelegram: true,
              cooldownOverrideSec: rule.cooldownSec,
            });
            if (ntf.failed > 0) notificationFailedCount += ntf.failed;

            items.push({
              appName: app.app_name,
              accountId: app.account_id,
              image: currentImage,
              currentDigest: currentDigestDisplay,
              latestDigest: resolved.digest,
              isMultiArch: resolved.isMultiArch,
              updateAvailable: true,
              status: 'update_failed',
              notification: {
                sent: ntf.sent,
                suppressed: ntf.suppressed,
                failed: ntf.failed,
                errors: ntf.errors.map((e) => e.message),
              },
              message: errMsg,
            });
          }
        } else {
          // Notify-only branch (default)
          const ntf = await this.notifications.dispatch({
            eventType: 'image.update_available',
            severity: 'info',
            title: `Image update available for ${app.app_name}`,
            body: `Image: ${shortenImageDigest(currentImage)}\nCurrent: ${currentDigestText}\nLatest: ${latestDigestText}\nRule: ${rule.name}`,
            telegram: {
              icon: '🔔',
              heading: '发现镜像更新',
              fields: [
                { label: '应用', value: app.app_name, code: true },
                { label: '镜像', value: currentImageDisplay, code: true },
                { label: '摘要', from: currentDigestHex, to: latestDigestHex },
                { label: '规则', value: rule.name, code: true },
              ],
            },
            dedupKey,
            accountId: app.account_id,
            channelIds: rule.channelIds,
            preferTelegram: true,
            cooldownOverrideSec: rule.cooldownSec,
          });

          if (ntf.failed > 0) {
            notificationFailedCount += ntf.failed;
          }

          let itemStatus: ImageCheckAppOutcome['status'] = 'notified';
          if (ntf.sent > 0) {
            notifiedCount++;
            itemStatus = ntf.failed > 0 ? 'notification_failed' : 'notified';
          } else if (ntf.failed > 0) {
            itemStatus = 'notification_failed';
          } else if (ntf.suppressed > 0) {
            suppressedCount++;
            itemStatus = 'notified_suppressed';
          }

          items.push({
            appName: app.app_name,
            accountId: app.account_id,
            image: currentImage,
            currentDigest: currentDigestDisplay,
            latestDigest: resolved.digest,
            isMultiArch: resolved.isMultiArch,
            updateAvailable: true,
            status: itemStatus,
            notification: {
              sent: ntf.sent,
              suppressed: ntf.suppressed,
              failed: ntf.failed,
              errors: ntf.errors.map((e) => e.message),
            },
            message:
              ntf.failed > 0
                ? `Notification delivery failed: ${ntf.errors.map((e) => e.message).join('; ')}`
                : undefined,
          });
        }
      } catch (err) {
        if (err instanceof ImageCheckSubrequestBudgetError || (err instanceof AppError && err.code === 'BUDGET_EXCEEDED')) {
          appBudgetExceeded = true;
          budgetExhausted = true;
          break;
        }
        const errMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
        if (err instanceof AppError && err.code === 'UNSUPPORTED_CAPABILITY') {
          unsupportedCount++;
          items.push({
            appName: app.app_name,
            accountId: app.account_id,
            image: currentImage,
            currentDigest: app.current_digest,
            latestDigest: null,
            updateAvailable: false,
            status: 'unsupported',
            message: errMsg,
          });
        } else {
          failedCount++;
          items.push({
            appName: app.app_name,
            accountId: app.account_id,
            image: currentImage,
            currentDigest: app.current_digest,
            latestDigest: null,
            updateAvailable: false,
            status: 'error',
            message: errMsg,
          });
        }
      } finally {
        if (!appBudgetExceeded) {
          processedApps++;
          lastProcessedAppId = app.id;
        }
      }
    }

    const checkedAt = nowIso();
    const totalErrors = failedCount + notificationFailedCount;
    const status: ImageCheckRuleRunSummary['status'] =
      totalErrors === 0
        ? 'succeeded'
        : processedApps > 0 && failedCount === processedApps
          ? 'failed'
          : 'partial_error';

    const summary: ImageCheckRuleRunSummary = {
      ruleId: rule.id,
      ruleName: rule.name,
      mode: rule.mode,
      effectiveMode,
      checkedAt,
      checkedCount: processedApps,
      updatesFound,
      updatedCount,
      notifiedCount,
      suppressedCount,
      unsupportedCount,
      skippedCount,
      failedCount,
      notificationFailedCount,
      status,
      items,
    };

    const nextAppId = budgetExhausted
      ? (lastProcessedAppId ?? (cursor || undefined))
      : (apps.length > maxApps ? targetApps.at(-1)?.id : undefined);

    await this.runtime.db.execute(
      `UPDATE automation_rules
       SET last_run_at = ?, last_status = ?, last_result = ?, updated_at = ?
       WHERE id = ?`,
      [checkedAt, status, JSON.stringify({
        ...summary,
        scanScope: scope,
        nextAppId,
      }), checkedAt, rule.id],
    );

    await this.writeAuditSafe({
      actor: { id: rule.id, username: `automation:${rule.name}` },
      action: 'automation.image_check',
      resourceType: 'automation_rule',
      resourceId: rule.id,
      status: status === 'failed' ? 'failure' : 'success',
      details: {
        ruleName: rule.name,
        effectiveMode,
        checkedCount: summary.checkedCount,
        updatesFound,
        updatedCount,
        notifiedCount,
        suppressedCount,
        unsupportedCount,
        failedCount,
        notificationFailedCount,
      },
    });

    return summary;
  }
}
