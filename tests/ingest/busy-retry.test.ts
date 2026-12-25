/**
 * An ingest whose manifest append passes its time limit (paper §3.1, §3.1.1),
 * and writes that meet a MySQL lock wait timeout or a deadlock. The answer is
 * 503 busy_retry. Synthetic data.
 *
 * This file has its own database, because it creates and drops triggers. That
 * DDL locks a whole table against the statements of every other file (#573).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import worker, { type Env } from '../../implementation/workers/index';
import { ManifestStore } from '../../implementation/archive/manifest';
import { investigationManifestPath } from '../../implementation/archive/paths';
import { createInvestigation } from '../helpers/db';
import { fakeCoordinatorNamespace, gatedBucket } from '../helpers/fake-coordinator';
import { applyTestSchema, testMysqlConfig, testMysqlUrl } from '../helpers/mysql';
import { env, testDb } from '../helpers/test-env';

const sharedUrl = process.env.TEST_MYSQL_URL;
beforeAll(async () => {
  const url = new URL(testMysqlUrl());
  url.pathname = `${url.pathname}_busy_retry`;
  process.env.TEST_MYSQL_URL = url.toString();
  await applyTestSchema();
  // `env` read the URL when it was imported, so point the Worker here too.
  env.DB = { ...env.DB, database: testMysqlConfig().database, connectionString: testMysqlUrl() } as Hyperdrive;
}, 60_000);
afterAll(() => {
  if (sharedUrl === undefined) delete process.env.TEST_MYSQL_URL;
  else process.env.TEST_MYSQL_URL = sharedUrl;
});

// The inline ingest bound is 10 s and no setting changes it.
const PAST_THE_BOUND_MS = 40_000;

// Two accounts act on the same two posts, so the ingest writes event and pair rows.
const payload = ['alpha_synth', 'beta_synth'].flatMap((userName, account) =>
  [1, 2].map((n) => ({
    id: `${account + 1}00${n}`,
    text: `RT @target_synth: synthetic post ${n}`,
    createdAt: `2026-01-05T1${n}:0${account}:00.000Z`,
    url: `https://x.com/${userName}/status/${account + 1}00${n}`,
    author: { userName },
    retweeted_status: { id_str: `900${n}`, user: { screen_name: 'target_synth' } },
  }))
);

async function upload(investigationId: string, accessToken: string, workerEnv: Env = env): Promise<Response> {
  return worker.fetch(
    new Request(`http://local/investigations/${investigationId}/ingest/apify-twitter`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    workerEnv
  );
}

async function lines(investigationId: string) {
  return new ManifestStore({ bucket: env.ARCHIVE, investigationId }).list();
}

async function jobs(investigationId: string) {
  const rows = await testDb()
    .prepare('SELECT job_id, status FROM ingest_jobs WHERE investigation_id = ?')
    .bind(investigationId)
    .all<{ job_id: string; status: string }>();
  return rows.results!;
}

/** Active feature rows without ids, run ids and write times. */
async function activeRows(investigationId: string) {
  const read = async (table: string, columns: string) => {
    const rows = await testDb()
      .prepare(`SELECT ${columns} FROM ${table} WHERE investigation_id = ? AND superseded_at IS NULL`)
      .bind(investigationId)
      .all<Record<string, unknown>>();
    return rows.results!
      // The collection window is the time of the manifest line the event came from.
      .map((row) => JSON.stringify(row).replace(/,?\\?"collection_window\\?":\\?"[^"\\]*\\?"/g, ''))
      .sort();
  };
  return {
    account: await read('account_features', 'platform, account_identifier, feature_name, feature_value_text, feature_value_numeric, feature_value_json'),
    event: await read('event_features', 'platform, account_identifier, event_type, event_timestamp, event_data_json'),
    pair: await read('pair_features', 'account_a, account_b, feature_name, feature_value_text, feature_value_numeric, feature_value_json'),
  };
}

/** Feature rows after one ingest of the payload, in an investigation of its own. */
async function rowsOfOneIngest() {
  const control = await createInvestigation(testDb(), { id: `busy-control-${crypto.randomUUID()}` });
  expect((await upload(control.id, control.accessToken)).status).toBe(200);
  const rows = await activeRows(control.id);
  expect(rows.event.length).toBeGreaterThan(0);
  expect(rows.pair.length).toBeGreaterThan(0);
  return rows;
}

/**
 * Make the server answer one errno to one write of one investigation. The
 * trigger gives the number that the real driver reports, with no wait and no
 * second connection.
 */
async function withWriteError<T>(
  errno: number,
  write: 'INSERT' | 'UPDATE',
  table: 'seed_accounts' | 'account_features' | 'extractor_runs',
  investigationId: string,
  run: () => Promise<T>,
  only = 'TRUE'
): Promise<T> {
  const trigger = `write_error_${crypto.randomUUID().replaceAll('-', '')}`;
  await testDb().prepare(
    `CREATE TRIGGER ${trigger} BEFORE ${write} ON ${table} FOR EACH ROW
     BEGIN
       IF NEW.investigation_id = '${investigationId}' AND ${only} THEN
         SIGNAL SQLSTATE 'HY000' SET MYSQL_ERRNO = ${errno};
       END IF;
     END`
  ).run();
  try {
    return await run();
  } finally {
    await testDb().prepare(`DROP TRIGGER ${trigger}`).run();
  }
}

// seed_accounts: the driver error reaches the route. account_features: the feature
// batch writer wraps it, and the number is in `driver`. extractor_runs: the
// transaction that completes a run wraps it in its own error.
const INGEST_WRITES = [
  { table: 'seed_accounts', write: 'INSERT', only: 'TRUE' },
  { table: 'account_features', write: 'INSERT', only: 'TRUE' },
  { table: 'extractor_runs', write: 'UPDATE', only: "NEW.status IN ('completed', 'partial')" },
] as const;
const LOCK_ERRNOS = [1205, 1213];

describe.each(INGEST_WRITES)('an inline ingest and a failed write to $table', ({ table, write, only }) => {
  it.each(LOCK_ERRNOS)('errno %i answers 503 busy_retry, fails the job and keeps the stored export', async (errno) => {
    const { id, accessToken } = await createInvestigation(testDb(), { id: `lock-ingest-${crypto.randomUUID()}` });

    const response = await withWriteError(errno, write, table, id, () => upload(id, accessToken), only);

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
    const body = await response.json<{ error: string; code: string }>();
    expect(body.code).toBe('busy_retry');
    expect(body.error).toMatch(/part of it can be stored/);
    expect(body.error).not.toMatch(/nothing/i);
    expect(await jobs(id)).toMatchObject([{ status: 'failed' }]);
    const raw = (await lines(id)).find((entry) => entry.source === 'apify-twitter')!;
    const stored = await env.ARCHIVE.list();
    expect(stored.objects.some((object) => object.key.includes(raw.hash))).toBe(true);
  });

  it('another errno stays 500', async () => {
    const { id, accessToken } = await createInvestigation(testDb(), { id: `lock-other-${crypto.randomUUID()}` });

    const response = await withWriteError(1644, write, table, id, () => upload(id, accessToken), only);

    expect(response.status).toBe(500);
  });
});

async function seedRequest(method: 'POST' | 'DELETE', investigationId: string, accessToken: string) {
  return worker.fetch(
    new Request(`http://local/investigations/${investigationId}/seeds`, {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'twitter', account: 'gamma_synth' }),
    }),
    env
  );
}

