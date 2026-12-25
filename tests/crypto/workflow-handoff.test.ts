/**
 * Workflow key handoff (#379, TM-CT1211-ERNST MUST 3 and 4).
 *
 * Node-db project: the salt lives in MySQL. Each test uses its own ids.
 */

import { describe, expect, it, vi } from 'vitest';
import { withDatabaseConnection, type DatabaseClient } from '../../implementation/db';
import { createInvestigation } from '../helpers/db';
import { testDb } from '../helpers/test-env';
import {
  createWorkflowKeyHandoff,
  deleteEndedWorkflowKeyHandoffs,
  openWorkflowKeyHandoff,
  openWorkflowKeyHandoffInTransaction,
  HANDOFF_MAX_AGE_MS,
  HANDOFF_SWEEP_BATCH_SIZE,
  WORKFLOW_HANDOFF_PREFIX,
  WorkflowHandoffInactiveError,
  type WorkflowKind,
} from '../../implementation/crypto/workflow-handoff';
import {
  decryptCell,
  deriveInvestigationKey,
  encryptCell,
} from '../../implementation/crypto/investigation-key';
import {
  completeIngestJob,
  failIngestJob,
} from '../../implementation/ingest/jobs';
import { completeAttributionJob, failAttributionJob } from '../../implementation/attribution/jobs';
import { sealInvestigation } from '../../implementation/investigations/seal';
import { purgeInvestigation } from '../../implementation/investigations/purge';
import { hashAccessToken } from '../../implementation/investigations/access';
import { recoverStalledJobs } from '../../implementation/workers/job-recovery';
import { env } from '../helpers/test-env';

const SECRET = 'workflow-handoff-secret-for-tests-0001';
const AAD = 'handoff-test|cell';

function uid(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

async function addJob(kind: WorkflowKind, investigationId: string, jobId: string, status = 'running'): Promise<void> {
  const now = new Date().toISOString();
  if (kind === 'ingest') {
    await testDb().prepare(
      `INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at, container_name, heartbeat_at)
       VALUES (?, ?, 'twitter', ?, ?, 'wf', ?)`
    ).bind(jobId, investigationId, status, now, status === 'running' ? now : null).run();
  } else {
    await testDb().prepare(
      `INSERT INTO attribution_jobs (job_id, investigation_id, status, options_json, created_at, container_name, heartbeat_at)
       VALUES (?, ?, ?, '{}', ?, 'wf', ?)`
    ).bind(jobId, investigationId, status, now, status === 'running' ? now : null).run();
  }
}

async function setup(kind: WorkflowKind = 'ingest') {
  const investigationId = uid('wfh');
  const inv = await createInvestigation(testDb(), { id: investigationId, encrypted: true });
  const jobId = uid('job');
  await addJob(kind, investigationId, jobId);
  const scope = { investigationId, jobId, kind };
  const blob = await createWorkflowKeyHandoff(testDb(), SECRET, inv.accessToken, scope);
  return { investigationId, jobId, kind, scope, blob, inv };
}

async function handoffRows(where: string, value: string): Promise<number> {
  const row = await testDb().prepare(`SELECT COUNT(*) AS c FROM workflow_key_handoffs WHERE ${where} = ?`)
    .bind(value).first<{ c: number }>();
  return Number(row?.c ?? 0);
}

/** The opened key must be the investigation key: it decrypts a cell sealed under the derived key. */
async function expectsInvestigationKey(key: CryptoKey, token: string, investigationId: string): Promise<void> {
  const derived = await deriveInvestigationKey(token, investigationId);
  const cell = await encryptCell(derived, 'marker-plaintext', AAD);
  expect(await decryptCell(key, cell, AAD)).toBe('marker-plaintext');
}

describe('workflow key handoff: shape and round trip', () => {
  it('opens to the investigation key while the job runs', async () => {
    const s = await setup();
    expect(s.blob.startsWith(WORKFLOW_HANDOFF_PREFIX)).toBe(true);
    const key = await openWorkflowKeyHandoff(testDb(), SECRET, s.blob, s.scope);
    await expectsInvestigationKey(key, s.inv.accessToken, s.investigationId);
  });

  it('keeps the key out of the blob text and out of the stored row', async () => {
    const s = await setup();
    const row = await testDb().prepare('SELECT * FROM workflow_key_handoffs WHERE job_id = ?')
      .bind(s.jobId).first<Record<string, unknown>>();
    expect(Object.keys(row ?? {}).sort()).toEqual(
      ['created_at', 'investigation_id', 'job_id', 'job_salt', 'workflow_kind']
    );
    expect(JSON.stringify(row)).not.toContain(s.inv.accessToken);
    expect(s.blob).not.toContain(s.inv.accessToken);
  });

  it('refuses to seal without the dedicated secret', async () => {
    const investigationId = uid('wfh-nosecret');
    const inv = await createInvestigation(testDb(), { id: investigationId, encrypted: true });
    const jobId = uid('job');
    await addJob('ingest', investigationId, jobId);
    await expect(
      createWorkflowKeyHandoff(testDb(), '', inv.accessToken, { investigationId, jobId, kind: 'ingest' })
    ).rejects.toThrow('WORKFLOW_HANDOFF_SECRET');
    expect(await handoffRows('job_id', jobId)).toBe(0);
  });

  it('does not open under another secret, nor under another prefix', async () => {
    const s = await setup();
    await expect(openWorkflowKeyHandoff(testDb(), 'some-other-secret-that-is-long-enough-1', s.blob, s.scope)).rejects.toThrow();
    // The retired VPC prefix is not a workflow blob.
    const asVpc = 'inv-enc-handoff:v1:' + s.blob.slice(WORKFLOW_HANDOFF_PREFIX.length);
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, asVpc, s.scope)).rejects.toThrow('Unknown workflow key handoff format');
  });
});

