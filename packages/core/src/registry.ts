import {
  AppError,
  nowIso,
  safeJsonParse,
  sha256Hex,
  type AccountTransport,
  type CacheProvider,
  type ProxyConfig,
} from '@fly-monitor/shared';
import { assertSafeExternalUrl } from '@fly-monitor/security';

export const MANIFEST_ACCEPT_HEADER = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const MULTI_ARCH_MEDIA_TYPES = new Set([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]);

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REGISTRY_BYTES = 256 * 1024; // 256 KB cap for manifest / token responses
const DEFAULT_CACHE_TTL_SEC = 30;

export interface RegistryCredentials {
  username?: string;
  password?: string;
  token?: string;
}

export interface ParsedImageRef {
  raw: string;
  registry: string;
  apiHost: string;
  repository: string;
  tag: string | null;
  digest: string | null;
  repositoryRef: string;
  canonicalTagRef: string | null;
}

export interface ResolvedImageDigest {
  registry: string;
  repository: string;
  tag: string;
  digest: string;
  mediaType: string | null;
  isMultiArch: boolean;
  platformDigests: string[];
  deploymentImage?: string;
  checkedAt: string;
  cached: boolean;
}

export interface ResolveDigestOptions {
  image: string;
  transport: AccountTransport;
  proxy?: ProxyConfig | null;
  cache?: CacheProvider;
  cacheTtlSec?: number;
  bypassCache?: boolean;
  /** Whether to store resolved digests back into cache (defaults to true). */
  writeCache?: boolean;
  flyToken?: string;
  registryCredentials?: RegistryCredentials;
  onDockerHubFallback?: (details: DockerHubFallbackDetails) => Promise<void>;
  flyResolver?: {
    accountId: string;
    appName: string;
    resolve: (taggedImage: string) => Promise<{ digest?: string; ref?: string; manifest?: unknown } | null>;
  };
  timeoutMs?: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  /**
   * Optional current digest used to decide whether a multi-arch index body
   * should be fetched to inspect per-platform digests when top-level digest differs.
   */
  currentDigests?: string[];
}

function normalizeDigest(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!/^sha256:[a-f0-9]{64}$/.test(trimmed) && !/^[a-z0-9_+.-]+:[a-f0-9]{16,}$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function getHeaderCaseInsensitive(headers: Record<string, string>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function encodeBasicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return `Basic ${btoa(binary)}`;
}

function parseWwwAuthenticateBearer(headerValue: string): {
  realm: string;
  service?: string;
  scope?: string;
} | null {
  const trimmed = headerValue.trim();
  if (!/^bearer\s+/i.test(trimmed)) return null;
  const rest = trimmed.replace(/^bearer\s+/i, '');
  const params: Record<string, string> = {};
  const regex = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(rest)) !== null) {
    const key = match[1];
    const val = match[2];
    if (key !== undefined && val !== undefined) {
      params[key.toLowerCase()] = val;
    }
  }
  if (!params.realm) return null;
  return {
    realm: params.realm,
    service: params.service,
    scope: params.scope,
  };
}

function normalizeRegistryHost(registry: string): { registry: string; apiHost: string } {
  const lower = registry.toLowerCase();
  if (['docker.io', 'index.docker.io', 'registry-1.docker.io', 'docker-hub-mirror.fly.io'].includes(lower)) {
    return { registry: 'docker.io', apiHost: 'registry-1.docker.io' };
  }
  return { registry: lower, apiHost: lower };
}

/**
 * Parse a container image reference into registry, repository, tag, and optional digest.
 * Supports:
 * - registry.fly.io/my-app:latest
 * - ghcr.io/owner/repo:v1@sha256:...
 * - docker.io/library/nginx:1.27
 * - nginx:latest / user/app:v2
 */
