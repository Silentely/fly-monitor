import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { startStandaloneServer } from '../apps/standalone/src/index.js';
import { createCoreApp } from '../packages/core/src/index.js';
import { rotateStandaloneMasterKey, runMigrations } from '../packages/database/src/index.js';
import { BoundedMemoryCache, createNodeCapabilities, NodeSqliteProvider } from '../packages/runtime/node/src/index.js';
import { decryptSecret, encryptSecret } from '../packages/security/src/index.js';
import { DOCKER_DEFAULT_BUDGET, type RuntimeContext } from '../packages/shared/src/index.js';

const bootstrapToken = 'unit-test-bootstrap-token-long-enough';
const masterEncryptionKey = 'unit-test-master-encryption-key';
const sessionSecret = 'unit-test-cookie-signing-secret';
const credentials = { username: 'admin', password: 'ValidLocalPassword!' };

async function database() {
  const db = new NodeSqliteProvider(':memory:');
  await runMigrations(db);
  return db;
}

function runtime(db: NodeSqliteProvider): RuntimeContext {
  return {
    db,
    cache: new BoundedMemoryCache(32, 16 * 1024),
    transport: {
      supportedProtocols: ['direct'],
      async request(req) {
        const path = new URL(req.url).pathname;
        const machine = {
          id: 'machine-1',
          state: 'started',
          config: {
            image: 'example/app:1',
            env: { ADMIN_PASSWORD: 'private-admin-value', OTHER: 'private-unlabelled-value' },
            files: [{ raw_value: 'private-inline-file' }],
          },
        };
        return {
          status: 200, statusText: 'OK', headers: {}, latencyMs: 1,
          bodyText: JSON.stringify(path.endsWith('/machine-1') ? machine : [machine]),
        };
      },
      async testProxy() { return { ok: true, latencyMs: 1 }; },
    },
    capabilities: createNodeCapabilities({ version: 'test', gitCommit: 'test', buildTime: 'test' }),
    budget: DOCKER_DEFAULT_BUDGET,
    masterEncryptionKey,
    sessionSecret,
    bootstrapToken,
    async getDiagnostics() { throw new Error('Diagnostics unused'); },
  };
}

