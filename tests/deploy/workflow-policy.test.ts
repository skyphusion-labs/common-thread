/**
 * Deploy workflow policy (#504, replaces the regex tests of workflow YAML from
 * #398, #486, #340 and sprint fc1204).
 *
 * ONE check parses .github/workflows/deploy.yml and asserts on the parsed
 * structure: jobs, steps, `env` at workflow, job and step level, `with:`
 * inputs, `environment:`, `if:` and `run:` strings. Reformatting the file
 * (indent width, quoting, key order, comments) cannot change a result. A real
 * change in meaning can.
 *
 * The policy is a pure function over the parsed value, so every rule is shown
 * able to fail: each mutated copy of the real workflow below must produce a
 * violation, and the real file must produce none. The vacuity rules make the
 * check fail on an empty or unparsed workflow, or one that lost a job or a
 * deploy step, instead of passing on nothing.
 *
 * Out of scope here: the shell gates themselves (is-release-tag.sh,
 * require-wrangler-flag.sh) keep their own matrix tests; wrangler.toml.example
 * is TOML, not workflow YAML.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const WORKFLOW = join(process.cwd(), '.github/workflows/deploy.yml');

type Key = string | number;
interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  environment?: string;
  env?: Record<string, string>;
  steps?: Step[];
  [key: string]: unknown;
}
interface Workflow {
  on?: { push?: { tags?: string[] }; workflow_dispatch?: { inputs?: Record<string, { type?: string; default?: unknown }> } };
  env?: Record<string, string>;
  jobs?: Record<string, Job>;
  [key: string]: unknown;
}

const DEPLOY = /^\s*npx wrangler deploy --env \S+/m;
const CF_VALUE = /secrets\.CLOUDFLARE_/i;
const WHOLE_SECRETS = /toJSON\(\s*secrets\s*\)|secrets\s*\[/i;
const OPERATOR_GUARD = /^\s*: "\$\{CLOUDFLARE_API_TOKEN:\?[^}]+\}"$/m;
const DECODER = './.github/actions/build-image-decoder';
const PROD_CHECK = "steps.ref.outputs.release == 'true' && inputs.deploy_operator != true";
const PROD_ENVIRONMENT =
  "${{ needs.verify.outputs.maintenance == '0' && 'production-active' || 'production-maintenance' }}";
const OPERATOR_IF =
  "github.event_name == 'workflow_dispatch' && inputs.deploy_operator == true && github.ref == 'refs/heads/main'";

/** Parse the workflow text. An empty or non-mapping document parses to a non-object. */
export function loadWorkflow(text: string): unknown {
  return parse(text);
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A YAML comment is gone after parsing; a shell comment inside `run:` is not. */
const withoutShellComments = (s: string): string =>
  s.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

const isDeploy = (s: Step): boolean => typeof s.run === 'string' && DEPLOY.test(s.run);

interface Ref {
  path: Key[];
}

/** Every Cloudflare credential reference, keyed by path so a key and its value count once. */
function cloudflareRefs(node: unknown, path: Key[] = [], out = new Map<string, Ref>()): Map<string, Ref> {
  if (typeof node === 'string') {
    const text = path[path.length - 1] === 'run' ? withoutShellComments(node) : node;
    if (CF_VALUE.test(text)) out.set(path.join('.'), { path });
  } else if (Array.isArray(node)) {
    node.forEach((v, i) => cloudflareRefs(v, [...path, i], out));
  } else if (isObject(node)) {
    for (const [k, v] of Object.entries(node)) {
      if (path[path.length - 1] === 'env' && /^CLOUDFLARE_/i.test(k)) out.set([...path, k].join('.'), { path: [...path, k] });
      cloudflareRefs(v, [...path, k], out);
    }
  }
  return out;
}

/** Every place the whole secrets object is reachable. */
function wholeSecrets(node: unknown, path: Key[] = [], out: string[] = []): string[] {
  if (typeof node === 'string') {
    const text = path[path.length - 1] === 'run' ? withoutShellComments(node) : node;
    if (WHOLE_SECRETS.test(text)) out.push(`${path.join('.')}: whole secrets object is exposed`);
  } else if (Array.isArray(node)) {
    node.forEach((v, i) => wholeSecrets(v, [...path, i], out));
  } else if (isObject(node)) {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'secrets' && typeof v === 'string' && /^inherit$/i.test(v.trim())) {
        out.push(`${[...path, k].join('.')}: whole secrets object is exposed (secrets: inherit)`);
      }
      wholeSecrets(v, [...path, k], out);
    }
  }
  return out;
}

