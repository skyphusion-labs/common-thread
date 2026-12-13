/**
 * Deploy-gate matrix for .github/scripts/require-wrangler-flag.sh (#340).
 *
 * The gate this replaces failed OPEN. It was:
 *
 *   grep -E '^\s*KEY\s*=' f | grep -Eq '["'\'']?(1|true)["'\'']?'
 *
 * The value match was unanchored with every quote optional, so it reduced to
 * "the substring 1 or true appears anywhere on the line". The repo's own
 * documented comment style in web/wrangler.toml.example therefore satisfied it:
 *
 *   HOSTED_MAINTENANCE = "0"   # "1" or "true"
 *
 * and the key match was scope blind, so a flag set only under
 * [env.staging.vars] or only under top level [vars] passed a gate whose error
 * message names [env.production.vars].
 *
 * Measured with wrangler 4.149.0 (deploy --env production --dry-run): top level
 * [vars] is NOT inherited into a named environment, and an [env.production.vars]
 * table that omits the key does NOT fall back per key. So "set somewhere else in
 * the file" means the production Worker runs with the flag UNSET, which is the
 * exact fail-open the gate exists to stop.
 *
 * Every case below is asserted in BOTH directions: the gate must go red on a
 * bad config and green on a good one. A gate that can only ever pass is
 * decoration, so the PASS rows are as load bearing as the FAIL rows.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const GATE = join(process.cwd(), '.github/scripts/require-wrangler-flag.sh');
const work = mkdtempSync(join(tmpdir(), 'ct-deploy-gate-'));

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

interface Scopes {
  /** Lines inside top level [vars]. */
  topLevel?: string;
  /** Lines inside [env.staging.vars]. */
  staging?: string;
  /** Lines inside [env.operator.vars]. */
  operator?: string;
  /** Lines inside [env.production.vars]. */
  production?: string;
  /** Omit the [env.production.vars] table entirely. */
  noProductionTable?: boolean;
}

function writeConfig(name: string, scopes: Scopes): string {
  const parts = [
    'name = "ct-web"',
    'main = "worker.js"',
    'compatibility_date = "2025-01-01"',
    '',
    '[vars]',
    'PUBLIC_URL = "https://example.org"',
    scopes.topLevel ?? '',
    '',
    '[env.staging.vars]',
    'PUBLIC_URL = "https://staging.example.org"',
    scopes.staging ?? '',
    '',
    '[env.operator.vars]',
    'PUBLIC_URL = "https://ops.example.org"',
    scopes.operator ?? '',
  ];
  if (!scopes.noProductionTable) {
    parts.push(
      '',
      '[env.production.vars]',
      'PUBLIC_URL = "https://common-thread.skyphusion.org"',
      scopes.production ?? ''
    );
  }
  parts.push('', '[[env.production.routes]]', 'pattern = "common-thread.skyphusion.org"', 'custom_domain = true');
  const path = join(work, `${name}.toml`);
  writeFileSync(path, `${parts.join('\n')}\n`);
  return path;
}

