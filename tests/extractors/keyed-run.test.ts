/**
 * Keyed extractor runs (#379, #543; migrations 0024 and 0027): a Workflow step
 * that is replayed finds its latest attempt. Real MySQL. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { beginKeyedExtractorRun } from '../../implementation/extractors/run-record';
import { createInvestigation, insertAccountFeature } from '../helpers/db';
import { testDb } from '../helpers/test-env';

async function setup() {
  const id = `keyed-${crypto.randomUUID()}`;
  await createInvestigation(testDb(), { id });
  const jobId = `job_${crypto.randomUUID()}`;
  await testDb().prepare(
    "INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at) VALUES (?, ?, 'twitter', 'running', ?)"
  ).bind(jobId, id, new Date().toISOString()).run();
  const start = (stepKey = 'extract 0:twitter:acct') => beginKeyedExtractorRun(testDb(), {
    investigationId: id, ingestJobId: jobId, stepKey, extractorName: 'acct', extractorVersion: '1',
    manifestHash: 'a'.repeat(64), startedAt: new Date().toISOString(),
  });
  const active = async (runId: number) => Number((await testDb().prepare(
    'SELECT COUNT(*) AS c FROM account_features WHERE investigation_id = ? AND extractor_run_id = ? AND superseded_at IS NULL'
  ).bind(id, runId).first<{ c: number }>())?.c);
  const total = async (runId: number) => Number((await testDb().prepare(
    'SELECT COUNT(*) AS c FROM account_features WHERE investigation_id = ? AND extractor_run_id = ?'
  ).bind(id, runId).first<{ c: number }>())?.c);
  const feature = (runId: number, name: string) => insertAccountFeature(testDb(), {
    investigationId: id, platform: 'twitter', account: 'a', category: 'c', name, value: { kind: 'text', value: 'v' }, extractorRunId: runId,
  });
  const mark = (runId: number, status: string) => testDb().prepare(
    'UPDATE extractor_runs SET status = ?, completed_at = ?, input_artifact_count = 4, output_feature_count = 7 WHERE id = ?'
  ).bind(status, new Date().toISOString(), runId).run();
  const runCount = async () => Number((await testDb().prepare(
    'SELECT COUNT(*) AS c FROM extractor_runs WHERE ingest_job_id = ?').bind(jobId).first<{ c: number }>())?.c);
  return { id, jobId, start, active, total, feature, mark, runCount };
}

describe('beginKeyedExtractorRun', () => {
  it('first call inserts one row and reports started', async () => {
    const s = await setup();
    const first = await s.start();
    expect(first.state).toBe('started');
    expect(await s.runCount()).toBe(1);
  });

  it('a completed run is reported done with its stored counts, and nothing else is written', async () => {
    const s = await setup();
    const first = await s.start();
    await s.feature(first.id, 'f1');
    await s.mark(first.id, 'completed');
    const again = await s.start();
    expect(again).toMatchObject({ state: 'done', id: first.id, status: 'completed', inputArtifactCount: 4, outputFeatureCount: 7 });
    expect(await s.runCount()).toBe(1);
    expect(await s.active(first.id)).toBe(1); // not superseded
  });

  it('a partial run is also done', async () => {
    const s = await setup();
    const first = await s.start();
    await s.mark(first.id, 'partial');
    expect(await s.start()).toMatchObject({ state: 'done', status: 'partial' });
  });

  it.each(['running', 'failed'])('a %s run stays as it was written, and a new attempt starts', async (status) => {
    const s = await setup();
    const first = await s.start();
    await s.feature(first.id, 'f1');
    await s.feature(first.id, 'f2');
    if (status === 'failed') await s.mark(first.id, 'failed');
    const again = await s.start();
    expect(again.state).toBe('started');
    expect(again.id).not.toBe(first.id);
    expect(await s.active(first.id)).toBe(2); // no feature row changes at the start of a retry
    const { results } = await testDb().prepare(
      'SELECT id, attempt, status, completed_at IS NULL AS open FROM extractor_runs WHERE ingest_job_id = ? ORDER BY attempt'
    ).bind(s.jobId).all();
    expect(results).toEqual([
      { id: first.id, attempt: 1, status: 'failed', open: 0 },
      { id: again.id, attempt: 2, status: 'running', open: 1 },
    ]);
  });

  it('the latest attempt decides: done after a retry completed', async () => {
    const s = await setup();
    await s.start();
    const second = await s.start();
    await s.mark(second.id, 'completed');
    expect(await s.start()).toMatchObject({ state: 'done', id: second.id });
    expect(await s.runCount()).toBe(2);
  });

  it('different step keys are different runs; the unique key refuses a duplicate row', async () => {
    const s = await setup();
    const a = await s.start('k1');
    const b = await s.start('k2');
    expect(a.id).not.toBe(b.id);
    await expect(testDb().prepare(
      `INSERT INTO extractor_runs (investigation_id, ingest_job_id, step_key, extractor_name, extractor_version, manifest_hash_at_run, started_at, status)
       VALUES (?, ?, 'k1', 'acct', '1', ?, ?, 'running')`
    ).bind(s.id, s.jobId, 'a'.repeat(64), new Date().toISOString()).run()).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });

  it('refuses when the ingest job is no longer running', async () => {
    const s = await setup();
    await testDb().prepare("UPDATE ingest_jobs SET status = 'failed' WHERE job_id = ?").bind(s.jobId).run();
    await expect(s.start()).rejects.toThrow('Ingest job is no longer running.');
    expect(await s.runCount()).toBe(0);
  });
});