export function parseImageReference(rawImage: string): ParsedImageRef {
  const raw = rawImage.trim();
  if (!raw || /\s/.test(raw)) {
    throw new AppError('BAD_REQUEST', 'Invalid container image reference.', 400);
  }

  let withoutDigest = raw;
  let digest: string | null = null;
  const atIdx = raw.indexOf('@');
  if (atIdx !== -1) {
    withoutDigest = raw.slice(0, atIdx);
    const rawDigest = raw.slice(atIdx + 1);
    digest = normalizeDigest(rawDigest);
    if (!digest) {
      throw new AppError('BAD_REQUEST', `Invalid image digest in reference "${raw}".`, 400);
    }
  }

  // Split tag from the path portion (colon after the last slash)
  const lastSlash = withoutDigest.lastIndexOf('/');
  const lastColon = withoutDigest.lastIndexOf(':');
  let namePart = withoutDigest;
  let tag: string | null = null;
  if (lastColon > lastSlash) {
    namePart = withoutDigest.slice(0, lastColon);
    tag = withoutDigest.slice(lastColon + 1).trim() || null;
  }

  if (!namePart) {
    throw new AppError('BAD_REQUEST', `Missing repository name in image reference "${raw}".`, 400);
  }

  const segments = namePart.split('/').filter(Boolean);
  if (segments.length === 0) {
    throw new AppError('BAD_REQUEST', `Invalid repository path in image reference "${raw}".`, 400);
  }

  let rawRegistry = 'docker.io';
  let repoSegments = segments;

  const first = segments[0] ?? '';
  const looksLikeRegistry =
    segments.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost');

  if (looksLikeRegistry) {
    rawRegistry = first;
    repoSegments = segments.slice(1);
  }

  if (repoSegments.length === 0) {
    throw new AppError('BAD_REQUEST', `Missing repository name in image reference "${raw}".`, 400);
  }

  const { registry, apiHost } = normalizeRegistryHost(rawRegistry);
  let repository = repoSegments.join('/');
  if (registry === 'docker.io' && !repository.includes('/')) {
    repository = `library/${repository}`;
  }

  // Validate registry API host against SSRF rules
  assertSafeExternalUrl(`https://${apiHost}`);

  const repositoryRef =
    registry === 'docker.io'
      ? `docker.io/${repository}`
      : `${registry}/${repository}`;
  const canonicalTagRef = tag ? `${repositoryRef}:${tag}` : null;

  return {
    raw,
    registry,
    apiHost,
    repository,
    tag,
    digest,
    repositoryRef,
    canonicalTagRef,
  };
}

export interface MachineImageReference {
  registry?: string;
  repository?: string;
  tag?: string;
  digest?: string;
}

export function isValidImageTag(tag: string): boolean {
  return /^[\w][\w.-]{0,127}$/.test(tag);
}

/** Recover a tag without substituting a tag from a different image. */
export function recoverImageTag(
  image: string,
  machineRef?: MachineImageReference,
  savedImage?: string | null,
  savedDigest?: string | null,
): string {
  if (!image.includes('@')) return image;

  try {
    const parsed = parseImageReference(image);
    if (parsed.tag || !parsed.digest) return image;

    const tag = machineRef?.tag;
    if (machineRef && tag && isValidImageTag(tag) && (!machineRef.digest || machineRef.digest === parsed.digest)) {
      const registry = machineRef.registry || parsed.registry;
      const repository = machineRef.repository || parsed.repository;
      const reported = parseImageReference(`${registry}/${repository}:${tag}`);
      if (reported.repositoryRef === parsed.repositoryRef) return buildPinnedImageRef(reported, parsed.digest);
    }

    if (savedImage) {
      const saved = parseImageReference(savedImage);
      if (saved.tag && saved.repositoryRef === parsed.repositoryRef && (saved.digest ?? savedDigest) === parsed.digest) {
        return buildPinnedImageRef(saved, parsed.digest);
      }
    }
  } catch {
    // Keep unknown image references intact when syncing Machine snapshots.
  }

  return image;
}

/**
 * Format an updated image reference preserving the original tag (so subsequent
 * pull_latest checks can still resolve the tag) while pinning the exact digest.
 */
export function buildPinnedImageRef(parsed: ParsedImageRef, digest: string): string {
  const normalized = normalizeDigest(digest) ?? digest;
  if (parsed.tag) {
    return `${parsed.repositoryRef}:${parsed.tag}@${normalized}`;
  }
  return `${parsed.repositoryRef}@${normalized}`;
}