/** Return one message per policy violation. An empty array means the workflow is compliant. */
export function checkDeployWorkflow(parsed: unknown): string[] {
  const v: string[] = [];
  if (!isObject(parsed)) return ['workflow did not parse to a mapping (empty or invalid YAML)'];
  const wf = parsed as Workflow;
  const jobs = wf.jobs;
  if (!isObject(jobs)) return ['workflow has no jobs mapping'];

  // Vacuity: the check must find what it is meant to police.
  for (const name of ['verify', 'production', 'operator']) {
    if (!isObject(jobs[name]) || !Array.isArray((jobs[name] as Job).steps) || (jobs[name] as Job).steps!.length === 0) {
      v.push(`vacuity: job ${name} is missing or has no steps`);
    }
  }
  if (v.length > 0) return v;
  const verify = jobs.verify, production = jobs.production, operator = jobs.operator;
  const stepsOf = (j: Job): Step[] => j.steps ?? [];
  const deploySteps = (j: Job): Step[] => stepsOf(j).filter(isDeploy);
  if (deploySteps(production).length !== 2) v.push(`vacuity: production has ${deploySteps(production).length} wrangler deploy steps, expected 2`);
  if (deploySteps(operator).length !== 2) v.push(`vacuity: operator has ${deploySteps(operator).length} wrangler deploy steps, expected 2`);
  if (deploySteps(verify).length !== 0) v.push('verify must not run wrangler deploy');

  // Credential placement: only the env of a step that runs wrangler deploy.
  const refs = cloudflareRefs(wf);
  if (refs.size !== 8) v.push(`vacuity: found ${refs.size} Cloudflare credential references, expected 8 (four deploy steps, two each)`);
  for (const { path } of refs.values()) {
    const at = path.join('.');
    if (path[0] === 'env') {
      v.push(`${at}: credential is in a job or workflow level env`);
    } else if (path[0] === 'jobs' && path[2] === 'env') {
      v.push(`${at}: credential is in a job or workflow level env`);
    } else if (path[0] === 'jobs' && path[2] === 'steps' && path[4] === 'with') {
      v.push(`${at}: credential is in a with input, not an env block`);
    } else if (path[0] === 'jobs' && path[2] === 'steps' && path[4] === 'env' && path.length === 6) {
      const step = jobs[String(path[1])].steps?.[Number(path[3])];
      if (!step || !isDeploy(step)) v.push(`${at}: credential is in a step that does not run wrangler deploy`);
    } else {
      v.push(`${at}: credential is outside a step env`);
    }
  }
  v.push(...wholeSecrets(wf));

  // Each deploy step carries both credentials, and the right token per job.
  for (const [name, job, secret] of [
    ['production', production, 'CLOUDFLARE_API_TOKEN'],
    ['operator', operator, 'CLOUDFLARE_OPERATOR_API_TOKEN'],
  ] as const) {
    for (const s of deploySteps(job)) {
      if (s.env?.CLOUDFLARE_API_TOKEN !== `\${{ secrets.${secret} }}`) v.push(`${name}: ${s.name} must take CLOUDFLARE_API_TOKEN from secrets.${secret}`);
      if (typeof s.env?.CLOUDFLARE_ACCOUNT_ID !== 'string') v.push(`${name}: ${s.name} has no CLOUDFLARE_ACCOUNT_ID`);
    }
  }

  // No lifecycle scripts: exactly one install per deploy job, with --ignore-scripts.
  for (const [name, job] of [['production', production], ['operator', operator]] as const) {
    const installs = stepsOf(job).filter((s) => typeof s.run === 'string' && /\bnpm\s+(ci|install|i)\b/.test(s.run));
    if (installs.length !== 1 || installs[0].run!.trim() !== 'npm ci --ignore-scripts') {
      v.push(`${name}: expected exactly one install, "npm ci --ignore-scripts"; found ${JSON.stringify(installs.map((s) => s.run))}`);
    }
  }

  // Operator: token guard before each deploy.
  for (const s of deploySteps(operator)) {
    const guard = (s.run ?? '').search(OPERATOR_GUARD);
    if (guard < 0 || guard >= (s.run ?? '').search(DEPLOY)) v.push(`operator: ${s.name} lacks the CLOUDFLARE_API_TOKEN guard before wrangler deploy`);
  }

  // Wiring: trigger, ref gates, environments, step names, decoder build.
  if (JSON.stringify(wf.on?.push?.tags) !== JSON.stringify(['v[0-9]*'])) v.push('trigger: push tags must be exactly ["v[0-9]*"]');
  if (wf.on?.workflow_dispatch?.inputs?.deploy_operator?.type !== 'boolean') v.push('trigger: workflow_dispatch needs a boolean deploy_operator input');
  for (const [jn, job] of Object.entries(jobs)) {
    for (const cond of [job.if, ...stepsOf(job).map((s) => s.if)]) {
      if (typeof cond === 'string' && /startsWith\(github\.ref, 'refs\/tags\/v'\)/.test(cond)) v.push(`${jn}: an if still gates on the bare tag-prefix expression`);
    }
    if (!stepsOf(job).some((s) => s.uses === DECODER)) v.push(`${jn}: no step uses ${DECODER}`);
  }
  const classify = stepsOf(verify).find((s) => s.id === 'ref');
  if (!classify || !/is-release-tag\.sh "\$GH_REF"/.test(classify.run ?? '') || classify.env?.GH_REF !== '${{ github.ref }}') {
    v.push('verify: the ref classifier step must run is-release-tag.sh on github.ref');
  }
  const tagOnMain = stepsOf(verify).find((s) => s.name?.startsWith('Assert tag is on main'));
  if (!tagOnMain || !/git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/.test(tagOnMain.run ?? '')) v.push('verify: the tag-on-main check is missing');
  if (stepsOf(verify).filter((s) => s.if === PROD_CHECK).length !== 2) v.push('verify: exactly two steps (tag-on-main, hosting mode) must carry the production ref and operator check');
  if (tagOnMain && tagOnMain.if !== PROD_CHECK) v.push('verify: the tag-on-main check must carry the production ref and operator check');

  if (production.if !== "needs.verify.outputs.release == 'true' && inputs.deploy_operator != true") v.push('production: job if must require release and not operator');
  const prodNames = stepsOf(production).map((s) => s.name);
  for (const n of ['Deploy backend (common-thread-prod)', 'Deploy web (common-thread-web-prod)']) if (!prodNames.includes(n)) v.push(`production: missing step ${n}`);
  if (production.environment !== PROD_ENVIRONMENT) v.push('production: environment expression is not the active/maintenance approval expression');
  const marker = stepsOf(production).findIndex((s) => s.name === 'Require the active environment approval marker');
  const markerStep = stepsOf(production)[marker];
  if (
    marker < 0 ||
    markerStep.env?.ACTIVE_APPROVAL !== '${{ secrets.COMMON_THREAD_ACTIVE_APPROVAL }}' ||
    !(markerStep.run ?? '').includes('if [ "$ACTIVE_APPROVAL" != "1" ]; then')
  ) {
    v.push('production: the active approval marker step is missing or altered');
  } else if (marker > stepsOf(production).findIndex((s) => s.name === 'Deploy backend (common-thread-prod)')) {
    v.push('production: the approval marker must come before the first deploy');
  }

  if (operator.if !== OPERATOR_IF) v.push('operator: job if must be manual dispatch with deploy_operator on main');
  if (operator.environment !== 'operator') v.push('operator: environment must be operator');
  const opNames = stepsOf(operator).map((s) => s.name);
  for (const n of ['Deploy operator backend (common-thread-ops-backend)', 'Deploy operator web (common-thread-ops-web)']) if (!opNames.includes(n)) v.push(`operator: missing step ${n}`);
  return v;
}

