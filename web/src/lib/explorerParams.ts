export function extractPathParamNames(pathTemplate: string): string[] {
  const names: string[] = [];
  const regex = /\{([a-zA-Z0-9_]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(pathTemplate)) !== null) {
    const name = match[1];
    if (name && !names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

export function buildPathParamsRecord(
  paramNames: string[],
  values: Record<string, string>,
  extraJsonText?: string,
): Record<string, string> {
  let base: Record<string, string> = {};
  if (extraJsonText && extraJsonText.trim()) {
    const parsed = JSON.parse(extraJsonText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Path parameters JSON must be an object');
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        base[k] = String(v);
      }
    }
  }
  for (const name of paramNames) {
    const val = values[name]?.trim();
    if (val) {
      base[name] = val;
    } else {
      delete base[name];
    }
  }
  return base;
}
