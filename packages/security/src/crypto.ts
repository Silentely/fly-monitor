import { AppError } from '@fly-monitor/shared';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE)));
  }
  return btoa(parts.join(''));
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

async function deriveAesKey(masterKey: string, version: string): Promise<CryptoKey> {
  if (!masterKey || masterKey.length < 16) {
    throw new AppError('INTERNAL_ERROR', 'MASTER_ENCRYPTION_KEY must be at least 16 characters', 500);
  }
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(masterKey),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(`fly-monitor-aes-salt:${version}`),
      info: encoder.encode('fly-monitor-secret-encryption'),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptSecret(
  plaintext: string,
  masterKey: string,
  keyVersion = 'v1',
): Promise<string> {
  const key = await deriveAesKey(masterKey, keyVersion);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(plaintext),
  );
  return `${keyVersion}:${toBase64(iv)}:${toBase64(new Uint8Array(encrypted))}`;
}

export async function decryptSecret(
  encoded: string,
  masterKey: string,
  fallbackKeys?: Record<string, string>,
): Promise<string> {
  const parts = encoded.split(':');
  if (parts.length !== 3) {
    throw new AppError('INTERNAL_ERROR', 'Malformed encrypted secret payload', 500);
  }
  const [version, ivB64, ctB64] = parts as [string, string, string];
  const candidateKey = fallbackKeys?.[version] ?? masterKey;
  const key = await deriveAesKey(candidateKey, version);
  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(ivB64) },
      key,
      fromBase64(ctB64),
    );
    return decoder.decode(decrypted);
  } catch {
    throw new AppError('INTERNAL_ERROR', 'Failed to decrypt stored credential (check MASTER_ENCRYPTION_KEY)', 500);
  }
}

const PBKDF2_ITERATIONS = 100_000;

export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    keyMaterial,
    256,
  );
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(new Uint8Array(bits))}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 10_000) return false;
  const salt = fromBase64(parts[2]!);
  const expected = fromBase64(parts[3]!);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    keyMaterial,
    expected.length * 8,
  );
  return timingSafeEqual(new Uint8Array(bits), expected);
}

export async function signHmacToken(payload: string, secret: string): Promise<string> {
  if (!secret || secret.length < 16) {
    throw new AppError('INTERNAL_ERROR', 'SESSION_SECRET must be at least 16 characters', 500);
  }
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return `${payload}.${toBase64(new Uint8Array(sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

export async function verifyHmacToken(token: string, secret: string): Promise<string | null> {
  const idx = token.lastIndexOf('.');
  if (idx <= 0) return null;
  const payload = token.slice(0, idx);
  const expected = await signHmacToken(payload, secret);
  if (timingSafeEqual(encoder.encode(token), encoder.encode(expected))) {
    return payload;
  }
  return null;
}

export async function generateScopedApiToken(): Promise<{ rawToken: string; prefix: string; tokenHash: string }> {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const rawToken = `fm_${hex}`;
  const prefix = rawToken.slice(0, 10);
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(rawToken));
  const tokenHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return { rawToken, prefix, tokenHash };
}
