#!/usr/bin/env node
// Upstream Fly.io OpenAPI schema drift check
const SOURCES = [
  { name: 'Machines API OpenAPI', url: 'https://docs.fly.io/api/machines/openapi.json' },
  { name: 'Deployments API OpenAPI', url: 'https://fly.io/openapi/deployments.json' },
];

async function main() {
  for (const src of SOURCES) {
    const res = await fetch(src.url);
    if (!res.ok) {
      console.error(`[FAIL] ${src.name}: HTTP ${res.status}`);
      process.exitCode = 1;
      continue;
    }
    const json = await res.json();
    const pathCount = Object.keys(json.paths ?? {}).length;
    console.log(`[OK] ${src.name}: version=${json.info?.version ?? 'unknown'}, paths=${pathCount}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