describe('deploy.yml policy (#504)', () => {
  const text = readFileSync(WORKFLOW, 'utf8');
  const real = loadWorkflow(text) as Workflow;
  const copy = (): Workflow => structuredClone(real);
  const stepNamed = (wf: Workflow, job: string, name: string): Step => {
    const s = wf.jobs![job].steps!.find((x) => x.name === name);
    expect(s, `${job} step ${name}`).toBeDefined();
    return s!;
  };
  const violations = (wf: unknown): string => checkDeployWorkflow(wf).join('\n');

  it('parses the real workflow into the expected shape (vacuity guard)', () => {
    expect(Object.keys(real.jobs!)).toEqual(['verify', 'production', 'operator']);
    expect(real.jobs!.verify.steps!.length).toBeGreaterThan(0);
    expect(real.jobs!.production.steps!.filter(isDeploy)).toHaveLength(2);
    expect(real.jobs!.operator.steps!.filter(isDeploy)).toHaveLength(2);
    expect(cloudflareRefs(real).size).toBe(8);
  });

  it('the real workflow has no violations', () => {
    expect(checkDeployWorkflow(real)).toEqual([]);
  });

  it('survives reformatting: the same workflow in flow style and reindented', () => {
    const reformatted = loadWorkflow(JSON.stringify(real, null, 8));
    expect(checkDeployWorkflow(reformatted)).toEqual([]);
  });

  describe('goes red on a broken copy', () => {
    it.each([
      ['empty text', ''],
      ['a bare scalar', 'deploy'],
      ['comments only', '# nothing here\n'],
    ])('refuses an unparsed workflow: %s', (_n, broken) => {
      expect(violations(loadWorkflow(broken))).toMatch(/did not parse/);
    });

    it.each(['verify', 'production', 'operator'])('refuses a workflow that lost the %s job', (job) => {
      const wf = copy();
      delete wf.jobs![job];
      expect(violations(wf)).toMatch(/vacuity: job/);
    });

    it('refuses a workflow that lost a deploy step', () => {
      const wf = copy();
      wf.jobs!.production.steps = wf.jobs!.production.steps!.filter((s) => s.name !== 'Deploy web (common-thread-web-prod)');
      expect(violations(wf)).toMatch(/vacuity: production has 1 wrangler deploy steps/);
    });

    it('a job level env on the production job', () => {
      const wf = copy();
      wf.jobs!.production.env = { CLOUDFLARE_API_TOKEN: '${{ secrets.CLOUDFLARE_API_TOKEN }}' };
      expect(violations(wf)).toMatch(/job or workflow level env/);
    });

    it('a job level env on the verify job', () => {
      const wf = copy();
      wf.jobs!.verify.env!.CLOUDFLARE_ACCOUNT_ID = '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}';
      expect(violations(wf)).toMatch(/job or workflow level env/);
    });

    it('a lowercase secret reference in the operator job env', () => {
      const wf = copy();
      wf.jobs!.operator.env = { CF_TOKEN: '${{ secrets.cloudflare_operator_api_token }}' };
      expect(violations(wf)).toMatch(/job or workflow level env/);
    });

    it('a workflow level env', () => {
      const wf = copy();
      wf.env = { CLOUDFLARE_API_TOKEN: '${{ secrets.CLOUDFLARE_API_TOKEN }}' };
      expect(violations(wf)).toMatch(/job or workflow level env/);
    });

    it('the env of a step that does not deploy', () => {
      const wf = copy();
      const install = wf.jobs!.production.steps!.find((s) => s.run === 'npm ci --ignore-scripts')!;
      install.env = { CLOUDFLARE_API_TOKEN: '${{ secrets.CLOUDFLARE_API_TOKEN }}' };
      expect(violations(wf)).toMatch(/does not run wrangler deploy/);
    });

    it('a credential passed as a with input', () => {
      const wf = copy();
      const node = wf.jobs!.production.steps!.find((s) => s.uses?.startsWith('actions/setup-node'))!;
      node.with!.token = '${{ secrets.CLOUDFLARE_API_TOKEN }}';
      expect(violations(wf)).toMatch(/with input/);
    });

    it('a credential interpolated into a run script', () => {
      const wf = copy();
      stepNamed(wf, 'verify', 'Classify ref (SemVer release tag only)').run += '\necho ${{ secrets.CLOUDFLARE_API_TOKEN }}\n';
      expect(violations(wf)).toMatch(/outside a step env/);
    });

    it.each(['toJSON', 'tojson'])('the whole secrets object via %s', (serialize) => {
      const wf = copy();
      stepNamed(wf, 'verify', 'Classify ref (SemVer release tag only)').env!.ALL = '${{ ' + serialize + '(secrets) }}';
      expect(violations(wf)).toMatch(/whole secrets object/);
    });

    it('the whole secrets object via an index', () => {
      const wf = copy();
      stepNamed(wf, 'verify', 'Classify ref (SemVer release tag only)').env!.ONE = "${{ secrets['X'] }}";
      expect(violations(wf)).toMatch(/whole secrets object/);
    });

    it('secrets: inherit', () => {
      const wf = copy();
      wf.jobs!.production.secrets = 'inherit';
      expect(violations(wf)).toMatch(/secrets: inherit/);
    });

    it('a missing operator token guard', () => {
      const wf = copy();
      const s = stepNamed(wf, 'operator', 'Deploy operator backend (common-thread-ops-backend)');
      s.run = s.run!.split('\n').filter((l) => !l.includes(':?configure')).join('\n');
      expect(violations(wf)).toMatch(/lacks the CLOUDFLARE_API_TOKEN guard/);
    });

    it('an operator token guard after the deploy', () => {
      const wf = copy();
      const s = stepNamed(wf, 'operator', 'Deploy operator web (common-thread-ops-web)');
      const lines = s.run!.split('\n');
      const guard = lines.find((l) => l.includes(':?configure'))!;
      s.run = lines.filter((l) => l !== guard).concat(guard).join('\n');
      expect(violations(wf)).toMatch(/lacks the CLOUDFLARE_API_TOKEN guard/);
    });

    it.each(['production', 'operator'])('a plain npm ci in the %s job', (job) => {
      const wf = copy();
      wf.jobs![job].steps!.find((s) => s.run === 'npm ci --ignore-scripts')!.run = 'npm ci';
      expect(violations(wf)).toMatch(/exactly one install/);
    });

    it('a second install in a deploy job', () => {
      const wf = copy();
      wf.jobs!.operator.steps!.push({ run: 'npm ci --ignore-scripts' });
      expect(violations(wf)).toMatch(/exactly one install/);
    });

    it('the wrong token secret in the operator job', () => {
      const wf = copy();
      stepNamed(wf, 'operator', 'Deploy operator web (common-thread-ops-web)').env!.CLOUDFLARE_API_TOKEN = '${{ secrets.CLOUDFLARE_API_TOKEN }}';
      expect(violations(wf)).toMatch(/must take CLOUDFLARE_API_TOKEN from secrets.CLOUDFLARE_OPERATOR_API_TOKEN/);
    });

    it('a changed approval environment expression', () => {
      const wf = copy();
      wf.jobs!.production.environment = 'production-active';
      expect(violations(wf)).toMatch(/environment expression/);
    });

    it('a missing approval marker, and one placed after the deploy', () => {
      const wf = copy();
      const steps = wf.jobs!.production.steps!;
      const i = steps.findIndex((s) => s.name === 'Require the active environment approval marker');
      const [marker] = steps.splice(i, 1);
      steps.push(marker);
      expect(violations(wf)).toMatch(/before the first deploy/);
      steps.pop();
      expect(violations(wf)).toMatch(/marker step is missing/);
    });

    it('a tag trigger that matches verify-v*', () => {
      const wf = copy();
      wf.on!.push!.tags = ['v*'];
      expect(violations(wf)).toMatch(/push tags/);
    });

    it('a step gating on the bare tag-prefix expression', () => {
      const wf = copy();
      stepNamed(wf, 'production', 'Deploy web (common-thread-web-prod)').if = "startsWith(github.ref, 'refs/tags/v')";
      expect(violations(wf)).toMatch(/bare tag-prefix/);
    });

    it('a missing tag-on-main check', () => {
      const wf = copy();
      wf.jobs!.verify.steps = wf.jobs!.verify.steps!.filter((s) => !s.name?.startsWith('Assert tag is on main'));
      expect(violations(wf)).toMatch(/tag-on-main check is missing/);
    });

    it('a missing decoder build in a deploy job', () => {
      const wf = copy();
      wf.jobs!.operator.steps = wf.jobs!.operator.steps!.filter((s) => s.uses !== DECODER);
      expect(violations(wf)).toMatch(/operator: no step uses/);
    });

    it('an operator job off the manual main gate', () => {
      const wf = copy();
      wf.jobs!.operator.if = "inputs.deploy_operator == true";
      expect(violations(wf)).toMatch(/operator: job if/);
    });
  });
});
