/**
 * An ingest whose manifest append passes its time limit (paper §3.1, §3.1.1).
 * The answer is 503 busy_retry, and the append can still land. Synthetic data.
 */
import { describe, expect, it } from 'vitest';
import worker, { type Env } from '../../implementation/workers/index';
import { ManifestStore } from '../../implementation/archive/manifest';
import { investigationManifestPath } from '../../implementation/archive/paths';
import { createInvestigation } from '../helpers/db';
import { fakeCoordinatorNamespace, gatedBucket } from '../helpers/fake-coordinator';
import { env, testDb } from '../helpers/test-env';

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
