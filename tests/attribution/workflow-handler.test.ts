/**
 * POST /attribute with the attribution Workflow binding (#379, PR B1).
 *
 * Node project, real MySQL, a fake Workflow binding that records `create`.
 * Covers TM-CT1211-ERNST MUST 8 (BYOK never creates an instance), MUST 9
 * (the instance is created only after auth, the seal check and the job and key
 * rows exist), MUST 10 (no usable blob refuses) and the job status route.
 */

import { describe, expect, it } from 'vitest';
import worker, { type Env } from '../../implementation/workers/index';
import { env, testDb } from '../helpers/test-env';
import { createInvestigation } from '../helpers/db';
import { hashAccessToken } from '../../implementation/investigations/access';
import { sealInvestigation } from '../../implementation/investigations/seal';
import { WORKFLOW_HANDOFF_PREFIX } from '../../implementation/crypto/workflow-handoff';
import {
  attributionWorkflowEnabled,
  shouldRunAttributionAsync,
} from '../../implementation/attribution/dispatch';

const SECRET = 'workflow-handoff-secret-for-tests-0001';

interface Created { id?: string; params?: Record<string, unknown>; saltRowsAtCreate: number; jobRowsAtCreate: number }

/** A fake Workflow binding. It reads the database at create time, to prove the order. */
function fakeWorkflow(opts: { fail?: boolean } = {}) {
  const created: Created[] = [];
  const binding = {
    async create(o: { id?: string; params?: Record<string, unknown> }) {
      const salt = await testDb().prepare('SELECT COUNT(*) AS c FROM workflow_key_handoffs WHERE job_id = ?').bind(o.id).first<{ c: number }>();
      const jobs = await testDb().prepare('SELECT COUNT(*) AS c FROM attribution_jobs WHERE job_id = ?').bind(o.id).first<{ c: number }>();
      created.push({ ...o, saltRowsAtCreate: Number(salt?.c), jobRowsAtCreate: Number(jobs?.c) });
      if (opts.fail) throw new Error('platform refused: internal detail');
      return { id: o.id };
    },
  } as unknown as Workflow;
  return { binding, created };
}

function workflowEnv(binding: Workflow | undefined, overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    AI_GATEWAY_ALLOWED_HOSTS: 'gateway.test',
    ATTRIBUTION_WORKFLOW: binding as never,
    WORKFLOW_HANDOFF_SECRET: SECRET,
    ...overrides,
  } as Env;
}

function attribute(id: string, token: string | null, e: Env, extraHeaders: Record<string, string> = {}) {
  return worker.fetch(
    new Request(`http://localhost/investigations/${id}/attribute`, {
      method: 'POST',
      headers: {
        ...(token ? { 'X-Investigation-Token': token } : {}),
        'Content-Type': 'application/json',
        ...extraHeaders,
      },
      body: JSON.stringify({ skipTriage: true }),
    }),
    e
  );
}

async function jobCount(id: string): Promise<number> {
  const r = await testDb().prepare('SELECT COUNT(*) AS n FROM attribution_jobs WHERE investigation_id = ?').bind(id).first<{ n: number }>();
  return Number(r?.n);
}

describe('shouldRunAttributionAsync', () => {
  it('is true only for server creds with the binding present', () => {
    const bound = { ATTRIBUTION_WORKFLOW: {} as Workflow };
    expect(shouldRunAttributionAsync(bound as never, 'environment')).toBe(true);
    expect(shouldRunAttributionAsync(bound as never, 'request')).toBe(false);
    expect(shouldRunAttributionAsync({}, 'environment')).toBe(false);
    expect(attributionWorkflowEnabled({})).toBe(false);
  });
});

