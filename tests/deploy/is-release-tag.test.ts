/**
 * Prod-deploy ref gate matrix for .github/scripts/is-release-tag.sh (sprint
 * fc1204, fleet-chezmoi#2689 WS3c).
 *
 * The deploy steps used startsWith(github.ref, 'refs/tags/v'), which a
 * workflow_dispatch at the npm-only tag verify-v0.1.0 satisfies (the ref
 * starts with "refs/tags/v"), so prod could be deployed from that tag's
 * commit. Each case runs the real script; both directions are asserted so the
 * gate is shown able to refuse AND able to pass.
 *
 * The last two cases pin deploy.yml itself: every deploy step must hang off
 * the script's output and none may keep the old expression.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const GATE = join(process.cwd(), '.github/scripts/is-release-tag.sh');
const WORKFLOW = join(process.cwd(), '.github/workflows/deploy.yml');

function isRelease(ref: string): boolean {
  const r = spawnSync('bash', [GATE, ref], { encoding: 'utf8' });
  expect(r.error).toBeUndefined();
  return r.status === 0;
}

describe('is-release-tag.sh', () => {
  it.each([
    'refs/tags/v0.5.0',
    'refs/tags/v1.0.0',
    'refs/tags/v10.20.30',
    'refs/tags/v1.2.3-rc1',
  ])('passes %s', (ref) => {
    expect(isRelease(ref)).toBe(true);
  });

  it.each([
    // The reachable world: the old startsWith gate passes this one.
    'refs/tags/verify-v0.1.0',
    'refs/tags/vivijure-core-v1.0.0',
    'refs/tags/v',
    'refs/tags/v1',
    'refs/tags/v1.2',
    'refs/tags/vx.y.z',
    'refs/tags/v1.2.3;x',
    'refs/tags/v1.2.3\nrefs/tags/v9.9.9',
    'refs/tags/v1.2.3 ',
    // A branch named like a tag still lives under refs/heads/.
    'refs/heads/v1.2.3',
    'refs/heads/main',
    'v1.2.3',
    '',
  ])('refuses %j', (ref) => {
    expect(isRelease(ref)).toBe(false);
  });

  it('refuses when called with no argument', () => {
    const r = spawnSync('bash', [GATE], { encoding: 'utf8' });
    expect(r.status).toBe(1);
  });

  it('proves the old expression was the hole: it matches verify-v0.1.0', () => {
    // startsWith(github.ref, "refs/tags/v") reduces to this prefix test.
    expect('refs/tags/verify-v0.1.0'.startsWith('refs/tags/v')).toBe(true);
    expect(isRelease('refs/tags/verify-v0.1.0')).toBe(false);
  });
});

describe('deploy.yml wiring', () => {
  const yml = readFileSync(WORKFLOW, 'utf8');

  it('no step still gates on the bare tag-prefix expression', () => {
    const gates = yml.split('\n').filter((l) => /^\s*if:.*startsWith\(github\.ref, 'refs\/tags\/v'\)/.test(l));
    expect(gates).toEqual([]);
  });

  const [verify, production, operator] = yml
    .split(/^  (?:verify|production|operator):$/m)
    .slice(1);

  it('applies the production ref and operator checks before deploy', () => {
    const productionCheck = "if: steps.ref.outputs.release == 'true' && inputs.deploy_operator != true";
    expect(verify.split('\n').filter((line) => line.trim() === productionCheck)).toHaveLength(2);
    expect(production).toContain("if: needs.verify.outputs.release == 'true' && inputs.deploy_operator != true");
    expect(production).toContain('Deploy backend (common-thread-prod)');
    expect(production).toContain('Deploy web (common-thread-web-prod)');
  });

  it('keeps both operator deploy steps under the manual operator job', () => {
    expect(operator).toContain(
      "if: github.event_name == 'workflow_dispatch' && inputs.deploy_operator == true && github.ref == 'refs/heads/main'"
    );
    expect(operator).toContain('environment: operator');
    expect(operator).not.toContain('secrets.CLOUDFLARE_API_TOKEN');
    expect(operator).toContain('Deploy operator backend (common-thread-ops-backend)');
    expect(operator).toContain('Deploy operator web (common-thread-ops-web)');
  });

  it('requires the operator token before each Wrangler deploy', () => {
    const deploySteps = operator.split(/^      - /m).filter((step) =>
      /^\s*npx wrangler deploy --env operator\b/m.test(step)
    );
    expect(deploySteps).toHaveLength(2);
    for (const step of deploySteps) {
      const guard = step.search(/^\s*: "\$\{CLOUDFLARE_API_TOKEN:\?[^}]+\}"$/m);
      expect(guard).toBeGreaterThanOrEqual(0);
      expect(guard).toBeLessThan(step.search(/^\s*npx wrangler deploy --env operator\b/m));
    }
  });

  it('requires the active approval environment and its marker before deploying', () => {
    expect(production).toContain(
      "environment: ${{ needs.verify.outputs.maintenance == '0' && 'production-active' || 'production-maintenance' }}"
    );
    expect(production).toContain('ACTIVE_APPROVAL: ${{ secrets.COMMON_THREAD_ACTIVE_APPROVAL }}');
    expect(production).toContain('if [ "$ACTIVE_APPROVAL" != "1" ]; then');
    expect(production.indexOf('Require the active environment approval marker')).toBeLessThan(
      production.indexOf('Deploy backend (common-thread-prod)')
    );
  });

  it.each([
    ['production', production, 'CLOUDFLARE_API_TOKEN'],
    ['operator', operator, 'CLOUDFLARE_OPERATOR_API_TOKEN'],
  ])('exposes %s credentials only in Wrangler deploy steps', (_name, job, secret) => {
    const token = 'CLOUDFLARE_API_TOKEN:';
    const account = 'CLOUDFLARE_ACCOUNT_ID:';
    expect(verify).not.toContain(token);
    expect(verify).not.toContain(account);
    const steps = job.split(/^      - /m);
    const credentialSteps = steps.filter((step) => step.includes(token) || step.includes(account));
    expect(credentialSteps).toHaveLength(2);
    for (const step of credentialSteps) {
      expect(step).toContain(token + ' ${{ secrets.' + secret + ' }}');
      expect(step).toContain(account);
      expect(step).toContain('npx wrangler deploy --env');
    }
  });

  it('pauses creation on both production Worker templates', () => {
    for (const config of ['wrangler.toml.example', 'web/wrangler.toml.example']) {
      const productionVars = readFileSync(config, 'utf8')
        .split(/^\[env\.production\.vars\]$/m)[1]
        .split(/^\[/m)[0];
      expect(productionVars).toMatch(/^HOSTED_MAINTENANCE = "1"$/m);
    }
  });
});