describe('MUST 4: the blob is bound to job and kind', () => {
  it('a blob from job A fails to open in job B of the same investigation', async () => {
    const s = await setup();
    const jobB = uid('jobB');
    await addJob('ingest', s.investigationId, jobB);
    const blobB = await createWorkflowKeyHandoff(testDb(), SECRET, s.inv.accessToken, {
      investigationId: s.investigationId, jobId: jobB, kind: 'ingest',
    });
    const scopeB = { investigationId: s.investigationId, jobId: jobB, kind: 'ingest' as const };
    // Job B opens its own blob; job A's blob does not open as job B.
    await expectsInvestigationKey(await openWorkflowKeyHandoff(testDb(), SECRET, blobB, scopeB), s.inv.accessToken, s.investigationId);
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.blob, scopeB)).rejects.toThrow();
  });

  it('the AAD binds the job even when the salt is the same (salt copied from A to B)', async () => {
    const s = await setup();
    const jobB = uid('jobB');
    await addJob('ingest', s.investigationId, jobB);
    // Give B the same salt as A, so only the jobId in the AAD tells them apart.
    await testDb().prepare(
      `INSERT INTO workflow_key_handoffs (job_id, investigation_id, workflow_kind, job_salt, created_at)
       SELECT ?, investigation_id, workflow_kind, job_salt, created_at FROM workflow_key_handoffs WHERE job_id = ?`
    ).bind(jobB, s.jobId).run();
    await expect(
      openWorkflowKeyHandoff(testDb(), SECRET, s.blob, { investigationId: s.investigationId, jobId: jobB, kind: 'ingest' })
    ).rejects.toThrow();
    // Control: with the right job the same salt opens it, so the failure above is the AAD.
    await expectsInvestigationKey(
      await openWorkflowKeyHandoff(testDb(), SECRET, s.blob, s.scope), s.inv.accessToken, s.investigationId
    );
  });

  it('the kind is bound: an ingest blob does not open as attribution (row relabelled to pass the lookup)', async () => {
    const s = await setup('ingest');
    // An attribution job with the same id and a relabelled row get past the lookup;
    // only the kind in the HKDF info and AAD can then refuse.
    await addJob('attribution', s.investigationId, s.jobId);
    await testDb().prepare("UPDATE workflow_key_handoffs SET workflow_kind = 'attribution' WHERE job_id = ?")
      .bind(s.jobId).run();
    await expect(
      openWorkflowKeyHandoff(testDb(), SECRET, s.blob, { ...s.scope, kind: 'attribution' })
    ).rejects.toThrow();
    await testDb().prepare("UPDATE workflow_key_handoffs SET workflow_kind = 'ingest' WHERE job_id = ?")
      .bind(s.jobId).run();
    await expectsInvestigationKey(
      await openWorkflowKeyHandoff(testDb(), SECRET, s.blob, s.scope), s.inv.accessToken, s.investigationId
    );
  });

  it('refuses an unknown job, another investigation and the wrong kind with no salt row', async () => {
    const s = await setup();
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.blob, { ...s.scope, jobId: uid('nojob') }))
      .rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.blob, { ...s.scope, investigationId: uid('other') }))
      .rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.blob, { ...s.scope, kind: 'attribution' }))
      .rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
  });

  it('each job gets its own random salt', async () => {
    const a = await setup();
    const b = await setup();
    const rows = await testDb().prepare('SELECT job_id, job_salt FROM workflow_key_handoffs WHERE job_id IN (?, ?)')
      .bind(a.jobId, b.jobId).all<{ job_id: string; job_salt: string }>();
    const salts = new Set((rows.results ?? []).map(r => r.job_salt));
    expect(salts.size).toBe(2);
    // The same job and token sealed twice also differ (fresh salt and nonce).
    expect(a.blob).not.toBe(b.blob);
  });

  it('a blob with flipped bits does not open', async () => {
    const s = await setup();
    const last = s.blob.slice(-2);
    const tampered = s.blob.slice(0, -2) + (last === 'AA' ? 'BB' : 'AA');
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, tampered, s.scope)).rejects.toThrow();
  });
});

