#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
// Upstream Fly.io OpenAPI schema drift check
const SOURCES = [
  {
    name: 'Machines API OpenAPI', url: 'https://docs.fly.io/api/machines/openapi.json',
    operations: {
      '/v1/tokens/current': ['get'],
      '/v1/apps': ['get', 'post'],
      '/v1/apps/{app_name}/machines': ['get', 'post'],
      '/v1/apps/{app_name}/machines/{machine_id}': ['get', 'post', 'delete'],
      '/v1/apps/{app_name}/machines/{machine_id}/lease': ['post', 'delete'],
      '/v1/apps/{app_name}/machines/{machine_id}/wait': ['get'],
      '/v1/apps/{app_name}/volumes': ['get'],
      '/v1/apps/{app_name}/secrets': ['get'],
      '/v1/apps/{app_name}/secrets/{secret_name}': ['post', 'delete'],
      '/v1/apps/{app_name}/ip_assignments': ['get'],
      '/v1/apps/{app_name}/certificates': ['get'],
      '/v1/postgres': ['get'],
    },
    fields: { Machine: ['id', 'state', 'config', 'image_ref'] },
  },
  {
    name: 'Deployments API OpenAPI', url: 'https://fly.io/openapi/deployments.json',
    operations: {
      '/apps/{app_name}/deployments': ['get', 'post'],
      '/apps/{app_name}/deployments/{id}': ['get'],
      '/apps/{app_name}/deployments/{id}/retry': ['post'],
      '/apps/{app_name}/deployments/{id}/cancel': ['post'],
    },
    fields: { DeploymentSummary: ['id', 'status', 'updated_at'] },
  },
];

export function checkContract(schema, source) {
  const missing = [];
  for (const [path, methods] of Object.entries(source.operations)) {
    for (const method of methods) {
      if (!schema?.paths?.[path]?.[method]) missing.push(`${method.toUpperCase()} ${path}`);
    }
  }
  for (const [name, fields] of Object.entries(source.fields)) {
    for (const field of fields) {
      if (!schema?.components?.schemas?.[name]?.properties?.[field]) missing.push(`${name}.${field}`);
    }
  }
  return missing;
}

async function main() {
  for (const src of SOURCES) {
    const res = await fetch(src.url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      console.error(`[FAIL] ${src.name}: HTTP ${res.status}`);
      process.exitCode = 1;
      continue;
    }
    const json = await res.json();
    const missing = checkContract(json, src);
    if (missing.length) {
      console.error(`[FAIL] ${src.name}: missing ${missing.join(', ')}`);
      process.exitCode = 1;
      continue;
    }
    const pathCount = Object.keys(json.paths ?? {}).length;
    console.log(`[OK] ${src.name}: version=${json.info?.version ?? 'unknown'}, paths=${pathCount}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
