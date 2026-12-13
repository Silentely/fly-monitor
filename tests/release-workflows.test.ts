import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

it('uses the locked Wrangler for validation and production deployment', () => {
  const pkg = JSON.parse(read('package.json'));
  expect(pkg.devDependencies.wrangler).toMatch(/^\d+\.\d+\.\d+$/);
  const workflow = read('.github/workflows/cloudflare-deploy.yml');
  expect(workflow).toContain('pnpm exec wrangler deploy --dry-run');
  expect(workflow).toContain('pnpm exec wrangler d1 migrations apply');
  expect(workflow).toContain('pnpm exec wrangler deploy --config');
});

it('serializes Cloudflare releases and checks the candidate before remote writes', () => {
  const workflow = read('.github/workflows/cloudflare-deploy.yml');
  expect(workflow).toMatch(/group: cloudflare-production\s+cancel-in-progress: false/);
  expect(workflow).toContain('git ls-remote --exit-code origin refs/heads/main');
  expect(workflow.indexOf('Verify deployment commit')).toBeLessThan(workflow.indexOf('Apply D1 Migrations'));
});

it('requires same-checkout verification and a container smoke before publishing', () => {
  const workflow = read('.github/workflows/docker-release.yml');
  const push = workflow.indexOf('push: true');
  for (const gate of ['pnpm test', 'scripts/smoke-runtime.sh docker']) {
    expect(workflow.indexOf(gate)).toBeGreaterThan(0);
    expect(workflow.indexOf(gate)).toBeLessThan(push);
  }
  const ci = read('.github/workflows/ci.yml');
  expect(ci).toContain('scripts/smoke-runtime.sh worker');
  expect(ci).toContain('scripts/smoke-runtime.sh docker');
});