describe('MUST 3: the blob is dead after the job, a seal or a purge', () => {
  async function expectDead(s: Awaited<ReturnType<typeof setup>>, rowsGone = true): Promise<void> {
    if (rowsGone) expect(await handoffRows('job_id', s.jobId)).toBe(0);
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.blob, s.scope)).rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
  }

  it('ingest job completes', async () => {
    const s = await setup('ingest');
    await openWorkflowKeyHandoff(testDb(), SECRET, s.blob, s.scope);
    await completeIngestJob(testDb(), s.jobId, []);
    await expectDead(s);
  });

  it('ingest job fails', async () => {
    const s = await setup('ingest');
    await failIngestJob(testDb(), s.jobId, 'boom');
    await expectDead(s);
  });

  it('attribution job completes', async () => {
    const s = await setup('attribution');
    await completeAttributionJob(testDb(), s.jobId, 1, 'wf');
    await expectDead(s);
  });

  it('attribution job fails', async () => {
    const s = await setup('attribution');
    await failAttributionJob(testDb(), s.jobId, 'boom', 'wf');
    await expectDead(s);
  });

  it('the investigation is sealed', async () => {
    const s = await setup('ingest');
    const outcome = await sealInvestigation(testDb(), s.investigationId, await hashAccessToken(s.inv.accessToken), new Date().toISOString());
    expect(outcome.sealed).toBe(true);
    await expectDead(s);
  });

  it('the investigation is purged', async () => {
    const s = await setup('attribution');
    await purgeInvestigation(testDb(), env.ARCHIVE, s.investigationId, await hashAccessToken(s.inv.accessToken));
    expect(await handoffRows('investigation_id', s.investigationId)).toBe(0);
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.blob, s.scope)).rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
  });

  it('a sealed investigation refuses the open even if its salt row survives', async () => {
    const s = await setup('ingest');
    await testDb().prepare("UPDATE investigations SET status = 'sealed' WHERE id = ?").bind(s.investigationId).run();
    expect(await handoffRows('job_id', s.jobId)).toBe(1);
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.blob, s.scope)).rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
  });

  it('a job that ends on a path with no hook is refused at once and swept later', async () => {
    const s = await setup('ingest');
    await testDb().prepare("UPDATE ingest_jobs SET status = 'failed' WHERE job_id = ?").bind(s.jobId).run();
    // Before the sweep: the row is there, the status check refuses.
    expect(await handoffRows('job_id', s.jobId)).toBe(1);
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.blob, s.scope)).rejects.toBeInstanceOf(WorkflowHandoffInactiveError);
    await deleteEndedWorkflowKeyHandoffs(testDb());
    expect(await handoffRows('job_id', s.jobId)).toBe(0);
  });

  it('the recovery sweep deletes the salt of a job it fails', async () => {
    const s = await setup('ingest');
    await testDb().prepare("UPDATE ingest_jobs SET status = 'queued', created_at = '2000-01-01T00:00:00.000Z' WHERE job_id = ?")
      .bind(s.jobId).run();
    await recoverStalledJobs(testDb());
    expect(await handoffRows('job_id', s.jobId)).toBe(0);
  });

  it('the sweep keeps the salt of a running job', async () => {
    const s = await setup('ingest');
    await deleteEndedWorkflowKeyHandoffs(testDb());
    expect(await handoffRows('job_id', s.jobId)).toBe(1);
    await openWorkflowKeyHandoff(testDb(), SECRET, s.blob, s.scope);
  });

  it('a holder of the blob and every Worker secret cannot get the key after the job ends', async () => {
    const s = await setup('ingest');
    await completeIngestJob(testDb(), s.jobId, []);
    // The attacker also plants a new row with a salt of their choosing. It cannot be the original one.
    await testDb().prepare(
      `INSERT INTO workflow_key_handoffs (job_id, investigation_id, workflow_kind, job_salt, created_at)
       VALUES (?, ?, 'ingest', ?, ?)`
    ).bind(s.jobId, s.investigationId, 'A'.repeat(43), new Date().toISOString()).run();
    await testDb().prepare("UPDATE ingest_jobs SET status = 'running' WHERE job_id = ?").bind(s.jobId).run();
    await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.blob, s.scope)).rejects.toThrow();
  });

  it('a seal refuses a new handoff and writes no row', async () => {
    const s = await setup('ingest');
    await sealInvestigation(testDb(), s.investigationId, await hashAccessToken(s.inv.accessToken), new Date().toISOString());
    const jobB = uid('jobB');
    await addJob('ingest', s.investigationId, jobB);
    await expect(
      createWorkflowKeyHandoff(testDb(), SECRET, s.inv.accessToken, { investigationId: s.investigationId, jobId: jobB, kind: 'ingest' })
    ).rejects.toThrow('not active');
    expect(await handoffRows('job_id', jobB)).toBe(0);
  });
});

