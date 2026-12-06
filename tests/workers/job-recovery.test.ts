import { expect, it, vi } from 'vitest';
import type { DatabaseClient } from '../../implementation/db';
import { completeIngestJob } from '../../implementation/ingest/jobs';
import { completeAttributionJob } from '../../implementation/attribution/jobs';
import { recordJobHeartbeat, recoverStalledJobs, withJobHeartbeat } from '../../implementation/workers/job-recovery';
import { createInvestigation } from '../helpers/db';
import { beginExtractorRun } from '../../implementation/extractors/run-record';
import { testDb } from '../helpers/test-env';

it.each(['ingest_jobs', 'attribution_jobs'] as const)('recovers only stale claims and expired queue entries in %s', async (table) => {
  const db = testDb();
  const investigationId = `recovery-${crypto.randomUUID()}`;
  await createInvestigation(db, { id: investigationId });
  // Set the sweep worker's clock far behind MySQL. Running jobs use MySQL time.
  const now = new Date('2001-01-02T00:00:00.000Z');
  const old = '2001-01-01T23:00:00.000Z';
  const recent = '2001-01-01T23:58:00.000Z';
  const prefix = crypto.randomUUID();
  const rows = [
    ['lost', 'running', old, recent],
    ['healthy', 'running', old, old],
    ['legacy', 'running', old, null],
    ['never-started', 'queued', old, null],
    ['new-queue-entry', 'queued', recent, null],
  ] as const;
  const providerColumn = table === 'ingest_jobs' ? ', provider' : '';
  const providerValue = table === 'ingest_jobs' ? ", 'twitter'" : '';
  for (const [name, status, createdAt, heartbeat] of rows) {
    await db.prepare(
      `INSERT INTO ${table} (job_id, investigation_id, status, created_at, heartbeat_at, container_name${providerColumn})
       VALUES (?, ?, ?, ?, ?, 'executor'${providerValue})`
    ).bind(`${prefix}-${name}`, investigationId, status, createdAt, heartbeat).run();
  }

  expect(await recordJobHeartbeat(db, table, `${prefix}-healthy`)).toBe(true);
  await recoverStalledJobs(db, now);
  await recoverStalledJobs(db, now);
  expect(await recordJobHeartbeat(db, table, `${prefix}-lost`)).toBe(false);

  if (table === 'ingest_jobs') {
    await expect(completeIngestJob(db, `${prefix}-lost`, []))
      .rejects.toThrow('Ingest job lost its running claim.');
    await completeIngestJob(db, `${prefix}-healthy`, []);
  } else {
    expect(await completeAttributionJob(db, `${prefix}-lost`, 1, 'executor')).toBe(false);
    expect(await completeAttributionJob(db, `${prefix}-healthy`, 1, 'executor')).toBe(true);
  }

  const { results } = await db.prepare(
    `SELECT job_id, status, error_message FROM ${table} WHERE investigation_id = ?`
  ).bind(investigationId).all<{ job_id: string; status: string; error_message: string | null }>();
  const byName = Object.fromEntries((results ?? []).map(row => [
    row.job_id.slice(prefix.length + 1), [row.status, row.error_message],
  ]));
  expect(byName).toEqual({
    lost: ['failed', 'Job stopped reporting progress. Retry the request.'],
    healthy: ['completed', null],
    legacy: ['running', null],
    'never-started': ['failed', 'Job did not start before its dispatch deadline.'],
    'new-queue-entry': ['queued', null],
  });
});

it('renews a live busy job and stops its timer when work ends', async () => {
  vi.useFakeTimers();
  const job = Promise.withResolvers<string>();
  const run = vi.fn(async () => ({ meta: { changes: 1 } }));
  const bind = vi.fn(() => ({ run }));
  const db = { prepare: () => ({ bind }) } as unknown as DatabaseClient;
  try {
    const result = withJobHeartbeat(db, 'ingest_jobs', 'synthetic-job', () => job.promise);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bind).toHaveBeenCalledWith('synthetic-job');
    expect(run).toHaveBeenCalledOnce();

    job.resolve('completed');
    await expect(result).resolves.toBe('completed');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('reconciles only unfinished extractor runs owned by a failed ingest job', async () => {
  const db = testDb();
  const investigationId = `recovery-extractor-${crypto.randomUUID()}`;
  await createInvestigation(db, { id: investigationId });
  const lost = `lost-${crypto.randomUUID()}`;
  const healthy = `healthy-${crypto.randomUUID()}`;
  for (const [jobId, heartbeat] of [[lost, '2001-01-01T00:00:00.000Z'], [healthy, new Date().toISOString()]]) {
    await db.prepare(
      `INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at, heartbeat_at)
       VALUES (?, ?, 'twitter', 'running', ?, ?)`
    ).bind(jobId, investigationId, heartbeat, heartbeat).run();
  }
  const opts = {
    investigationId, extractorName: 'fixture', extractorVersion: '1',
    manifestHash: 'f'.repeat(64), startedAt: new Date().toISOString(),
  };
  const stale = await beginExtractorRun(db, { ...opts, ingestJobId: lost });
  const completed = await beginExtractorRun(db, { ...opts, ingestJobId: lost });
  const live = await beginExtractorRun(db, { ...opts, ingestJobId: healthy });
  const standalone = await beginExtractorRun(db, opts);
  await db.prepare("UPDATE extractor_runs SET status = 'completed' WHERE id = ?").bind(completed).run();

  await recoverStalledJobs(db);
  await recoverStalledJobs(db);
  await expect(beginExtractorRun(db, { ...opts, ingestJobId: lost })).rejects.toThrow('no longer running');

  const { results } = await db.prepare(
    'SELECT id, status, ingest_job_id FROM extractor_runs WHERE investigation_id = ? ORDER BY id'
  ).bind(investigationId).all();
  expect(results).toEqual([
    { id: stale, status: 'failed', ingest_job_id: lost },
    { id: completed, status: 'completed', ingest_job_id: lost },
    { id: live, status: 'running', ingest_job_id: healthy },
    { id: standalone, status: 'running', ingest_job_id: null },
  ]);
});
