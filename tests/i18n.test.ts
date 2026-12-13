import { describe, expect, it } from 'vitest';
import {
  DICT,
  t,
  translateAutoStop,
  translateCapabilityFeature,
  translateChannelType,
  translateKnownBackendText,
  translateProtectionMode,
  translateRuleType,
  translateStatus,
  translateTokenType,
} from '../web/src/lib/i18n.js';
import { formatBytes, formatRelativeTime } from '../web/src/lib/api.js';

function extractPlaceholders(template: string): string[] {
  const matches = template.match(/\{[a-zA-Z0-9_]+\}/g) ?? [];
  return [...new Set(matches)].sort();
}

describe('Web i18n completeness and helpers', () => {
  it('keeps zh and en dictionary keys in exact parity with non-empty values', () => {
    const enKeys = Object.keys(DICT.en).sort();
    const zhKeys = Object.keys(DICT.zh).sort();

    expect(zhKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(200);

    for (const key of enKeys) {
      const enVal = DICT.en[key as keyof typeof DICT.en];
      const zhVal = DICT.zh[key as keyof typeof DICT.zh];
      expect(enVal.trim().length, `en.${key} should not be empty`).toBeGreaterThan(0);
      expect(zhVal.trim().length, `zh.${key} should not be empty`).toBeGreaterThan(0);
      expect(
        extractPlaceholders(zhVal),
        `placeholders mismatch for key "${key}"`,
      ).toEqual(extractPlaceholders(enVal));
    }
  });

  it('interpolates variables and falls back gracefully', () => {
    expect(t('zh', 'overviewAccountsMeta', { active: 3, error: 1 })).toBe('3 正常 · 1 异常');
    expect(t('en', 'overviewAccountsMeta', { active: 3, error: 1 })).toBe('3 active · 1 error');
    expect(t('zh', 'unknown_key_xyz')).toBe('unknown_key_xyz');
  });

  it('translates status and enum labels while preserving unknown raw values', () => {
    expect(translateStatus('zh', 'running')).toBe('运行中');
    expect(translateStatus('en', 'running')).toBe('Running');
    expect(translateStatus('zh', 'UNHEALTHY')).toBe('异常');
    expect(translateStatus('zh', 'retry_scheduled')).toBe('待重试');
    expect(translateStatus('zh', 'docker_only')).toBe('仅 Docker');
    expect(translateStatus('zh', 'custom_raw_value')).toBe('custom_raw_value');

    expect(translateRuleType('zh', 'auto_recover')).toContain('自动恢复');
    expect(translateChannelType('zh', 'wecom')).toBe('企业微信');
    expect(translateProtectionMode('zh', 'notify_only')).toBe('仅通知');
    expect(translateAutoStop('zh', 'suspend')).toBe('挂起');
    expect(translateTokenType('zh', 'org')).toBe('组织级');
    expect(translateCapabilityFeature('zh', 'billingRestApi')).toBe('账单 REST API');
    expect(
      translateKnownBackendText(
        'zh',
        'Observed instance network counters (not official billable egress). Verify exact transfer charges in Billing.',
      ),
    ).toContain('观测到的实例网卡计数器');
    expect(translateKnownBackendText('zh', 'arbitrary error message')).toBe('arbitrary error message');
  });

  it('formats bytes and relative time according to locale', () => {
    expect(formatBytes(null, 'zh')).toBe('不可用');
    expect(formatBytes(null, 'en')).toBe('Unavailable');
    expect(formatBytes(1024, 'zh')).toBe('1.0 KB');

    const tenSecondsAgo = new Date(Date.now() - 10_000).toISOString();
    expect(formatRelativeTime(tenSecondsAgo, 'zh')).toMatch(/秒前$/);
    expect(formatRelativeTime(tenSecondsAgo, 'en')).toMatch(/s ago$/);
  });
});
