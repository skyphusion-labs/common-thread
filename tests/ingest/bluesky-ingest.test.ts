import { describe, expect, it } from 'vitest';
import { env, testDb } from '../helpers/test-env';
import { createInvestigation } from '../helpers/db';
import { runBlueskyIngestPipeline } from '../../implementation/ingest/bluesky-pipeline';
import { ArchiveStore } from '../../implementation/archive/store';
import blueskyFixture from '../fixtures/bluesky-posts.json';

describe('bluesky ingest pipeline', { timeout: 40_000 }, () => {
  it('archives listings, registers seeds, and emits stylometric features', async () => {
    const investigationId = `bluesky-ingest-${crypto.randomUUID()}`;
    await createInvestigation(testDb(), { id: investigationId });
    const archive = new ArchiveStore({ bucket: env.ARCHIVE });
    const raw = new TextEncoder().encode(JSON.stringify(blueskyFixture));
    const { hash } = await archive.put(raw, { mimeType: 'application/json', extension: 'json' });

    const result = await runBlueskyIngestPipeline(
      { db: testDb(), archive: env.ARCHIVE },
      {
        investigationId,
        payload: blueskyFixture,
        rawHash: hash,
        jobId: `job-${investigationId}`,
      }
    );

    expect(result.uniqueAccounts).toBe(2);
    expect(result.tweetsProcessed).toBe(5);
    expect(result.seedsRegistered).toBe(2);

    expect(result.artifactsCreated).toBe(2);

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