function extractPlatformDigests(indexBody: string): string[] {
  try {
    const parsed = JSON.parse(indexBody) as {
      manifests?: Array<{
        digest?: string;
        platform?: { architecture?: string; os?: string };
        annotations?: Record<string, string>;
      }>;
    };
    if (!Array.isArray(parsed.manifests)) return [];
    const digests: string[] = [];
    for (const m of parsed.manifests) {
      // Skip buildkit attestation manifests
      if (m.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest') continue;
      if (m.platform?.architecture === 'unknown' || m.platform?.os === 'unknown') continue;
      const d = normalizeDigest(m.digest);
      if (d) digests.push(d);
    }
    return Array.from(new Set(digests));
  } catch {
    return [];
  }
}

export function isTrustedAuthRealm(apiHost: string, realmUrl: URL): boolean {
  if (realmUrl.protocol !== 'https:') return false;
  const host = realmUrl.hostname.trim().toLowerCase().replace(/\.+$/, '');
  const realmPort = realmUrl.port || '443';
  const rawRegistry = apiHost.trim().toLowerCase();
  const portMatch = /^(.*):(\d+)$/.exec(rawRegistry);
  const registry = (portMatch ? portMatch[1]! : rawRegistry).replace(/\.+$/, '');
  const registryPort = portMatch ? portMatch[2]! : '443';
  if (!host || !registry) return false;

  if (host === registry && realmPort === registryPort) return true;
  if (registryPort !== '443' || realmPort !== '443') return false;

  if (registry === 'registry-1.docker.io' && host === 'auth.docker.io') return true;
  const isGcr = registry === 'gcr.io' || /^[a-z0-9-]+\.gcr\.io$/.test(registry);
  const isArtifactRegistry = /^[a-z0-9-]+-docker\.pkg\.dev$/.test(registry);
  if ((isGcr || isArtifactRegistry) && host === 'oauth2.googleapis.com') {
    return true;
  }
  if (isGcr && host === 'gcr.io') {
    return true;
  }
  return false;
}

async function exchangeBearerToken(params: {
  apiHost: string;
  challenge: { realm: string; service?: string; scope?: string };
  transport: AccountTransport;
  proxy?: ProxyConfig | null;
  authHeader?: string;
  timeoutMs: number;
  maxResponseBytes: number;
  signal?: AbortSignal;
}): Promise<{ token: string | null; status: number; headers: Record<string, string> }> {
  const realmUrl = assertSafeExternalUrl(params.challenge.realm);
  if (params.challenge.service && !realmUrl.searchParams.has('service')) {
    realmUrl.searchParams.set('service', params.challenge.service);
  }
  if (params.challenge.scope && !realmUrl.searchParams.has('scope')) {
    realmUrl.searchParams.set('scope', params.challenge.scope);
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (params.authHeader && isTrustedAuthRealm(params.apiHost, realmUrl)) {
    headers.Authorization = params.authHeader;
  }

  const res = await params.transport.request({
    url: realmUrl.toString(),
    method: 'GET',
    headers,
    timeoutMs: params.timeoutMs,
    maxResponseBytes: params.maxResponseBytes,
    signal: params.signal,
    proxy: params.proxy,
  });

  const data = res.status >= 200 && res.status < 300
    ? safeJsonParse<{ token?: string; access_token?: string } | null>(res.bodyText, null)
    : null;
  const token = data?.token ?? data?.access_token;
  return { token: typeof token === 'string' ? token.trim() || null : null, status: res.status, headers: res.headers };
}

function buildCredentialAuthHeader(
  registry: string,
  flyToken?: string,
  creds?: RegistryCredentials,
): string | undefined {
  // Explicitly supplied registry credentials take precedence
  if (creds?.username && creds?.password) {
    return encodeBasicAuth(creds.username, creds.password);
  }
  if (creds?.token) {
    return `Bearer ${creds.token}`;
  }
  // Never send Fly.io API token to non-Fly registries
  if (registry === 'registry.fly.io' && flyToken) {
    return encodeBasicAuth('x', flyToken);
  }
  return undefined;
}

function unsupportedRegistryAuthError(parsed: ParsedImageRef, status: number): AppError {
  if (parsed.registry === 'registry.fly.io') {
    return new AppError(
      'UNSUPPORTED_CAPABILITY',
      `Registry authentication failed for ${parsed.registry}/${parsed.repository} (HTTP ${status}). Ensure the Fly.io account token has registry read permission.`,
      422,
      { registry: parsed.registry, repository: parsed.repository, status },
    );
  }
  return new AppError(
    'UNSUPPORTED_CAPABILITY',
    `Registry authentication required for ${parsed.registry}/${parsed.repository} (HTTP ${status}): no valid registry credentials configured.`,
    422,
    { registry: parsed.registry, repository: parsed.repository, status },
  );
}

type ImageManifest = Pick<ResolvedImageDigest, 'digest' | 'mediaType' | 'isMultiArch' | 'platformDigests' | 'deploymentImage'>;

async function lookupFlyImage(
  options: ResolveDigestOptions,
  parsed: ParsedImageRef,
  tag: string,
): Promise<ImageManifest | null> {
  if (!options.flyResolver) return null;

  try {
    // Fly's app-scoped image query resolves a tag to the image Fly would deploy.
    const image = await options.flyResolver.resolve(`${parsed.repositoryRef}:${tag}`);
    const digest = typeof image?.digest === 'string' ? normalizeDigest(image.digest) : null;
    if (!image || !digest || typeof image.ref !== 'string') return null;

    const ref = parseImageReference(image.ref);
    if (ref.repositoryRef !== parsed.repositoryRef || (ref.tag && ref.tag !== tag) || (ref.digest && ref.digest !== digest)) {
      return null;
    }

    const manifest = typeof image.manifest === 'string'
      ? safeJsonParse<unknown>(image.manifest, null)
      : image.manifest;
    const mediaType = manifest && typeof manifest === 'object' && 'mediaType' in manifest && typeof manifest.mediaType === 'string'
      ? manifest.mediaType
      : null;
    const isMultiArch = mediaType !== null && MULTI_ARCH_MEDIA_TYPES.has(mediaType);
    const deploymentImage = ref.tag === tag ? `${ref.raw.split('@', 1)[0]}@${digest}` : undefined;
    return {
      digest, mediaType, isMultiArch, deploymentImage,
      platformDigests: isMultiArch ? extractPlatformDigests(JSON.stringify(manifest)) : [],
    };
  } catch (err) {
    if (options.signal?.aborted) throw err;
    if (err instanceof AppError && err.code === 'BUDGET_EXCEEDED') throw err;
    return null;
  }
}

type DockerHubTagLookup =
  | { status: number; outcome: 'resolved'; manifest: ImageManifest }
  | { status: number | null; outcome: 'http_error' | 'invalid_payload' | 'invalid_repository' | 'transport_error' };

export interface DockerHubFallbackDetails {
  repository: string;
  tag: string;
  registryHost: string;
  registryStatus: number;
  fallbackHost: 'hub.docker.com';
  fallbackStatus: number | null;
  outcome: DockerHubTagLookup['outcome'];
}

async function lookupDockerHubTag(
  options: ResolveDigestOptions, repository: string, tag: string, timeoutMs: number, maxResponseBytes: number,
): Promise<DockerHubTagLookup> {
  const parts = repository.split('/');
  if (parts.length !== 2 || parts.some((part) => !/^[a-z0-9][a-z0-9_.-]*$/.test(part))) {
    return { status: null, outcome: 'invalid_repository' };
  }
  const [namespace, name] = parts.map(encodeURIComponent);
  let res;
  try {
    res = await options.transport.request({
      url: `https://hub.docker.com/v2/namespaces/${namespace}/repositories/${name}/tags/${encodeURIComponent(tag)}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
      proxy: options.proxy,
      signal: options.signal,
      timeoutMs,
      maxResponseBytes,
    });
  } catch (err) {
    if (options.signal?.aborted) throw err;
    if (err instanceof AppError && err.code === 'BUDGET_EXCEEDED') throw err;
    return { status: null, outcome: 'transport_error' };
  }
  if (res.status !== 200) return { status: res.status, outcome: 'http_error' };

  const metadata = safeJsonParse<{
    name?: unknown;
    digest?: unknown;
    media_type?: unknown;
    images?: Array<{ os?: string; architecture?: string; digest?: unknown } | null>;
  } | null>(res.bodyText, null);
  const digest = metadata?.name === tag && typeof metadata.digest === 'string' ? normalizeDigest(metadata.digest) : null;
  if (!metadata || !digest) return { status: res.status, outcome: 'invalid_payload' };

  const mediaType = typeof metadata.media_type === 'string' ? metadata.media_type : null;
  const isMultiArch = mediaType !== null && MULTI_ARCH_MEDIA_TYPES.has(mediaType);
  const platformDigests = new Set<string>();
  if (isMultiArch && Array.isArray(metadata.images)) {
    for (const image of metadata.images) {
      if (!image?.os || image.os === 'unknown' || !image.architecture || image.architecture === 'unknown') continue;
      const platformDigest = typeof image.digest === 'string' ? normalizeDigest(image.digest) : null;
      if (platformDigest) platformDigests.add(platformDigest);
    }
  }
  return { status: res.status, outcome: 'resolved', manifest: { digest, mediaType, isMultiArch, platformDigests: [...platformDigests] } };
}

/**
 * Resolve an image tag directly through Registry HTTP API v2 first, falling back to
 * Fly's app-scoped image query when the source registry fails, requires credentials,
 * or rate limits. Supports registry.fly.io, ghcr.io, docker.io, and generic OCI
 * registries, including multi-architecture OCI indexes and Docker manifest lists.
 */
export async function resolveLatestImageDigest(options: ResolveDigestOptions): Promise<ResolvedImageDigest> {
  const parsed = parseImageReference(options.image);
  const tag = parsed.tag;
  if (!tag) {
    throw new AppError(
      'UNSUPPORTED_CAPABILITY',
      `No image tag is recorded for ${parsed.repositoryRef}. Specify an explicit image tag before checking for updates.`,
      422,
    );
  }

  const cacheScope = options.flyResolver ? `${options.flyResolver.accountId}:${options.flyResolver.appName}:` : '';
  const cacheKey = `registry:digest:${cacheScope}${parsed.registry}:${parsed.repository}:${tag}`;
  if (options.cache && !options.bypassCache) {
    const cached = await options.cache.get<Omit<ResolvedImageDigest, 'cached'>>(cacheKey);
    if (cached?.digest) {
      return { ...cached, cached: true };
    }
  }

  const saveResult = async (manifest: ImageManifest): Promise<ResolvedImageDigest> => {
    const result = { ...manifest, registry: parsed.registry, repository: parsed.repository, tag, checkedAt: nowIso() };
    if (options.cache && options.writeCache !== false) {
      const ttl = Math.max(5, Math.min(300, options.cacheTtlSec ?? DEFAULT_CACHE_TTL_SEC));
      await options.cache.set(cacheKey, result, ttl);
    }
    return { ...result, cached: false };
  };

  let flyFallbackAttempted = false;
  const tryFlyFallback = async (): Promise<ResolvedImageDigest | null> => {
    if (flyFallbackAttempted || !options.flyResolver) return null;
    flyFallbackAttempted = true;
    const flyManifest = await lookupFlyImage(options, parsed, tag);
    return flyManifest ? saveResult(flyManifest) : null;
  };

  const timeoutMs = Math.max(2_000, Math.min(30_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const maxResponseBytes = Math.min(
    options.maxResponseBytes ?? DEFAULT_MAX_REGISTRY_BYTES,
    DEFAULT_MAX_REGISTRY_BYTES,
  );
  const manifestUrl = `https://${parsed.apiHost}/v2/${parsed.repository}/manifests/${encodeURIComponent(tag)}`;
  assertSafeExternalUrl(manifestUrl);

  const initialAuthHeader = buildCredentialAuthHeader(
    parsed.registry,
    options.flyToken,
    options.registryCredentials,
  );

  const doManifestRequest = async (method: 'HEAD' | 'GET', authHeader?: string) => {
    const headers: Record<string, string> = {
      Accept: MANIFEST_ACCEPT_HEADER,
    };
    if (authHeader) {
      headers.Authorization = authHeader;
    }
    return options.transport.request({
      url: manifestUrl,
      method,
      headers,
      timeoutMs,
      maxResponseBytes,
      signal: options.signal,
      proxy: options.proxy,
    });
  };

  try {
    // Get an authenticated Docker Hub token before making any anonymous registry request.
    const dockerHubAuth = parsed.registry === 'docker.io' && options.registryCredentials?.username && options.registryCredentials.password
      ? await exchangeBearerToken({
          apiHost: parsed.apiHost,
          challenge: { realm: 'https://auth.docker.io/token', service: 'registry.docker.io', scope: `repository:${parsed.repository}:pull` },
          transport: options.transport,
          proxy: options.proxy,
          authHeader: initialAuthHeader,
          timeoutMs,
          maxResponseBytes,
          signal: options.signal,
        })
      : null;
    if (dockerHubAuth && !dockerHubAuth.token && dockerHubAuth.status !== 429) {
      throw unsupportedRegistryAuthError(parsed, dockerHubAuth.status);
    }

    let activeAuthHeader = dockerHubAuth?.token ? `Bearer ${dockerHubAuth.token}` : initialAuthHeader;
    const authRateLimited = dockerHubAuth?.status === 429;
    let registryHost = authRateLimited ? 'auth.docker.io' : parsed.apiHost;
    let res = authRateLimited
      ? { status: dockerHubAuth.status, headers: dockerHubAuth.headers, bodyText: '' }
      : await doManifestRequest('HEAD', activeAuthHeader);

    // Step 2: Handle 401 WWW-Authenticate Bearer challenge
    if (res.status === 401 && !dockerHubAuth) {
      const wwwAuth = getHeaderCaseInsensitive(res.headers, 'www-authenticate');
      const challenge = wwwAuth ? parseWwwAuthenticateBearer(wwwAuth) : null;

      if (challenge) {
        const exchange = await exchangeBearerToken({
          apiHost: parsed.apiHost,
          challenge,
          transport: options.transport,
          proxy: options.proxy,
          authHeader: initialAuthHeader,
          timeoutMs,
          maxResponseBytes,
          signal: options.signal,
        });

        if (exchange.token) {
          activeAuthHeader = `Bearer ${exchange.token}`;
          res = await doManifestRequest('HEAD', activeAuthHeader);
        } else if (parsed.registry === 'docker.io' && exchange.status === 429) {
          registryHost = new URL(challenge.realm).hostname;
          res = { status: exchange.status, headers: exchange.headers, bodyText: '' };
        }
      } else if (parsed.registry === 'registry.fly.io' && options.flyToken && !options.registryCredentials) {
        // Fallback for Fly registry endpoints that accept direct Bearer token
        activeAuthHeader = `Bearer ${options.flyToken}`;
        res = await doManifestRequest('HEAD', activeAuthHeader);
      }
    }

    // Step 3: Fallback to GET if HEAD is unsupported (405) or missing Docker-Content-Digest
    let usedGet = false;
    if (
      res.status === 405 ||
      (res.status >= 200 && res.status < 300 && !getHeaderCaseInsensitive(res.headers, 'docker-content-digest'))
    ) {
      res = await doManifestRequest('GET', activeAuthHeader);
      usedGet = true;
    }

    if (res.status === 401 || res.status === 403) {
      const flyFallback = await tryFlyFallback();
      if (flyFallback) return flyFallback;
      throw unsupportedRegistryAuthError(parsed, res.status);
    }
    if (res.status === 404) {
      const flyFallback = await tryFlyFallback();
      if (flyFallback) return flyFallback;
      throw new AppError(
        'NOT_FOUND',
        `Image tag "${parsed.registry}/${parsed.repository}:${tag}" not found in registry.`,
        404,
        { registry: parsed.registry, repository: parsed.repository, tag },
      );
    }
    if (res.status === 429) {
      const flyFallback = await tryFlyFallback();
      if (flyFallback) return flyFallback;

      let fallback: DockerHubFallbackDetails | undefined;
      if (parsed.registry === 'docker.io') {
        const lookup = await lookupDockerHubTag(options, parsed.repository, tag, timeoutMs, maxResponseBytes);
        fallback = {
          repository: parsed.repository, tag, registryHost, registryStatus: res.status,
          fallbackHost: 'hub.docker.com', fallbackStatus: lookup.status, outcome: lookup.outcome,
        };
        await options.onDockerHubFallback?.(fallback);
        if (lookup.outcome === 'resolved') return saveResult(lookup.manifest);
      }
      const retryAfter = getHeaderCaseInsensitive(res.headers, 'retry-after')?.trim();
      const retryAfterSeconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined;
      const retryHint = retryAfterSeconds === undefined ? 'Try again later.' : `Try again in ${retryAfterSeconds} seconds.`;
      throw new AppError(
        'RATE_LIMITED',
        `Registry ${parsed.registry} rate limited the check for ${parsed.repository}:${tag}. ${retryHint}`,
        429,
        { registry: parsed.registry, status: res.status, retryAfterSeconds, ...fallback },
      );
    }
    if (res.status < 200 || res.status >= 300) {
      const flyFallback = await tryFlyFallback();
      if (flyFallback) return flyFallback;
      throw new AppError(
        'UPSTREAM_ERROR',
        `Registry ${parsed.registry} returned HTTP ${res.status} while checking ${parsed.repository}:${tag}.`,
        502,
        { registry: parsed.registry, status: res.status },
      );
    }

    const contentType = getHeaderCaseInsensitive(res.headers, 'content-type')?.split(';')[0]?.trim().toLowerCase() ?? null;
    const isMultiArch = contentType ? MULTI_ARCH_MEDIA_TYPES.has(contentType) : false;

    let digest = normalizeDigest(getHeaderCaseInsensitive(res.headers, 'docker-content-digest'));
    if (!digest && usedGet && res.bodyText) {
      digest = `sha256:${await sha256Hex(res.bodyText)}`;
    }

    if (!digest) {
      const flyFallback = await tryFlyFallback();
      if (flyFallback) return flyFallback;
      throw new AppError(
        'UPSTREAM_ERROR',
        `Registry ${parsed.registry} did not return a valid Docker-Content-Digest header for ${parsed.repository}:${tag}.`,
        502,
        { registry: parsed.registry },
      );
    }

    // If this is a multi-arch index and top-level digest does not match currentDigests,
    // inspect the index manifests list so platform-specific machine digests (e.g. linux/amd64)
    // are accurately recognized as already up-to-date.
    let platformDigests: string[] = [];
    const normalizedCurrent = (options.currentDigests ?? [])
      .map((d) => normalizeDigest(d))
      .filter((d): d is string => Boolean(d));
    const needsPlatformCheck =
      isMultiArch &&
      (normalizedCurrent.length === 0 || !normalizedCurrent.every((d) => d === digest));

    if (needsPlatformCheck) {
      if (usedGet && res.bodyText) {
        platformDigests = extractPlatformDigests(res.bodyText);
      } else {
        const getRes = await doManifestRequest('GET', activeAuthHeader);
        if (getRes.status >= 200 && getRes.status < 300 && getRes.bodyText) {
          platformDigests = extractPlatformDigests(getRes.bodyText);
        }
      }
    }

    return saveResult({ digest, mediaType: contentType, isMultiArch, platformDigests });
  } catch (err) {
    if (options.signal?.aborted || err instanceof AppError) {
      throw err;
    }
    const flyFallback = await tryFlyFallback();
    if (flyFallback) return flyFallback;
    throw err;
  }
}

/**
 * Check whether a machine/app's current digest already matches the resolved latest digest
 * (either top-level digest or a matching platform digest from a multi-arch index).
 */
export function isDigestUpToDate(
  currentDigest: string | null | undefined,
  resolved: Pick<ResolvedImageDigest, 'digest' | 'platformDigests'>,
): boolean {
  const normalized = normalizeDigest(currentDigest);
  if (!normalized) return false;
  if (normalized === resolved.digest) return true;
  return resolved.platformDigests.includes(normalized);
}