describe('POST /attribute with the Workflow binding', () => {
  it('server creds: 202, a queued job, one instance with id = jobId and ids-only params', async () => {
    const id = `wf-h-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id });
    const wf = fakeWorkflow();
    const res = await attribute(id, accessToken, workflowEnv(wf.binding));
    expect(res.status).toBe(202);
    const body = (await res.json()) as { jobId: string; status: string; mode: string };
    expect(body).toMatchObject({ status: 'queued', mode: 'async' });
    expect(body.jobId).toMatch(/^attrjob_/);
    expect(wf.created).toHaveLength(1);
    expect(wf.created[0].id).toBe(body.jobId);
    expect(wf.created[0].params).toEqual({ jobId: body.jobId, investigationId: id });
    expect(wf.created[0].jobRowsAtCreate).toBe(1);
    const row = await testDb().prepare('SELECT * FROM attribution_jobs WHERE job_id = ?').bind(body.jobId).first<Record<string, unknown>>();
    expect(row?.status).toBe('queued');
    const dump = JSON.stringify(row).toLowerCase();
    for (const bad of ['sk-test-key', 'api_key', 'anthropic', accessToken.toLowerCase()]) expect(dump).not.toContain(bad);
  });

  it('MUST 8: BYOK runs inline, creates no instance and no job', async () => {
    const id = `wf-byok-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id });
    const wf = fakeWorkflow();
    const res = await attribute(id, accessToken, workflowEnv(wf.binding), {
      'X-AI-Gateway-Url': 'https://gateway.test/anthropic',
      'X-Anthropic-Api-Key': 'sk-byok-should-never-persist',
    });
    expect(res.status).not.toBe(202);
    expect(wf.created).toHaveLength(0);
    expect(await jobCount(id)).toBe(0);
  });

  it('without the binding attribution stays inline: no job, no instance', async () => {
    const id = `wf-nobind-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id });
    const res = await attribute(id, accessToken, workflowEnv(undefined));
    expect(res.status).not.toBe(202);
    expect(await jobCount(id)).toBe(0);
  });

  it('MUST 9: a wrong token creates nothing', async () => {
    const id = `wf-auth-${crypto.randomUUID()}`;
    await createInvestigation(testDb(), { id });
    const wf = fakeWorkflow();
    for (const token of ['not-the-token', null]) {
      const res = await attribute(id, token, workflowEnv(wf.binding));
      expect([401, 403, 404]).toContain(res.status);
    }
    expect(wf.created).toHaveLength(0);
    expect(await jobCount(id)).toBe(0);
  });

  it('MUST 9: a sealed investigation creates nothing', async () => {
    const id = `wf-sealed-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id });
    await sealInvestigation(testDb(), id, await hashAccessToken(accessToken), new Date().toISOString());
    const wf = fakeWorkflow();
    const res = await attribute(id, accessToken, workflowEnv(wf.binding));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(wf.created).toHaveLength(0);
    expect(await jobCount(id)).toBe(0);
  });

  it('MUST 9: every request gets its own server-random job id', async () => {
    const id = `wf-ids-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id });
    const wf = fakeWorkflow();
    const a = await attribute(id, accessToken, workflowEnv(wf.binding));
    const b = await attribute(id, accessToken, workflowEnv(wf.binding));
    const ids = [(await a.json() as { jobId: string }).jobId, (await b.json() as { jobId: string }).jobId];
    expect(new Set(ids).size).toBe(2);
  });

  it('encrypted: the key row and the job row exist before the instance; params hold the blob and no token', async () => {
    const id = `wf-enc-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id, encrypted: true });
    const wf = fakeWorkflow();
    const res = await attribute(id, accessToken, workflowEnv(wf.binding));
    expect(res.status).toBe(202);
    expect(wf.created).toHaveLength(1);
    const [c] = wf.created;
    expect(c.saltRowsAtCreate).toBe(1);
    expect(c.jobRowsAtCreate).toBe(1);
    expect(Object.keys(c.params ?? {}).sort()).toEqual(['investigationId', 'jobId', 'sealedKey']);
    expect(String(c.params?.sealedKey).startsWith(WORKFLOW_HANDOFF_PREFIX)).toBe(true);
    expect(JSON.stringify(c.params)).not.toContain(accessToken);
  });

  it('MUST 10: encrypted with no wrapping secret refuses and writes nothing', async () => {
    const id = `wf-enc-nosecret-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id, encrypted: true });
    const wf = fakeWorkflow();
    const res = await attribute(id, accessToken, workflowEnv(wf.binding, { WORKFLOW_HANDOFF_SECRET: undefined }));
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe('encryption_key_required');
    expect(wf.created).toHaveLength(0);
    expect(await jobCount(id)).toBe(0);
    const salts = await testDb().prepare('SELECT COUNT(*) AS c FROM workflow_key_handoffs WHERE investigation_id = ?').bind(id).first<{ c: number }>();
    expect(Number(salts?.c)).toBe(0);
  });

  it('an instance that cannot be created fails the job and kills the key row; no detail leaks', async () => {
    const id = `wf-enc-fail-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id, encrypted: true });
    const wf = fakeWorkflow({ fail: true });
    const res = await attribute(id, accessToken, workflowEnv(wf.binding));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('internal detail');
    const job = await testDb().prepare('SELECT status, error_message FROM attribution_jobs WHERE investigation_id = ?').bind(id).first<{ status: string; error_message: string }>();
    expect(job?.status).toBe('failed');
    const salts = await testDb().prepare('SELECT COUNT(*) AS c FROM workflow_key_handoffs WHERE investigation_id = ?').bind(id).first<{ c: number }>();
    expect(Number(salts?.c)).toBe(0);
  });
});

describe('GET /investigations/:id/attribution-jobs/:jobId', () => {
  async function seedJob(investigationId: string, jobId: string): Promise<void> {
    const now = new Date().toISOString();
    await testDb().prepare(
      `INSERT INTO attribution_jobs (job_id, investigation_id, status, options_json, pair_count, container_name,
         started_at, completed_at, error_message, created_at)
       VALUES (?, ?, 'completed', ?, 5, 'workflow', ?, ?, NULL, ?)`
    ).bind(jobId, investigationId, JSON.stringify({ skipTriage: false }), now, now, now).run();
  }

  it('returns the job row for a valid token', async () => {
    const id = `attr-poll-${crypto.randomUUID()}`;
    const jobId = `attrjob_poll-${crypto.randomUUID()}`;
    const { accessToken } = await createInvestigation(testDb(), { id });
    await seedJob(id, jobId);
    const res = await worker.fetch(
      new Request(`http://localhost/investigations/${id}/attribution-jobs/${jobId}`, { headers: { 'X-Investigation-Token': accessToken } }),
      env
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { job?: Record<string, unknown> };
    expect(body.job).toMatchObject({ job_id: jobId, status: 'completed', pair_count: 5, investigation_id: id });
  });

  it('returns 404 for an unknown job and for a job of another investigation', async () => {
    const idA = `attr-poll-a-${crypto.randomUUID()}`;
    const idB = `attr-poll-b-${crypto.randomUUID()}`;
    const jobId = `attrjob_cross-${crypto.randomUUID()}`;
    await createInvestigation(testDb(), { id: idA });
    const b = await createInvestigation(testDb(), { id: idB });
    await seedJob(idA, jobId);
    for (const path of [`${idB}/attribution-jobs/nope`, `${idB}/attribution-jobs/${jobId}`]) {
      const res = await worker.fetch(
        new Request(`http://localhost/investigations/${path}`, { headers: { 'X-Investigation-Token': b.accessToken } }),
        env
      );
      expect(res.status).toBe(404);
    }
  });
});
