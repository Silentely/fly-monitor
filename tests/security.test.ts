import { describe, it, expect } from 'vitest';
import {
  encryptSecret,
  decryptSecret,
  hashPassword,
  verifyPassword,
  signHmacToken,
  verifyHmacToken,
  assertSafeExternalUrl,
  assertSafeIpAddress,
  assertSafeProxyHost,
  redactSensitiveText,
  redactSensitiveValue,
} from '../packages/security/src/index.js';

describe('Security & Crypto', () => {
  const masterKey = 'super-secret-master-key-at-least-32-chars!';

  it('encrypts and decrypts secrets with AES-256-GCM and rejects wrong key', async () => {
    const plain = 'FlyV1 fm2_example_secret_token_123456';
    const enc = await encryptSecret(plain, masterKey, 'v1');
    expect(enc.startsWith('v1:')).toBe(true);
    expect(enc).not.toContain(plain);

    const dec = await decryptSecret(enc, masterKey);
    expect(dec).toBe(plain);

    await expect(decryptSecret(enc, 'wrong-master-key-at-least-32-chars!')).rejects.toThrow();
  });

  it('supports key rotation via fallback version map', async () => {
    const oldKey = 'old-master-key-for-rotation-test-32bytes';
    const newKey = 'new-master-key-for-rotation-test-32bytes';
    const enc = await encryptSecret('my-token', oldKey, 'v1');
    const dec = await decryptSecret(enc, newKey, { v1: oldKey });
    expect(dec).toBe('my-token');
  });

  it('hashes and verifies passwords with PBKDF2-SHA256', async () => {
    const hash = await hashPassword('CorrectHorseBatteryStaple!');
    expect(hash.startsWith('pbkdf2_sha256$100000$')).toBe(true);
    expect(await verifyPassword('CorrectHorseBatteryStaple!', hash)).toBe(true);
    expect(await verifyPassword('WrongPassword', hash)).toBe(false);
  });

  it('signs and verifies HMAC session tokens', async () => {
    const token = await signHmacToken('ses_123456', 'session-secret-key-32-characters!');
    expect(await verifyHmacToken(token, 'session-secret-key-32-characters!')).toBe('ses_123456');
    expect(await verifyHmacToken(`${token}tampered`, 'session-secret-key-32-characters!')).toBeNull();
  });

  it('blocks SSRF private, loopback, IPv4-mapped IPv6, and cloud metadata URLs', () => {
    expect(() => assertSafeExternalUrl('http://127.0.0.1:8080/admin')).toThrow();
    expect(() => assertSafeExternalUrl('http://169.254.169.254/latest/meta-data/')).toThrow();
    expect(() => assertSafeExternalUrl('http://192.168.1.10/hook')).toThrow();
    expect(() => assertSafeExternalUrl('http://localhost/internal')).toThrow();
    expect(() => assertSafeExternalUrl('http://localhost./internal')).toThrow();
    expect(() => assertSafeExternalUrl('http://sub.localhost/internal')).toThrow();
    expect(() => assertSafeExternalUrl('http://[::1]/admin')).toThrow();
    expect(() => assertSafeExternalUrl('http://[::ffff:127.0.0.1]/admin')).toThrow();
    expect(() => assertSafeExternalUrl('http://[::ffff:7f00:1]/admin')).toThrow();
    expect(() => assertSafeExternalUrl('http://[0:0:0:0:0:ffff:169.254.169.254]/latest')).toThrow();
    expect(() => assertSafeExternalUrl('http://[fe80::1]/meta')).toThrow();
    expect(() => assertSafeExternalUrl('http://[fc00::1]/internal')).toThrow();
    expect(() => assertSafeExternalUrl('http://2130706433/admin')).toThrow();
    expect(() => assertSafeExternalUrl('file:///etc/passwd')).toThrow();
    expect(assertSafeExternalUrl('https://api.machines.dev/v1/apps').hostname).toBe('api.machines.dev');
  });

  it('rejects private, loopback, link-local, and mapped IPv6 proxy hosts', () => {
    for (const host of [
      '127.0.0.1',
      'localhost',
      'localhost.',
      '10.0.0.5',
      '172.16.10.2',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      '[::1]',
      '[::ffff:127.0.0.1]',
      '::ffff:169.254.169.254',
      'fe80::1',
      'fc00::1',
      'proxy.internal',
      'proxy.local',
      'metadata.google.internal',
    ]) {
      expect(() => assertSafeProxyHost(host, 8080), `expected ${host} to be blocked`).toThrow();
    }

    expect(() => assertSafeProxyHost('proxy.example.com', 8080)).not.toThrow();
    expect(() => assertSafeProxyHost('8.8.8.8', 3128)).not.toThrow();
    expect(() => assertSafeIpAddress('::ffff:127.0.0.1')).toThrow();
    expect(() => assertSafeIpAddress('93.184.216.34')).not.toThrow();
  });

  it('redacts Fly tokens, Bearer headers, and proxy credentials from logs', () => {
    const raw = 'Authorization: FlyV1 fm2_abc12345678901234567890 via socks5://user:p4ssw0rd@proxy.test:1080';
    const redacted = redactSensitiveText(raw);
    expect(redacted).not.toContain('fm2_abc12345678901234567890');
    expect(redacted).not.toContain('p4ssw0rd');
    expect(redacted).toContain('[REDACTED]');
  });

  it('redacts URL-encoded Bearer/FlyV1/query/proxy credentials', () => {
    const raw =
      'https://api.example.com?auth=Bearer%20eyJhbGciOiJIUzI1NiJ9.secret&fly=FlyV1%20tok_987654321&token%3Dmy_raw_tok&proxy=https%3A%2F%2Falice%3As3cr3t%40proxy.example.com';
    const redacted = redactSensitiveText(raw);
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9.secret');
    expect(redacted).not.toContain('tok_987654321');
    expect(redacted).not.toContain('my_raw_tok');
    expect(redacted).not.toContain('s3cr3t');
    expect(redacted).toContain('Bearer [REDACTED]');
    expect(redacted).toContain('FlyV1 [REDACTED]');
  });

  it('recursively redacts sensitive values in nested objects, arrays, and circular references', () => {
    const nested: Record<string, unknown> = {
      upstreamStatus: 401,
      authorization: 'Bearer raw-secret-value',
      nested: {
        message: 'failed with Bearer%20encodedSecret123',
        items: ['ok', { password: 'hidden-password', note: 'FlyV1 fm2_1234567890abcdef' }],
      },
    };
    nested.self = nested;

    const redacted = redactSensitiveValue(nested) as Record<string, unknown>;
    expect(redacted.upstreamStatus).toBe(401);
    expect(redacted.authorization).toBe('[REDACTED]');
    expect(redacted.self).toBe('[Circular]');
    const inner = redacted.nested as { message: string; items: unknown[] };
    expect(inner.message).not.toContain('encodedSecret123');
    expect(inner.items[1]).toEqual({
      password: '[REDACTED]',
      note: 'FlyV1 [REDACTED]',
    });
  });
});