describe('F1: the live check reads the origin, never a cacheable plain SELECT', () => {
  /** Records every statement with whether it ran inside withTransaction. */
  function recordingDb() {
    const log: { sql: string; inTx: boolean }[] = [];
    let depth = 0;
    const real = testDb();
    const db: DatabaseClient = {
      // Every statement on the OUTER client is outside a transaction, even while one is open.
      prepare: (sql) => {
        log.push({ sql, inTx: false });
        return real.prepare(sql);
      },
      withTransaction: (run) =>
        real.withTransaction((tx) => {
          depth++;
          const done = () => { depth--; };
          const p = run({
            ...tx,
            prepare: (sql: string) => {
              log.push({ sql, inTx: true });
              return tx.prepare(sql);
            },
          });
          return p.then((v) => { done(); return v; }, (e) => { done(); throw e; });
        }),
    };
    return { db, log };
  }

  it('the salt SELECT of an open runs inside a transaction', async () => {
    const s = await setup('ingest');
    const { db, log } = recordingDb();
    await openWorkflowKeyHandoff(db, SECRET, s.blob, s.scope);
    const reads = log.filter((e) => e.sql.includes('workflow_key_handoffs') && e.sql.includes('job_salt'));
    expect(reads.length).toBe(1);
    expect(reads.every((e) => e.inTx)).toBe(true);
  });

  it('the in-transaction variant reads inside the caller transaction', async () => {
    const s = await setup('ingest');
    const key = await testDb().withTransaction((tx) =>
      openWorkflowKeyHandoffInTransaction(tx, SECRET, s.blob, s.scope)
    );
    await expectsInvestigationKey(key, s.inv.accessToken, s.investigationId);
  });
});

