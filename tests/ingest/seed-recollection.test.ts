/**
 * A second collection of accounts that are already active seeds (#574).
 *
 * A duplicate INSERT on uniq_active_seed leaves an exclusive lock on the end
 * gap of seed_accounts PRIMARY. Two ingests of different investigations that
 * each send two of them can deadlock. This file has its own database, so that
 * no other test holds or waits for a lock here. Synthetic data only.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseClient } from '../../implementation/db';
import { registerIngestSeeds } from '../../implementation/ingest/register-seeds';
import { hashAccessToken } from '../../implementation/investigations/access';
import { insertSeedIfActive, softDeleteSeedIfActive } from '../../implementation/investigations/write-guard';
import { createInvestigation } from '../helpers/db';
import { applyTestSchema, testMysqlUrl } from '../helpers/mysql';
import { testDb } from '../helpers/test-env';

const sharedUrl = process.env.TEST_MYSQL_URL;
beforeAll(async () => {
  const url = new URL(testMysqlUrl());
  url.pathname = `${url.pathname}_seeds`;
  process.env.TEST_MYSQL_URL = url.toString();
  await applyTestSchema();
}, 60_000);
afterAll(() => {
  if (sharedUrl === undefined) delete process.env.TEST_MYSQL_URL;
  else process.env.TEST_MYSQL_URL = sharedUrl;
});

interface Owner {
  id: string;
  hash: string;
}

async function investigation(): Promise<Owner> {
  const { id, accessToken } = await createInvestigation(testDb(), { id: `seed-again-${crypto.randomUUID()}` });
  return { id, hash: await hashAccessToken(accessToken) };
}

/** Register as an ingest does: one transaction, under the investigation lock. */
function register(owner: Owner, handles: string[], db: DatabaseClient = testDb()) {
  return registerIngestSeeds(db, handles, {
    investigationId: owner.id,
    platform: 'twitter',
    basisStatement: 'synthetic',
    now: new Date().toISOString(),
    expectedAccessTokenHash: owner.hash,
  });
}

async function activeSeeds(owner: Owner): Promise<number> {
  const row = await testDb().prepare(
    'SELECT COUNT(*) AS c FROM seed_accounts WHERE investigation_id = ? AND removed_at IS NULL'
  ).bind(owner.id).first<{ c: number }>();
  return Number(row?.c);
}

/** A client that keeps the text of each statement of its transactions. */
function recording(statements: string[]): DatabaseClient {
  const db = testDb();
  return {
    prepare: (sql) => db.prepare(sql),
    withTransaction: (run) => db.withTransaction((tx) => run({
      ...tx,
      prepare: (sql) => {
        statements.push(sql);
        return tx.prepare(sql);
      },
    })),
  };
}

const seedInserts = (statements: string[]) => statements.filter((sql) => sql.includes('INSERT INTO seed_accounts'));

/** A client whose transaction stays open after its statements until `release` settles. */
function held(done: () => void, release: Promise<void>): DatabaseClient {
  const db = testDb();
  return {
    prepare: (sql) => db.prepare(sql),
    withTransaction: (run) => db.withTransaction(async (tx) => {
      const result = await run(tx);
      done();
      await release;
      return result;
    }),
  };
}

/** Lock requests of this database that wait. */
async function waitingLocks(): Promise<number> {
  const row = await testDb().prepare(
    `SELECT COUNT(*) AS c FROM performance_schema.data_locks
     WHERE OBJECT_SCHEMA = DATABASE() AND LOCK_STATUS = 'WAITING'`
  ).first<{ c: number }>();
  return Number(row?.c);
}

async function activeAccounts(owner: Owner): Promise<string[]> {
  const rows = await testDb().prepare(
    'SELECT account_identifier AS a FROM seed_accounts WHERE investigation_id = ? AND removed_at IS NULL ORDER BY 1'
  ).bind(owner.id).all<{ a: string }>();
  return (rows.results ?? []).map((row) => row.a);
}

describe('#574: a second registration of active seeds', () => {
  it('a seed delete and a seed add wait for the registration that holds the investigation', async () => {
    const owner = await investigation();
    await register(owner, ['alpha_synth', 'beta_synth']);
    const seed = { investigationId: owner.id, platform: 'twitter', now: new Date().toISOString() };
    await softDeleteSeedIfActive(testDb(), { ...seed, account: 'beta_synth', reason: 'synthetic' });

    let release = () => {};
    let locked = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    const holding = new Promise<void>((resolve) => { locked = resolve; });
    const registration = register(owner, ['alpha_synth', 'gamma_synth'], held(locked, released));
    await holding;

    let settled = 0;
    const track = <T>(write: Promise<T>) => write.finally(() => { settled++; });
    const removal = track(softDeleteSeedIfActive(testDb(), { ...seed, account: 'alpha_synth', reason: 'synthetic' }));
    const addition = track(insertSeedIfActive(testDb(), {
      ...seed, account: 'beta_synth', basis: 'synthetic', addedBy: 'test', isControl: 0,
    }));
    let waiting = 0;
    while (waiting < 2 && settled === 0) waiting = await waitingLocks();
    const whileHeld = { waiting, settled };
    release();

    expect(whileHeld).toEqual({ waiting: 2, settled: 0 });
    expect(await registration).toBe(1);
    expect(await removal).toBe(1);
    expect(await addition).toBe(true);
    expect(await activeAccounts(owner)).toEqual(['beta_synth', 'gamma_synth']);
  });

  it('sends no insert', async () => {
    const owner = await investigation();
    expect(await register(owner, ['alpha_synth', 'beta_synth'])).toBe(2);
    const statements: string[] = [];

    expect(await register(owner, ['alpha_synth', 'beta_synth'], recording(statements))).toBe(0);

    expect(seedInserts(statements)).toEqual([]);
    expect(await activeSeeds(owner)).toBe(2);
  });

  it('sends one insert for two spellings that the collation finds equal', async () => {
    const owner = await investigation();
    const statements: string[] = [];

    expect(await register(owner, ['alpha_synth', 'ALPHA_SYNTH'], recording(statements))).toBe(1);

    expect(seedInserts(statements)).toHaveLength(1);
    expect(await activeSeeds(owner)).toBe(1);
  });

  it('registers a removed seed again', async () => {
    const owner = await investigation();
    await register(owner, ['alpha_synth']);
    await testDb().prepare(
      "UPDATE seed_accounts SET removed_at = 'synthetic' WHERE investigation_id = ?"
    ).bind(owner.id).run();

    expect(await register(owner, ['alpha_synth'])).toBe(1);
    expect(await activeSeeds(owner)).toBe(1);
  });

  // With the duplicate inserts, about one transaction in four of each round
  // failed with ER_LOCK_DEADLOCK (MySQL 8.4).
  it('does not deadlock with other investigations', async () => {
    const owners: Owner[] = [];
    for (let i = 0; i < 8; i++) {
      owners.push(await investigation());
      await register(owners[i], ['alpha_synth', 'beta_synth']);
    }

    for (let round = 0; round < 15; round++) {
      const results = await Promise.all(owners.map((owner) => register(owner, ['alpha_synth', 'beta_synth'])));
      expect(results).toEqual(owners.map(() => 0));
    }
  }, 30_000);
});
