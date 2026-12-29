import {
  AppError,
  generateId,
  nowIso,
  sha256Hex,
  type AccountTransport,
  type BatchStatement,
  type RuntimeContext,
} from '@fly-monitor/shared';
import type { AccountService } from './accounts.js';
import type { ResourceBudgetManager } from './budget.js';
import { selectEligibleMachines } from './deployment-state.js';
import { recoverImageTag, type MachineImageReference } from './registry.js';
import type { SystemLogService } from './system-logs.js';

export interface SyncAccountResult {
  accountId: string;
  orgsSynced: number;
  appsSynced: number;
  appsDeleted: number;
  machinesSynced: number;
  machinesDeleted: number;
  volumesSynced: number;
  volumesDeleted: number;
  dbWritesSkipped: number;
  errors: string[];
  partial: boolean;
}

interface SyncCursor {
  org_slug: string;
  next_app_name: string | null;
}

// Leave headroom in the Workers Free allowance of 50 external subrequests.
const WORKER_SYNC_SUBREQUESTS = 45;
class SyncSubrequestBudgetError extends AppError {
  constructor() {
    super('BUDGET_EXCEEDED', 'Account sync has reached its outbound request budget', 429);
  }
}

const SENSITIVE_ENV_KEY_RE = /(?:pass|pwd|secret|token|key|private|credential|auth)/i;

function sanitizeMachineConfigForSnapshot(cfg: Record<string, unknown>): Record<string, unknown> {
  const env = cfg.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    return cfg;
  }
  const safeEnv: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    safeEnv[k] = SENSITIVE_ENV_KEY_RE.test(k) ? '[REDACTED]' : v;
  }
  return { ...cfg, env: safeEnv };
}

export class ResourceSyncEngine {
  private readonly runtime: RuntimeContext;
  private readonly accounts: AccountService;
  private readonly budget: ResourceBudgetManager;
  private readonly systemLogs?: SystemLogService;

  constructor(
    runtime: RuntimeContext,
    accounts: AccountService,
    budget: ResourceBudgetManager,
    systemLogs?: SystemLogService,
  ) {
    this.runtime = runtime;
    this.accounts = accounts;
    this.budget = budget;
    this.systemLogs = systemLogs;
  }

