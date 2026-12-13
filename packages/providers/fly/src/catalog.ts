export interface ApiCatalogEntry {
  id: string;
  category: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  baseUrl: string;
  path: string;
  summary: string;
  stability: 'stable' | 'experimental' | 'cli_verified';
  readOnly: boolean;
  cloudflare: 'supported' | 'docker_only' | 'requires_permission';
  docker: 'supported' | 'requires_permission';
  verification: 'schema_verified' | 'source_verified' | 'docs_verified';
}

export const FLY_API_CATALOG: ApiCatalogEntry[] = [
  { id: 'tokens-current', category: 'Tokens', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/tokens/current', summary: 'Inspect current token scopes and org', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'platform-regions', category: 'Platform', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/platform/regions', summary: 'List Fly.io global regions', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'apps-list', category: 'Apps', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/apps', summary: 'List apps for an organization (?org_slug=)', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'apps-get', category: 'Apps', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}', summary: 'Get app details', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'apps-create', category: 'Apps', method: 'POST', baseUrl: 'https://api.machines.dev', path: '/v1/apps', summary: 'Create a new app', stability: 'stable', readOnly: false, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'apps-delete', category: 'Apps', method: 'DELETE', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}', summary: 'Destroy an app', stability: 'stable', readOnly: false, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'machines-list', category: 'Machines', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/machines', summary: 'List machines for an app', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'machines-get', category: 'Machines', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/machines/{machine_id}', summary: 'Get machine details and config', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'machines-start', category: 'Machines', method: 'POST', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/machines/{machine_id}/start', summary: 'Start a stopped machine', stability: 'stable', readOnly: false, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'machines-stop', category: 'Machines', method: 'POST', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/machines/{machine_id}/stop', summary: 'Stop a running machine', stability: 'stable', readOnly: false, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'machines-restart', category: 'Machines', method: 'POST', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/machines/{machine_id}/restart', summary: 'Restart a machine', stability: 'stable', readOnly: false, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'machines-suspend', category: 'Machines', method: 'POST', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/machines/{machine_id}/suspend', summary: 'Suspend a machine', stability: 'stable', readOnly: false, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'machines-events', category: 'Machines', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/machines/{machine_id}/events', summary: 'List machine lifecycle events', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'volumes-list', category: 'Volumes', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/volumes', summary: 'List app volumes', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'volumes-snapshots', category: 'Volumes', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/volumes/{volume_id}/snapshots', summary: 'List volume snapshots', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'ips-list', category: 'Networking', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/ip_assignments', summary: 'List IP assignments', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'certs-list', category: 'Certificates', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/certificates', summary: 'List TLS certificates', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'secrets-list', category: 'Secrets', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/apps/{app_name}/secrets', summary: 'List app secret metadata (no plaintext)', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'deployments-list', category: 'Deployments', method: 'GET', baseUrl: 'https://api.fly.io', path: '/api/v1/apps/{app_name}/deployments', summary: 'List GitHub/Image deployments', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'deployments-create', category: 'Deployments', method: 'POST', baseUrl: 'https://api.fly.io', path: '/api/v1/apps/{app_name}/deployments', summary: 'Trigger repository or image deployment', stability: 'stable', readOnly: false, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'billing-summary', category: 'Billing', method: 'GET', baseUrl: 'https://fly.io', path: '/api/v1/organizations/{org_slug}/billing', summary: 'Organization billing summary, plan, credits, period', stability: 'cli_verified', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'source_verified' },
  { id: 'billing-usage', category: 'Billing', method: 'GET', baseUrl: 'https://fly.io', path: '/api/v1/organizations/{org_slug}/billing/usage', summary: 'Organization usage breakdown by service/app/sprite', stability: 'cli_verified', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'source_verified' },
  { id: 'billing-alert-get', category: 'Billing', method: 'GET', baseUrl: 'https://fly.io', path: '/api/v1/organizations/{org_slug}/billing/spend_alert', summary: 'Get organization spend alert', stability: 'cli_verified', readOnly: true, cloudflare: 'requires_permission', docker: 'requires_permission', verification: 'source_verified' },
  { id: 'logs-poll', category: 'Logs', method: 'GET', baseUrl: 'https://api.fly.io', path: '/api/v1/apps/{app_name}/logs', summary: 'Poll application logs with cursor pagination', stability: 'cli_verified', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'source_verified' },
  { id: 'prometheus-query', category: 'Monitoring', method: 'GET', baseUrl: 'https://api.fly.io', path: '/prometheus/{org_slug}/api/v1/query', summary: 'Instant PromQL/MetricsQL query', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'docs_verified' },
  { id: 'postgres-list', category: 'Managed Postgres', method: 'GET', baseUrl: 'https://api.machines.dev', path: '/v1/postgres', summary: 'List Managed Postgres clusters', stability: 'stable', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'schema_verified' },
  { id: 'sprites-list', category: 'Sprites', method: 'GET', baseUrl: 'https://api.sprites.dev', path: '/v1/sprites', summary: 'List Sprites instances', stability: 'experimental', readOnly: true, cloudflare: 'supported', docker: 'supported', verification: 'docs_verified' },
];