describe('B1 carry-over: the in-transaction open takes a real transaction handle', () => {
  it('refuses a plain client in place of the transaction handle', async () => {
    const s = await setup('ingest');
    await expect(
      openWorkflowKeyHandoffInTransaction(testDb() as never, SECRET, s.blob, s.scope)
    ).rejects.toThrow('transaction handle');
    // The same call on the handle of withTransaction works.
    await testDb().withTransaction((tx) => openWorkflowKeyHandoffInTransaction(tx, SECRET, s.blob, s.scope));
  });

  it('a read sent on the outer client inside withTransaction is logged as outside it (the recorder can fail)', async () => {
    const s = await setup('ingest');
    const { db, log } = (() => {
      const log: { sql: string; inTx: boolean }[] = [];
      const real = testDb();
      const db: DatabaseClient = {
        prepare: (sql) => { log.push({ sql, inTx: false }); return real.prepare(sql); },
        withTransaction: (run) => real.withTransaction((tx) => run(tx)),
      };
      return { db, log };
    })();
    await db.withTransaction(async () => {
      await db.prepare('SELECT job_salt FROM workflow_key_handoffs WHERE job_id = ?').bind(s.jobId).first();
    });
    expect(log.filter((e) => e.sql.includes('job_salt')).every((e) => !e.inTx)).toBe(true);
    expect(log).toHaveLength(1);
  });

  it('create refuses a job that is not queued or running, or does not exist', async () => {
    const investigationId = uid('wfh-job');
    const inv = await createInvestigation(testDb(), { id: investigationId, encrypted: true });
    const ended = uid('ended');
    await addJob('attribution', investigationId, ended, 'completed');
    const scope = { investigationId, jobId: ended, kind: 'attribution' as const };
    await expect(createWorkflowKeyHandoff(testDb(), SECRET, inv.accessToken, scope)).rejects.toThrow('not active');
    await expect(createWorkflowKeyHandoff(testDb(), SECRET, inv.accessToken, { ...scope, jobId: uid('none') })).rejects.toThrow('not active');
    expect(await handoffRows('investigation_id', investigationId)).toBe(0);
  });

  it('an unknown or inherited kind throws before any SQL', async () => {
    const s = await setup('ingest');
    for (const kind of ['constructor', 'toString', '__proto__']) {
      await expect(openWorkflowKeyHandoff(testDb(), SECRET, s.blob, { ...s.scope, kind: kind as never })).rejects.toThrow('Unknown workflow kind');
      await expect(createWorkflowKeyHandoff(testDb(), SECRET, s.inv.accessToken, { ...s.scope, kind: kind as never })).rejects.toThrow('Unknown workflow kind');
    }
  });

  it('refuses a wrapping secret shorter than 32 characters', async () => {
    const s = await setup('ingest');
    await expect(openWorkflowKeyHandoff(testDb(), 'x'.repeat(31), s.blob, s.scope)).rejects.toThrow('WORKFLOW_HANDOFF_SECRET');
  });

  it('FOR SHARE on the create gate: a seal that commits while the create waits refuses it, at READ COMMITTED', async () => {
    const s = await setup('ingest');
    const jobB = uid('jobB');
    await addJob('ingest', s.investigationId, jobB);
    let outcome!: Promise<unknown>;
    await testDb().withTransaction(async (tx) => {
      await tx.prepare('SELECT id FROM investigations WHERE id = ? FOR UPDATE').bind(s.investigationId).first();
      outcome = withDatabaseConnection(testDb(), async (scoped) => {
        await scoped.prepare('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED').run();
        return createWorkflowKeyHandoff(scoped, SECRET, s.inv.accessToken, {
          investigationId: s.investigationId, jobId: jobB, kind: 'ingest',
        });
      }).then(() => 'created', (e: unknown) => e);
      await new Promise((r) => setTimeout(r, 400)); // the create is now waiting on the row lock
      await tx.prepare("UPDATE investigations SET status = 'sealed' WHERE id = ?").bind(s.investigationId).run();
      await tx.prepare('DELETE FROM workflow_key_handoffs WHERE investigation_id = ?').bind(s.investigationId).run();
    });
    const result = await outcome;
    expect(result).not.toBe('created');
    expect(String((result as Error).message)).toContain('not active');
    expect(await handoffRows('investigation_id', s.investigationId)).toBe(0);
  });
});