/** Runs the real gate script. Returns its exit status. */
function runGate(path: string, key = 'HOSTED_MAINTENANCE'): number {
  const r = spawnSync('bash', [GATE, path, 'production', key, 'TEST_SECRET'], {
    encoding: 'utf8',
  });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

const PASS = 0;

describe('require-wrangler-flag.sh accepts a correctly set flag', () => {
  it.each([
    ['a bare truthy string', 'HOSTED_MAINTENANCE = "1"'],
    ['the string true', 'HOSTED_MAINTENANCE = "true"'],
    ['an unquoted TOML boolean', 'HOSTED_MAINTENANCE = true'],
    // worker.js isTruthyFlag() lowercases before comparing, so the gate must too.
    ['an uppercase string', 'HOSTED_MAINTENANCE = "TRUE"'],
    [
      'the comment style wrangler.toml.example already uses',
      'HOSTED_MAINTENANCE = "1"   # "1" or "true"; same truthiness as backend (#201)',
    ],
  ])('passes with %s', (label, production) => {
    expect(runGate(writeConfig(`pass-${label.replace(/\W+/g, '-')}`, { production }))).toBe(PASS);
  });

  it('reads the production scope and ignores a falsy value in another env', () => {
    // Proves the scope fix is a real scope READ, not merely a stricter match:
    // the gate must not fail just because some other table says "0".
    const path = writeConfig('pass-staging-zero-prod-one', {
      staging: 'HOSTED_MAINTENANCE = "0"',
      production: 'HOSTED_MAINTENANCE = "1"',
    });
    expect(runGate(path)).toBe(PASS);
  });

  it('passes on the committed web/wrangler.toml.example', () => {
    expect(runGate(join(process.cwd(), 'web/wrangler.toml.example'))).toBe(PASS);
  });

  it('is reusable for the other escrow flag it now also gates', () => {
    const path = writeConfig('pass-byok', { production: 'PUBLIC_BYOK_ONLY = "1"' });
    expect(runGate(path, 'PUBLIC_BYOK_ONLY')).toBe(PASS);
  });
});

describe('require-wrangler-flag.sh fails closed on a bad config', () => {
  it.each([
    // THE DEFECT. The old pipeline passed this: it matched the "1" in the
    // trailing comment, not the value, and shipped the flag turned OFF.
    ['a falsy value whose comment mentions the truthy ones', 'HOSTED_MAINTENANCE = "0"   # "1" or "true"'],
    [
      'the exact example comment style with a falsy value',
      'HOSTED_MAINTENANCE = "0"   # "1" or "true"; same truthiness as backend (#201)',
    ],
    ['a bare falsy value', 'HOSTED_MAINTENANCE = "0"'],
    ['a word that merely contains a truthy substring', 'HOSTED_MAINTENANCE = "disabled1"'],
    ['a value of off', 'HOSTED_MAINTENANCE = "off"'],
    ['a commented out assignment', '# HOSTED_MAINTENANCE = "1"'],
    // Comment stripping must not break on a "#" inside the quoted value.
    ['a hash inside the value', 'HOSTED_MAINTENANCE = "#1"'],
    // TOML forbids a duplicate key; the gate must not guess which line wins.
    ['the key set twice', 'HOSTED_MAINTENANCE = "0"\nHOSTED_MAINTENANCE = "1"'],
  ])('fails with %s', (label, production) => {
    expect(runGate(writeConfig(`fail-${label.replace(/\W+/g, '-')}`, { production }))).not.toBe(PASS);
  });

  it('fails when the flag is not set anywhere', () => {
    expect(runGate(writeConfig('fail-unset', {}))).not.toBe(PASS);
  });

  it('fails when the flag is set only under [env.staging.vars]', () => {
    const path = writeConfig('fail-staging-only', { staging: 'HOSTED_MAINTENANCE = "1"' });
    expect(runGate(path)).not.toBe(PASS);
  });

  it('fails when the flag is set only under [env.operator.vars]', () => {
    const path = writeConfig('fail-operator-only', { operator: 'HOSTED_MAINTENANCE = "1"' });
    expect(runGate(path)).not.toBe(PASS);
  });

  it('fails when the flag is set only under top level [vars]', () => {
    // wrangler warns that [vars] is not inherited by a named environment, so
    // this config deploys production with the flag unset.
    const path = writeConfig('fail-toplevel-only', {
      topLevel: 'HOSTED_MAINTENANCE = "1"',
      noProductionTable: true,
    });
    expect(runGate(path)).not.toBe(PASS);
  });

  it('fails when the config file is absent', () => {
    expect(runGate(join(work, 'does-not-exist.toml'))).not.toBe(PASS);
  });
});

describe('CRLF line endings, which a secret pasted through a browser can carry', () => {
  function writeCrlf(name: string, flagLine: string): string {
    const body = ['name = "ct-web"', '', '[env.production.vars]', 'PUBLIC_URL = "https://x.test"', flagLine].join('\r\n');
    const path = join(work, `${name}.toml`);
    writeFileSync(path, `${body}\r\n`);
    return path;
  }

  it('still passes a truthy value', () => {
    expect(runGate(writeCrlf('crlf-truthy', 'HOSTED_MAINTENANCE = "1"'))).toBe(PASS);
  });

  it('still fails a falsy value with a truthy-looking comment', () => {
    expect(runGate(writeCrlf('crlf-falsy', 'HOSTED_MAINTENANCE = "0"   # "1" or "true"'))).not.toBe(PASS);
  });
});

describe('the gate reports the scope its error message names', () => {
  it('names [env.production.vars] and says why another scope does not count', () => {
    const path = writeConfig('msg-staging-only', { staging: 'HOSTED_MAINTENANCE = "1"' });
    const r = spawnSync('bash', [GATE, path, 'production', 'HOSTED_MAINTENANCE', 'COMMON_THREAD_WEB_WRANGLER'], {
      encoding: 'utf8',
    });
    expect(r.status).not.toBe(PASS);
    expect(r.stdout).toContain('[env.production.vars]');
    expect(r.stdout).toContain('COMMON_THREAD_WEB_WRANGLER');
    expect(r.stdout).toContain('does not inherit top-level [vars]');
  });

  it('never prints the resolved value, which comes from an Actions secret', () => {
    const path = writeConfig('msg-no-value-leak', { production: 'HOSTED_MAINTENANCE = "sentinel-value-0"' });
    const r = spawnSync('bash', [GATE, path, 'production', 'HOSTED_MAINTENANCE', 'TEST_SECRET'], {
      encoding: 'utf8',
    });
    expect(r.status).not.toBe(PASS);
    expect(`${r.stdout}${r.stderr}`).not.toContain('sentinel-value-0');
  });
});

/** Exact-value mode (#475): the fifth argument. Returns the full result. */
function runExact(path: string, expected = 'production', key = 'ENVIRONMENT') {
  const r = spawnSync('bash', [GATE, path, 'production', key, 'TEST_SECRET', expected], {
    encoding: 'utf8',
  });
  if (r.error) throw r.error;
  return r;
}

describe('require-wrangler-flag.sh exact mode (ENVIRONMENT guard, #475)', () => {
  it.each([
    ['a plain quoted value', 'ENVIRONMENT = "production"'],
    ['a single-quoted literal', "ENVIRONMENT = 'production'"],
    ['a trailing comment', 'ENVIRONMENT = "production"   # must be exactly this'],
  ])('passes with %s', (label, production) => {
    const r = runExact(writeConfig(`exact-pass-${label.replace(/\W+/g, '-')}`, { production }));
    expect(r.status).toBe(PASS);
  });

  it('ignores a different value in another env', () => {
    const path = writeConfig('exact-pass-other-env', {
      staging: 'ENVIRONMENT = "development"',
      production: 'ENVIRONMENT = "production"',
    });
    expect(runExact(path).status).toBe(PASS);
  });

  it.each([
    ['development', 'ENVIRONMENT = "development"'],
    ['different case', 'ENVIRONMENT = "Production"'],
    ['trailing space inside the value', 'ENVIRONMENT = "production "'],
    ['leading space inside the value', 'ENVIRONMENT = " production"'],
    ['an empty value', 'ENVIRONMENT = ""'],
    ['an unquoted bare word', 'ENVIRONMENT = production'],
    ['a longer value with the word inside', 'ENVIRONMENT = "production-eu"'],
    ['a value only in a trailing comment', 'ENVIRONMENT = "development"   # "production"'],
    ['a commented out assignment', '# ENVIRONMENT = "production"'],
    ['the key set twice', 'ENVIRONMENT = "development"\nENVIRONMENT = "production"'],
    ['a different key only', 'ENVIRONMENT_NAME = "production"'],
  ])('fails with %s', (label, production) => {
    const r = runExact(writeConfig(`exact-fail-${label.replace(/\W+/g, '-')}`, { production }));
    expect(r.status).not.toBe(PASS);
  });

  it('fails when the key is missing from the production table', () => {
    expect(runExact(writeConfig('exact-fail-missing', {})).status).not.toBe(PASS);
  });

  it('fails when the value is only under top level [vars]', () => {
    const path = writeConfig('exact-fail-toplevel', { topLevel: 'ENVIRONMENT = "production"' });
    expect(runExact(path).status).not.toBe(PASS);
  });

  it('fails when the value is only under [env.staging.vars] or [env.operator.vars]', () => {
    expect(runExact(writeConfig('exact-fail-staging', { staging: 'ENVIRONMENT = "production"' })).status).not.toBe(PASS);
    expect(runExact(writeConfig('exact-fail-operator', { operator: 'ENVIRONMENT = "production"' })).status).not.toBe(PASS);
  });

  it('fails when the env table is missing entirely', () => {
    const path = writeConfig('exact-fail-no-table', { topLevel: 'ENVIRONMENT = "production"', noProductionTable: true });
    expect(runExact(path).status).not.toBe(PASS);
  });

  it('fails when the config file is absent', () => {
    expect(runExact(join(work, 'does-not-exist-exact.toml')).status).not.toBe(PASS);
  });

  it('fails an empty expected value against any quoted value (fails closed)', () => {
    const path = writeConfig('exact-empty-expect', { production: 'ENVIRONMENT = "production"' });
    expect(runExact(path, '').status).not.toBe(PASS);
  });

  it('names the secret and the required value, and never prints the resolved value', () => {
    const path = writeConfig('exact-msg', { production: 'ENVIRONMENT = "sentinel-env-value"' });
    const r = runExact(path);
    expect(r.status).not.toBe(PASS);
    expect(r.stdout).toContain('TEST_SECRET');
    expect(r.stdout).toContain('[env.production.vars]');
    expect(`${r.stdout}${r.stderr}`).not.toContain('sentinel-env-value');
  });

  it('keeps the four-argument truthy mode untouched by a stray ENVIRONMENT var', () => {
    const path = writeConfig('exact-no-bleed', { production: 'HOSTED_MAINTENANCE = "1"\nENVIRONMENT = "production"' });
    expect(runGate(path)).toBe(PASS);
  });
});

/** Raw-file runner for shapes the scope builder cannot express (#475 review). */
function writeRaw(name: string, body: string): string {
  const path = join(work, `${name}.toml`);
  writeFileSync(path, body);
  return path;
}

const ML_SHAPES: Array<[string, string]> = [
  [
    'a double-quoted multi-line string carrying a fake key line',
    '[env.production.vars]\nNOTE = """\nKEY = "VAL"\n"""\n',
  ],
  [
    'a single-quoted multi-line string carrying a fake key line',
    "[env.production.vars]\nNOTE = '''\nKEY = \"VAL\"\n'''\n",
  ],
  [
    'a multi-line string under top-level vars carrying a fake header',
    '[vars]\nNOTE = """\n[env.production.vars]\nKEY = "VAL"\n"""\n',
  ],
];

describe('multi-line strings and array-of-tables fail closed in BOTH modes (#475 review)', () => {
  it.each(ML_SHAPES)('exact mode fails with %s', (_l, tmpl) => {
    const body = tmpl.replace(/KEY/g, 'ENVIRONMENT').replace(/VAL/g, 'production');
    expect(runExact(writeRaw(`ml-exact-${_l.replace(/\W+/g, '-')}`, body)).status).not.toBe(PASS);
  });

  it.each(ML_SHAPES)('truthy mode fails with %s', (_l, tmpl) => {
    const body = tmpl.replace(/KEY/g, 'HOSTED_MAINTENANCE').replace(/VAL/g, '1');
    expect(runGate(writeRaw(`ml-truthy-${_l.replace(/\W+/g, '-')}`, body))).not.toBe(PASS);
  });

  it('refuses a file with a triple quote even when the real key is also set correctly', () => {
    const body = '[env.production.vars]\nENVIRONMENT = "production"\nNOTE = """\nx\n"""\n';
    expect(runExact(writeRaw('ml-with-good-key', body)).status).not.toBe(PASS);
  });

  it('exact mode fails on an array-of-tables header', () => {
    const body = '[[env.production.vars]]\nENVIRONMENT = "production"\n';
    expect(runExact(writeRaw('aot-exact', body)).status).not.toBe(PASS);
  });

  it('truthy mode fails on an array-of-tables header', () => {
    const body = '[[env.production.vars]]\nHOSTED_MAINTENANCE = "1"\n';
    expect(runGate(writeRaw('aot-truthy', body))).not.toBe(PASS);
  });

  it('a [[env.production.routes]] array header elsewhere still passes', () => {
    // writeConfig already appends one; the good config must stay green.
    expect(runExact(writeConfig('aot-routes-ok', { production: 'ENVIRONMENT = "production"' })).status).toBe(PASS);
  });
});

describe('hidden triple quotes and multi-line inline tables fail closed in BOTH modes (#475 review B)', () => {
  const HIDDEN: Array<[string, string]> = [
    [
      'an escaped quote hiding the opener from comment stripping',
      '[env.production.vars]\n"a\\" # b" = """\nKEY = "VAL"\n# """\n',
    ],
    [
      'an escaped quote hiding an array opener',
      '[env.production.vars]\nA = ["x\\" # y", """\nKEY = "VAL"\n# """\n]\n',
    ],
    [
      'an escaped-quote opener under top-level vars with a fake header',
      '[vars]\n"a\\" # b" = """\n[env.production.vars]\nKEY = "VAL"\n# """\n',
    ],
  ];
  const INLINE: Array<[string, string]> = [
    ['a multi-line inline table', '[env.production.vars]\nA = {\nKEY = "VAL"\n}\n'],
    ['a multi-line inline table with the key not first', '[env.production.vars]\nA = {\nB = "x",\nKEY = "VAL"\n}\n'],
    ['a balanced-looking brace hidden in a comment', '[env.production.vars]\nA = { # }\nKEY = "VAL"\n'],
  ];
  const forms: Array<[string, (b: string) => number]> = [
    ['exact', (b) => runExact(writeRaw(`hb-e-${Math.random()}`, b.replace(/KEY/g, 'ENVIRONMENT').replace(/VAL/g, 'production'))).status ?? 1],
    ['truthy', (b) => runGate(writeRaw(`hb-t-${Math.random()}`, b.replace(/KEY/g, 'HOSTED_MAINTENANCE').replace(/VAL/g, '1')))],
  ];
  for (const [mode, run] of forms) {
    it.each([...HIDDEN, ...INLINE])(`${mode} mode fails with %s`, (_l, body) => {
      expect(run(body)).not.toBe(PASS);
    });
  }

  it('a brace in another table does not refuse a good config', () => {
    const path = writeConfig('brace-elsewhere', {
      staging: 'X = { a = 1 }',
      production: 'ENVIRONMENT = "production"',
    });
    expect(runExact(path).status).toBe(PASS);
  });
});

describe('cut-short headers and parent array-of-tables fail closed in BOTH modes (#475 review C)', () => {
  const SHAPES: Array<[string, string]> = [
    [
      'an escaped-quote hash header after the target table (MUST 5)',
      '[env.production.vars]\nHOSTED_MAINTENANCE = "1"\n[env.staging."a\\"#b"]\nKEY = "VAL"\n',
    ],
    ['an escaped-quote hash plain header [x."\\"#"]', '[env.production.vars]\nOTHER = "1"\n[x."\\"#"]\nKEY = "VAL"\n'],
    ['an escaped-quote hash array header [[x."\\"#"]]', '[env.production.vars]\nOTHER = "1"\n[[x."\\"#"]]\nKEY = "VAL"\n'],
    ['a header with trailing junk and no closing bracket', '[env.production.vars]\nOTHER = "1"\n[x] junk\nKEY = "VAL"\n'],
    ['a header whose bracket is eaten by a comment, no backslash', '[env.production.vars]\nOTHER = "1"\n[x # y]\nKEY = "VAL"\n'],
    ['a valid flag followed by a cut-short header', '[env.production.vars]\nKEY = "VAL"\n[x # y]\n'],
    ['a backslash in a closed header', '[env.production.vars]\nKEY = "VAL"\n[x."a\\u0041"]\nB = "1"\n'],
    ['a parent array-of-tables (MUST 6)', '[[env.production]]\n[env.production.vars]\nKEY = "VAL"\n'],
    ['a spaced parent array-of-tables', '[[ env . production ]]\n[env.production.vars]\nKEY = "VAL"\n'],
    ['a quoted parent array-of-tables', '[["env"."production"]]\n[env.production.vars]\nKEY = "VAL"\n'],
    ['a single-quoted parent array-of-tables', "[['env'.'production']]\n[env.production.vars]\nKEY = \"VAL\"\n"],
    ['the grandparent array-of-tables [[env]]', '[[env]]\n[env.production.vars]\nKEY = "VAL"\n'],
  ];
  const runs: Array<[string, (b: string) => number]> = [
    ['exact', (b) => runExact(writeRaw(`cc-e-${Math.random()}`, b.replace(/KEY/g, 'ENVIRONMENT').replace(/VAL/g, 'production'))).status ?? 1],
    ['truthy', (b) => runGate(writeRaw(`cc-t-${Math.random()}`, b.replace(/KEY/g, 'HOSTED_MAINTENANCE').replace(/VAL/g, '1')))],
  ];
  for (const [mode, run] of runs) {
    it.each(SHAPES)(`${mode} mode fails with %s`, (_l, body) => {
      expect(run(body)).not.toBe(PASS);
    });
  }

  it('names every unsupported rule in the error', () => {
    const r = runExact(writeRaw('cc-msg', '[[env]]\n[env.production.vars]\nENVIRONMENT = "production"\n'));
    const out = `${r.stdout}${r.stderr}`;
    for (const word of ['triple-quoted', 'brace', 'header', 'array-of-tables']) expect(out).toContain(word);
  });

  it('child array-of-tables and a header with a trailing comment still pass', () => {
    const body =
      '[env.production.vars] # the vars\nENVIRONMENT = "production"\n[[env.production.routes]]\npattern = "x"\n[[env.production.hyperdrive]]\nbinding = "H"\n[[ env.staging.routes ]]\npattern = "y"\n';
    expect(runExact(writeRaw('cc-ok', body)).status).toBe(PASS);
    expect(runGate(writeRaw('cc-ok-t', body.replace('ENVIRONMENT = "production"', 'HOSTED_MAINTENANCE = "1"')))).toBe(PASS);
  });
});
