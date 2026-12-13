import { AppError } from '@fly-monitor/shared';

const PRIVATE_IPV4_PATTERNS = [
  /^127\./,
  /^10\./,
  /^0\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, // CGNAT
];

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  '169.254.169.254',
  '::1',
  '[::1]',
  '0.0.0.0',
]);

export function assertSafeExternalUrl(rawUrl: string, allowPrivate = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError('BAD_REQUEST', 'Invalid URL format', 400);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AppError('SSRF_BLOCKED', `Unsupported URL protocol: ${parsed.protocol}`, 400);
  }

  if (allowPrivate) return parsed;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_HOSTS.has(host) || host.endsWith('.internal') || host.endsWith('.local')) {
    throw new AppError('SSRF_BLOCKED', `Blocked internal/metadata host: ${host}`, 400);
  }

  for (const pattern of PRIVATE_IPV4_PATTERNS) {
    if (pattern.test(host)) {
      throw new AppError('SSRF_BLOCKED', `Blocked private IPv4 address: ${host}`, 400);
    }
  }

  if (host.includes(':')) {
    // IPv6 loopback / link-local / unique local
    if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      throw new AppError('SSRF_BLOCKED', `Blocked private IPv6 address: ${host}`, 400);
    }
  }

  return parsed;
}

export function assertSafeProxyHost(host: string, port: number): void {
  const cleanHost = host.trim().toLowerCase();
  if (!cleanHost || cleanHost.includes(' ') || cleanHost.includes('/')) {
    throw new AppError('BAD_REQUEST', 'Invalid proxy hostname', 400);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AppError('BAD_REQUEST', 'Proxy port must be between 1 and 65535', 400);
  }
  if (cleanHost === '169.254.169.254' || cleanHost === 'metadata.google.internal') {
    throw new AppError('SSRF_BLOCKED', 'Cloud metadata address cannot be used as proxy', 400);
  }
}