describe('N2: a repeated seal runs the delete again', () => {
  it('a salt row that appears after the first seal is deleted by the second seal', async () => {
    const s = await setup('ingest');
    const hash = await hashAccessToken(s.inv.accessToken);
    expect((await sealInvestigation(testDb(), s.investigationId, hash, new Date().toISOString())).sealed).toBe(true);
    expect(await handoffRows('investigation_id', s.investigationId)).toBe(0);
    // Plant a row as if a stray write landed after the first seal.
    await testDb().prepare(
      `INSERT INTO workflow_key_handoffs (job_id, investigation_id, workflow_kind, job_salt, created_at)
       VALUES (?, ?, 'ingest', ?, ?)`
    ).bind(s.jobId, s.investigationId, 'B'.repeat(43), new Date().toISOString()).run();
    expect(await handoffRows('investigation_id', s.investigationId)).toBe(1);
    const again = await sealInvestigation(testDb(), s.investigationId, hash, new Date().toISOString());
    expect(again.sealed).toBe(false);
    expect(again.status).toBe('sealed');
    expect(await handoffRows('investigation_id', s.investigationId)).toBe(0);
  });
});

/** Run `before` once, just ahead of the first statement in a transaction that matches `pattern`. */
function pausingAt(db: DatabaseClient, pattern: RegExp, before: () => Promise<void>): DatabaseClient {
  let fired = false;
  return {
    prepare: (sql) => db.prepare(sql),
    withTransaction: (run) => db.withTransaction((tx) => run({
      ...tx,
      prepare: (sql: string) => {
        const statement = tx.prepare(sql);
        if (fired || !pattern.test(sql)) return statement;
        fired = true;
        return {
          bind: (...args: unknown[]) => ({
            run: async () => { await before(); return statement.bind(...args).run(); },
          }),
        } as never;
      },
    })),
  };
}

/** True when some transaction waits for a row lock on this job table. */
async function lockWaitOn(table: string): Promise<boolean> {
  // Not information_schema.innodb_trx: its cache does not refresh under a fast poll.
  const row = await testDb().prepare(
    `SELECT COUNT(*) AS c FROM performance_schema.data_lock_waits w
       JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
      WHERE l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = ?`
  ).bind(table).first<{ c: number }>();
  return Number(row?.c) > 0;
}

describe('#555: the salt sweep and a completing job, on two connections', () => {
  it.each(['ingest', 'attribution'] as const)('%s: the job completes while the sweep runs, with no deadlock', async (kind) => {
    const s = await setup(kind);
    let sweep: Promise<unknown> | undefined;
    let settled = false;
    // The completion holds the job row. Run the sweep now, and go on when the
    // sweep has ended or MySQL reports that it waits.
    const db = pausingAt(testDb(), /DELETE FROM workflow_key_handoffs/, async () => {
      sweep = deleteEndedWorkflowKeyHandoffs(testDb()).then(() => null, (err) => err)
        .finally(() => { settled = true; });
      for (let i = 0; i < 300 && !settled && !(await lockWaitOn(`${kind}_jobs`)); i++) {
        await new Promise((done) => setTimeout(done, 10));
      }
    });
    const completion = db.withTransaction(async (tx) => {
      if (kind === 'ingest') {
        await completeIngestJob(tx, s.jobId, [], true, { investigationId: s.investigationId, containerName: 'wf' });
      } else {
        await completeAttributionJob(tx, s.jobId, 1, 'wf', s.investigationId);
      }
    }).then(() => null, (err) => err);
    const completionError = await completion as { code?: string } | null;
    const sweepError = await sweep as { code?: string } | null;
    expect([completionError?.code ?? null, sweepError?.code ?? null]).toEqual([null, null]);
    expect(await handoffRows('job_id', s.jobId)).toBe(0);
  });
});