async function seeds(investigationId: string) {
  const rows = await testDb()
    .prepare('SELECT account_identifier, removed_at FROM seed_accounts WHERE investigation_id = ?')
    .bind(investigationId)
    .all<{ account_identifier: string; removed_at: string | null }>();
  return rows.results!;
}

describe.each([
  { method: 'POST', write: 'INSERT', text: /Nothing was stored/ },
  { method: 'DELETE', write: 'UPDATE', text: /Nothing was removed/ },
] as const)('$method seeds and a failed write', ({ method, write, text }) => {
  async function setup() {
    const created = await createInvestigation(testDb(), { id: `lock-seed-${crypto.randomUUID()}` });
    if (method === 'DELETE') expect((await seedRequest('POST', created.id, created.accessToken)).status).toBe(201);
    return { ...created, before: await seeds(created.id) };
  }

  it.each(LOCK_ERRNOS)('errno %i answers 503 busy_retry and changes no seed', async (errno) => {
    const { id, accessToken, before } = await setup();

    const response = await withWriteError(errno, write, 'seed_accounts', id,
      () => seedRequest(method, id, accessToken));

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
    const body = await response.json<{ error: string; code: string }>();
    expect(body.code).toBe('busy_retry');
    expect(body.error).toMatch(text);
    expect(await seeds(id)).toEqual(before);
  });

  it('another errno stays 500', async () => {
    const { id, accessToken } = await setup();

    const response = await withWriteError(1644, write, 'seed_accounts', id,
      () => seedRequest(method, id, accessToken));

    expect(response.status).toBe(500);
  });
});

describe('ingest and a manifest append past its time limit', () => {
  it('answers 503 busy_retry, fails the job, and the line lands later; a retry adds one line and no rows', async () => {
    const { id, accessToken } = await createInvestigation(testDb(), { id: `busy-ingest-${crypto.randomUUID()}` });
    const gate = gatedBucket(env.ARCHIVE, { holdPutOf: investigationManifestPath(id) });
    const coordinator = fakeCoordinatorNamespace(gate.bucket);

    const response = await upload(id, accessToken, { ...env, MANIFEST_COORDINATOR: coordinator });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
    const body = await response.json<{ error: string; code: string; retry_after_seconds: number }>();
    expect(body).toMatchObject({ code: 'busy_retry', retry_after_seconds: 5 });
    expect(body.error).not.toMatch(/nothing changed/i);
    expect(await jobs(id)).toMatchObject([{ status: 'failed' }]);
    expect(await lines(id)).toEqual([]);

    gate.release();
    await expect.poll(async () => (await lines(id)).length).toBe(1);
    const [late] = await lines(id);
    expect(late.source).toBe('apify-twitter');

    expect((await upload(id, accessToken, { ...env, MANIFEST_COORDINATOR: coordinator })).status).toBe(200);
    const raw = (await lines(id)).filter((entry) => entry.source === 'apify-twitter');
    expect(raw.map((entry) => entry.hash)).toEqual([late.hash, late.hash]);
    const [first, second] = await jobs(id);
    expect(first.job_id).not.toBe(second.job_id);
    expect([first.status, second.status].sort()).toEqual(['completed', 'failed']);
    expect(await activeRows(id)).toEqual(await rowsOfOneIngest());
  }, PAST_THE_BOUND_MS);

  it('a second manifest line for each artifact gives the same active event and pair rows as one line', async () => {
    const { id, accessToken } = await createInvestigation(testDb(), { id: `busy-twice-${crypto.randomUUID()}` });
    expect((await upload(id, accessToken)).status).toBe(200);
    const once = await lines(id);
    expect((await upload(id, accessToken)).status).toBe(200);
    const twice = await lines(id);
    expect(twice.map((entry) => entry.hash).sort()).toEqual([...once, ...once].map((entry) => entry.hash).sort());
    expect(await activeRows(id)).toEqual(await rowsOfOneIngest());
  });
});
