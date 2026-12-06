import { APIFY_PLATFORM_ADAPTERS } from '../../implementation/ingest/platform-adapters';
import { describe, expect, it } from 'vitest';
import { env, testDb } from '../helpers/test-env';
import { createInvestigation } from '../helpers/db';
import { ArchiveStore } from '../../implementation/archive/store';
import blueskyFixture from '../fixtures/bluesky-posts.json';

describe('bluesky ingest pipeline', { timeout: 40_000 }, () => {
  it('archives listings, registers seeds once across re-ingest, and emits features', async () => {
    const investigationId = `bluesky-ingest-${crypto.randomUUID()}`;
    await createInvestigation(testDb(), { id: investigationId });
    const archive = new ArchiveStore({ bucket: env.ARCHIVE });
    const raw = new TextEncoder().encode(JSON.stringify(blueskyFixture));
    const { hash } = await archive.put(raw, { mimeType: 'application/json', extension: 'json' });

    const pipelineEnv = { db: testDb(), archive: env.ARCHIVE };
    const input = { investigationId, payload: blueskyFixture, rawHash: hash };
    const first = await APIFY_PLATFORM_ADAPTERS.bluesky.run(pipelineEnv, {
      ...input,
      jobId: `first-${investigationId}`,
      now: '2026-01-05T00:00:00.000Z',
    });
    const repeated = await APIFY_PLATFORM_ADAPTERS.bluesky.run(pipelineEnv, {
      ...input,
      jobId: `repeated-${investigationId}`,
      now: '2026-01-06T00:00:00.000Z',
    });

    expect(first.uniqueAccounts).toBe(2);
    expect(first.tweetsProcessed).toBe(5);
    expect(first.seedsRegistered).toBe(2);
    expect(first.artifactsCreated).toBe(2);
    expect(repeated.seedsRegistered).toBe(0);

    const seeds = await testDb()
      .prepare(
        `SELECT platform, account_identifier FROM seed_accounts
         WHERE investigation_id = ? ORDER BY account_identifier`
      )
      .bind(investigationId)
      .all<{ platform: string; account_identifier: string }>();
    expect(seeds.results).toEqual([
      { platform: 'bluesky', account_identifier: 'finchlowe.bsky.social' },
      { platform: 'bluesky', account_identifier: 'graymoor.bsky.social' },
    ]);

    const stylo = await testDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM account_features
         WHERE investigation_id = ? AND extractor_name = 'stylometric_bluesky'`
      )
      .bind(investigationId)
      .first<{ n: number }>();
    expect(Number(stylo?.n ?? 0)).toBeGreaterThan(0);

    const temporal = await testDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM account_features
         WHERE investigation_id = ? AND extractor_name = 'temporal_bluesky'`
      )
      .bind(investigationId)
      .first<{ n: number }>();
    expect(Number(temporal?.n ?? 0)).toBeGreaterThan(0);
  });
});
