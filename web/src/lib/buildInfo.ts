declare const __APP_VERSION__: string | undefined;
declare const __GIT_COMMIT__: string | undefined;
declare const __BUILD_TIME__: string | undefined;

export interface FrontendBuildInfo {
  version: string;
  gitCommit: string;
  buildTime: string;
}

export const FRONTEND_BUILD_INFO: FrontendBuildInfo = {
  version: typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__ ? __APP_VERSION__ : '1.0.0',
  gitCommit: typeof __GIT_COMMIT__ !== 'undefined' && __GIT_COMMIT__ ? __GIT_COMMIT__ : 'local',
  buildTime: typeof __BUILD_TIME__ !== 'undefined' && __BUILD_TIME__ ? __BUILD_TIME__ : '',
};

export function resolveDisplayBuildInfo(capabilities: Record<string, unknown> | null): {
  version: string;
  gitCommit: string;
  buildTime: string | null;
  backendBuildTime: string | null;
  frontendBuildTime: string | null;
} {
  const capVersion = typeof capabilities?.version === 'string' && capabilities.version.trim() ? capabilities.version.trim() : null;
  const capCommit =
    typeof capabilities?.gitCommit === 'string' && capabilities.gitCommit.trim() && capabilities.gitCommit.trim() !== 'local'
      ? capabilities.gitCommit.trim()
      : null;
  const capBuildTime =
    typeof capabilities?.buildTime === 'string' && capabilities.buildTime.trim() ? capabilities.buildTime.trim() : null;

  const frontendBuildTime = FRONTEND_BUILD_INFO.buildTime || null;
  const gitCommit = capCommit ?? FRONTEND_BUILD_INFO.gitCommit;
  const version = capVersion ?? FRONTEND_BUILD_INFO.version;
  // Prefer frontend build timestamp when backend has no explicit BUILD_TIME baked in
  const buildTime = frontendBuildTime ?? capBuildTime;

  return {
    version,
    gitCommit,
    buildTime,
    backendBuildTime: capBuildTime,
    frontendBuildTime,
  };
}

export function formatBuildTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
