import {
  AppError,
  generateId,
  nowIso,
  safeJsonParse,
  type AccountTransport,
  type ProxyConfig,
  type ProxyProtocol,
  type RuntimeContext,
} from '@fly-monitor/shared';
import { assertSafeProxyHost, decryptSecret, encryptSecret, redactSensitiveText } from '@fly-monitor/security';
import { FlyApiClient } from '@fly-monitor/provider-fly';
import type { SystemLogService } from './system-logs.js';

export interface AccountRow {
  id: string;
  name: string;
  email: string | null;
  token_enc: string;
  token_key_version: string;
  token_type: string;
  token_scopes: string;
  token_expires_at: string | null;
  enabled: number;
  tags: string;
  group_name: string | null;
  notes: string | null;
  proxy_id: string | null;
  sync_interval_sec: number;
  billing_interval_sec: number;
  notify_policy: string;
  status: string;
  last_connected_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

const DEFAULT_LIST_ACCOUNTS_LIMIT = 200;
const MAX_LIST_ACCOUNTS_LIMIT = 500;
// Stay well below Cloudflare D1's 100 bound-parameter limit per query
const ACCOUNT_ORG_QUERY_CHUNK_SIZE = 50;

type AccountSummaryRow = Omit<AccountRow, 'token_enc' | 'token_key_version'>;

export class AccountService {
  private readonly runtime: RuntimeContext;
  private readonly systemLogs?: SystemLogService;

  constructor(runtime: RuntimeContext, systemLogs?: SystemLogService) {
    this.runtime = runtime;
    this.systemLogs = systemLogs;
  }

