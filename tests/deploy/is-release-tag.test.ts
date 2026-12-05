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

  it('the three prod steps require a release ref and exclude operator dispatches', () => {
    const gated = yml.split('\n').filter((l) => /^\s*if: steps\.ref\.outputs\.release == 'true' && inputs\.deploy_operator != true$/.test(l));
    expect(gated).toHaveLength(3);
  });
});