/** Count the single-salt deletes of one sweep, and add `extraIds` to each read of job ids. */
function watched(db: DatabaseClient, extraIds: string[] = []) {
  const seen = { reads: 0, deletes: [] as string[] };
  const client: DatabaseClient = {
    prepare: (sql) => db.prepare(sql),
    withTransaction: (run) => db.withTransaction((tx) => run({
      ...tx,
      prepare: (sql: string) => {
        const statement = tx.prepare(sql);
        if (/^DELETE FROM workflow_key_handoffs/.test(sql)) {
          return {
            bind: (...args: unknown[]) => {
              seen.deletes.push(String(args[0]));
              return statement.bind(...args);
            },
          } as never;
        }
        if (!/ORDER BY h\.created_at/.test(sql)) return statement;
        return {
          bind: (...args: unknown[]) => ({
            all: async () => {
              const read = await statement.bind(...args).all();
              seen.reads += 1;
              return { ...read, results: [...extraIds.map((job_id) => ({ job_id })), ...(read.results ?? [])] };
            },
          }),
        } as never;
      },
    })),
  };
  return { client, seen };
}

async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(resolve, ms, false); });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

describe('#555: what the salt sweep deletes and what it waits for', () => {
  it.each(['ingest', 'attribution'] as const)('%s: a held live job with a salt does not stop the sweep', async (kind) => {
    const live = await setup(kind);
    const ended = await setup(kind);
    await testDb().prepare(`UPDATE ${kind}_jobs SET status = 'failed' WHERE job_id = ?`).bind(ended.jobId).run();
    const locked = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const holder = testDb().withTransaction(async (tx) => {
      await tx.prepare(`SELECT job_id FROM ${kind}_jobs WHERE job_id = ? FOR UPDATE`).bind(live.jobId).all();
      locked.resolve();
      await held.promise;
    });
    await Promise.race([locked.promise, holder]);
    const sweep = deleteEndedWorkflowKeyHandoffs(testDb());
    const inTime = await settlesWithin(sweep, 5000);
    held.resolve();
    await Promise.all([holder, sweep]);
    expect(inTime).toBe(true);
    expect(await handoffRows('job_id', ended.jobId)).toBe(0);
    expect(await handoffRows('job_id', live.jobId)).toBe(1);
  }, 20_000);

  it.each(['queued', 'running'])('keeps the salt of a live %s job, and drops it past the age limit', async (status) => {
    const s = await setup('ingest');
    await testDb().prepare('UPDATE ingest_jobs SET status = ? WHERE job_id = ?').bind(status, s.jobId).run();
    await deleteEndedWorkflowKeyHandoffs(testDb());
    expect(await handoffRows('job_id', s.jobId)).toBe(1);
    // Age this salt only. A later `now` for the sweep would delete the salts of other test files.
    await testDb().prepare('UPDATE workflow_key_handoffs SET created_at = ? WHERE job_id = ?')
      .bind(new Date(Date.now() - HANDOFF_MAX_AGE_MS - 60_000).toISOString(), s.jobId).run();
    await deleteEndedWorkflowKeyHandoffs(testDb());
    expect(await handoffRows('job_id', s.jobId)).toBe(0);
  });

  // No code path makes an ended job live again. The read of job ids is made to return a live job,
  // as if the job changed state after the read. The second check must keep its salt. A live job is
  // used so that sweeps of other test files cannot change the result.
  it('checks each salt again after the read of job ids', async () => {
    const s = await setup('ingest');
    const { client, seen } = watched(testDb(), [s.jobId]);
    await deleteEndedWorkflowKeyHandoffs(client);
    expect(seen.reads).toBeGreaterThan(0);
    expect(seen.deletes).not.toContain(s.jobId);
    expect(await handoffRows('job_id', s.jobId)).toBe(1);
  });

  it('deletes at most one batch for each kind in a run, and later runs take the rest', async () => {
    const investigationId = uid('wfh-backlog');
    await createInvestigation(testDb(), { id: investigationId, encrypted: true });
    const total = 2 * HANDOFF_SWEEP_BATCH_SIZE + 5;
    // Salts of jobs that do not exist: nothing needs them. The date puts them last, so a sweep of
    // another test file takes the salts of its own tests before these.
    await testDb().prepare(
      `INSERT INTO workflow_key_handoffs (job_id, investigation_id, workflow_kind, job_salt, created_at)
       VALUES ${Array.from({ length: total }, () => "(?, ?, 'ingest', 'salt', '9999-01-01T00:00:00.000Z')").join(', ')}`
    ).bind(...Array.from({ length: total }, () => [uid('backlog'), investigationId]).flat()).run();
    const { client, seen } = watched(testDb());
    // One batch of each kind at most. Salts of other test files can be in the total.
    expect(await deleteEndedWorkflowKeyHandoffs(client)).toBeLessThanOrEqual(2 * HANDOFF_SWEEP_BATCH_SIZE);
    expect(seen.deletes.filter((id) => id.startsWith('backlog-')).length).toBeLessThanOrEqual(HANDOFF_SWEEP_BATCH_SIZE);
    for (let run = 0; run < 20 && await handoffRows('investigation_id', investigationId) > 0; run++) {
      await deleteEndedWorkflowKeyHandoffs(testDb());
    }
    expect(await handoffRows('investigation_id', investigationId)).toBe(0);
  }, 30_000);

  // The read of job ids and the second check are made to give fixed ids, so that sweeps of other
  // test files cannot change the result. The transactions and the deletes run on MySQL.
  it('tries each salt of a kind when a delete fails, and throws the first error', async () => {
    const ids = { ingest: ['fault-a', 'fault-b', 'fault-c'], attribution: ['fault-d'] };
    const faults: Record<string, string> = { 'fault-a': 'ER_FIRST', 'fault-b': 'ER_LATER' };
    const tried: string[] = [];
    const real = testDb();
    const client: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: (run) => real.withTransaction((tx) => run({
        ...tx,
        prepare: (sql: string) => {
          const statement = tx.prepare(sql);
          if (/^DELETE FROM workflow_key_handoffs/.test(sql)) {
            return {
              bind: (id: string) => ({
                run: async () => {
                  tried.push(id);
                  if (faults[id]) throw Object.assign(new Error(`collected-value ${id}`), { code: faults[id] });
                  return statement.bind(id).run();
                },
              }),
            } as never;
          }
          if (/ORDER BY h\.created_at/.test(sql)) {
            return {
              bind: (kind: keyof typeof ids) => ({ all: async () => ({ results: ids[kind].map((job_id) => ({ job_id })) }) }),
            } as never;
          }
          if (/WHERE h\.job_id = \?/.test(sql)) {
            return { bind: (job_id: string) => ({ first: async () => ({ job_id }) }) } as never;
          }
          return statement;
        },
      })),
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(deleteEndedWorkflowKeyHandoffs(client)).rejects.toMatchObject({ code: 'ER_FIRST' });
      expect(tried).toEqual([...ids.ingest, ...ids.attribution]);
      const logged = JSON.stringify(error.mock.calls);
      expect(error.mock.calls).toHaveLength(1);
      expect(logged).toContain('ER_LATER');
      expect(logged).not.toContain('collected-value');
    } finally {
      error.mockRestore();
    }
  });
});