  async syncAccount(accountId: string): Promise<SyncAccountResult> {
    return this.budget.withConcurrency(
      `sync:${accountId}`,
      this.runtime.budget.maxAccountConcurrency,
      async () => {
        const result: SyncAccountResult = {
          accountId,
          orgsSynced: 0,
          appsSynced: 0,
          appsDeleted: 0,
          machinesSynced: 0,
          machinesDeleted: 0,
          volumesSynced: 0,
          volumesDeleted: 0,
          dbWritesSkipped: 0,
          errors: [],
          partial: false,
        };

        let remainingSubrequests = WORKER_SYNC_SUBREQUESTS;
        const baseTransport = this.runtime.transport;
        const transport: AccountTransport = this.runtime.capabilities.runtime === 'cloudflare'
          ? {
              supportedProtocols: baseTransport.supportedProtocols,
              testProxy: baseTransport.testProxy.bind(baseTransport),
              request: (req) => baseTransport.request({
                ...req,
                reserveSubrequests: (count) => {
                  if (count > remainingSubrequests) throw new SyncSubrequestBudgetError();
                  remainingSubrequests -= count;
                },
              }),
            }
          : baseTransport;
        const { client, account } = await this.accounts.createFlyClient(accountId, transport);
        if (!account.enabled) {
          result.errors.push('Account is disabled');
          await this.systemLogs?.warn('sync', `Skipped sync for disabled account "${account.name}"`, {
            accountId,
          });
          return result;
        }

        const listOrganizations = () => this.runtime.db.query<{ id: string; fly_org_slug: string }>(
          `SELECT o.id, o.fly_org_slug
           FROM account_organizations ao
           JOIN organizations o ON o.id = ao.organization_id
           WHERE ao.account_id = ?
           ORDER BY o.fly_org_slug COLLATE BINARY`,
          [accountId],
        );
        const progress = await this.runtime.db.queryOne<{
          generation: string;
          org_slug: string | null;
          next_app_name: string | null;
          scan_error: string | null;
        }>('SELECT generation, org_slug, next_app_name, scan_error FROM account_sync_progress WHERE account_id = ?', [accountId]);

        let orgs = await listOrganizations();
        if (orgs.length === 0) {
          try {
            await this.accounts.verifyAccount(accountId, transport);
            orgs = await listOrganizations();
          } catch (err) {
            result.errors.push(err instanceof Error ? err.message : String(err));
            return result;
          }
        }

        let apiCalls = 0;
        let hasSnapshotWrites = false;
        const maxCalls = this.runtime.budget.maxApiRequestsPerTask;
        let next: SyncCursor | null = null;
        orgLoop: for (const org of orgs) {
          if (progress?.org_slug && org.fly_org_slug < progress.org_slug) continue;
          next = {
            org_slug: org.fly_org_slug,
            next_app_name: org.fly_org_slug === progress?.org_slug ? progress.next_app_name : null,
          };
          if (apiCalls >= maxCalls || remainingSubrequests < 3) break;
          try {
            apiCalls++;
            const appsRes = await client.listApps(org.fly_org_slug);
            result.orgsSynced++;
            const remoteApps = appsRes.data.apps ?? [];
            const apps = remoteApps
              .filter((app) => next?.next_app_name == null || app.name >= next.next_app_name)
              .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

            // Reconcile deleted apps: remove local snapshots that no longer exist in Fly.io for this org
            const remoteAppNames = new Set(remoteApps.map((a) => a.name));
            const localApps = await this.runtime.db.query<{ id: string; app_name: string }>(
              'SELECT id, app_name FROM apps_snapshot WHERE org_slug = ?',
              [org.fly_org_slug],
            );
            const staleApps = localApps.filter((staleApp) => !remoteAppNames.has(staleApp.app_name));
            if (staleApps.length > 0) {
              const staleWrites: BatchStatement[] = [];
              for (const staleApp of staleApps) {
                staleWrites.push(
                  {
                    sql: 'DELETE FROM machines_snapshot WHERE app_snapshot_id = ? OR app_name = ?',
                    params: [staleApp.id, staleApp.app_name],
                  },
                  {
                    sql: 'DELETE FROM volumes_snapshot WHERE app_name = ?',
                    params: [staleApp.app_name],
                  },
                  {
                    sql: 'DELETE FROM apps_snapshot WHERE id = ?',
                    params: [staleApp.id],
                  },
                );
              }
              await this.runtime.db.batch(staleWrites);
              this.budget.recordDbWrite(staleWrites.length);
              result.appsDeleted += staleApps.length;
              for (const staleApp of staleApps) {
                await this.systemLogs?.info('sync', `Removed deleted app "${staleApp.app_name}" from local snapshot`, {
                  accountId,
                  orgSlug: org.fly_org_slug,
                  appName: staleApp.app_name,
                });
              }
            }

            for (const app of apps) {
              next.next_app_name = app.name;
              // The cursor advances only after both requests and the snapshot batch.
              if (apiCalls + 2 > maxCalls || remainingSubrequests < 6) break orgLoop;

              let machines: Array<Record<string, unknown>> = [];
              let volumes: Array<Record<string, unknown>> = [];
              let machinesFetched = false;
              let volumesFetched = false;
              apiCalls += 2;
              const [machinesRes, volumesRes] = await Promise.allSettled([
                client.listMachines(app.name),
                client.listVolumes(app.name),
              ]);

              if (machinesRes.status === 'fulfilled') {
                machines = machinesRes.value.data ?? [];
                machinesFetched = true;
              } else {
                if (machinesRes.reason instanceof SyncSubrequestBudgetError) throw machinesRes.reason;
                result.errors.push(
                  `machines(${app.name}): ${machinesRes.reason instanceof Error ? machinesRes.reason.message : String(machinesRes.reason)}`,
                );
              }

              if (volumesRes.status === 'fulfilled') {
                volumes = volumesRes.value.data ?? [];
                volumesFetched = true;
              } else {
                if (volumesRes.reason instanceof SyncSubrequestBudgetError) throw volumesRes.reason;
                // Volumes may not be accessible for this token.
              }

              const existingApp = await this.runtime.db.queryOne<{
                id: string;
                account_id: string;
                snapshot_hash: string | null;
                current_image: string | null;
                current_digest: string | null;
              }>(
                'SELECT id, account_id, snapshot_hash, current_image, current_digest FROM apps_snapshot WHERE org_slug = ? AND app_name = ?',
                [org.fly_org_slug, app.name],
              );
              const writes: BatchStatement[] = [];
              const now = nowIso();
              let pendingMachinesDeleted = 0;
              let pendingVolumesDeleted = 0;

              if (machinesFetched) {
                const runningCount = machines.filter((m) => m.state === 'started').length;
                const regions = Array.from(new Set(machines.map((m) => String(m.region ?? '')).filter(Boolean)));
                const processGroups = Array.from(
                  new Set(
                    machines
                      .map((m) => {
                        const cfg = m.config as { metadata?: Record<string, string> } | undefined;
                        return cfg?.metadata?.fly_process_group ?? 'app';
                      })
                      .filter(Boolean),
                  ),
                );
                const eligibleMachines = selectEligibleMachines(machines);
                const firstMachine = eligibleMachines[0] as
                  | { image_ref?: MachineImageReference; config?: { image?: string } }
                  | undefined;
                const savedApp = existingApp?.account_id === accountId ? existingApp : null;
                const machineImage = firstMachine?.config?.image;
                const currentImage = machineImage
                  ? recoverImageTag(machineImage, firstMachine?.image_ref, savedApp?.current_image, savedApp?.current_digest)
                  : null;
                const currentDigest = firstMachine?.image_ref?.digest ?? null;
                const failedCount = machines.filter((m) => m.state === 'failed').length;
                const deployingCount = machines.filter((m) =>
                  ['starting', 'replacing', 'created'].includes(String(m.state ?? '')),
                ).length;
                const suspendedCount = machines.filter((m) => m.state === 'suspended').length;
                const appStatus =
                  runningCount > 0
                    ? 'running'
                    : failedCount > 0
                      ? 'unhealthy'
                      : deployingCount > 0
                        ? 'deploying'
                        : machines.length > 0 && suspendedCount === machines.length
                          ? 'suspended'
                          : machines.length > 0
                            ? 'stopped'
                            : 'deployed';

                const hashPayload = JSON.stringify({
                  name: app.name,
                  status: appStatus,
                  machineCount: machines.length,
                  runningCount,
                  currentImage,
                  currentDigest,
                  regions,
                  processGroups,
                });
                const snapshotHash = await sha256Hex(hashPayload);

                if (existingApp && existingApp.snapshot_hash === snapshotHash) {
                  result.dbWritesSkipped++;
                } else {
                  writes.push({
                    sql: `INSERT INTO apps_snapshot (
                       id, account_id, organization_id, org_slug, app_name, fly_app_id, status, hostname,
                       machine_count, running_machine_count, current_image, current_digest, regions,
                       process_groups, snapshot_hash, sync_state, last_synced_at, updated_at
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?)
                     ON CONFLICT(org_slug, app_name) DO UPDATE SET
                       status = excluded.status,
                       machine_count = excluded.machine_count,
                       running_machine_count = excluded.running_machine_count,
                       current_image = excluded.current_image,
                       current_digest = excluded.current_digest,
                       regions = excluded.regions,
                       process_groups = excluded.process_groups,
                       snapshot_hash = excluded.snapshot_hash,
                       sync_state = 'synced',
                       last_synced_at = excluded.last_synced_at,
                       updated_at = excluded.updated_at`,
                    params: [
                      existingApp?.id ?? generateId('app'),
                      accountId,
                      org.id,
                      org.fly_org_slug,
                      app.name,
                      app.id,
                      appStatus,
                      `${app.name}.fly.dev`,
                      machines.length,
                      runningCount,
                      currentImage,
                      currentDigest,
                      JSON.stringify(regions),
                      JSON.stringify(processGroups),
                      snapshotHash,
                      now,
                      now,
                    ],
                  });
                }
              }

              // Sync machines incrementally (single query reused for upsert diff + stale deletion)
              const existingMachines = new Map(machinesFetched || machines.length > 0
                ? (await this.runtime.db.query<{ id: string; machine_id: string; snapshot_hash: string | null }>(
                    'SELECT id, machine_id, snapshot_hash FROM machines_snapshot WHERE app_name = ?', [app.name],
                  )).map((row) => [row.machine_id, row])
                : []);
              for (const m of machines) {
                const mId = String(m.id ?? '');
                if (!mId) continue;
                const cfg = (m.config ?? {}) as {
                  image?: string;
                  guest?: { cpus?: number; cpu_kind?: string; memory_mb?: number };
                  services?: Array<{ autostart?: boolean; autostop?: string | boolean }>;
                  metadata?: Record<string, string>;
                };
                const imgRef = (m.image_ref ?? {}) as { digest?: string };
                const checks = (m.checks ?? []) as Array<{ status?: string }>;
                const healthStatus =
                  checks.length === 0
                    ? 'unknown'
                    : checks.every((c) => c.status === 'passing')
                      ? 'passing'
                      : checks.some((c) => c.status === 'critical')
                        ? 'critical'
                        : 'warning';
                const autoStopRaw = cfg.services?.[0]?.autostop;
                const autoStop =
                  autoStopRaw === true ? 'stop' : autoStopRaw === false ? 'off' : String(autoStopRaw ?? 'off');
                const mHash = await sha256Hex(
                  JSON.stringify({ state: m.state, region: m.region, image: cfg.image, digest: imgRef.digest, healthStatus }),
                );
                const existingM = existingMachines.get(mId);
                if (existingM && existingM.snapshot_hash === mHash) {
                  result.dbWritesSkipped++;
                  continue;
                }
                writes.push({
                  sql: `INSERT INTO machines_snapshot (
                     id, app_snapshot_id, account_id, app_name, machine_id, name, state, region,
                     instance_id, private_ip, image_ref, image_digest, cpus, cpu_kind, memory_mb,
                     auto_stop, auto_start, process_group, health_status, config_json, snapshot_hash,
                     last_synced_at, updated_at
                   ) VALUES (?, (SELECT id FROM apps_snapshot WHERE org_slug = ? AND app_name = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(app_name, machine_id) DO UPDATE SET
                     name = excluded.name,
                     state = excluded.state,
                     region = excluded.region,
                     instance_id = excluded.instance_id,
                     private_ip = excluded.private_ip,
                     image_ref = excluded.image_ref,
                     image_digest = excluded.image_digest,
                     cpus = excluded.cpus,
                     cpu_kind = excluded.cpu_kind,
                     memory_mb = excluded.memory_mb,
                     auto_stop = excluded.auto_stop,
                     auto_start = excluded.auto_start,
                     process_group = excluded.process_group,
                     health_status = excluded.health_status,
                     config_json = excluded.config_json,
                     snapshot_hash = excluded.snapshot_hash,
                     last_synced_at = excluded.last_synced_at,
                     updated_at = excluded.updated_at`,
                  params: [
                    generateId('mch'),
                    org.fly_org_slug,
                    app.name,
                    accountId,
                    app.name,
                    mId,
                    String(m.name ?? ''),
                    String(m.state ?? 'unknown'),
                    String(m.region ?? ''),
                    String(m.instance_id ?? ''),
                    String(m.private_ip ?? ''),
                    cfg.image ?? null,
                    imgRef.digest ?? null,
                    cfg.guest?.cpus ?? null,
                    cfg.guest?.cpu_kind ?? null,
                    cfg.guest?.memory_mb ?? null,
                    autoStop,
                    cfg.services?.[0]?.autostart ? 1 : 0,
                    cfg.metadata?.fly_process_group ?? 'app',
                    healthStatus,
                    JSON.stringify(sanitizeMachineConfigForSnapshot(cfg as Record<string, unknown>)),
                    mHash,
                    now,
                    now,
                  ],
                });
              }

              // Reconcile deleted machines atomically within the same batch
              if (machinesFetched) {
                const remoteMachineIds = new Set(machines.map((m) => String(m.id ?? '')).filter(Boolean));
                for (const staleM of existingMachines.values()) {
                  if (!remoteMachineIds.has(staleM.machine_id)) {
                    writes.push({ sql: 'DELETE FROM machines_snapshot WHERE id = ?', params: [staleM.id] });
                    pendingMachinesDeleted++;
                  }
                }
              }

              // Sync volumes incrementally (single query reused for upsert diff + stale deletion)
              const existingVolumes = new Map(volumesFetched || volumes.length > 0
                ? (await this.runtime.db.query<{
                    id: string;
                    volume_id: string;
                    state: string | null;
                    size_gb: number;
                    attached_machine_id: string | null;
                    snapshot_retention: number | null;
                  }>(
                    'SELECT id, volume_id, state, size_gb, attached_machine_id, snapshot_retention FROM volumes_snapshot WHERE app_name = ?',
                    [app.name],
                  )).map((row) => [row.volume_id, row])
                : []);
              for (const v of volumes) {
                const volId = String(v.id ?? '');
                if (!volId) continue;
                const volState = String(v.state ?? 'unknown');
                const volSizeGb = Number(v.size_gb ?? 0);
                const volAttached = v.attached_machine_id ? String(v.attached_machine_id) : null;
                const volRetention = Number(v.snapshot_retention ?? 5);

                const existingVol = existingVolumes.get(volId);
                if (
                  existingVol &&
                  existingVol.state === volState &&
                  Number(existingVol.size_gb) === volSizeGb &&
                  (existingVol.attached_machine_id ?? null) === volAttached &&
                  Number(existingVol.snapshot_retention ?? 5) === volRetention
                ) {
                  result.dbWritesSkipped++;
                  continue;
                }

                writes.push({
                  sql: `INSERT INTO volumes_snapshot (
                     id, account_id, app_name, volume_id, name, state, size_gb, region, zone,
                     encrypted, attached_machine_id, snapshot_retention, last_synced_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(app_name, volume_id) DO UPDATE SET
                     state = excluded.state,
                     size_gb = excluded.size_gb,
                     attached_machine_id = excluded.attached_machine_id,
                     snapshot_retention = excluded.snapshot_retention,
                     last_synced_at = excluded.last_synced_at`,
                  params: [
                    generateId('vol'),
                    accountId,
                    app.name,
                    volId,
                    String(v.name ?? ''),
                    volState,
                    volSizeGb,
                    String(v.region ?? ''),
                    String(v.zone ?? ''),
                    v.encrypted === false ? 0 : 1,
                    volAttached,
                    volRetention,
                    now,
                  ],
                });
              }
              // Reconcile deleted volumes atomically within the same batch
              if (volumesFetched) {
                const remoteVolumeIds = new Set(volumes.map((v) => String(v.id ?? '')).filter(Boolean));
                for (const staleV of existingVolumes.values()) {
                  if (!remoteVolumeIds.has(staleV.volume_id)) {
                    writes.push({ sql: 'DELETE FROM volumes_snapshot WHERE id = ?', params: [staleV.id] });
                    pendingVolumesDeleted++;
                  }
                }
              }

              if (writes.length) {
                await this.runtime.db.batch(writes);
                this.budget.recordDbWrite(writes.length);
                hasSnapshotWrites = true;
              }
              result.machinesDeleted += pendingMachinesDeleted;
              result.volumesDeleted += pendingVolumesDeleted;

              if (machinesFetched) {
                result.appsSynced++;
              }
              result.machinesSynced += machines.length;
              result.volumesSynced += volumes.length;
            }
          } catch (err) {
            if (err instanceof SyncSubrequestBudgetError) break;
            result.errors.push(`org(${org.fly_org_slug}): ${err instanceof Error ? err.message : String(err)}`);
          }
          next = null;
        }

        result.partial = next !== null;
        const now = nowIso();
        const generation = generateId('sync');
        const error = [progress?.scan_error, ...result.errors].filter(Boolean).join('; ').slice(0, 500) || null;
        const completedAt = !result.partial && !error ? now : null;
        await this.runtime.db.batch([
          {
            sql: `INSERT INTO account_sync_progress (account_id, generation, org_slug, next_app_name, scan_error)
                  SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM accounts WHERE id = ?)
                  ON CONFLICT(account_id) DO UPDATE SET generation = excluded.generation,
                    org_slug = excluded.org_slug, next_app_name = excluded.next_app_name, scan_error = excluded.scan_error
                  WHERE generation = ?`,
            params: [accountId, generation, next?.org_slug ?? null, next?.next_app_name ?? null,
              result.partial ? error : null, accountId, progress?.generation ?? null],
          },
          {
            sql: `UPDATE accounts SET
                    last_synced_at = COALESCE(?, last_synced_at),
                    last_connected_at = COALESCE(?, last_connected_at),
                    status = CASE WHEN ? IS NOT NULL THEN 'active' ELSE status END,
                    last_error = ?, updated_at = ?
                  WHERE id = ? AND EXISTS (
                    SELECT 1 FROM account_sync_progress WHERE account_id = accounts.id AND generation = ?
                  )`,
            params: [completedAt, completedAt, completedAt, error, now, accountId, generation],
          },
        ]);
        this.budget.recordDbWrite(2);

        const accountStateChanged =
          (completedAt !== null && account.status !== 'active') ||
          (account.last_error ?? null) !== error;
        if (
          result.appsDeleted > 0 ||
          result.machinesDeleted > 0 ||
          result.volumesDeleted > 0 ||
          hasSnapshotWrites ||
          accountStateChanged
        ) {
          await this.runtime.cache.delete('overview:summary');
        }
        if (result.errors.length > 0) {
          await this.systemLogs?.warn(
            'sync',
            `Account "${account.name}" synced with ${result.errors.length} error(s): ${result.errors[0]}`,
            {
              accountId,
              details: {
                accountName: account.name,
                orgsSynced: result.orgsSynced,
                appsSynced: result.appsSynced,
                appsDeleted: result.appsDeleted,
                machinesSynced: result.machinesSynced,
                machinesDeleted: result.machinesDeleted,
                volumesSynced: result.volumesSynced,
                volumesDeleted: result.volumesDeleted,
                errors: result.errors,
              },
            },
          );
        } else {
          await this.systemLogs?.info(
            'sync',
            `Account "${account.name}" synced (${result.appsSynced} apps, ${result.appsDeleted} removed, ${result.machinesSynced} machines)`,
            {
              accountId,
              details: {
                accountName: account.name,
                orgsSynced: result.orgsSynced,
                appsSynced: result.appsSynced,
                appsDeleted: result.appsDeleted,
                machinesSynced: result.machinesSynced,
                machinesDeleted: result.machinesDeleted,
                volumesSynced: result.volumesSynced,
                volumesDeleted: result.volumesDeleted,
                dbWritesSkipped: result.dbWritesSkipped,
              },
            },
          );
        }
        return result;
      },
    );
  }
}
