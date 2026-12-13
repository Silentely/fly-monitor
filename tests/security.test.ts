import { describe, it, expect } from 'vitest';
import {
  encryptSecret,
  decryptSecret,
  hashPassword,
  verifyPassword,
  signHmacToken,
  verifyHmacToken,
  assertSafeExternalUrl,
  redactSensitiveText,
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

  it('blocks SSRF private, loopback, and cloud metadata URLs', () => {
    expect(() => assertSafeExternalUrl('http://127.0.0.1:8080/admin')).toThrow();
    expect(() => assertSafeExternalUrl('http://169.254.169.254/latest/meta-data/')).toThrow();
    expect(() => assertSafeExternalUrl('http://192.168.1.10/hook')).toThrow();
    expect(() => assertSafeExternalUrl('http://localhost/internal')).toThrow();
    expect(() => assertSafeExternalUrl('file:///etc/passwd')).toThrow();
    expect(assertSafeExternalUrl('https://api.machines.dev/v1/apps').hostname).toBe('api.machines.dev');
  });

  it('redacts Fly tokens, Bearer headers, and proxy credentials from logs', () => {
    const raw = 'Authorization: FlyV1 fm2_abc12345678901234567890 via socks5://user:p4ssw0rd@proxy.test:1080';
    const redacted = redactSensitiveText(raw);
    expect(redacted).not.toContain('fm2_abc12345678901234567890');
    expect(redacted).not.toContain('p4ssw0rd');
    expect(redacted).toContain('[REDACTED]');
  });
});
