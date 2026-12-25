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

describe('#574: a second registration of active seeds', () => {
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
