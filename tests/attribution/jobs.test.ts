/**
 * attribution_jobs status-transition tests (#69).
 *
 * Runs in the node-db project against real MySQL. Exercises the claim /
 * complete / fail helpers in implementation/attribution/jobs.ts and the
 * queued claim guard. Unique ids per test (shared MySQL state).
 */

import { describe, expect, it } from 'vitest';
import { testDb } from '../helpers/test-env';
import { createInvestigation } from '../helpers/db';
import {
  claimAttributionJob,
  completeAttributionJob,
  failAttributionJob,
} from '../../implementation/attribution/jobs';
import { GENERIC_JOB_ERROR } from '../../implementation/workers/job-error';

interface JobRow {
  job_id: string;
  status: string;
  pair_count: number | null;
  container_name: string | null;
  started_at: string | null;
  completed_at: string | null;
  error_message: string | null;
}

async function insertQueuedJob(investigationId: string, jobId: string): Promise<void> {
  await testDb()
    .prepare(
      `INSERT INTO attribution_jobs
       (job_id, investigation_id, status, options_json, created_at)
       VALUES (?, ?, 'queued', ?, ?)`
    )
    .bind(jobId, investigationId, JSON.stringify({ skipTriage: true }), new Date().toISOString())
    .run();
}

async function readJob(jobId: string): Promise<JobRow | null> {
  return testDb()
    .prepare(
      `SELECT job_id, status, pair_count, container_name,
              started_at, completed_at, error_message
       FROM attribution_jobs WHERE job_id = ?`
    )
    .bind(jobId)
    .first<JobRow>();
}

describe('attribution_jobs transitions', () => {
  it('claim moves queued -> running and records start + container', async () => {
    const investigationId = `inv_attrjob_claim-${Date.now()}`;
    const jobId = `attrjob_claim-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });
    await insertQueuedJob(investigationId, jobId);

    await claimAttributionJob(testDb(), jobId, investigationId, 'test-container');

    const row = await readJob(jobId);
    expect(row?.status).toBe('running');
    expect(row?.started_at).toBeTruthy();
    expect(row?.container_name).toBe('test-container');
  });

  it('complete moves running -> completed with pair_count and null error', async () => {
    const investigationId = `inv_attrjob_done-${Date.now()}`;
    const jobId = `attrjob_done-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });
    await insertQueuedJob(investigationId, jobId);
    await claimAttributionJob(testDb(), jobId, investigationId, 'c');

    await completeAttributionJob(testDb(), jobId, 7, 'c');

    const row = await readJob(jobId);
    expect(row?.status).toBe('completed');
    expect(row?.pair_count).toBe(7);
    expect(row?.completed_at).toBeTruthy();
    expect(row?.error_message).toBeNull();
  });

  it('fail moves running -> failed and persists the error message', async () => {
    const investigationId = `inv_attrjob_fail-${Date.now()}`;
    const jobId = `attrjob_fail-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });
    await insertQueuedJob(investigationId, jobId);
    await claimAttributionJob(testDb(), jobId, investigationId, 'c');

    await failAttributionJob(testDb(), jobId, 'empty manifest: collect artifacts first', 'c');

    const row = await readJob(jobId);
    expect(row?.status).toBe('failed');
    expect(row?.completed_at).toBeTruthy();
    expect(row?.error_message).toContain('empty manifest');
  });

  it('fail truncates an over-long error to 4000 chars', async () => {
    const investigationId = `inv_attrjob_trunc-${Date.now()}`;
    const jobId = `attrjob_trunc-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });
    await insertQueuedJob(investigationId, jobId);

    await failAttributionJob(testDb(), jobId, 'x'.repeat(9000), null);

    const row = await readJob(jobId);
    expect(row?.status).toBe('failed');
    expect(row?.error_message?.length).toBe(4000);
  });

  it('fail genericizes SQL / driver strings', async () => {
    const investigationId = `inv_attrjob_sql-${Date.now()}`;
    const jobId = `attrjob_sql-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });
    await insertQueuedJob(investigationId, jobId);

    await failAttributionJob(
      testDb(),
      jobId,
      'driver failure: host=192.0.2.9 user=root password=hunter2',
      null
    );

    const row = await readJob(jobId);
    expect(row?.error_message).toBe(GENERIC_JOB_ERROR);
    expect(row?.error_message).not.toContain('hunter2');
  });

  it('only lets one dispatch claim a job for its investigation', async () => {
    const investigationId = `attr-claim-race-${crypto.randomUUID()}`;
    const jobId = `attrjob_${crypto.randomUUID()}`;
    const db = testDb();
    await createInvestigation(db, { id: investigationId });
    await insertQueuedJob(investigationId, jobId);

    expect(await claimAttributionJob(db, jobId, 'other-investigation', 'container-a')).toBe(false);
    const containers = ['container-a', 'container-b', 'container-a'];
    const claims = await Promise.all(
      containers.map((container) => claimAttributionJob(db, jobId, investigationId, container))
    );

    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await readJob(jobId)).toMatchObject({
      status: 'running',
      container_name: containers[claims.indexOf(true)],
    });
  });

  it('guards terminal writes by claim owner and keeps the first terminal status', async () => {
    const investigationId = `attr-terminal-guard-${crypto.randomUUID()}`;
    const jobId = `attrjob_${crypto.randomUUID()}`;
    const db = testDb();
    await createInvestigation(db, { id: investigationId });
    await insertQueuedJob(investigationId, jobId);

    expect(await completeAttributionJob(db, jobId, 8, 'owner')).toBe(false);
    expect(await claimAttributionJob(db, jobId, investigationId, 'owner')).toBe(true);
    expect(await failAttributionJob(db, jobId, 'dispatch timeout', null)).toBe(false);
    expect(await completeAttributionJob(db, jobId, 8, 'other-container')).toBe(false);
    expect(await failAttributionJob(db, jobId, 'unowned failure', 'other-container')).toBe(false);
    expect(await completeAttributionJob(db, jobId, 3, 'owner')).toBe(true);
    expect(await failAttributionJob(db, jobId, 'late failure', 'owner')).toBe(false);
    expect(await claimAttributionJob(db, jobId, investigationId, 'owner')).toBe(false);
    expect(await readJob(jobId)).toMatchObject({
      status: 'completed',
      pair_count: 3,
      container_name: 'owner',
      error_message: null,
    });
  });
});
