import { t, type Locale } from '../../lib/i18n';

export interface AppRow {
  id: string;
  account_id: string;
  org_slug: string;
  app_name: string;
  status: string;
  hostname: string;
  machine_count: number;
  running_machine_count: number;
  current_image: string | null;
  image_update_tag?: string | null;
  regions: string[];
  last_synced_at: string;
}

export interface MachineRow {
  machine_id: string;
  name: string;
  state: string;
  region: string;
  cpus: number | null;
  memory_mb: number | null;
  auto_stop: string;
  health_status: string;
  image_ref: string | null;
}

export interface AccountOpt {
  id: string;
  name: string;
  organizations: Array<{ fly_org_slug: string; name: string }>;
}

export interface DeploymentRow {
  id: string;
  remote_deployment_id?: string | null;
  deploy_type: string;
  status: string;
  image_ref: string | null;
  previous_image_ref?: string | null;
  source_ref: string | null;
  started_at: string;
}

export interface AppDetailData {
  app: AppRow & { officialConsoleUrl?: string };
  machines: MachineRow[];
  volumes: Array<{ volume_id: string; name: string; size_gb: number; region: string; state: string }>;
  deployments: DeploymentRow[];
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: string;
  region: string;
  message: string;
}

export type AppSubTab = 'machines' | 'volumes' | 'networking' | 'logs' | 'deploy' | 'secrets';

const DIGEST_RE = /^([a-z0-9_+.-]+):([a-f0-9]{16,})$/i;
const INLINE_DIGEST_RE = /(^|[^a-z0-9_+.-])(sha256|sha384|sha512|blake2b|blake3):([a-f0-9]{16,})(?![a-f0-9])/gi;
const SHORT_DIGEST_LENGTH = 8;

export function shortDigestLabel(digest: string | null | undefined): string {
  const value = digest?.trim();
  if (!value) return '—';
  const match = DIGEST_RE.exec(value);
  if (match) return `${match[1]}:…${match[2]!.slice(-SHORT_DIGEST_LENGTH)}`;
  return value;
}

export function shortenDigestsInText(text: string | null | undefined): string {
  if (!text) return '';
  return text.replace(
    INLINE_DIGEST_RE,
    (_full, prefix: string, alg: string, hex: string) => `${prefix}${alg}:…${hex.slice(-SHORT_DIGEST_LENGTH)}`,
  );
}

export function formatImageTagLabel(image: string | null | undefined, locale: Locale, updateTag?: string | null): string {
  const name = image?.trim().split('@', 1)[0] ?? '';
  if (!name) return '';
  const tagOffset = name.lastIndexOf(':');
  const hasTag = tagOffset > name.lastIndexOf('/');
  if (updateTag) return `${hasTag ? name.slice(0, tagOffset) : name}:${updateTag}`;
  return hasTag ? name : t(locale, 'appsImageNoTag', { image: name });
}

export function formatImageRefLabel(
  image: string | null | undefined,
  locale: Locale,
  updateTag?: string | null,
): string {
  const raw = image?.trim();
  if (!raw) return '';
  if (DIGEST_RE.test(raw)) return shortDigestLabel(raw);

  const [basePart = '', digestPart] = raw.split('@', 2);
  const name = basePart.trim();
  const digest = digestPart?.trim() ?? '';
  if (!name) return digest ? shortDigestLabel(digest) : '';

  const tagOffset = name.lastIndexOf(':');
  const hasTag = tagOffset > name.lastIndexOf('/');
  if (updateTag) return `${hasTag ? name.slice(0, tagOffset) : name}:${updateTag}`;
  if (hasTag) return name;
  if (digest) return `${name}@${shortDigestLabel(digest)}`;
  return t(locale, 'appsImageNoTag', { image: name });
}

export function formatDeploymentRefLabel(ref: string | null | undefined, locale: Locale): string {
  const raw = ref?.trim();
  if (!raw) return '';
  if (DIGEST_RE.test(raw)) return shortDigestLabel(raw);
  const atIndex = raw.indexOf('@');
  if (atIndex > 0) {
    const digest = raw.slice(atIndex + 1).trim();
    if (DIGEST_RE.test(digest)) return formatImageRefLabel(raw, locale);
  }
  if (/^[a-f0-9]{40}$/i.test(raw)) return `${raw.slice(0, 7)}…`;
  return raw;
}

export function getAppStatusTone(app: Pick<AppRow, 'status' | 'running_machine_count'>): 'ok' | 'err' | 'info' | 'neutral' {
  if (app.status === 'running') return 'ok';
  if (app.status === 'deployed' && app.running_machine_count > 0) return 'ok';
  if (app.status === 'unhealthy' || app.status === 'failed') return 'err';
  if (app.status === 'deploying' || app.status === 'suspended' || app.status === 'deployed') return 'info';
  return 'neutral';
}

export function getMachineStatusTone(m: MachineRow): 'ok' | 'err' | 'info' | 'warn' | 'neutral' {
  if (m.state === 'failed') return 'err';
  if (m.state === 'started') return m.health_status === 'critical' ? 'err' : 'ok';
  if (['starting', 'replacing', 'created'].includes(m.state)) return 'info';
  if (m.state === 'suspended') return 'info';
  if (m.state === 'stopped' && m.auto_stop && m.auto_stop !== 'off') return 'neutral';
  return 'warn';
}

export type TranslateFn = (locale: Locale, key: string, vars?: Record<string, string | number>) => string;
