import { AppError } from '@fly-monitor/shared';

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

function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  // Strip IPv6 zone index (e.g. fe80::1%eth0) and trailing DNS root dot (e.g. localhost.)
  const withoutZone = trimmed.includes('%') ? trimmed.slice(0, trimmed.indexOf('%')) : trimmed;
  return withoutZone.replace(/\.+$/, '');
}

const IPV4_NON_CANONICAL_RE = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){0,3}$/i;

function isCanonicalIpv4Literal(host: string): boolean {
  return /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(host);
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  // Dotted-decimal IPv4 (strict 4 parts, no leading zeros, 0-255)
  if (isCanonicalIpv4Literal(host)) {
    const parts = host.split('.').map((p) => Number(p));
    if (parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
    }
    return null;
  }

  // Single 32-bit decimal or hex integer IPv4 (e.g. 2130706433 or 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    const num = host.toLowerCase().startsWith('0x') ? Number.parseInt(host.slice(2), 16) : Number(host);
    if (Number.isInteger(num) && num >= 0 && num <= 0xffffffff) {
      return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff];
    }
  }

  // Non-canonical octal/hex/shortened dotted IPv4 (e.g. 012.0.0.1, 0177.0.0.1, 127.1, 0x7f.1)
  if (IPV4_NON_CANONICAL_RE.test(host)) {
    try {
      const normalized = new URL(`http://${host}`).hostname;
      if (isCanonicalIpv4Literal(normalized)) {
        const parts = normalized.split('.').map((p) => Number(p));
        if (parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
          return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
        }
      }
    } catch {
      return null;
    }
  }

  return null;
}

function isPrivateOrReservedIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / current network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  if (!raw.includes(':')) return null;
  let host = raw;

  // Handle embedded dotted IPv4 suffix (e.g. ::ffff:127.0.0.1 or 0:0:0:0:0:ffff:127.0.0.1)
  const lastColon = host.lastIndexOf(':');
  const tail = host.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    host = `${host.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = host.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(':');
    const nums: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      nums.push(Number.parseInt(part, 16));
    }
    return nums;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSegment(doubleColonParts[0]!);
    const right = parseSegment(doubleColonParts[1]!);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const full = parseSegment(host);
  if (!full || full.length !== 8) return null;
  return full;
}

function isPrivateOrReservedIpv6Groups(g: number[]): boolean {
  const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (allZeroPrefix6 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) {
    return true;
  }

  // ::ffff:0:0/96 — block ALL IPv4-mapped IPv6 addresses to prevent filter bypasses
  if (allZeroPrefix6 && g[5] === 0xffff) {
    return true;
  }

  // ::/96 — deprecated IPv4-compatible IPv6 addresses (e.g. ::127.0.0.1)
  if (allZeroPrefix6 && g[5] === 0) {
    return true;
  }

  // 64:ff9b::/96 — NAT64 well-known prefix embedding IPv4
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const octets: [number, number, number, number] = [
      (g[6]! >>> 8) & 0xff,
      g[6]! & 0xff,
      (g[7]! >>> 8) & 0xff,
      g[7]! & 0xff,
    ];
    if (isPrivateOrReservedIpv4Octets(octets)) return true;
  }

  // ::ffff:0:0:0/96 (IPv4-translated / SIIT)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return true;
  }
  // 64:ff9b:1::/48 — RFC 8215 local-use NAT64
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;

  // fe80::/10 (link-local)
  if (g[0]! >= 0xfe80 && g[0]! <= 0xfebf) return true;
  // fec0::/10 (deprecated site-local)
  if (g[0]! >= 0xfec0 && g[0]! <= 0xfeff) return true;
  // fc00::/7 (unique local / private)
  if (g[0]! >= 0xfc00 && g[0]! <= 0xfdff) return true;
  // ff00::/8 (multicast)
  if (g[0]! >= 0xff00) return true;
  // 100::/64 (discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // 2001::/32 (Teredo tunneling)
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;
  // 2001:2::/48 (benchmarking)
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0x0000) return true;
  // 2001:10::/28 & 2001:20::/28 (ORCHID / ORCHIDv2)
  if (g[0] === 0x2001 && g[1]! >= 0x0010 && g[1]! <= 0x002f) return true;
  // 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  // 2002::/16 (6to4 tunneling)
  if (g[0] === 0x2002) return true;

  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const host = normalizeHost(ip);
  if (!host) return true;

  const v4 = parseIpv4Octets(host);
  if (v4) return isPrivateOrReservedIpv4Octets(v4);

  const v6 = parseIpv6Groups(host);
  if (v6) return isPrivateOrReservedIpv6Groups(v6);

  return false;
}

export function assertSafeIpAddress(ip: string, context = 'target'): void {
  const host = normalizeHost(ip);
  if (!host) {
    throw new AppError('SSRF_BLOCKED', `Blocked empty IP address for ${context}`, 400);
  }
  if (isPrivateOrReservedIp(host)) {
    throw new AppError('SSRF_BLOCKED', `Blocked private or reserved IP address for ${context}: ${host}`, 400);
  }
}

function assertSafeHostString(rawHost: string, context: string): void {
  const host = normalizeHost(rawHost);
  if (
    !host ||
    BLOCKED_HOSTS.has(host) ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.localhost')
  ) {
    throw new AppError('SSRF_BLOCKED', `Blocked internal/metadata ${context} host: ${host || rawHost}`, 400);
  }

  if (host.includes(':')) {
    const v6 = parseIpv6Groups(host);
    if (!v6 || isPrivateOrReservedIpv6Groups(v6)) {
      throw new AppError('SSRF_BLOCKED', `Blocked private IPv6 address (${context}): ${host}`, 400);
    }
    return;
  }

  if (IPV4_NON_CANONICAL_RE.test(host) && !isCanonicalIpv4Literal(host)) {
    throw new AppError('SSRF_BLOCKED', `Blocked non-canonical numeric IPv4 address (${context}): ${host}`, 400);
  }

  const v4 = parseIpv4Octets(host);
  if (v4 && isPrivateOrReservedIpv4Octets(v4)) {
    throw new AppError('SSRF_BLOCKED', `Blocked private IPv4 address (${context}): ${host}`, 400);
  }
}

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

  assertSafeHostString(parsed.hostname, 'external');
  return parsed;
}

export function assertSafeProxyHost(host: string, port: number): void {
  const raw = host.trim();
  if (!raw || raw.includes(' ') || raw.includes('/') || raw.includes('\\') || raw.includes('@')) {
    throw new AppError('BAD_REQUEST', 'Invalid proxy hostname', 400);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AppError('BAD_REQUEST', 'Proxy port must be between 1 and 65535', 400);
  }
  assertSafeHostString(raw, 'proxy');
}
