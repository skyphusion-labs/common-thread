/**
 * Keyed extractor runs (#379, PR B2, migration 0024): a Workflow step that is
 * replayed finds its run row. Real MySQL. Synthetic data only.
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

  it('an unfinished run keeps its id, supersedes its feature rows (never deletes), and starts again', async () => {
    const s = await setup();
    const first = await s.start();
    await s.feature(first.id, 'f1');
    await s.feature(first.id, 'f2');
    const again = await s.start();
    expect(again).toEqual({ state: 'started', id: first.id });
    expect(await s.runCount()).toBe(1);
    expect(await s.active(first.id)).toBe(0);
    expect(await s.total(first.id)).toBe(2); // history kept
    const row = await testDb().prepare('SELECT status, completed_at FROM extractor_runs WHERE id = ?').bind(first.id)
      .first<{ status: string; completed_at: string | null }>();
    expect(row).toMatchObject({ status: 'running', completed_at: null });
  });

  it('a failed run is redone the same way', async () => {
    const s = await setup();
    const first = await s.start();
    await s.feature(first.id, 'f1');
    await s.mark(first.id, 'failed');
    expect(await s.start()).toEqual({ state: 'started', id: first.id });
    expect(await s.active(first.id)).toBe(0);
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
