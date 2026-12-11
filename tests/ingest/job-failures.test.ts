import { describe, expect, it, vi } from 'vitest';
import { ingestApifyPlatform, ingestApifyTwitter, EncryptedIngestKeyRequiredError } from '../../implementation/ingest/apify-ingest';
import { claimIngestJob, completeIngestJob, failIngestJob } from '../../implementation/ingest/jobs';
import { GENERIC_JOB_ERROR } from '../../implementation/workers/job-error';
import { createInvestigation } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';
import blueskyFixture from '../fixtures/bluesky-posts.json';

const twitterFixture = [{
  id: '1000',
  text: 'Synthetic post',
  createdAt: '2026-01-05T10:00:00.000Z',
  url: 'https://x.com/alpha_synth/status/1000',
  author: { userName: 'alpha_synth' },
}];

async function readJob(investigationId: string) {
  return testDb()
    .prepare('SELECT job_id, status, error_message, container_name FROM ingest_jobs WHERE investigation_id = ?')
    .bind(investigationId)
    .first<{ job_id: string; status: string; error_message: string | null; container_name: string | null }>();
}

describe.each([
  { platform: 'twitter', ingest: ingestApifyTwitter, payload: twitterFixture },
  { platform: 'bluesky', ingest: ingestApifyPlatform.bind(null, 'bluesky'), payload: blueskyFixture },
])('$platform ingest jobs', ({ ingest, payload }) => {
  it('records an inline pipeline error without storing internal detail', async () => {
    const { id } = await createInvestigation(testDb(), { id: `inline-failure-${crypto.randomUUID()}` });
    const archive = {
      ...env.ARCHIVE,
      get: vi.fn(async () => { throw new Error('Synthetic archive implementation detail'); }),
    } as unknown as R2Bucket;

    await expect(ingest({ ...env, ARCHIVE: archive }, id, payload)).rejects.toThrow();
    expect(await readJob(id)).toMatchObject({ status: 'failed', error_message: GENERIC_JOB_ERROR });
  });

  it('requires encrypted handoff material before queuing the job', async () => {
    const { id, encKey } = await createInvestigation(testDb(), {
      id: `missing-handoff-${crypto.randomUUID()}`, encrypted: true,
    });
    const create = vi.fn();
    const workflowEnv = {
      ...env,
      INGEST_WORKFLOW: { create } as unknown as Workflow,
      WORKFLOW_HANDOFF_SECRET: 'h'.repeat(40),
    };

    // No access token: nothing to seal the key with.
    await expect(ingest(workflowEnv, id, payload, { encKey })).rejects.toBeInstanceOf(EncryptedIngestKeyRequiredError);
    // A token but no wrapping secret: the same refusal, never a plaintext job.
    await expect(ingest({ ...workflowEnv, WORKFLOW_HANDOFF_SECRET: undefined }, id, payload, { encKey, accessToken: 'tok' }))
      .rejects.toBeInstanceOf(EncryptedIngestKeyRequiredError);
    expect(create).not.toHaveBeenCalled();
    expect(await readJob(id)).toBeNull();
  });
});

it('records a failed start when the Workflow instance cannot be created, without internal detail', async () => {
  const { id } = await createInvestigation(testDb(), { id: `dispatch-failure-${crypto.randomUUID()}` });
  const create = vi.fn(async () => { throw new Error('Synthetic platform detail'); });

  await expect(ingestApifyTwitter({
    ...env,
    INGEST_WORKFLOW: { create } as unknown as Workflow,
  }, id, twitterFixture)).rejects.toThrow();
  expect(create).toHaveBeenCalledOnce();
  expect(await readJob(id)).toMatchObject({ status: 'failed', error_message: GENERIC_JOB_ERROR });
});

it('admits one claim and preserves the terminal result', async () => {
  const db = testDb();
  const { id } = await createInvestigation(db, { id: `ingest-claim-${crypto.randomUUID()}` });
  const jobId = `job_${crypto.randomUUID()}`;
  await db.prepare(
    "INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at) VALUES (?, ?, 'twitter', 'queued', ?)"
  ).bind(jobId, id, new Date().toISOString()).run();

  const claims = await Promise.all([
    claimIngestJob(db, jobId, 'first'),
    claimIngestJob(db, jobId, 'second'),
  ]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  await failIngestJob(db, jobId, GENERIC_JOB_ERROR, 'queued');
  expect(await readJob(id)).toMatchObject({ status: 'running' });

  await completeIngestJob(db, jobId, []);
  await failIngestJob(db, jobId, GENERIC_JOB_ERROR);
  expect(await readJob(id)).toMatchObject({ status: 'completed', error_message: null });
  expect(await claimIngestJob(db, jobId, 'later')).toBe(false);

  const failedJobId = `job_${crypto.randomUUID()}`;
  await db.prepare(
    "INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at) VALUES (?, ?, 'twitter', 'running', ?)"
  ).bind(failedJobId, id, new Date().toISOString()).run();
  await failIngestJob(db, failedJobId, GENERIC_JOB_ERROR);
  await expect(completeIngestJob(db, failedJobId, ['synthetic-hash']))
    .rejects.toThrow('Ingest job lost its running claim.');
  const failed = await db.prepare('SELECT status, manifest_hashes FROM ingest_jobs WHERE job_id = ?')
    .bind(failedJobId)
    .first<{ status: string; manifest_hashes: string | null }>();
  expect(failed).toEqual({ status: 'failed', manifest_hashes: null });
});
