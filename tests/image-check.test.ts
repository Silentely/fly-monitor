import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  DOCKER_DEFAULT_BUDGET,
  type AccountTransport,
  type RuntimeContext,
  type TransportRequest,
  type TransportResponse,
} from '../packages/shared/src/index.js';
import { runMigrations } from '../packages/database/src/index.js';
import {
  NodeSqliteProvider,
  BoundedMemoryCache,
  NodeSelfMonitor,
  createNodeCapabilities,
} from '../packages/runtime/node/src/index.js';
import { createCoreApp } from '../packages/core/src/index.js';

const DIGEST_OLD = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
const DIGEST_NEW = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
const DIGEST_AMD64 = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
const DIGEST_ARM64 = 'sha256:4444444444444444444444444444444444444444444444444444444444444444';
const FAKE_TG_TOKEN = '987654321:AAHfakeTelegramBotTokenForUnitTest12345';

interface MockState {
  registryByRepo: Record<
    string,
    {
      status: number;
      digest?: string;
      contentType?: string;
      bodyText?: string;
    }
  >;
  flyImageByAppRef?: Record<
    string,
    {
      ref: string;
      digest: string;
      manifest?: { mediaType?: string };
    } | null
  >;
  flyImageLookups?: string[];
  registryRequests?: string[];
  machinesByApp: Record<
    string,
    Array<{
      id: string;
      region: string;
      state: string;
      config: { image: string };
      image_ref?: { digest: string };
    }>
  >;
  updateMachineCalls: Array<{ appName: string; machineId: string; body: Record<string, unknown> }>;
  failUpdateForApp?: string;
  telegramCalls: Array<{ url: string; body: Record<string, unknown> }>;
  webhookCalls: Array<Record<string, unknown>>;
  telegramMode: 'ok' | 'http_error' | 'network_throw';
}

function createStubTransport(state: MockState): AccountTransport {
  return {
    supportedProtocols: ['direct'],
    async request(req: TransportRequest): Promise<TransportResponse> {
      const u = new URL(req.url);

      // Telegram Bot API stub
      if (u.host === 'api.telegram.org') {
        const parsedBody = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
        state.telegramCalls.push({ url: req.url, body: parsedBody });
        if (state.telegramMode === 'network_throw') {
          throw new Error(`ECONNREFUSED connecting to ${req.url}`);
        }
        if (state.telegramMode === 'http_error') {
          return {
            status: 502,
            statusText: 'Bad Gateway',
            headers: {},
            bodyText: 'Bad Gateway',
            latencyMs: 5,
          };
        }
        return {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ ok: true, result: { message_id: state.telegramCalls.length } }),
          latencyMs: 4,
        };
      }

      if (u.host === 'hooks.example.com') {
        state.webhookCalls.push(JSON.parse(req.body!) as Record<string, unknown>);
        return { status: 200, statusText: 'OK', headers: {}, bodyText: '', latencyMs: 1 };
      }

      // Fly GraphQL image resolution stub
      if (u.host === 'api.fly.io' && u.pathname === '/graphql') {
        const body = req.body ? (JSON.parse(req.body) as { variables?: { appName?: string; imageRef?: string } }) : {};
        const appName = body.variables?.appName;
        const imageRef = body.variables?.imageRef;
        if (appName && imageRef) {
          state.flyImageLookups?.push(`${appName}:${imageRef}`);
          const image = state.flyImageByAppRef?.[`${appName}:${imageRef}`] ?? null;
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ data: { app: { image } } }),
            latencyMs: 2,
          };
        }
      }

      // Registry HTTP v2 stub
      if (u.pathname.startsWith('/v2/') && u.pathname.includes('/manifests/')) {
        state.registryRequests?.push(`${u.host}${u.pathname}`);
        const repoPath = u.pathname.slice(4, u.pathname.indexOf('/manifests/'));
        const key = `${u.host}/${repoPath}`;
        const spec = state.registryByRepo[key];
        if (!spec) {
          return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '', latencyMs: 2 };
        }
        if (spec.status >= 400) {
          return { status: spec.status, statusText: 'Error', headers: {}, bodyText: '', latencyMs: 2 };
        }
        return {
          status: spec.status,
          statusText: 'OK',
          headers: {
            'docker-content-digest': spec.digest ?? DIGEST_NEW,
            'content-type': spec.contentType ?? 'application/vnd.oci.image.manifest.v1+json',
          },
          bodyText: req.method === 'GET' ? (spec.bodyText ?? '') : '',
          latencyMs: 3,
        };
      }

      // Fly Machines API stub
      if (u.host === 'api.machines.dev') {
        const mList = /^\/v1\/apps\/([^/]+)\/machines$/.exec(u.pathname);
        if (mList && req.method === 'GET') {
          const appName = decodeURIComponent(mList[1]!);
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify(state.machinesByApp[appName] ?? []),
            latencyMs: 3,
          };
        }

        const mLease = /^\/v1\/apps\/([^/]+)\/machines\/([^/]+)\/lease$/.exec(u.pathname);
        if (mLease) {
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ status: 'success', data: { nonce: 'lease-nonce-1' } }),
            latencyMs: 2,
          };
        }

        const mUpdate = /^\/v1\/apps\/([^/]+)\/machines\/([^/]+)$/.exec(u.pathname);
        if (mUpdate && req.method === 'POST') {
          const appName = decodeURIComponent(mUpdate[1]!);
          const machineId = decodeURIComponent(mUpdate[2]!);
          const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
          state.updateMachineCalls.push({ appName, machineId, body });
          if (state.failUpdateForApp === appName) {
            return {
              status: 500,
              statusText: 'Internal Server Error',
              headers: {},
              bodyText: JSON.stringify({ error: 'machine update boom' }),
              latencyMs: 5,
            };
          }
          return {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify({ id: machineId, state: 'started' }),
            latencyMs: 5,
          };
        }
      }

      if (u.host === 'hub.docker.com') {
        state.registryRequests?.push(`${u.host}${u.pathname}`);
        return { status: 429, statusText: 'Too Many Requests', headers: {}, bodyText: '', latencyMs: 2 };
      }

      return { status: 404, statusText: 'Not Found', headers: {}, bodyText: '', latencyMs: 1 };
    },
  };
}

