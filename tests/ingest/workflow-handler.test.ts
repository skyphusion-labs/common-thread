/**
 * POST /ingest/apify with the ingest Workflow binding (#379, PR B2).
 *
 * Node project, real MySQL, a fake Workflow binding that records `create`.
 * Covers TM-CT1211-ERNST MUST 9 (the instance is created only after auth, the
 * seal check and the job and key rows exist), MUST 10 (no usable blob refuses)
 * and the 202 shape.
 */

import { describe, expect, it } from 'vitest';
import worker, { type Env } from '../../implementation/workers/index';
import { env, testDb } from '../helpers/test-env';
import { createInvestigation } from '../helpers/db';
import { hashAccessToken } from '../../implementation/investigations/access';
import { sealInvestigation } from '../../implementation/investigations/seal';
import { WORKFLOW_HANDOFF_PREFIX } from '../../implementation/crypto/workflow-handoff';

const SECRET = 'workflow-handoff-secret-for-tests-0001';
const PAYLOAD = [{
  type: 'tweet', id: '1', url: 'https://x.com/alpha_synth/status/1', text: 'Synthetic', createdAt: '2026-01-01T00:00:00.000Z',
  author: { userName: 'alpha_synth' },
}];

interface Created { id?: string; params?: Record<string, unknown>; saltRowsAtCreate: number; jobRowsAtCreate: number; jobStatusAtCreate: string | null }

function fakeWorkflow(opts: { fail?: boolean } = {}) {
  const created: Created[] = [];
  const binding = {
    async create(o: { id?: string; params?: Record<string, unknown> }) {
      const salt = await testDb().prepare('SELECT COUNT(*) AS c FROM workflow_key_handoffs WHERE job_id = ?').bind(o.id).first<{ c: number }>();
      const job = await testDb().prepare('SELECT status FROM ingest_jobs WHERE job_id = ?').bind(o.id).first<{ status: string }>();
      created.push({ ...o, saltRowsAtCreate: Number(salt?.c), jobRowsAtCreate: job ? 1 : 0, jobStatusAtCreate: job?.status ?? null });
      if (opts.fail) throw new Error('platform refused: internal detail');
      return { id: o.id };
    },
  } as unknown as Workflow;
  return { binding, created };
}

function workflowEnv(binding: Workflow | undefined, overrides: Partial<Env> = {}): Env {
  return { ...env, INGEST_WORKFLOW: binding as never, WORKFLOW_HANDOFF_SECRET: SECRET, ...overrides } as Env;
}

function ingest(id: string, token: string | null, e: Env) {
  return worker.fetch(
    new Request(`http://localhost/investigations/${id}/ingest/apify`, {
      method: 'POST',
      headers: { ...(token ? { 'X-Investigation-Token': token } : {}), 'Content-Type': 'application/json' },
      body: JSON.stringify(PAYLOAD),
    }),
    e
  );
}

async function jobCount(id: string): Promise<number> {
  const r = await testDb().prepare('SELECT COUNT(*) AS n FROM ingest_jobs WHERE investigation_id = ?').bind(id).first<{ n: number }>();
  return Number(r?.n);
}

describe('POST /ingest/apify with the Workflow binding', () => {
  it('202, a queued job, one instance with id = jobId and ids-only params; the key blob is absent for plaintext', async () => {
    const id = `ing-h-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id });
    const wf = fakeWorkflow();
    const res = await ingest(id, accessToken, workflowEnv(wf.binding));
    expect(res.status).toBe(202);
    const body = (await res.json()) as { jobId: string };
    expect(wf.created).toHaveLength(1);
    expect(wf.created[0].id).toBe(body.jobId);
    expect(wf.created[0].params).toEqual({ jobId: body.jobId, investigationId: id });
    expect(wf.created[0]).toMatchObject({ jobRowsAtCreate: 1, jobStatusAtCreate: 'queued', saltRowsAtCreate: 0 });
  });

  it('encrypted: the params hold the sealed blob only, the salt row exists before create, no token in params', async () => {
    const id = `ing-enc-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id, encrypted: true });
    const wf = fakeWorkflow();
    const res = await ingest(id, accessToken, workflowEnv(wf.binding));
    expect(res.status).toBe(202);
    const [c] = wf.created;
    expect(Object.keys(c.params!).sort()).toEqual(['investigationId', 'jobId', 'sealedKey']);
    expect(String(c.params!.sealedKey).startsWith(WORKFLOW_HANDOFF_PREFIX)).toBe(true);
    expect(c.saltRowsAtCreate).toBe(1);
    expect(JSON.stringify(c.params)).not.toContain(accessToken);
  });

  it('MUST 9: a wrong or missing token creates nothing', async () => {
    const id = `ing-auth-${crypto.randomUUID()}`;
    await createInvestigation(testDb(), { id });
    const wf = fakeWorkflow();
    for (const token of ['not-the-token', null]) {
      expect([401, 403, 404]).toContain((await ingest(id, token, workflowEnv(wf.binding))).status);
    }
    expect(wf.created).toHaveLength(0);
    expect(await jobCount(id)).toBe(0);
  });

  it('MUST 9: a sealed investigation creates nothing', async () => {
    const id = `ing-sealed-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id });
    await sealInvestigation(testDb(), id, await hashAccessToken(accessToken), new Date().toISOString());
    const wf = fakeWorkflow();
    const res = await ingest(id, accessToken, workflowEnv(wf.binding));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(wf.created).toHaveLength(0);
    expect(await jobCount(id)).toBe(0);
  });

  it('MUST 9: every request gets its own server-random job id', async () => {
    const id = `ing-ids-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id });
    const wf = fakeWorkflow();
    await ingest(id, accessToken, workflowEnv(wf.binding));
    await ingest(id, accessToken, workflowEnv(wf.binding));
    expect(new Set(wf.created.map((c) => c.id)).size).toBe(wf.created.length);
    expect(wf.created.every((c) => /^job_/.test(String(c.id)))).toBe(true);
  });

  it('MUST 10: encrypted with no wrapping secret refuses before the export is stored; no job, no instance', async () => {
    const id = `ing-nosecret-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id, encrypted: true });
    const wf = fakeWorkflow();
    const res = await ingest(id, accessToken, workflowEnv(wf.binding, { WORKFLOW_HANDOFF_SECRET: undefined }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(wf.created).toHaveLength(0);
    expect(await jobCount(id)).toBe(0);
    expect((await env.ARCHIVE.list({ prefix: `investigations/${id}/` })).objects).toHaveLength(0);
  });

  it('a failed create fails the job and kills the salt, and the error is generic', async () => {
    const id = `ing-fail-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id, encrypted: true });
    const wf = fakeWorkflow({ fail: true });
    const res = await ingest(id, accessToken, workflowEnv(wf.binding));
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await res.text()).not.toContain('internal detail');
    const job = await testDb().prepare('SELECT status FROM ingest_jobs WHERE investigation_id = ?').bind(id).first<{ status: string }>();
    expect(job?.status).toBe('failed');
    const salt = await testDb().prepare('SELECT COUNT(*) AS c FROM workflow_key_handoffs WHERE investigation_id = ?').bind(id).first<{ c: number }>();
    expect(Number(salt?.c)).toBe(0);
  });
});
