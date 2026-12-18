/**
 * Cloudflare credential placement in deploy.yml (#398 MUST 4, threat model on #469).
 *
 * A Cloudflare credential must appear only in the step `env` of a step that
 * runs `wrangler deploy`. A job level `env`, a workflow level `env`, a `with:`
 * input, or the env of a step that does not deploy would hand the token to
 * every step (including npm lifecycle scripts) that runs after it.
 *
 * The workflow is regular, so a small indentation walker is enough and the
 * repo gains no YAML dependency. The walker is shown able to fail: each
 * mutated copy of the real workflow below must produce a violation, and the
 * real file must produce none.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const WORKFLOW = join(process.cwd(), '.github/workflows/deploy.yml');

const CF_REF = /secrets\.CLOUDFLARE_|^\s*CLOUDFLARE_[A-Z0-9_]*\s*:/i;
const WHOLE_SECRETS = /toJSON\(\s*secrets\s*\)|secrets\s*\[|secrets:\s*inherit/i;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** Return one message per Cloudflare credential that sits outside a deploy step env. */
export function findMisplacedCloudflareSecrets(yml: string): string[] {
  const lines = yml.split('\n');
  const violations: string[] = [];
  lines.forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    if (WHOLE_SECRETS.test(line)) {
      violations.push(`line ${i + 1}: whole secrets object is exposed`);
      return;
    }
    if (!CF_REF.test(line)) return;
    const at = indentOf(line);
    // Walk up to the owning `env:` key (one level shallower than the entry).
    let envLine = -1;
    for (let j = i - 1; j >= 0; j--) {
      const t = lines[j];
      if (t.trim() === '' || /^\s*#/.test(t)) continue;
      if (indentOf(t) < at) {
        if (/^\s*(- )?env:\s*$/.test(t)) envLine = j;
        break;
      }
    }
    if (envLine < 0) {
      violations.push(`line ${i + 1}: credential is not in an env block`);
      return;
    }
    // A step env sits at indent 8 (step keys), a job env at 4, a workflow env at 0.
    if (indentOf(lines[envLine]) !== 8) {
      violations.push(`line ${i + 1}: credential is in a job or workflow level env`);
      return;
    }
    // Find the step that owns this env: nearest "- " at indent 6 above it.
    let stepStart = -1;
    for (let j = envLine; j >= 0; j--) {
      if (indentOf(lines[j]) === 6 && lines[j].trimStart().startsWith('- ')) {
        stepStart = j;
        break;
      }
      if (indentOf(lines[j]) < 6 && lines[j].trim() !== '') break;
    }
    if (stepStart < 0) {
      violations.push(`line ${i + 1}: credential is not inside a step`);
      return;
    }
    let stepEnd = lines.length;
    for (let j = stepStart + 1; j < lines.length; j++) {
      if (lines[j].trim() !== '' && indentOf(lines[j]) <= 6) {
        stepEnd = j;
        break;
      }
    }
    const step = lines.slice(stepStart, stepEnd).join('\n');
    if (!/^\s*npx wrangler deploy --env \S+/m.test(step)) {
      violations.push(`line ${i + 1}: credential is in a step that does not run wrangler deploy`);
    }
  });
  return violations;
}

describe('deploy.yml Cloudflare credential placement (#398)', () => {
  const real = readFileSync(WORKFLOW, 'utf8');

  it('skips npm lifecycle scripts in both deploy jobs (#486)', () => {
    const [, production, operator] = real.split(/^  (?:production|operator):$/m);
    for (const job of [production, operator]) {
      const installs = job.match(/^\s*- run: npm ci(?: .*)?$/gm) ?? [];
      expect(installs.map((line) => line.trim())).toEqual(['- run: npm ci --ignore-scripts']);
    }
  });

  it('finds the credentials it is meant to police in the real workflow', () => {
    // Guards the walker against a vacuous pass: four deploy steps carry two each.
    const count = real.split('\n').filter((l) => CF_REF.test(l) && !/^\s*#/.test(l)).length;
    expect(count).toBe(8);
  });

  it('keeps every Cloudflare credential in the env of a wrangler deploy step', () => {
    expect(findMisplacedCloudflareSecrets(real)).toEqual([]);
  });

  describe('goes red on a broken copy', () => {
    const mutate = (from: string, to: string): string => {
      expect(real.split(from)).toHaveLength(2);
      return real.replace(from, to);
    };

    it('a job level env on the production job', () => {
      const broken = mutate(
        '    environment: ${{ needs.verify.outputs.maintenance',
        '    env:\n      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n    environment: ${{ needs.verify.outputs.maintenance'
      );
      expect(findMisplacedCloudflareSecrets(broken).join('\n')).toMatch(/job or workflow level env/);
    });

    it('a job level env on the verify job', () => {
      const broken = mutate(
        '    env:\n      TEST_MYSQL_URL:',
        '    env:\n      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}\n      TEST_MYSQL_URL:'
      );
      expect(findMisplacedCloudflareSecrets(broken).join('\n')).toMatch(/job or workflow level env/);
    });

    it('a lowercase secret reference in the operator job env', () => {
      const broken = mutate(
        '    environment: operator\n',
        '    environment: operator\n    env:\n      CF_TOKEN: ${{ secrets.cloudflare_operator_api_token }}\n'
      );
      expect(findMisplacedCloudflareSecrets(broken).join('\n')).toMatch(/job or workflow level env/);
    });

    it('a workflow level env', () => {
      const broken = mutate(
        'permissions:\n  contents: read\n',
        'permissions:\n  contents: read\n\nenv:\n  CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n'
      );
      expect(findMisplacedCloudflareSecrets(broken).join('\n')).toMatch(/job or workflow level env/);
    });

    it('the env of a step that does not deploy', () => {
      const broken = mutate(
        '      - run: npm ci --ignore-scripts\n\n      - name: Deploy backend',
        '      - run: npm ci --ignore-scripts\n        env:\n          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n\n      - name: Deploy backend'
      );
      expect(findMisplacedCloudflareSecrets(broken).join('\n')).toMatch(/does not run wrangler deploy/);
    });

    it('a credential passed as a with input', () => {
      const broken = mutate(
        "          node-version: '22'\n          cache: npm\n      - run: npm ci --ignore-scripts\n\n      - name: Deploy backend",
        "          node-version: '22'\n          cache: npm\n          token: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n      - run: npm ci --ignore-scripts\n\n      - name: Deploy backend"
      );
      expect(findMisplacedCloudflareSecrets(broken).join('\n')).toMatch(/not in an env block/);
    });

    it.each(['toJSON', 'tojson'])('the whole secrets object via %s', (serialize) => {
      const broken = mutate(
        '          GH_REF: ${{ github.ref }}\n',
        '          GH_REF: ${{ github.ref }}\n          ALL: ${{ ' + serialize + '(secrets) }}\n'
      );
      expect(findMisplacedCloudflareSecrets(broken).join('\n')).toMatch(/whole secrets object/);
    });
  });
});