describe('Automated image update detection, Telegram notification & rolling auto-update', () => {
  let db: NodeSqliteProvider;
  let monitor: NodeSelfMonitor;
  let runtime: RuntimeContext;
  let state: MockState;
  let cookie: string;
  let accountId: string;
  let app: ReturnType<typeof createCoreApp>['app'];
  let jobs: ReturnType<typeof createCoreApp>['jobs'];

  beforeEach(async () => {
    db = new NodeSqliteProvider(':memory:');
    await runMigrations(db);
    monitor = new NodeSelfMonitor();
    state = {
      registryByRepo: {
        'registry.fly.io/app-new': {
          status: 200,
          digest: DIGEST_NEW,
          contentType: 'application/vnd.oci.image.manifest.v1+json',
        },
        'registry.fly.io/app-same': {
          status: 200,
          digest: DIGEST_OLD,
          contentType: 'application/vnd.oci.image.manifest.v1+json',
        },
        'ghcr.io/acme/multiarch': {
          status: 200,
          digest: DIGEST_NEW,
          contentType: 'application/vnd.oci.image.index.v1+json',
          bodyText: JSON.stringify({
            manifests: [
              { digest: DIGEST_AMD64, platform: { architecture: 'amd64', os: 'linux' } },
              { digest: DIGEST_ARM64, platform: { architecture: 'arm64', os: 'linux' } },
            ],
          }),
        },
        'ghcr.io/acme/private': {
          status: 401,
        },
      },
      machinesByApp: {
        'app-new': [
          {
            id: 'm-new-1',
            region: 'sin',
            state: 'started',
            config: { image: `registry.fly.io/app-new:latest@${DIGEST_OLD}` },
            image_ref: { digest: DIGEST_OLD },
          },
        ],
        'app-stopped': [
          {
            id: 'm-stop-1',
            region: 'sin',
            state: 'stopped',
            config: { image: `registry.fly.io/app-new:latest@${DIGEST_OLD}` },
            image_ref: { digest: DIGEST_OLD },
          },
        ],
        'app-mixed': [
          {
            id: 'm-mix-1',
            region: 'sin',
            state: 'started',
            config: { image: `registry.fly.io/app-new:latest@${DIGEST_OLD}` },
            image_ref: { digest: DIGEST_OLD },
          },
          {
            id: 'm-mix-2',
            region: 'sin',
            state: 'stopped',
            config: { image: `registry.fly.io/app-new:latest@${DIGEST_OLD}` },
            image_ref: { digest: DIGEST_OLD },
          },
        ],
      },
      updateMachineCalls: [],
      telegramCalls: [],
      webhookCalls: [],
      telegramMode: 'ok',
    };

    const cache = new BoundedMemoryCache(100, 1024 * 1024);
    runtime = {
      db,
      cache,
      transport: createStubTransport(state),
      capabilities: createNodeCapabilities({
        version: '1.0.0-test',
        gitCommit: 'test',
        buildTime: new Date().toISOString(),
        flyctlVersion: null,
      }),
      budget: DOCKER_DEFAULT_BUDGET,
      masterEncryptionKey: 'test-master-key-0123456789abcdef',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      bootstrapToken: 'test-bootstrap-token-use-only-in-tests',
      getDiagnostics: (jobStats, budgetStats) => monitor.collect(db, cache, DOCKER_DEFAULT_BUDGET, jobStats, budgetStats),
    };

    const bundle = createCoreApp(runtime);
    app = bundle.app;
    jobs = bundle.jobs;

    // Setup admin session
    const setupRes = await app.request('/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!', bootstrapToken: runtime.bootstrapToken }),
    });
    expect(setupRes.status).toBe(201);
    cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Create an enabled Fly account
    const accRes = await app.request('/api/v1/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'Main Account', token: 'fm2_fake_token_for_unit_test_only' }),
    });
    expect(accRes.status).toBe(201);
    accountId = ((await accRes.json()) as { id: string }).id;

    // Seed apps_snapshot rows
    const appsSeed = [
      { id: 'as-1', appName: 'app-new', image: `registry.fly.io/app-new:latest@${DIGEST_OLD}`, digest: DIGEST_OLD, running: 1 },
      { id: 'as-2', appName: 'app-same', image: `registry.fly.io/app-same:latest@${DIGEST_OLD}`, digest: DIGEST_OLD, running: 1 },
      { id: 'as-3', appName: 'app-multi', image: `ghcr.io/acme/multiarch:v1@${DIGEST_AMD64}`, digest: DIGEST_AMD64, running: 1 },
      { id: 'as-4', appName: 'app-private', image: 'ghcr.io/acme/private:latest', digest: DIGEST_OLD, running: 1 },
    ];
    for (const a of appsSeed) {
      await db.execute(
        `INSERT INTO apps_snapshot (id, account_id, org_slug, app_name, status, machine_count, running_machine_count, current_image, current_digest)
         VALUES (?, ?, 'personal', ?, 'deployed', 1, ?, ?, ?)`,
        [a.id, accountId, a.appName, a.running, a.image, a.digest],
      );
    }
  });

  afterEach(async () => {
    monitor.stop();
    await db.close();
  });

  it('applies rule scope before limiting the batch and resumes a global scan', async () => {
    const engine = createCoreApp({
      ...runtime, budget: { ...runtime.budget, maxRecordsPerBatch: 1 },
    }).imageUpdate;
    await db.execute(
      "INSERT INTO automation_rules (id, name, rule_type, scope_type, condition_json) VALUES (?, ?, 'auto_image_update', ?, ?)",
      ['scoped', 'Scoped', 'app', JSON.stringify({ appNames: ['app-private'] })],
    );
    await db.execute("INSERT INTO automation_rules (id, name, rule_type, scope_type) VALUES ('global', 'Global', 'auto_image_update', 'all')");
    expect(await engine.runImageCheckRule('scoped')).toMatchObject({ items: [{ appName: 'app-private' }] });
    expect(await engine.runImageCheckRule('global')).toMatchObject({ items: [{ appName: 'app-new' }] });
    expect(await engine.runImageCheckRule('global')).toMatchObject({ items: [{ appName: 'app-same' }] });
  });

  it('falls back to in-app delivery when configured channels do not match the event', async () => {
    await db.execute(
      "INSERT INTO notification_channels (id, name, channel_type, config_enc, event_types) VALUES ('unrelated', 'Other', 'telegram', 'unused', ?)",
      [JSON.stringify(['unrelated.event'])],
    );
    const { notifications } = createCoreApp(runtime);
    const event = { eventType: 'image.update', severity: 'info' as const, title: 'Update', body: 'New image', preferTelegram: true };
    expect(await notifications.dispatch(event)).toMatchObject({ sent: 1, failed: 0 });
    expect(await notifications.dispatch({ ...event, channelIds: ['unrelated'] })).toMatchObject({ sent: 0, failed: 1 });
  });

  it('validates Telegram & webhook notification channel credentials and supports single-channel test send', async () => {
    // Reject invalid Telegram botToken
    const badTg = await app.request('/api/v1/notifications/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Bad TG',
        channelType: 'telegram',
        config: { botToken: 'not-a-valid-token', chatId: '-1001' },
      }),
    });
    expect(badTg.status).toBe(400);

    // Reject SSRF webhook URL
    const badWebhook = await app.request('/api/v1/notifications/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'SSRF Hook',
        channelType: 'webhook',
        config: { webhookUrl: 'http://127.0.0.1:8080/hook' },
      }),
    });
    expect(badWebhook.status).toBe(400);

    // Create valid Telegram channel and test-send directly to it
    const okTg = await app.request('/api/v1/notifications/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Ops Telegram',
        channelType: 'telegram',
        config: { botToken: FAKE_TG_TOKEN, chatId: '-1001234567890' },
      }),
    });
    expect(okTg.status).toBe(201);
    const { id: chId } = (await okTg.json()) as { id: string };

    const testRes = await app.request('/api/v1/notifications/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ channelId: chId }),
    });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { sent: number; failed: number };
    expect(testJson.sent).toBe(1);
    expect(testJson.failed).toBe(0);
    expect(state.telegramCalls.length).toBe(1);
    expect(state.telegramCalls[0]!.body.chat_id).toBe('-1001234567890');
    expect(state.telegramCalls[0]!.body.parse_mode).toBe('HTML');
    expect(state.telegramCalls[0]!.body.link_preview_options).toEqual({ is_disabled: true });
    expect(state.telegramCalls[0]!.body.text).toMatch(
      /^ℹ️ <b>Fly Monitor · 测试通知<\/b>\n\n<b>运行环境<\/b>：<code>docker<\/code>\n<b>发送时间<\/b>：<code>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC<\/code>$/,
    );

    const webhook = await app.request('/api/v1/notifications/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Webhook',
        channelType: 'webhook',
        config: { webhookUrl: 'https://hooks.example.com/fly-monitor' },
      }),
    });
    expect(webhook.status).toBe(201);

    const allChannels = await app.request('/api/v1/notifications/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: '{}',
    });
    expect(await allChannels.json()).toMatchObject({ sent: 2, failed: 0 });
    expect(state.webhookCalls).toEqual([{
      source: 'fly-monitor',
      eventType: 'system.test',
      severity: 'info',
      title: 'Fly Monitor Test Notification',
      body: expect.stringMatching(/^Test notification from docker runtime at /),
      cooldownOverrideSec: 0,
      timestamp: expect.any(String),
    }]);
  });

  it('detects new/up-to-date/multi-arch/unsupported digests, notifies Telegram by default, and enforces dedup cooldown', async () => {
    // Configure Telegram channel
    await app.request('/api/v1/notifications/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Primary TG',
        channelType: 'telegram',
        config: { botToken: FAKE_TG_TOKEN, chatId: '-100999' },
      }),
    });

    // Create notify_only rule covering all apps (default mode)
    const ruleRes = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Hourly Image Check',
        ruleType: 'auto_image_update',
        scopeType: 'all',
        cooldownSec: 3600,
        condition: { intervalSec: 3600 },
        action: { mode: 'notify_only' },
      }),
    });
    expect(ruleRes.status).toBe(201);
    const { id: ruleId } = (await ruleRes.json()) as { id: string };

    // Schedule & process via PersistentJobEngine
    const scheduled = await jobs.scheduleDueJobs();
    expect(scheduled.imageChecks).toBe(1);
    const processed = await jobs.processBatch(5);
    expect(processed.processed).toBeGreaterThanOrEqual(1);

    // Verify Telegram was notified exactly once (for app-new only)
    expect(state.telegramCalls.length).toBe(1);
    expect(state.telegramCalls[0]!.body.parse_mode).toBe('HTML');
    expect(state.telegramCalls[0]!.body.link_preview_options).toEqual({ is_disabled: true });
    expect(String(state.telegramCalls[0]!.body.text)).toBe([
      '🔔 <b>Fly Monitor · 发现镜像更新</b>',
      '',
      '<b>应用</b>：<code>app-new</code>',
      '<b>镜像</b>：<code>registry.fly.io/app-new:latest</code>',
      '<b>摘要</b>：<code>111111111111</code> → <code>222222222222</code>',
      '<b>规则</b>：<code>Hourly Image Check</code>',
    ].join('\n'));
    expect(state.updateMachineCalls.length).toBe(0); // notify_only never updates machines

    // Verify rule last_result recorded all 4 outcomes accurately
    const rulesList = await app.request('/api/v1/automation/rules', { headers: { Cookie: cookie } });
    const rulesJson = (await rulesList.json()) as {
      items: Array<{
        id: string;
        last_status: string;
        lastResultSummary: {
          checkedCount: number;
          updatesFound: number;
          notifiedCount: number;
          unsupportedCount: number;
          items: Array<{ appName: string; status: string }>;
        };
      }>;
    };
    const rule = rulesJson.items.find((r) => r.id === ruleId)!;
    expect(rule.last_status).toBe('succeeded');
    expect(rule.lastResultSummary.checkedCount).toBe(4);
    expect(rule.lastResultSummary.updatesFound).toBe(1);
    expect(rule.lastResultSummary.notifiedCount).toBe(1);
    expect(rule.lastResultSummary.unsupportedCount).toBe(1);

    const byApp = Object.fromEntries(rule.lastResultSummary.items.map((i) => [i.appName, i.status]));
    expect(byApp['app-new']).toBe('notified');
    expect(byApp['app-same']).toBe('up_to_date');
    expect(byApp['app-multi']).toBe('up_to_date'); // matched amd64 platform digest inside OCI index
    expect(byApp['app-private']).toBe('unsupported'); // 401 without credentials -> unsupported

    // Second manual run within cooldown: must suppress duplicate notification
    const run2 = await app.request(`/api/v1/automation/rules/${ruleId}/run`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(run2.status).toBe(200);
    const run2Json = (await run2.json()) as {
      notifiedCount: number;
      suppressedCount: number;
      items: Array<{ appName: string; status: string }>;
    };
    expect(run2Json.notifiedCount).toBe(0);
    expect(run2Json.suppressedCount).toBe(1);
    expect(run2Json.items.find((i) => i.appName === 'app-new')?.status).toBe('notified_suppressed');
    expect(state.telegramCalls.length).toBe(1); // still 1, not resent
  });

  it('records Telegram delivery failure without swallowing errors and redacts botToken', async () => {
    state.telegramMode = 'network_throw';

    await app.request('/api/v1/notifications/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Unreachable TG',
        channelType: 'telegram',
        config: { botToken: FAKE_TG_TOKEN, chatId: '-100888' },
      }),
    });

    const ruleRes = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'TG Failure Check',
        ruleType: 'auto_image_update',
        scopeType: 'app',
        condition: { intervalSec: 3600, appNames: ['app-new'] },
        action: { mode: 'notify_only' },
      }),
    });
    const { id: ruleId } = (await ruleRes.json()) as { id: string };

    const runRes = await app.request(`/api/v1/automation/rules/${ruleId}/run`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(runRes.status).toBe(200);
    const summary = (await runRes.json()) as {
      status: string;
      notificationFailedCount: number;
      items: Array<{ appName: string; status: string; message?: string }>;
    };
    expect(summary.status).toBe('partial_error');
    expect(summary.notificationFailedCount).toBe(1);
    expect(summary.items[0]?.status).toBe('notification_failed');
    // Must NEVER leak the raw Telegram botToken in error messages or DB logs
    expect(summary.items[0]?.message ?? '').not.toContain(FAKE_TG_TOKEN);

    const ntfLogs = await db.query<{ status: string; error_message: string | null }>(
      'SELECT status, error_message FROM notification_logs',
    );
    expect(ntfLogs.length).toBe(1);
    expect(ntfLogs[0]!.status).toBe('failed');
    expect(ntfLogs[0]!.error_message ?? '').not.toContain(FAKE_TG_TOKEN);
    expect(ntfLogs[0]!.error_message ?? '').not.toContain(encodeURIComponent(FAKE_TG_TOKEN));
    expect(ntfLogs[0]!.error_message ?? '').toContain('[REDACTED]');
  });

  it('enforces explicit app scope for auto_update and rolls out updates safely with Telegram notification', async () => {
    // Reject auto_update on scopeType='all'
    const rejected = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Unsafe Global Auto Update',
        ruleType: 'auto_image_update',
        scopeType: 'all',
        condition: { intervalSec: 3600 },
        action: { mode: 'auto_update' },
      }),
    });
    expect(rejected.status).toBe(400);

    // Configure Telegram channel
    await app.request('/api/v1/notifications/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Deploy TG',
        channelType: 'telegram',
        config: { botToken: FAKE_TG_TOKEN, chatId: '-100777' },
      }),
    });

    // Create valid scoped auto_update rule for app-new only
    const okRule = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Auto Update app-new',
        ruleType: 'auto_image_update',
        scopeType: 'app',
        condition: { intervalSec: 3600, appNames: ['app-new'] },
        action: { mode: 'auto_update', notifyOnUpdate: true },
      }),
    });
    expect(okRule.status).toBe(201);
    const { id: ruleId } = (await okRule.json()) as { id: string };

    const runRes = await app.request(`/api/v1/automation/rules/${ruleId}/run`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(runRes.status).toBe(200);
    const summary = (await runRes.json()) as {
      updatedCount: number;
      notifiedCount: number;
      items: Array<{ appName: string; status: string; deploymentId?: string }>;
    };
    expect(summary.updatedCount).toBe(1);
    expect(summary.notifiedCount).toBe(1);
    expect(summary.items[0]?.status).toBe('updated');
    expect(state.updateMachineCalls.length).toBe(1);
    expect(state.updateMachineCalls[0]?.appName).toBe('app-new');
    expect((state.updateMachineCalls[0]?.body.config as { image?: string }).image).toBe(
      `registry.fly.io/app-new:latest@${DIGEST_NEW}`,
    );
    expect(String(state.telegramCalls[0]?.body.text)).toBe([
      '✅ <b>Fly Monitor · 自动更新完成</b>',
      '',
      '<b>应用</b>：<code>app-new</code>',
      '<b>镜像</b>：<code>registry.fly.io/app-new:latest</code>',
      '<b>摘要</b>：<code>111111111111</code> → <code>222222222222</code>',
      '<b>机器</b>：已更新 1 台',
      '<b>规则</b>：<code>Auto Update app-new</code>',
    ].join('\n'));

    // Verify apps_snapshot updated and deployment recorded previous digest for rollback
    const snap = await db.queryOne<{ current_digest: string }>(
      'SELECT current_digest FROM apps_snapshot WHERE app_name = ?',
      ['app-new'],
    );
    expect(snap?.current_digest).toBe(DIGEST_NEW);

    const dep = await db.queryOne<{ status: string; previous_image_digest: string; image_digest: string }>(
      'SELECT status, previous_image_digest, image_digest FROM deployments WHERE app_name = ?',
      ['app-new'],
    );
    expect(dep?.status).toBe('succeeded');
    expect(dep?.previous_image_digest).toBe(DIGEST_OLD);
    expect(dep?.image_digest).toBe(DIGEST_NEW);

    const logRow = await db.queryOne<{ body: string }>(
      `SELECT body FROM notification_logs WHERE event_type = 'image.auto_updated' ORDER BY created_at DESC LIMIT 1`,
    );
    expect(logRow?.body).toBe(
      [
        `Image: registry.fly.io/app-new:latest@sha256:…${DIGEST_NEW.slice(-8)}`,
        `Previous: sha256:…${DIGEST_OLD.slice(-8)}`,
        `Latest: sha256:…${DIGEST_NEW.slice(-8)}`,
        'Machines updated: 1',
      ].join('\n'),
    );
  });

  it('respects stopped/auto-stop machines, single-app deployment mutex, and preserves snapshot on failure', async () => {
    const channelRes = await app.request('/api/v1/notifications/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'TG',
        channelType: 'telegram',
        config: { botToken: FAKE_TG_TOKEN, chatId: '-100123' },
      }),
    });
    expect(channelRes.status).toBe(201);

    // Seed stopped & mixed apps pointing at registry.fly.io/app-new (which has DIGEST_NEW)
    await db.execute(
      `INSERT INTO apps_snapshot (id, account_id, org_slug, app_name, status, machine_count, running_machine_count, current_image, current_digest)
       VALUES ('as-stop', ?, 'personal', 'app-stopped', 'deployed', 1, 0, ?, ?),
              ('as-mix', ?, 'personal', 'app-mixed', 'deployed', 2, 1, ?, ?)`,
      [
        accountId,
        `registry.fly.io/app-new:latest@${DIGEST_OLD}`,
        DIGEST_OLD,
        accountId,
        `registry.fly.io/app-new:latest@${DIGEST_OLD}`,
        DIGEST_OLD,
      ],
    );

    // Simulate active deployment mutex on app-new
    await db.execute(
      `INSERT INTO deployments (id, account_id, app_name, deploy_type, status) VALUES ('dep-lock', ?, 'app-new', 'pull_latest', 'running')`,
      [accountId],
    );

    const ruleRes = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Auto Update Safety Check',
        ruleType: 'auto_image_update',
        scopeType: 'app',
        condition: { intervalSec: 3600, appNames: ['app-new', 'app-stopped', 'app-mixed'] },
        action: { mode: 'auto_update' },
      }),
    });
    const { id: ruleId } = (await ruleRes.json()) as { id: string };

    const runRes = await app.request(`/api/v1/automation/rules/${ruleId}/run`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(runRes.status).toBe(200);
    const summary = (await runRes.json()) as {
      items: Array<{ appName: string; status: string }>;
    };
    const byApp = Object.fromEntries(summary.items.map((i) => [i.appName, i.status]));

    // 1. Single-app mutex respected
    expect(byApp['app-new']).toBe('skipped_conflict');
    // 2. All-stopped app not started
    expect(byApp['app-stopped']).toBe('skipped_stopped');
    const stoppedNotification = state.telegramCalls.find((call) => String(call.body.text).includes('<b>应用</b>：<code>app-stopped</code>'));
    expect(String(stoppedNotification?.body.text)).toBe([
      '⏭️ <b>Fly Monitor · 已跳过自动更新</b>',
      '',
      '<b>应用</b>：<code>app-stopped</code>',
      '<b>镜像</b>：<code>registry.fly.io/app-new:latest</code>',
      '<b>摘要</b>：<code>111111111111</code> → <code>222222222222</code>',
      '<b>原因</b>：应用当前已停止，保留停止/自动停止状态',
      '<b>规则</b>：<code>Auto Update Safety Check</code>',
    ].join('\n'));
    // 3. Mixed app updates started machine normally and sets skip_launch: true on stopped machine
    expect(byApp['app-mixed']).toBe('updated');
    const mixCall1 = state.updateMachineCalls.find((c) => c.machineId === 'm-mix-1');
    const mixCall2 = state.updateMachineCalls.find((c) => c.machineId === 'm-mix-2');
    expect(mixCall1?.body.skip_launch).toBeUndefined();
    expect(mixCall2?.body.skip_launch).toBe(true);

    // 4. Failure preserves old snapshot
    await db.execute(`DELETE FROM deployments WHERE id = 'dep-lock'`);
    state.failUpdateForApp = 'app-new';

    const failRuleRes = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Fail Snapshot Check',
        ruleType: 'auto_image_update',
        scopeType: 'app',
        condition: { intervalSec: 3600, appNames: ['app-new'] },
        action: { mode: 'auto_update' },
      }),
    });
    const { id: failRuleId } = (await failRuleRes.json()) as { id: string };
    const failRun = await app.request(`/api/v1/automation/rules/${failRuleId}/run`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    const failSummary = (await failRun.json()) as {
      failedCount: number;
      items: Array<{ appName: string; status: string }>;
    };
    expect(failSummary.failedCount).toBe(1);
    expect(failSummary.items[0]?.status).toBe('update_failed');
    expect(String(state.telegramCalls.at(-1)?.body.text)).toContain('⚠️ <b>Fly Monitor · 自动更新失败</b>');
    expect(String(state.telegramCalls.at(-1)?.body.text)).toContain(
      '<b>目标摘要</b>：<code>222222222222</code>\n<b>规则</b>：<code>Fail Snapshot Check</code>\n<b>错误</b>：<code>',
    );

    // Old apps_snapshot must remain intact
    const oldSnap = await db.queryOne<{ current_digest: string; current_image: string }>(
      'SELECT current_digest, current_image FROM apps_snapshot WHERE app_name = ?',
      ['app-new'],
    );
    expect(oldSnap?.current_digest).toBe(DIGEST_OLD);
    expect(oldSnap?.current_image).toBe(`registry.fly.io/app-new:latest@${DIGEST_OLD}`);
  });

  it('supports enabling/disabling rules via PATCH and skips disabled rules in scheduler', async () => {
    const ruleRes = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Toggleable Rule',
        ruleType: 'auto_image_update',
        scopeType: 'all',
        condition: { intervalSec: 3600 },
        action: { mode: 'notify_only' },
      }),
    });
    const { id: ruleId } = (await ruleRes.json()) as { id: string };

    // Disable rule
    const patchRes = await app.request(`/api/v1/automation/rules/${ruleId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchRes.status).toBe(200);

    const scheduled = await jobs.scheduleDueJobs();
    expect(scheduled.imageChecks).toBe(0);
  });

  it('falls back to Fly remote image resolution during scheduled image checks when Docker Hub returns 429', async () => {
    state.registryByRepo['registry-1.docker.io/debug502/comm2api'] = { status: 429 };
    state.flyImageByAppRef = {
      'app-dockerhub:docker.io/debug502/comm2api:latest': {
        ref: 'docker-hub-mirror.fly.io/debug502/comm2api:latest',
        digest: DIGEST_NEW,
        manifest: { mediaType: 'application/vnd.oci.image.manifest.v1+json' },
      },
    };
    state.flyImageLookups = [];
    state.registryRequests = [];

    await db.execute(
      `INSERT INTO apps_snapshot (id, account_id, app_name, org_slug, status, current_image, current_digest, running_machine_count)
       VALUES ('snap-dh', ?, 'app-dockerhub', 'personal', 'deployed', ?, ?, 1)`,
      [accountId, `docker-hub-mirror.fly.io/debug502/comm2api:latest@${DIGEST_OLD}`, DIGEST_OLD],
    );

    const ruleRes = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Docker Hub Fly Resolver Check',
        ruleType: 'auto_image_update',
        scopeType: 'app',
        condition: { intervalSec: 3600, appNames: ['app-dockerhub'] },
        action: { mode: 'notify_only' },
      }),
    });
    const { id: ruleId } = (await ruleRes.json()) as { id: string };

    const runRes = await app.request(`/api/v1/automation/rules/${ruleId}/run`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(runRes.status).toBe(200);
    const summary = (await runRes.json()) as {
      updatesFound: number;
      failedCount: number;
      items: Array<{ appName: string; status: string; latestDigest: string | null }>;
    };

    expect(summary.failedCount).toBe(0);
    expect(summary.updatesFound).toBe(1);
    expect(summary.items).toMatchObject([
      { appName: 'app-dockerhub', status: 'notified', latestDigest: DIGEST_NEW },
    ]);
    expect(state.registryRequests).toEqual(['registry-1.docker.io/v2/debug502/comm2api/manifests/latest']);
    expect(state.flyImageLookups).toEqual(['app-dockerhub:docker.io/debug502/comm2api:latest']);
  });

  it('detects updates from GHCR directly even when Fly GraphQL returns a stale cached digest', async () => {
    state.registryByRepo['ghcr.io/silentely/tg-signpulse'] = {
      status: 200,
      digest: DIGEST_NEW,
      contentType: 'application/vnd.oci.image.index.v1+json',
      bodyText: JSON.stringify({
        manifests: [{ digest: DIGEST_AMD64, platform: { architecture: 'amd64', os: 'linux' } }],
      }),
    };
    state.flyImageByAppRef = {
      'app-ghcr-dev:ghcr.io/silentely/tg-signpulse:dev': {
        ref: 'ghcr.io/silentely/tg-signpulse:dev',
        digest: DIGEST_OLD,
        manifest: { mediaType: 'application/vnd.oci.image.manifest.v1+json' },
      },
    };
    state.flyImageLookups = [];
    state.registryRequests = [];

    await db.execute(
      `INSERT INTO apps_snapshot (id, account_id, app_name, org_slug, status, current_image, current_digest, running_machine_count)
       VALUES ('snap-ghcr-dev', ?, 'app-ghcr-dev', 'personal', 'deployed', 'ghcr.io/silentely/tg-signpulse:dev', ?, 1)`,
      [accountId, DIGEST_OLD],
    );

    const ruleRes = await app.request('/api/v1/automation/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'GHCR Direct Check',
        ruleType: 'auto_image_update',
        scopeType: 'app',
        condition: { intervalSec: 3600, appNames: ['app-ghcr-dev'] },
        action: { mode: 'notify_only' },
      }),
    });
    const { id: ruleId } = (await ruleRes.json()) as { id: string };

    const runRes = await app.request(`/api/v1/automation/rules/${ruleId}/run`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(runRes.status).toBe(200);
    const summary = (await runRes.json()) as {
      updatesFound: number;
      failedCount: number;
      items: Array<{ appName: string; status: string; latestDigest: string | null }>;
    };

    expect(summary.failedCount).toBe(0);
    expect(summary.updatesFound).toBe(1);
    expect(summary.items).toMatchObject([
      { appName: 'app-ghcr-dev', status: 'notified', latestDigest: DIGEST_NEW },
    ]);
    expect(state.registryRequests).toEqual([
      'ghcr.io/v2/silentely/tg-signpulse/manifests/dev',
      'ghcr.io/v2/silentely/tg-signpulse/manifests/dev',
    ]);
    expect(state.flyImageLookups).toEqual([]);
  });

  it('escapes HTML special characters in Telegram notifications and formats generic events cleanly', async () => {
    await app.request('/api/v1/notifications/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'HTML Escape TG',
        channelType: 'telegram',
        config: { botToken: FAKE_TG_TOKEN, chatId: '-100555' },
      }),
    });

    const { notifications } = createCoreApp(runtime);
    await notifications.dispatch({
      eventType: 'system.alert',
      severity: 'warning',
      title: 'Alert <prod> & staging',
      body: 'Value > threshold & needs check',
      preferTelegram: true,
    });

    expect(state.telegramCalls.length).toBe(1);
    expect(state.telegramCalls[0]!.body.parse_mode).toBe('HTML');
    expect(state.telegramCalls[0]!.body.link_preview_options).toEqual({ is_disabled: true });
    expect(state.telegramCalls[0]!.body.text).toBe([
      '⚠️ <b>Fly Monitor · 警告</b>',
      '',
      '<b>Alert &lt;prod&gt; &amp; staging</b>',
      'Value &gt; threshold &amp; needs check',
    ].join('\n'));
  });
});
