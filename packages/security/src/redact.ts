const REDACT_PATTERNS: Array<[RegExp, string]> = [
  [/FlyV1(?:\s+|%20|\+)[A-Za-z0-9_.,+=\/%-]+/gi, 'FlyV1 [REDACTED]'],
  [/\b(fo1_[A-Za-z0-9_-]{12,}|fm1r_[A-Za-z0-9_-]{12,}|fm2_[A-Za-z0-9_-]{12,}|fm_[a-f0-9]{16,})\b/g, '[REDACTED_TOKEN]'],
  [/Bearer(?:\s+|%20|\+)[A-Za-z0-9._~+%\/-]+(?:=|%3d)*/gi, 'Bearer [REDACTED]'],
  [/(authorization["']?\s*(?::|=|%3a|%3d)\s*["']?)([^"'\r\n&]+)/gi, '$1[REDACTED]'],
  [/(password|passwd|secret|token|api_key|apikey)(["']?\s*(?::|=|%3a|%3d)\s*["']?)([^"'\s,&}\]]+)/gi, '$1$2[REDACTED]'],
  [/((?:https?|socks5)(?::\/\/|%3a%2f%2f)[^:\s/@%]+(?::|%3a))([^@\s/]+)((?:@|%40))/gi, '$1[REDACTED]$3'],
  [/(\/bot)\d+(?::|%3a)[A-Za-z0-9_%-]{10,}/gi, '$1[REDACTED]'],
  [/\b\d{6,12}(?::|%3a)[A-Za-z0-9_-]{20,}\b/gi, '[REDACTED_BOT_TOKEN]'],
];

const SENSITIVE_KEY_PATTERN = /^(authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|token|api[_-]?key)$/i;

export function redactSensitiveText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactSensitiveValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item, seen));
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveText(value.message),
    };
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const lower = k.toLowerCase();
    if (SENSITIVE_KEY_PATTERN.test(k) || lower.includes('token') || lower.includes('secret') || lower.includes('password')) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactSensitiveValue(v, seen);
    }
  }
  return out;
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'cookie' || lower === 'set-cookie' || lower.includes('token') || lower.includes('secret')) {
      result[k] = '[REDACTED]';
    } else {
      result[k] = redactSensitiveText(v);
    }
  }
  return result;
}
