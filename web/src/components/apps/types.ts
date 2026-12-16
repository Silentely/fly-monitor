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

export function formatImageTagLabel(image: string | null | undefined, locale: Locale, updateTag?: string | null): string {
  const name = image?.trim().split('@', 1)[0] ?? '';
  if (!name) return '';
  const tagOffset = name.lastIndexOf(':');
  const hasTag = tagOffset > name.lastIndexOf('/');
  if (updateTag) return `${hasTag ? name.slice(0, tagOffset) : name}:${updateTag}`;
  return hasTag ? name : t(locale, 'appsImageNoTag', { image: name });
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
