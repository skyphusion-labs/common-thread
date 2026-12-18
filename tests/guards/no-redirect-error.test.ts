/**
 * #499 guard. workerd throws on `redirect: 'error'` unless the
 * fetch_redirect_error compatibility flag is set, and neither wrangler example
 * sets it. Node accepts it, so a Node-pool test cannot see the defect. This
 * guard fails on any server-side Worker source under implementation/ and web/
 * that sets the redirect mode to 'error', in any quoting or spacing. Use
 * `redirect: 'manual'` and reject a 3xx, opaqueredirect or status 0 explicitly.
 *
 * Why a guard and not the compat flag: the flag would change fetch semantics for
 * the whole Worker and has to be kept in step in two wrangler examples plus every
 * operator's own config; a source guard keeps the deployed config unchanged and
 * fails at the line that is wrong. The behavioural proof runs in the Workers
 * pool (tests/fetch/redirect-workers.test.ts, tests/ingest/apify-redirect-workers.test.ts).
 *
 * Exemption: web/worker.js embeds the browser app as the APP_JS template literal.
 * That code runs in the user's browser, where 'error' is valid. Only the text from
 * the APP_JS opener to the HTML opener is exempt, not the file.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..', '..');
const SOURCE = /\.(?:[cm]?[jt]s|tsx?)$/;
const REDIRECT_ERROR = /redirect['"`\]]?\s*[:=]\s*(['"`])error\1/g;

const CLIENT_START = 'const APP_JS = `';
const CLIENT_END = '\nconst HTML = `';

/** Blank out the browser-side template so its line numbers stay stable. */
export function withoutClientTemplate(file: string, text: string): string {
  if (file !== 'web/worker.js') return text;
  const start = text.indexOf(CLIENT_START);
  const end = text.indexOf(CLIENT_END, start);
  if (start < 0 || end < 0) {
    throw new Error('web/worker.js no longer has the APP_JS template boundary; update this guard');
  }
  const blanked = text.slice(start, end).replace(/[^\n]/g, ' ');
  return text.slice(0, start) + blanked + text.slice(end);
}

export function findRedirectError(file: string, text: string): string[] {
  const hits: string[] = [];
  const lines = withoutClientTemplate(file, text).split('\n');
  lines.forEach((line, index) => {
    REDIRECT_ERROR.lastIndex = 0;
    if (REDIRECT_ERROR.test(line)) hits.push(`${file}:${index + 1}`);
  });
  return hits;
}

function sources(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'target' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...sources(path));
    else if (SOURCE.test(name)) found.push(path);
  }
  return found;
}

describe("server-side Worker code never sets redirect: 'error' (#499)", () => {
  it('finds no redirect error under implementation/ or web/', () => {
    const files = [...sources(join(root, 'implementation')), ...sources(join(root, 'web'))];
    expect(files.length).toBeGreaterThan(20);
    const hits = files.flatMap((path) => {
      const file = relative(root, path).split('\\').join('/');
      return findRedirectError(file, readFileSync(path, 'utf8'));
    });
    expect(hits).toEqual([]);
  });

  it.each([
    "redirect: 'error'",
    'redirect:"error"',
    'redirect : `error`',
    "redirect='error'",
    "{ 'redirect': 'error' }",
    '{ "redirect":"error" }',
  ])('detects %s (instrument can fire)', (snippet) => {
    expect(findRedirectError('implementation/x.ts', `fetch(u, { ${snippet} })`)).toEqual(['implementation/x.ts:1']);
  });

  it("does not flag 'manual' or an unrelated string", () => {
    expect(findRedirectError('implementation/x.ts', "fetch(u, { redirect: 'manual' }); const m = 'error';")).toEqual([]);
  });

  it('exempts only the APP_JS template in web/worker.js', () => {
    const text = `const A = 1;\n${CLIENT_START}x({ redirect: 'error' });\nwindow.onload = init;\`;\nconst HTML = \`<p></p>\`;\nfetch(u, { redirect: 'error' });\n`;
    expect(findRedirectError('web/worker.js', text)).toEqual(['web/worker.js:5']);
    expect(findRedirectError('web/other.js', text)).toEqual(['web/other.js:2', 'web/other.js:5']);
  });

  it('keeps the client exemption real: web/worker.js still has client redirect error to exempt', () => {
    const text = readFileSync(join(root, 'web/worker.js'), 'utf8');
    const raw = text.split('\n').filter((line) => /redirect:\s*'error'/.test(line)).length;
    expect(raw).toBeGreaterThan(0);
    expect(findRedirectError('web/worker.js', text)).toEqual([]);
  });
});
