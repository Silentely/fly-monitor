import { describe, expect, it } from 'vitest';
import { buildUrl, isTestHarnessPath, parseLocation } from '../web/src/lib/router.js';
import { generateRestoreUploadId, sha256HexBytes } from '../web/src/lib/backup.js';
import { buildPathParamsRecord, extractPathParamNames } from '../web/src/lib/explorerParams.js';
import {
  formatDeploymentRefLabel,
  formatImageRefLabel,
  formatImageTagLabel,
  shortDigestLabel,
  shortenDigestsInText,
} from '../web/src/components/apps/types.js';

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

describe('Web deployment and image label helpers', () => {
  const digest = 'sha256:099fa58d85f7100727a1808a3b9b83011aa90b24e4cbafef11e6391b068258e3';

  it('shortens sha256 digests to their last 8 characters', () => {
    expect(shortDigestLabel(digest)).toBe('sha256:…068258e3');
    expect(shortDigestLabel(null)).toBe('—');
  });

  it('prefers image tags over pinned digests and shortens untagged digests', () => {
    expect(formatImageTagLabel(`docker-hub-mirror.fly.io/debug502/comm2api:latest@${digest}`, 'zh')).toBe(
      'docker-hub-mirror.fly.io/debug502/comm2api:latest',
    );
    expect(formatImageRefLabel(`docker-hub-mirror.fly.io/debug502/comm2api:latest@${digest}`, 'zh')).toBe(
      'docker-hub-mirror.fly.io/debug502/comm2api:latest',
    );
    expect(formatImageRefLabel(`docker-hub-mirror.fly.io/debug502/comm2api@${digest}`, 'zh')).toBe(
      'docker-hub-mirror.fly.io/debug502/comm2api@sha256:…068258e3',
    );
    expect(formatImageRefLabel(digest, 'zh')).toBe('sha256:…068258e3');
    expect(formatImageRefLabel('docker-hub-mirror.fly.io/debug502/comm2api', 'zh')).toContain('未记录标签');
  });

  it('shortens digest-bearing refs and git commit SHAs in deployment records', () => {
    expect(formatDeploymentRefLabel(`registry.fly.io/demo:release@${digest}`, 'zh')).toBe(
      'registry.fly.io/demo:release',
    );
    expect(formatDeploymentRefLabel('0123456789abcdef0123456789abcdef01234567', 'zh')).toBe('0123456…');
    expect(formatDeploymentRefLabel('main', 'zh')).toBe('main');
  });

  it('shortens inline sha256 digests in alert bodies while leaving already-shortened or non-digest values intact', () => {
    const body =
      `Image: docker-hub-mirror.fly.io/debug502/comm2api:latest@${digest}\n` +
      `Previous: sha256:051e25cc08b3... Latest: ${digest} Machines updated: 1`;
    expect(shortenDigestsInText(body)).toBe(
      'Image: docker-hub-mirror.fly.io/debug502/comm2api:latest@sha256:…068258e3\n' +
        'Previous: sha256:051e25cc08b3... Latest: sha256:…068258e3 Machines updated: 1',
    );
    expect(shortenDigestsInText('my-app:0123456789abcdef0123')).toBe('my-app:0123456789abcdef0123');
    expect(shortenDigestsInText(null)).toBe('');
  });
});