describe('#555: a seal does not stop a new key salt while it reads the manifest', () => {
  it('a salt of another investigation is written during the read', async () => {
    const db = testDb();
    // Two ids that sort next to each other: the second one gets no salt, so a
    // delete by its id locks the gap where the salt of the first one goes.
    const prefix = uid('seal-gap');
    const other = await createInvestigation(db, { id: `${prefix}-a` });
    const sealed = await createInvestigation(db, { id: `${prefix}-b` });
    const jobId = uid('job');
    await addJob('ingest', other.id, jobId, 'queued');

    const reading = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const archive = {
      get: async () => {
        reading.resolve();
        await finish.promise;
        return null;
      },
    } as unknown as R2Bucket;
    const seal = sealInvestigation(db, sealed.id, await hashAccessToken(sealed.accessToken),
      new Date().toISOString(), { archive });
    await reading.promise;
    const salt = createWorkflowKeyHandoff(db, SECRET, other.accessToken,
      { investigationId: other.id, jobId, kind: 'ingest' });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      expect(await Promise.race([
        salt.then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(resolve, 2_000, false); }),
      ])).toBe(true);
    } finally {
      clearTimeout(timer);
      finish.resolve();
      await seal;
      await salt;
    }
    expect((await seal).sealed).toBe(true);
  }, 30_000);
});
