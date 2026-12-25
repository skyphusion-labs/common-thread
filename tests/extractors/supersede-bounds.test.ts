/**
 * The supersede step of a run completion with many unread accounts (#553).
 *
 * This file has its own database, because one test changes the collation of the
 * feature account columns.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  beginKeyedExtractorRun,
  completeExtractorRun,
  type UnreadAccount,
} from '../../implementation/extractors/run-record';
import { createInvestigation } from '../helpers/db';
import { applyTestSchema, testMysqlUrl } from '../helpers/mysql';
import { testDb } from '../helpers/test-env';

/** The stated table collation, and the one of databases made before it (#536). */
const STATED = 'utf8mb4_0900_ai_ci';
const sharedUrl = process.env.TEST_MYSQL_URL;
beforeAll(async () => {
  const url = new URL(testMysqlUrl());
  url.pathname = `${url.pathname}_supersede`;
  process.env.TEST_MYSQL_URL = url.toString();
  await applyTestSchema();
  await setCollation(STATED);
}, 60_000);
afterAll(() => {
  if (sharedUrl === undefined) delete process.env.TEST_MYSQL_URL;
  else process.env.TEST_MYSQL_URL = sharedUrl;
});

async function setCollation(collation: string): Promise<void> {
  for (const [table, columns] of [
    ['account_features', ['account_identifier']],
    ['pair_features', ['account_a', 'account_b']],
    ['event_features', ['account_identifier']],
  ] as const) {
    await testDb().prepare(
      `ALTER TABLE ${table} ${columns.map((c) => `MODIFY ${c} VARCHAR(255) CHARACTER SET utf8mb4 COLLATE ${collation} NOT NULL`).join(', ')}`
    ).run();
  }
}

const STEP = 'extract 0:twitter:fixture';

/** Attempt 1 wrote one row of each feature table for each name. Returns attempt 2. */
async function twoAttempts(names: string[]) {
  const db = testDb();
  const investigationId = `supersede-${crypto.randomUUID()}`;
  await createInvestigation(db, { id: investigationId });
  const ingestJobId = `job_${crypto.randomUUID()}`;
  await db.prepare(
    "INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at) VALUES (?, ?, 'twitter', 'running', ?)"
  ).bind(ingestJobId, investigationId, new Date().toISOString()).run();
  const run = { investigationId, ingestJobId, stepKey: STEP, extractorName: 'fixture', extractorVersion: '1',
    manifestHash: 'fixture', startedAt: new Date().toISOString() };
  const first = await beginKeyedExtractorRun(db, run);
  const now = new Date().toISOString();
  for (const name of names) {
    await db.prepare(
      `INSERT INTO account_features (investigation_id, platform, account_identifier, feature_category, feature_name,
         feature_value_numeric, extractor_name, extractor_version, extracted_at, extractor_run_id)
       VALUES (?, 'twitter', ?, 'c', 'n', 1, 'fixture', '1', ?, ?)`
    ).bind(investigationId, name, now, first.id).run();
    // The listed account is on the second side of the pair.
    await db.prepare(
      `INSERT INTO pair_features (investigation_id, platform_a, account_a, platform_b, account_b, feature_category,
         feature_name, feature_value_numeric, extractor_name, extractor_version, extracted_at, extractor_run_id)
       VALUES (?, 'bluesky', '!other', 'twitter', ?, 'c', 'n', 1, 'fixture', '1', ?, ?)`
    ).bind(investigationId, name, now, first.id).run();
    await db.prepare(
      `INSERT INTO event_features (investigation_id, platform, account_identifier, event_type, event_timestamp,
         extractor_name, extractor_version, extracted_at, extractor_run_id)
       VALUES (?, 'twitter', ?, 'reply', ?, 'fixture', '1', ?, ?)`
    ).bind(investigationId, name, now, now, first.id).run();
  }
  const second = await beginKeyedExtractorRun(db, run);
  const complete = (unread: UnreadAccount[]) => completeExtractorRun(db, {
    id: second.id, investigationId, ingestJobId, inputCount: 1, outputCount: 0, unread,
  });
  const active = async () => {
    const rows: Record<string, string[]> = {};
    for (const [table, column] of [
      ['account_features', 'account_identifier'], ['pair_features', 'account_b'], ['event_features', 'account_identifier'],
    ]) {
      const { results } = await db.prepare(
        `SELECT ${column} AS name FROM ${table} WHERE extractor_run_id = ? AND superseded_at IS NULL ORDER BY id`
      ).bind(first.id).all<{ name: string }>();
      rows[table] = (results ?? []).map((r) => r.name);
    }
    return rows;
  };
  const message = async () => (await db.prepare('SELECT status, error_message FROM extractor_runs WHERE id = ?')
    .bind(second.id).first<{ status: string; error_message: string }>())!;
  return { complete, active, message };
}

const all = (names: string[]) => ({ account_features: names, pair_features: names, event_features: names });
const unread = (accounts: string[]): UnreadAccount[] => accounts.map((account) => ({ platform: 'twitter', account }));
const filler = (count: number) => Array.from({ length: count }, (_, i) => `filler-${i}`);

describe('#553: more unread accounts than one statement takes', () => {
  // 'Carol' is in the first part of the list and 'alice' is in a later one.
  const list = unread(['Carol', ...filler(2_500), 'alice']);

  it.each([STATED, 'utf8mb4_unicode_ci'])('%s: keeps the rows of an unread account of every part, and counts them once', async (collation) => {
    await setCollation(collation);
    const f = await twoAttempts(['Carol', 'Alice', 'bob']);
    // 'Carol' again, in another part: its rows are still counted once.
    await f.complete([...list, ...unread(['CAROL'])]);
    expect(await f.active()).toEqual(all(['Carol', 'Alice']));
    expect(await f.message()).toEqual({
      status: 'partial',
      error_message: expect.stringContaining('; 6 feature row(s) of earlier attempts kept'),
    });
  });

  it('completes with more unread accounts than one statement can name', async () => {
    // The pair statement names each account twice: 130,000 names of 255
    // characters are more than max_allowed_packet (64 MiB).
    const long = Array.from({ length: 130_000 }, (_, i) => String(i).padStart(255, 'x'));
    const f = await twoAttempts([long[129_999], 'bob']);
    await f.complete(unread(long));
    expect(await f.active()).toEqual(all([long[129_999]]));
  }, 240_000);

  it('a case-sensitive column decides the other way', async () => {
    await setCollation('utf8mb4_bin');
    try {
      const f = await twoAttempts(['Carol', 'Alice', 'bob']);
      await f.complete(list);
      expect(await f.active()).toEqual(all(['Carol']));
    } finally {
      await setCollation(STATED);
    }
  });
});
