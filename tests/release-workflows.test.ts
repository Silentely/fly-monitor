import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

it('uses the locked Wrangler for validation and production deployment', () => {
  const pkg = JSON.parse(read('package.json'));
  expect(pkg.devDependencies.wrangler).toMatch(/^\d+\.\d+\.\d+$/);
  const workflow = read('.github/workflows/cloudflare-publish.yml');
  expect(workflow).toContain('pnpm exec wrangler deploy --dry-run');
  expect(workflow).toContain('pnpm exec wrangler d1 migrations apply');
  expect(workflow).toContain('pnpm exec wrangler deploy --config');
});

it('serializes Cloudflare releases and checks the candidate before remote writes', () => {
  const workflow = read('.github/workflows/cloudflare-publish.yml');
  expect(workflow).toMatch(/group: cloudflare-production\s+queue: max/);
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
  const verify = read('.github/workflows/verify.yml');
  expect(verify).toContain('scripts/smoke-runtime.sh worker');
  expect(verify).toContain('scripts/smoke-runtime.sh docker');
});

it('deploys Cloudflare only after verification from the same workflow run', () => {
  const automatic = read('.github/workflows/ci.yml');
  const manual = read('.github/workflows/cloudflare-deploy.yml');
  const verify = read('.github/workflows/verify.yml');
  const publish = read('.github/workflows/cloudflare-publish.yml');
  for (const caller of [automatic, manual]) {
    expect(caller).toContain('uses: ./.github/workflows/verify.yml');
    expect(caller).toMatch(/needs: (?:verify|\[verify, deploy-scope\])\s[\s\S]*uses: \.\/\.github\/workflows\/cloudflare-publish\.yml/);
  }
  const artifact = 'name: cloudflare-assets-${{ github.sha }}';
  expect(verify).toContain(artifact);
  expect(publish).toContain(artifact);
  expect(verify).toContain('web/dist packages/*/dist packages/providers/*/dist packages/runtime/*/dist');
  expect(publish.indexOf('Restore verified front-end')).toBeLessThan(
    publish.indexOf('Validate configured Worker bundle'),
  );
  expect(publish).not.toMatch(/run-id:|pnpm run build|pnpm test/);
  expect(publish).toContain("github.event_name != 'pull_request'");
});