  async listAccounts(options?: { limit?: number; offset?: number }) {
    const limit = Math.max(
      1,
      Math.min(MAX_LIST_ACCOUNTS_LIMIT, Math.trunc(options?.limit ?? DEFAULT_LIST_ACCOUNTS_LIMIT)),
    );
    const offset = Math.max(0, Math.trunc(options?.offset ?? 0));

    const rows = await this.runtime.db.query<AccountSummaryRow>(
      `SELECT id, name, email, token_type, token_scopes, token_expires_at,
              enabled, tags, group_name, notes, proxy_id,
              sync_interval_sec, billing_interval_sec, notify_policy,
              status, last_connected_at, last_synced_at, last_error,
              created_at, updated_at
       FROM accounts
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`,
      [limit, offset],
    );

    const orgsByAcc = new Map<
      string,
      Array<{
        account_id: string;
        organization_id: string;
        fly_org_slug: string;
        name: string;
        plan_name: string | null;
        billing_status: string | null;
      }>
    >();

    if (rows.length > 0) {
      const accountIds = rows.map((r) => r.id);
      for (let i = 0; i < accountIds.length; i += ACCOUNT_ORG_QUERY_CHUNK_SIZE) {
        const chunk = accountIds.slice(i, i + ACCOUNT_ORG_QUERY_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const orgLinks = await this.runtime.db.query<{
          account_id: string;
          organization_id: string;
          fly_org_slug: string;
          name: string;
          plan_name: string | null;
          billing_status: string | null;
        }>(
          `SELECT ao.account_id, o.id AS organization_id, o.fly_org_slug, o.name, o.plan_name, o.billing_status
           FROM account_organizations ao
           JOIN organizations o ON o.id = ao.organization_id
           WHERE ao.account_id IN (${placeholders})`,
          chunk,
        );

        for (const link of orgLinks) {
          const list = orgsByAcc.get(link.account_id) ?? [];
          list.push(link);
          orgsByAcc.set(link.account_id, list);
        }
      }
    }

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      tokenType: r.token_type,
      tokenScopes: safeJsonParse<string[]>(r.token_scopes, []),
      tokenExpiresAt: r.token_expires_at,
      enabled: Boolean(r.enabled),
      tags: safeJsonParse<string[]>(r.tags, []),
      groupName: r.group_name,
      notes: r.notes,
      proxyId: r.proxy_id,
      syncIntervalSec: r.sync_interval_sec,
      billingIntervalSec: r.billing_interval_sec,
      notifyPolicy: safeJsonParse<Record<string, unknown>>(r.notify_policy, {}),
      status: r.status,
      lastConnectedAt: r.last_connected_at,
      lastSyncedAt: r.last_synced_at,
      lastError: r.last_error,
      organizations: orgsByAcc.get(r.id) ?? [],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  async countAccounts(): Promise<number> {
    const row = await this.runtime.db.queryOne<{ total: number }>('SELECT COUNT(*) AS total FROM accounts');
    return Number(row?.total ?? 0);
  }

  async listAccountsPage(options?: { limit?: number; offset?: number }) {
    const limit = Math.max(
      1,
      Math.min(MAX_LIST_ACCOUNTS_LIMIT, Math.trunc(options?.limit ?? DEFAULT_LIST_ACCOUNTS_LIMIT)),
    );
    const offset = Math.max(0, Math.trunc(options?.offset ?? 0));
    const [items, total] = await Promise.all([
      this.listAccounts({ limit, offset }),
      this.countAccounts(),
    ]);
    return {
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
    };
  }

  async createAccount(input: {
    name: string;
    token: string;
    groupName?: string;
    tags?: string[];
    notes?: string;
    proxyId?: string | null;
    orgSlug?: string;
    syncIntervalSec?: number;
    billingIntervalSec?: number;
  }) {
    if (!input.name?.trim() || !input.token?.trim()) {
      throw new AppError('BAD_REQUEST', 'Account name and Fly.io API token are required', 400);
    }

    const id = generateId('acc');
    const tokenEnc = await encryptSecret(input.token.trim(), this.runtime.masterEncryptionKey, 'v1');
    const now = nowIso();

    await this.runtime.db.execute(
      `INSERT INTO accounts (
         id, name, token_enc, token_key_version, enabled, tags, group_name, notes, proxy_id,
         sync_interval_sec, billing_interval_sec, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'v1', 1, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [
        id,
        input.name.trim(),
        tokenEnc,
        JSON.stringify(input.tags ?? []),
        input.groupName?.trim() || null,
        input.notes?.trim() || null,
        input.proxyId || null,
        Math.max(60, input.syncIntervalSec ?? 300),
        Math.max(300, input.billingIntervalSec ?? 3600),
        now,
        now,
      ],
    );

    if (input.orgSlug?.trim()) {
      await this.upsertOrganizationForAccount(id, {
        slug: input.orgSlug.trim(),
        name: input.orgSlug.trim(),
      });
    }

    return { id, name: input.name.trim(), status: 'pending' };
  }

  async updateAccount(
    id: string,
    input: {
      name?: string;
      token?: string;
      enabled?: boolean;
      groupName?: string | null;
      tags?: string[];
      notes?: string | null;
      proxyId?: string | null;
      syncIntervalSec?: number;
      billingIntervalSec?: number;
    },
  ) {
    const existing = await this.runtime.db.queryOne<AccountRow>('SELECT * FROM accounts WHERE id = ?', [id]);
    if (!existing) throw new AppError('NOT_FOUND', 'Account not found', 404);

    let tokenEnc = existing.token_enc;
    if (input.token?.trim()) {
      tokenEnc = await encryptSecret(input.token.trim(), this.runtime.masterEncryptionKey, 'v1');
    }

    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled;
    const status = enabled === 0 ? 'disabled' : existing.status === 'disabled' ? 'pending' : existing.status;

    await this.runtime.db.execute(
      `UPDATE accounts SET
        name = ?, token_enc = ?, enabled = ?, group_name = ?, tags = ?, notes = ?,
        proxy_id = ?, sync_interval_sec = ?, billing_interval_sec = ?, status = ?, updated_at = ?
       WHERE id = ?`,
      [
        input.name?.trim() ?? existing.name,
        tokenEnc,
        enabled,
        input.groupName !== undefined ? input.groupName : existing.group_name,
        input.tags !== undefined ? JSON.stringify(input.tags) : existing.tags,
        input.notes !== undefined ? input.notes : existing.notes,
        input.proxyId !== undefined ? input.proxyId : existing.proxy_id,
        input.syncIntervalSec !== undefined ? Math.max(60, input.syncIntervalSec) : existing.sync_interval_sec,
        input.billingIntervalSec !== undefined ? Math.max(300, input.billingIntervalSec) : existing.billing_interval_sec,
        status,
        nowIso(),
        id,
      ],
    );
    return { id, updated: true };
  }

  async deleteAccount(id: string): Promise<void> {
    // Only deletes local management record — never touches remote Fly.io resources!
    const orgRows = await this.runtime.db.query<{ fly_org_slug: string }>(
      `SELECT o.fly_org_slug
       FROM account_organizations ao
       JOIN organizations o ON o.id = ao.organization_id
       WHERE ao.account_id = ?`,
      [id],
    );
    const res = await this.runtime.db.execute('DELETE FROM accounts WHERE id = ?', [id]);
    if (res.changes === 0) throw new AppError('NOT_FOUND', 'Account not found', 404);

    await this.runtime.db.execute(
      `DELETE FROM jobs WHERE scope_key = ? AND status IN ('pending', 'retry_scheduled')`,
      [`account:${id}`],
    );
    const orphanOrgs = await this.runtime.db.query<{ id: string }>(
      `SELECT id FROM organizations
       WHERE NOT EXISTS (SELECT 1 FROM account_organizations ao WHERE ao.organization_id = organizations.id)
         AND NOT EXISTS (SELECT 1 FROM billing_snapshots bs WHERE bs.organization_id = organizations.id)`,
    );
    if (orphanOrgs.length > 0) {
      await this.runtime.db.execute(
        `DELETE FROM organizations
         WHERE NOT EXISTS (SELECT 1 FROM account_organizations ao WHERE ao.organization_id = organizations.id)
           AND NOT EXISTS (SELECT 1 FROM billing_snapshots bs WHERE bs.organization_id = organizations.id)`,
      );
      for (const orphan of orphanOrgs) {
        await this.runtime.db.execute('DELETE FROM system_settings WHERE key = ?', [`billing_attempt:${orphan.id}`]);
      }
    }
    for (const org of orgRows) {
      const stillLinked = await this.runtime.db.queryOne<{ id: string }>(
        `SELECT ao.account_id AS id
         FROM account_organizations ao
         JOIN organizations o ON o.id = ao.organization_id
         WHERE o.fly_org_slug = ?
         LIMIT 1`,
        [org.fly_org_slug],
      );
      if (!stillLinked) {
        await this.runtime.db.execute(
          `DELETE FROM jobs WHERE scope_key IN (?, ?) AND status IN ('pending', 'retry_scheduled')`,
          [`billing:${org.fly_org_slug}`, `metrics:${org.fly_org_slug}`],
        );
      }
    }
  }

  async getProxyConfig(proxyId: string | null | undefined): Promise<ProxyConfig | null> {
    if (!proxyId) return null;
    const row = await this.runtime.db.queryOne<{
      id: string;
      name: string;
      protocol: ProxyProtocol;
      host: string | null;
      port: number | null;
      username: string | null;
      password_enc: string | null;
      timeout_ms: number;
    }>('SELECT * FROM proxies WHERE id = ?', [proxyId]);
    if (!row) return null;

    let password: string | null = null;
    if (row.password_enc) {
      password = await decryptSecret(row.password_enc, this.runtime.masterEncryptionKey);
    }
    return {
      id: row.id,
      name: row.name,
      protocol: row.protocol,
      host: row.host,
      port: row.port,
      username: row.username,
      password,
      timeoutMs: row.timeout_ms,
    };
  }

  async getAccountAuthContext(accountId: string): Promise<{ token: string; proxy: ProxyConfig | null; account: AccountRow }> {
    const account = await this.runtime.db.queryOne<AccountRow>('SELECT * FROM accounts WHERE id = ?', [accountId]);
    if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);

    const token = await decryptSecret(account.token_enc, this.runtime.masterEncryptionKey);
    const proxy = await this.getProxyConfig(account.proxy_id);
    return { token, proxy, account };
  }

  async createFlyClient(accountId: string, transport = this.runtime.transport): Promise<{ client: FlyApiClient; account: AccountRow }> {
    const { token, proxy, account } = await this.getAccountAuthContext(accountId);

    const client = new FlyApiClient({
      token,
      transport,
      proxy,
      maxResponseBytes: this.runtime.budget.maxResponseBytes,
      accountId,
    });
    return { client, account };
  }

  async verifyAccount(accountId: string, transport?: AccountTransport) {
    const { client } = await this.createFlyClient(accountId, transport);
    let tokenType = 'unknown';
    let tokenScopes: string[] = [];
    let tokenExpiresAt: string | null = null;
    let email: string | null = null;
    const discoveredOrgs: Array<{ slug: string; id?: string; name: string; type?: string; billingStatus?: string }> = [];

    try {
      const tokRes = await client.getCurrentToken();
      const first = tokRes.data.tokens?.[0];
      if (first) {
        tokenType = first.type ?? (first.user ? 'user' : 'org');
        tokenScopes = first.capabilities ?? [];
        tokenExpiresAt = first.expiry ?? null;
        if (first.user && first.user.includes('@')) {
          email = first.user;
        }
        if (first.org_slug) {
          discoveredOrgs.push({
            slug: first.org_slug,
            name: first.organization || first.org_slug,
          });
        }
      }
    } catch (err) {
      if (err instanceof AppError && err.code === 'UNAUTHORIZED') {
        await this.runtime.db.execute(
          `UPDATE accounts SET status = 'unauthorized', last_error = ?, updated_at = ? WHERE id = ?`,
          [redactSensitiveText(err.message), nowIso(), accountId],
        );
        await this.systemLogs?.error('account', `Account verification failed (unauthorized): ${err.message}`, {
          accountId,
        });
        throw err;
      }
      // Some limited tokens may not access /v1/tokens/current; continue to GraphQL discovery
    }

    try {
      const gql = await client.discoverOrganizations();
      email = gql.data?.viewer?.email ?? email;
      const nodes = gql.data?.organizations?.nodes ?? [];
      for (const n of nodes) {
        // Prefer rawSlug over "personal" alias so Billing REST API, Machines API, and token org_slug match cleanly
        const canonicalSlug = n.rawSlug || n.slug;
        const existing = discoveredOrgs.find((o) => o.slug === canonicalSlug || o.slug === n.slug);
        if (existing) {
          existing.slug = canonicalSlug;
          existing.id = n.id;
          existing.name = n.name || existing.name || canonicalSlug;
          existing.type = n.type;
          existing.billingStatus = n.billingStatus;
        } else {
          discoveredOrgs.push({
            slug: canonicalSlug,
            id: n.id,
            name: n.name || canonicalSlug,
            type: n.type,
            billingStatus: n.billingStatus,
          });
        }
      }
    } catch (err) {
      // Scoped app tokens may not have GraphQL org listing permission
      await this.systemLogs?.warn(
        'account',
        `GraphQL organization discovery skipped/failed during account verification: ${err instanceof Error ? err.message : String(err)}`,
        { accountId },
      );
    }

    for (const org of discoveredOrgs) {
      await this.upsertOrganizationForAccount(accountId, org);
    }

    const now = nowIso();
    await this.runtime.db.execute(
      `UPDATE accounts SET
         email = COALESCE(?, email), token_type = ?, token_scopes = ?, token_expires_at = ?,
         status = 'active', last_connected_at = ?, last_error = NULL, updated_at = ?
       WHERE id = ?`,
      [email, tokenType, JSON.stringify(tokenScopes), tokenExpiresAt, now, now, accountId],
    );

    await this.systemLogs?.info(
      'account',
      `Verified account (${tokenType}, ${discoveredOrgs.length} org(s) discovered)`,
      {
        accountId,
        details: {
          tokenType,
          orgSlugs: discoveredOrgs.map((o) => o.slug),
        },
      },
    );

    return { ok: true, email, tokenType, tokenScopes, organizations: discoveredOrgs };
  }

  async upsertOrganizationForAccount(
    accountId: string,
    org: { slug: string; id?: string; name: string; type?: string; billingStatus?: string },
  ): Promise<string> {
    // Deduplicate organization by fly_org_slug so multiple tokens never double-count billing/apps!
    const existing = await this.runtime.db.queryOne<{ id: string }>(
      'SELECT id FROM organizations WHERE fly_org_slug = ?',
      [org.slug],
    );
    const orgId = existing?.id ?? generateId('org');
    const now = nowIso();

    if (existing) {
      await this.runtime.db.execute(
        `UPDATE organizations SET
           fly_org_id = COALESCE(?, fly_org_id),
           name = COALESCE(?, name),
           org_type = COALESCE(?, org_type),
           billing_status = COALESCE(?, billing_status),
           updated_at = ?
         WHERE id = ?`,
        [org.id ?? null, org.name, org.type ?? null, org.billingStatus ?? null, now, orgId],
      );
    } else {
      await this.runtime.db.execute(
        `INSERT INTO organizations (id, fly_org_slug, fly_org_id, name, org_type, billing_status, primary_account_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [orgId, org.slug, org.id ?? null, org.name, org.type ?? null, org.billingStatus ?? null, accountId, now, now],
      );
    }

    await this.runtime.db.execute(
      `INSERT OR IGNORE INTO account_organizations (account_id, organization_id, is_primary)
       VALUES (?, ?, ?)`,
      [accountId, orgId, existing ? 0 : 1],
    );
    return orgId;
  }

  // ==================== PROXIES ====================

  async listProxies() {
    const rows = await this.runtime.db.query<Record<string, unknown>>(
      `SELECT id, name, protocol, host, port, username, timeout_ms, status, last_latency_ms, last_checked_at, last_error, created_at
       FROM proxies ORDER BY created_at DESC`,
    );
    return rows;
  }

  async createProxy(input: {
    name: string;
    protocol: ProxyProtocol;
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    timeoutMs?: number;
  }) {
    if (!input.name?.trim()) throw new AppError('BAD_REQUEST', 'Proxy name is required', 400);
    if (input.protocol !== 'direct') {
      if (!input.host || !input.port) {
        throw new AppError('BAD_REQUEST', 'Host and port are required for non-direct proxies', 400);
      }
      assertSafeProxyHost(input.host, input.port);
    }

    const id = generateId('prx');
    const passwordEnc = input.password
      ? await encryptSecret(input.password, this.runtime.masterEncryptionKey, 'v1')
      : null;

    await this.runtime.db.execute(
      `INSERT INTO proxies (id, name, protocol, host, port, username, password_enc, timeout_ms, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown')`,
      [
        id,
        input.name.trim(),
        input.protocol,
        input.host?.trim() || null,
        input.port ?? null,
        input.username?.trim() || null,
        passwordEnc,
        Math.max(2000, Math.min(60000, input.timeoutMs ?? 15000)),
      ],
    );
    return { id, name: input.name.trim(), protocol: input.protocol };
  }

  async testProxy(id: string) {
    const cfg = await this.getProxyConfig(id);
    if (!cfg) throw new AppError('NOT_FOUND', 'Proxy not found', 404);
    const res = await this.runtime.transport.testProxy(cfg);
    const safeError = res.error ? redactSensitiveText(res.error) : null;
    await this.runtime.db.execute(
      `UPDATE proxies SET status = ?, last_latency_ms = ?, last_checked_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
      [res.ok ? 'healthy' : 'unhealthy', res.latencyMs, nowIso(), safeError, nowIso(), id],
    );
    return safeError !== null ? { ...res, error: safeError } : res;
  }

  async deleteProxy(id: string) {
    await this.runtime.db.execute('DELETE FROM proxies WHERE id = ?', [id]);
  }
}
