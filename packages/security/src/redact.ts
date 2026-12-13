const REDACT_PATTERNS: Array<[RegExp, string]> = [
  [/FlyV1\s+[A-Za-z0-9_.,+=\/-]+/gi, 'FlyV1 [REDACTED]'],
  [/\b(fo1_[A-Za-z0-9_-]{12,}|fm1r_[A-Za-z0-9_-]{12,}|fm2_[A-Za-z0-9_-]{12,}|fm_[a-f0-9]{16,})\b/g, '[REDACTED_TOKEN]'],
  [/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]'],
  [/(authorization["']?\s*[:=]\s*["']?)([^"'\r\n]+)/gi, '$1[REDACTED]'],
  [/(password|passwd|secret|token|api_key|apikey)(["']?\s*[:=]\s*["']?)([^"'\s,&}\]]+)/gi, '$1$2[REDACTED]'],
  [/((?:https?|socks5):\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi, '$1[REDACTED]$3'],
  [/(\/bot)\d+(?::|%3a)[A-Za-z0-9_%-]{10,}/gi, '$1[REDACTED]'],
  [/\b\d{6,12}(?::|%3a)[A-Za-z0-9_-]{20,}\b/gi, '[REDACTED_BOT_TOKEN]'],
];

export function redactSensitiveText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    out = out.replace(pattern, replacement);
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