function json(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

describe('protected administrator bootstrap', () => {
  it('resumes an oversized restore and commits it only once', async () => {
    const db = await database();
    try {
      const cfg = runtime(db);
      const { app } = createCoreApp({ ...cfg, budget: { ...cfg.budget, maxRequestBodyBytes: 512 * 1024 } });
      const setup = await app.request('/api/v1/auth/setup', json({ ...credentials, bootstrapToken }));
      const Cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
      const value = 'x'.repeat(420_000);
      await db.execute("INSERT INTO system_settings (key, value_json) VALUES ('large', ?)", [value]);
      const exported = await app.request('/api/v1/system/backup/export', { method: 'POST', headers: { Cookie } });
      const bytes = new Uint8Array(await exported.arrayBuffer());
      expect(bytes.length).toBeGreaterThan(512 * 1024);
      await db.execute("DELETE FROM system_settings WHERE key = 'large'");
      const base = '/api/v1/system/backup/restore/uploads/test-upload-000001';
      const manifest = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      const commit = (body = manifest) => app.request(base + '/commit', json(body, { Cookie }));
      const put = (index: number) => app.request(base + '/parts/' + index, {
        method: 'PUT', headers: { Cookie }, body: bytes.slice(index * 262144, (index + 1) * 262144),
      });
      expect((await put(1)).status).toBe(204);
      expect((await commit()).status).toBe(409);
      expect((await put(0)).status).toBe(204);
      expect((await put(0)).status).toBe(204);
      expect((await put(2)).status).toBe(204);
      expect((await commit({ ...manifest, sha256: '0'.repeat(64) })).status).toBe(400);
      expect(await db.queryOne("SELECT value_json FROM system_settings WHERE key = 'large'")).toBeNull();
      expect((await commit()).status).toBe(200);
      expect(await db.queryOne("SELECT length(value_json) AS size FROM system_settings WHERE key = 'large'")).toEqual({ size: value.length });
      await db.execute("UPDATE system_settings SET value_json = 'new' WHERE key = 'large'");
      expect((await commit()).status).toBe(200);
      expect(await db.queryOne("SELECT value_json FROM system_settings WHERE key = 'large'")).toEqual({ value_json: 'new' });
    } finally {
      await db.close();
    }
  });

  it('logs a failed scheduler tick and retains the last successful tick in diagnostics', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const server = await startStandaloneServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', masterEncryptionKey, sessionSecret, bootstrapToken });
    try {
      const execute = server.runtime.db.execute.bind(server.runtime.db);
      const initial = await server.runtime.getDiagnostics({ pending: 0, running: 0, failed24h: 0 }, { dbWritesToday: 0, degradedMode: false });
      expect(initial).toMatchObject({ scheduler: { enabled: true, lastSuccessAt: null } });
      await vi.advanceTimersByTimeAsync(60_000);
      const success = new Date().toISOString();
      vi.spyOn(server.runtime.db, 'execute').mockImplementation((sql, params) => {
        if (sql.includes('Lease expired before completion')) throw new Error('scheduler test failure');
        return execute(sql, params);
      });
      await vi.advanceTimersByTimeAsync(60_000);
      const diagnostics = await server.runtime.getDiagnostics({ pending: 0, running: 0, failed24h: 0 }, { dbWritesToday: 0, degradedMode: false });
      expect(diagnostics).toMatchObject({ scheduler: { lastSuccessAt: success } });
      expect(await server.runtime.db.query("SELECT message, details_json FROM system_logs WHERE level = 'error'")).toEqual([
        { message: 'Background scheduler tick failed: scheduler test failure', details_json: JSON.stringify({ lastSchedulerSuccessAt: success }) },
      ]);
      expect((await server.app.request('/healthz')).status).toBe(200);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      await server.shutdown();
    }
  });

  it('retains the login limit across fresh application instances', async () => {
    const db = await database();
    try {
      for (let i = 0; i < 16; i++) {
        const { app } = createCoreApp(runtime(db));
        const response = await app.request('/api/v1/auth/login', json(
          { username: 'missing-user', password: 'unused' },
          { 'X-Forwarded-For': `192.0.2.${i + 1}` },
        ));
        expect(response.status).toBe(i === 15 ? 429 : 401);
      }
    } finally {
      await db.close();
    }
  });

  it('limits the actual bytes of a request independently of its declared size', async () => {
    const db = await database();
    try {
      const cfg = runtime(db);
      const { app } = createCoreApp({ ...cfg, budget: { ...cfg.budget, maxRequestBodyBytes: 32 } });
      for (const headers of [{}, { 'Content-Length': '1' }]) {
        const response = await app.request('/api/v1/auth/setup', json({ ...credentials, bootstrapToken }, headers));
        expect(response.status).toBe(413);
      }
      expect(await db.query('SELECT id FROM users')).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it('reports the encrypted backup size against the restore request budget', async () => {
    const db = await database();
    try {
      const cfg = runtime(db);
      const { app } = createCoreApp(cfg);
      const setup = await app.request('/api/v1/auth/setup', json({ ...credentials, bootstrapToken }));
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
      const response = await app.request('/api/v1/system/backup/export', { method: 'POST', headers: { Cookie: cookie } });
      expect(response.status).toBe(200);
      expect(Number(response.headers.get('X-Backup-Restore-Limit'))).toBe(cfg.budget.maxRequestBodyBytes);
      expect(Number(response.headers.get('X-Backup-Size'))).toBe((await response.arrayBuffer()).byteLength);
    } finally {
      await db.close();
    }
  });

  it('requires the configured credential and refuses setup when no credential is configured', async () => {
    const db = await database();
    try {
      const configured = createCoreApp(runtime(db)).app;
      expect((await configured.request('/api/v1/auth/setup', json(credentials))).status).toBe(403);
      const unconfigured = createCoreApp({ ...runtime(db), bootstrapToken: undefined }).app;
      expect((await unconfigured.request('/api/v1/auth/setup', json({ ...credentials, bootstrapToken }))).status).toBe(403);
      expect(await db.query('SELECT id FROM users')).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it('creates only one administrator and session across concurrent authorized setup requests', async () => {
    const db = await database();
    try {
      const app = createCoreApp(runtime(db)).app;
      const responses = await Promise.all(['first-admin', 'second-admin'].map((username) =>
        app.request('/api/v1/auth/setup', json({ ...credentials, username, bootstrapToken })),
      ));
      expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
      const cookie = responses.find(({ status }) => status === 201)!.headers.get('set-cookie')!.split(';')[0]!;
      const status = await app.request('/api/v1/auth/status', { headers: { Cookie: cookie } });
      expect(await status.json()).toMatchObject({ initialized: true, authenticated: true });
      expect(await db.query('SELECT id FROM users')).toHaveLength(1);
      expect(await db.query('SELECT id FROM sessions')).toHaveLength(1);
    } finally {
      await db.close();
    }
  });

  it('rolls back the user when creation of the initial session fails', async () => {
    const db = await database();
    try {
      const app = createCoreApp(runtime(db)).app;
      await db.execRaw("CREATE TRIGGER reject_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'session rejected'); END");
      const request = () => app.request('/api/v1/auth/setup', json({ ...credentials, bootstrapToken }));
      expect((await request()).status).toBe(500);
      expect(await db.query('SELECT id FROM users')).toEqual([]);
      await db.execRaw('DROP TRIGGER reject_session');
      expect((await request()).status).toBe(201);
    } finally {
      await db.close();
    }
  });
});

describe('Standalone runtime credentials', () => {
  it.each([
    { master: undefined, session: sessionSecret, field: 'MASTER_ENCRYPTION_KEY' },
    { master: masterEncryptionKey, session: undefined, field: 'SESSION_SECRET' },
    { master: 'replace-with-at-least-32-random-characters', session: sessionSecret, field: 'MASTER_ENCRYPTION_KEY' },
    { master: masterEncryptionKey, session: 'dev-insecure-session-secret-change-in-production-32bytes', field: 'SESSION_SECRET' },
  ])('does not start with missing or placeholder $field', async ({ master, session, field }) => {
    vi.stubEnv('MASTER_ENCRYPTION_KEY', master);
    vi.stubEnv('SESSION_SECRET', session);
    vi.stubEnv('ENABLE_FLYCTL', 'false');
    try {
      const start = async () => {
        const started = await startStandaloneServer({ dbPath: ':memory:', host: '127.0.0.1', port: 0, enableScheduler: false });
        await started.shutdown();
      };
      await expect(start()).rejects.toThrow(field);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('re-encrypts existing account, proxy and channel credentials with the new key', async () => {
    const db = await database();
    const previousKey = 'legacy-test-master-encryption-key';
    try {
      const priorAccount = await encryptSecret('account-value', previousKey);
      const priorProxy = await encryptSecret('proxy-value', previousKey);
      const priorChannel = await encryptSecret('{"chatId":"test"}', previousKey);
      await db.execute("INSERT INTO accounts (id, name, token_enc) VALUES ('acc', 'test', ?)", [priorAccount]);
      await db.execute("INSERT INTO proxies (id, name, protocol, password_enc) VALUES ('proxy', 'test', 'https', ?)", [priorProxy]);
      await db.execute("INSERT INTO notification_channels (id, name, channel_type, config_enc) VALUES ('ch', 'test', 'in_app', ?)", [priorChannel]);
      await expect(rotateStandaloneMasterKey(db, 'wrong-previous-encryption-key', masterEncryptionKey)).rejects.toThrow();
      expect(await db.queryOne('SELECT token_enc FROM accounts')).toEqual({ token_enc: priorAccount });
      expect(await rotateStandaloneMasterKey(db, previousKey, masterEncryptionKey)).toBe(3);
      for (const [table, column, plaintext] of [
        ['accounts', 'token_enc', 'account-value'],
        ['proxies', 'password_enc', 'proxy-value'],
        ['notification_channels', 'config_enc', '{"chatId":"test"}'],
      ]) {
        const row = await db.queryOne<{ ciphertext: string }>(`SELECT "${column}" AS ciphertext FROM "${table}"`);
        await expect(decryptSecret(row!.ciphertext, masterEncryptionKey)).resolves.toBe(plaintext);
        await expect(decryptSecret(row!.ciphertext, previousKey)).rejects.toThrow();
      }
    } finally {
      await db.close();
    }
  });
});

describe('read-only machine responses', () => {
  it('returns diagnostically useful data without environment values or inline files', async () => {
    const db = await database();
    try {
      const app = createCoreApp(runtime(db)).app;
      const setup = await app.request('/api/v1/auth/setup', json({ ...credentials, bootstrapToken }));
      expect(setup.status).toBe(201);
      const cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
      const token = await app.request('/api/v1/auth/tokens', json({ name: 'reader', scopes: ['read'] }, { Cookie: cookie }));
      expect(token.status).toBe(201);
      const { rawToken } = await token.json() as { rawToken: string };
      const account = await app.request('/api/v1/accounts', json({ name: 'Test account', token: 'local-test-token' }, { Cookie: cookie }));
      expect(account.status).toBe(201);
      const { id: accountId } = await account.json() as { id: string };

      for (const endpointId of ['machines-list', 'machines-get']) {
        const res = await app.request('/api/v1/explorer/execute', json({
          accountId, endpointId, pathParams: { app_name: 'test-app', machine_id: 'machine-1' },
        }, { Authorization: `Bearer ${rawToken}` }));
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).not.toContain('private-');
        const { data } = JSON.parse(body);
        expect(Array.isArray(data) ? data[0] : data).toMatchObject({
          id: 'machine-1', state: 'started', config: { image: 'example/app:1' },
        });
      }
    } finally {
      await db.close();
    }
  });
});
