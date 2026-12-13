import type { FlyApiClient } from '@fly-monitor/provider-fly';
import { redactSensitiveText } from '@fly-monitor/security';
import { AppError, nowIso, type DatabaseProvider } from '@fly-monitor/shared';

export interface LocalSourceDeployment {
  id: string;
  remote_deployment_id: string | null;
  source_ref: string | null;
  started_at: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function remoteDeploymentFields(response: unknown) {
  const envelope = asRecord(response);
  const deployment = asRecord(envelope?.data) ?? envelope;
  const id = deployment?.id;
  const status = deployment?.status;
  return {
    id: typeof id === 'number' || typeof id === 'string' ? String(id).trim() : '',
    deployment,
    status: status === 'complete' ? 'succeeded' : status === 'stopped' ? 'cancelled' : status === 'failed' ? 'failed' : null,
  };
}

function matchesLegacyDeployment(local: LocalSourceDeployment, upstream: Record<string, unknown>): boolean {
  const started = Date.parse(local.started_at);
  const created = Date.parse(String(upstream.created_at ?? ''));
  // The old writer captured start before the request, and Fly timestamps can have less precision.
  const ref = asRecord(upstream.git)?.ref;
  const normalizeRef = (value: string) => value.replace(/^refs\/heads\//, '');
  return created >= started - 1_000 && created <= started + 30_000 &&
    (!local.source_ref || (typeof ref === 'string' && normalizeRef(ref) === normalizeRef(local.source_ref)));
}

export async function reconcileSourceDeployments(
  db: DatabaseProvider,
  client: FlyApiClient,
  accountId: string,
  appName: string,
  remoteItems?: Record<string, unknown>[],
  visibleRows?: LocalSourceDeployment[],
): Promise<void> {
  const local = visibleRows ?? await db.query<LocalSourceDeployment>(
    `SELECT id, remote_deployment_id, source_ref, started_at
     FROM deployments WHERE account_id = ? AND app_name = ?
       AND deploy_type IN ('source', 'redeploy') AND status IN ('pending', 'running')
     ORDER BY started_at`,
    [accountId, appName],
  );
  if (local.length === 0) return;

  const unlinked = local.filter((row) => !row.remote_deployment_id);
  if (!remoteItems && (unlinked.length > 0 || local.length > 1)) {
    const res = await client.listDeployments(appName, 30).catch(() => null);
    remoteItems = Array.isArray(res?.data.data) ? res.data.data : [];
  }
  const remoteById = new Map<string, Record<string, unknown>>();
  for (const item of remoteItems ?? []) {
    const { id } = remoteDeploymentFields(item);
    if (id && (item.app === undefined || item.app === appName)) remoteById.set(id, item);
  }

  let available: Record<string, unknown>[] = [];
  if (unlinked.length > 0 && remoteById.size > 0) {
    const linked = new Set((await db.query<{ remote_deployment_id: string }>(
      `SELECT remote_deployment_id FROM deployments
       WHERE account_id = ? AND app_name = ? AND remote_deployment_id IS NOT NULL`,
      [accountId, appName],
    )).map((row) => row.remote_deployment_id));
    available = [...remoteById].filter(([id]) => !linked.has(id)).map(([, item]) => item);
  }

  // Limit detail lookups per invocation. Other active rows still participate in conflict checks.
  let remainingLookups = 3;
  for (const row of local) {
    const remoteId = row.remote_deployment_id;
    let item = remoteId ? remoteById.get(remoteId) : undefined;
    if (!remoteId) {
      const candidates = available.filter((candidate) => matchesLegacyDeployment(row, candidate));
      const candidate = candidates[0];
      if (!candidate || candidates.length !== 1) continue;
      if (unlinked.some((other) => other !== row && matchesLegacyDeployment(other, candidate))) continue;
      item = candidate;
    } else if (!item && remainingLookups > 0) {
      remainingLookups--;
      const res = await client.getDeployment(appName, remoteId).catch(() => null);
      item = remoteDeploymentFields(res?.data).deployment;
    }

    if (!item || (item.app !== undefined && item.app !== appName)) continue;
    const { id, status } = remoteDeploymentFields(item);
    if (!id || (remoteId && remoteId !== id)) continue;

    const now = nowIso();
    const updatedAt = Date.parse(String(item.updated_at ?? ''));
    const finishedAt = status ? (Number.isFinite(updatedAt) ? new Date(updatedAt).toISOString() : now) : null;
    const title = asRecord(item.failure)?.title;
    const error = status === 'failed' && typeof title === 'string' ? redactSensitiveText(title).slice(0, 500) : null;
    if (status || !remoteId) {
      await db.execute(
        `UPDATE deployments
         SET remote_deployment_id = ?, status = COALESCE(?, status), finished_at = ?, error_message = ?, updated_at = ?
         WHERE id = ? AND remote_deployment_id IS ? AND status IN ('pending', 'running')`,
        [id, status, finishedAt, error, now, row.id, remoteId],
      );
    }
  }
}

export async function assertNoActiveDeployment(
  db: DatabaseProvider,
  client: FlyApiClient,
  accountId: string,
  appName: string,
  replace?: boolean,
): Promise<void> {
  await reconcileSourceDeployments(db, client, accountId, appName);
  if (replace) return;
  const active = await db.queryOne<{ id: string }>(
    "SELECT id FROM deployments WHERE account_id = ? AND app_name = ? AND status IN ('pending', 'running') LIMIT 1",
    [accountId, appName],
  );
  if (active) {
    throw new AppError('CONFLICT', `Deployment ${active.id} is already in progress for ${appName}`, 409);
  }
}
