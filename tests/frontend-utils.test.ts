import { describe, expect, it } from 'vitest';
import { buildUrl, isTestHarnessPath, parseLocation } from '../web/src/lib/router.js';
import { generateRestoreUploadId, sha256HexBytes } from '../web/src/lib/backup.js';
import { buildPathParamsRecord, extractPathParamNames } from '../web/src/lib/explorerParams.js';

describe('Web router helpers', () => {
  it('maps all routes bidirectionally and falls back to overview', () => {
    const cases: Array<[string, string]> = [
      ['/', 'overview'],
      ['/accounts', 'accounts'],
      ['/apps', 'apps'],
      ['/billing', 'billing'],
      ['/monitoring', 'monitoring'],
      ['/operations', 'operations'],
      ['/proxies', 'proxies'],
      ['/explorer', 'explorer'],
      ['/system-logs', 'system_logs'],
      ['/diagnostics', 'diagnostics'],
    ];

    for (const [path, tab] of cases) {
      expect(parseLocation(path).tab).toBe(tab);
      expect(parseLocation(`${path}/`).tab).toBe(tab);
      expect(buildUrl(tab as never)).toBe(path);
    }

    expect(parseLocation('/non-existent-path').tab).toBe('overview');
    expect(buildUrl('apps', { app: 'my-api', accountId: 'acc_1', empty: '' })).toBe(
      '/apps?app=my-api&accountId=acc_1',
    );
    expect(isTestHarnessPath('/__apps-regression')).toBe(true);
    expect(isTestHarnessPath('/apps')).toBe(false);
  });
});

describe('Web backup upload helpers', () => {
  it('generates valid upload IDs and accurate SHA-256 digests', async () => {
    const id = generateRestoreUploadId();
    expect(id).toMatch(/^[a-zA-Z0-9_-]{16,80}$/);

    const digest = await sha256HexBytes(new TextEncoder().encode('abc'));
    expect(digest).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('Web explorer path param helpers', () => {
  it('extracts unique path params in order and merges overrides', () => {
    const names = extractPathParamNames('/v1/apps/{app_name}/machines/{machine_id}/apps/{app_name}');
    expect(names).toEqual(['app_name', 'machine_id']);

    const merged = buildPathParamsRecord(
      names,
      { app_name: 'demo-app', machine_id: '' },
      '{"machine_id": "m_123", "extra": "val"}',
    );
    expect(merged).toEqual({
      app_name: 'demo-app',
      extra: 'val',
    });
  });
});
