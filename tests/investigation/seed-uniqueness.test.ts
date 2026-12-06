import { expect, it } from 'vitest';
import { insertSeedIfActive, softDeleteSeedIfActive } from '../../implementation/investigations/write-guard';
import worker from '../../implementation/workers/index';
import { createInvestigation } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';

it('admits one concurrent registration and retains removed seed history on re-add', async () => {
  const { id } = await createInvestigation(testDb(), { id: `seed-concurrent-${crypto.randomUUID()}` });
  const seed = {
    investigationId: id,
    platform: 'twitter',
    account: 'alpha_synth',
    basis: 'Basis for a synthetic seed',
    now: '2026-01-05T00:00:00.000Z',
    addedBy: 'test',
    isControl: 0,
  };

  const sameIdentity = await Promise.all(
    [0, 1, 2, 3].map(() => insertSeedIfActive(testDb(), seed))
  );
  expect(sameIdentity.filter(Boolean)).toHaveLength(1);
  await expect(testDb().prepare(
    `INSERT INTO seed_accounts (investigation_id, platform, account_identifier, basis_statement, added_at)
      VALUES (?, 'twitter', 'alpha_synth', 'synthetic duplicate', '2026-01-06T00:00:00.000Z')`
  ).bind(id).run()).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  expect(await insertSeedIfActive(testDb(), { ...seed, platform: 'bluesky' })).toBe(true);
  expect(await softDeleteSeedIfActive(env.DB, { ...seed, reason: 'Synthetic removal' })).toBe(1);
  expect(await insertSeedIfActive(testDb(), seed)).toBe(true);

  const { results } = await testDb().prepare(
    'SELECT platform, removed_at FROM seed_accounts WHERE investigation_id = ? ORDER BY id'
  ).bind(id).all<{ platform: string; removed_at: string | null }>();
  expect(results).toEqual([
    { platform: 'twitter', removed_at: seed.now },
    { platform: 'bluesky', removed_at: null },
    { platform: 'twitter', removed_at: null },
  ]);
});

it('returns existing seed metadata when an active seed is submitted again', async () => {
  const { id, accessToken } = await createInvestigation(testDb(), { id: `seed-idempotent-${crypto.randomUUID()}` });
  const add = (isControl: boolean) => worker.fetch(
    new Request(`http://localhost/investigations/${id}/seeds`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ platform: 'twitter', account: 'alpha_synth', is_control: isControl }),
    }),
    env
  );

  const first = await add(true);
  expect(first.status).toBe(201);
  const created = await first.json() as { added_at: string };
  const repeated = await add(false);
  expect(repeated.status).toBe(200);
  expect(await repeated.json()).toMatchObject({
    already_present: true,
    added_at: created.added_at,
    is_control: true,
  });
});

it('rejects unsupported seed platforms and stores supported ones in canonical form', async () => {
  const db = testDb();
  const { id, accessToken } = await createInvestigation(db, { id: `seed-platform-${crypto.randomUUID()}` });
  const add = (platform: string) => worker.fetch(
    new Request(`http://localhost/investigations/${id}/seeds`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ platform, account: 'alpha_synth' }),
    }),
    env
  );

  for (const platform of ['x', 'unknown', 'unrecognized']) {
    const response = await add(platform);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'unsupported_seed_platform' });
  }
  const normalized = await add(' Twitter ');
  expect(normalized.status).toBe(201);
  expect(await normalized.json()).toMatchObject({ platform: 'twitter' });
  const repeated = await add('twitter');
  expect(repeated.status).toBe(200);
  expect(await repeated.json()).toMatchObject({ already_present: true });
});

it('reuses a legacy seed with a mixed-case platform', async () => {
  const db = testDb();
  const { id, accessToken } = await createInvestigation(db, { id: `seed-legacy-${crypto.randomUUID()}` });
  await db.prepare(
    `INSERT INTO seed_accounts (investigation_id, platform, account_identifier, basis_statement, added_at)
     VALUES (?, 'Twitter', 'alpha_synth', 'Synthetic seed', '2026-01-05T00:00:00.000Z')`
  ).bind(id).run();

  const response = await worker.fetch(new Request(`http://localhost/investigations/${id}/seeds`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ platform: 'twitter', account: 'alpha_synth' }),
  }), env);

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ already_present: true });
  const { results } = await db.prepare(
    'SELECT platform FROM seed_accounts WHERE investigation_id = ?'
  ).bind(id).all<{ platform: string }>();
  expect(results).toEqual([{ platform: 'Twitter' }]);
});
