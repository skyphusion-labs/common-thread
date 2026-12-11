/**
 * wrangler.toml.example keeps the recovery cron wherever a Workflow is bound
 * (#379, ernst BACKLOG-CT1211F-478 item 1), and binds the ingest Workflow next
 * to the manifest coordinator.
 *
 * A terminated or lost Workflow instance runs no hook. Only the Cron Trigger
 * (recoverStalledJobs) fails its job and deletes the key salt. So a config
 * that binds ATTRIBUTION_WORKFLOW or INGEST_WORKFLOW without an active cron is
 * a defect.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Table { header: string; lines: string[] }

/** Split the file into tables by header, ignoring comment lines. */
function tables(text: string): Table[] {
  const out: Table[] = [{ header: '', lines: [] }];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = /^\[{1,2}([^\]]+)\]{1,2}$/.exec(line);
    if (m) out.push({ header: m[1], lines: [] });
    else out[out.length - 1].lines.push(line);
  }
  return out;
}

export function checkWorkflowCrons(text: string, binding = 'ATTRIBUTION_WORKFLOW'): string[] {
  const all = tables(text);
  const problems: string[] = [];
  const scopes = new Set<string>();
  for (const t of all) {
    const m = /^(env\.[^.]+\.)?workflows$/.exec(t.header);
    if (m && t.lines.some((l) => l.replace(/\s+/g, '') === `binding="${binding}"`)) scopes.add(m[1] ?? '');
  }
  for (const scope of scopes) {
    const triggers = all.filter((t) => t.header === `${scope}triggers`);
    const hasCron = triggers.some((t) => t.lines.some((l) => /^crons\s*=\s*\[\s*"[^"]+"/.test(l)));
    if (!hasCron) problems.push(`${scope || 'top level'}: ${binding} bound with no active crons`);
  }
  return problems.concat(scopes.size === 0 ? [`no scope binds ${binding}`] : []);
}

const example = readFileSync('wrangler.toml.example', 'utf8');

describe('wrangler.toml.example', () => {
  it.each(['ATTRIBUTION_WORKFLOW', 'INGEST_WORKFLOW'])('requires the recovery cron wherever %s is bound', (binding) => {
    expect(checkWorkflowCrons(example, binding)).toEqual([]);
  });

  it.each([
    ['ATTRIBUTION_WORKFLOW', 'AttributionWorkflow'],
    ['INGEST_WORKFLOW', 'IngestWorkflow'],
  ])('binds %s at the top level and in dev, production and operator, with its own name', (binding, cls) => {
    const names = new Set<string>();
    for (const scope of ['', 'env.dev.', 'env.production.', 'env.operator.']) {
      const table = tables(example).find((t) => t.header === `${scope}workflows` && t.lines.includes(`binding = "${binding}"`));
      expect(table, `${scope}${binding}`).toBeDefined();
      expect(table!.lines).toContain(`class_name = "${cls}"`);
      names.add(table!.lines.find((l) => l.startsWith('name'))!);
    }
    expect(names.size).toBe(4); // a Workflow name belongs to one Worker script
  });

  it('binds the manifest coordinator in every scope that binds the ingest Workflow', () => {
    for (const scope of ['', 'env.dev.', 'env.production.', 'env.operator.']) {
      const doTable = tables(example).find(
        (t) => t.header === `${scope}durable_objects.bindings` && t.lines.includes('name = "MANIFEST_COORDINATOR"')
      );
      expect(doTable, `${scope}MANIFEST_COORDINATOR`).toBeDefined();
    }
  });

  it('the checker can fail: a binding without a cron, and a commented-out cron, are both caught', () => {
    const bound = '[[workflows]]\nbinding = "ATTRIBUTION_WORKFLOW"\nname = "x"\nclass_name = "AttributionWorkflow"\n';
    expect(checkWorkflowCrons(bound)).toHaveLength(1);
    expect(checkWorkflowCrons(bound + '[triggers]\n# crons = ["*/5 * * * *"]\n')).toHaveLength(1);
    expect(checkWorkflowCrons(bound + '[triggers]\ncrons = ["*/5 * * * *"]\n')).toEqual([]);
    expect(checkWorkflowCrons('[vars]\nA = "1"\n')).toHaveLength(1);
  });

  it('no longer names the removed container surfaces', () => {
    const live = example.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
    expect(live).not.toMatch(/VPC_ATTRIBUTION|ATTRIBUTION_WORKER_URL|ATTRIBUTION_SECRET/);
    expect(live).not.toMatch(/VPC_INGEST|INGEST_WORKER_URL|INGEST_SECRET|PUBLIC_API_BASE_URL/);
  });
});
