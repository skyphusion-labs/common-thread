/**
 * Integration tests for account and pair extractor runners.
 *
 * Seeds R2 via collectArtifact(), runs extractors against real MySQL/R2
 * bindings, and asserts feature rows land in the schema with provenance.
 */

import { describe, expect, it, vi } from 'vitest';
import { env } from '../helpers/test-env';
import { collectArtifact } from '../../implementation/archive/example';
import { sealInvestigationIfActive } from '../../implementation/investigations/write-guard';
import { failIngestJob } from '../../implementation/ingest/jobs';
import { TwitterAccountMetadataExtractor } from '../../implementation/extractors/account-metadata/twitter';
import { TwitterNetworkExtractor } from '../../implementation/extractors/network/twitter';
import { ImageHashExtractor } from '../../implementation/extractors/visual/image-hash-extractor';
import { HandleReuseExtractor } from '../../implementation/extractors/cross-platform/handle-reuse';
import * as featureWritePolicy from '../../implementation/extractors/feature-write-policy';
import { runAccountExtractors } from '../../implementation/extractors/runner';
import { runPairExtractors } from '../../implementation/extractors/pair-runner';
import { runEventExtractors } from '../../implementation/extractors/event-runner';
import { runEngagementPairExtractors } from '../../implementation/extractors/engagement-pair-runner';
import { runResponseLatencyExtraction } from '../../implementation/extractors/temporal/response-latency';
import { BurrowsDeltaExtractor } from '../../implementation/extractors/stylometric/burrows-delta';
import { FUNCTION_WORD_VECTOR_LENGTH } from '../../implementation/extractors/stylometric/function-words';
import { TwitterTypoErrorExtractor } from '../../implementation/extractors/stylometric/typo-error';
import { TypoErrorPairExtractor } from '../../implementation/extractors/stylometric/typo-error-pair';
import { TwitterStylometricExtractor } from '../../implementation/extractors/stylometric/twitter';
import { queryInvestigationFeatures } from '../../implementation/features/query';
import { TwitterEngagementEventExtractor } from '../../implementation/extractors/network/engagement-events';
import { CoEngagementTimingExtractor } from '../../implementation/extractors/network/co-engagement-timing';
import { dhash, dhashToHex } from '../../implementation/extractors/visual/dhash';
import {
  FIXED_POINT_PHASH_PREFIX,
  fixedPointPhash,
} from '../../implementation/extractors/visual/fixed-point-phash';
import {
  addSeedAccount,
  createInvestigation,
  insertAccountFeature,
  unscoped,
} from '../helpers/db';
import { testDb } from '../helpers/test-env';
import { investigationManifestPath } from '../../implementation/archive/paths';
import { manifestSha256 } from '../../implementation/archive/signing';
import { CorruptManifestLineError } from '../../implementation/archive/manifest';

it('refuses extraction when a manifest has a valid entry followed by a corrupt line (#585)', async () => {
  const investigationId = `corrupt-extract-${crypto.randomUUID()}`;
  const db = testDb();
  await createInvestigation(db, { id: investigationId });
  await addSeedAccount(db, { investigationId, platform: 'twitter', account: 'operator2024' });
  await collectArtifact(env, new TextEncoder().encode(JSON.stringify(SAMPLE_PROFILE)), {
    investigationId, account: 'operator2024', source: 'https://twitter.com/operator2024',
    tool: 'twitter-scraper', toolVersion: '1', mimeType: 'application/json',
  });
  const path = investigationManifestPath(investigationId);
  const original = await (await env.ARCHIVE.get(path))!.text();
  await env.ARCHIVE.put(path, `${original}{broken\n`);

  await expect(accountRunner({ DB: db, ARCHIVE: env.ARCHIVE }, { investigationId }))
    .rejects.toMatchObject({ name: CorruptManifestLineError.name, lineNumber: 2 });
  const runs = await db.prepare('SELECT COUNT(*) AS count FROM extractor_runs WHERE investigation_id = ?')
    .bind(investigationId).first<{ count: number }>();
  expect(runs?.count).toBe(0);
});

const SAMPLE_PROFILE = {
  id: '1234567890',
  username: 'alice',
  name: 'Alice Example',
  description: 'Test bio',
  followersCount: 100,
  friendsCount: 50,
  statusesCount: 200,
};

function rgba9x8(): Uint8Array {
  const width = 9;
  const height = 8;
  const bytes = new Uint8Array(width * height * 4);
  for (let i = 0; i < bytes.length; i += 4) {
    bytes[i] = 128;
    bytes[i + 1] = 64;
    bytes[i + 2] = 32;
    bytes[i + 3] = 255;
  }
  return bytes;
}

const accountRunner = (runnerEnv: RunnerEnv, options: JobOptions) => runAccountExtractors(
  runnerEnv, { ...options, extractors: [new TwitterAccountMetadataExtractor()] }
);
const eventRunner = (runnerEnv: RunnerEnv, options: JobOptions) => runEventExtractors(
  runnerEnv, { ...options, extractors: [new TwitterEngagementEventExtractor()] }
);

type RunnerEnv = Parameters<typeof runAccountExtractors>[0];
type JobOptions = { investigationId: string; ingestJobId?: string };
type JobRunner = (runnerEnv: RunnerEnv, options: JobOptions) => Promise<unknown>;

const jobRunners: { name: string; feature: 'account' | 'event' | 'pair'; run: JobRunner }[] = [
  { name: 'account', feature: 'account', run: accountRunner },
  { name: 'event', feature: 'event', run: eventRunner },
  {
    name: 'pair',
    feature: 'pair',
    run: (runnerEnv, options) => runPairExtractors(
      runnerEnv, { ...options, extractors: [new HandleReuseExtractor()] }
    ),
  },
  {
    name: 'engagement pair',
    feature: 'pair',
    run: (runnerEnv, options) => runEngagementPairExtractors(
      runnerEnv, { ...options, extractors: [new CoEngagementTimingExtractor()] }
    ),
  },
  { name: 'response latency', feature: 'account', run: runResponseLatencyExtraction },
];

describe('tracked feature publication', () => {
  it.each(jobRunners)('protects prior $name features and provenance when the ingest job stops', async ({ feature, run }) => {
    const investigationId = `feature-job-${crypto.randomUUID()}`;
    const ingestJobId = `job_${crypto.randomUUID()}`;
    const db = testDb();
    await createInvestigation(db, {
      id: investigationId,
      metadata: { triggering_events: [{ id: 'fixture', timestamp: '2026-01-01T00:00:00.000Z' }] },
    });

    for (const [index, account] of ['operator2024', 'operator2025'].entries()) {
      await addSeedAccount(db, { investigationId, platform: 'twitter', account });
      const metadata = { investigationId, account, toolVersion: '1.0.0', mimeType: 'application/json' };
      await collectArtifact(env, new TextEncoder().encode(JSON.stringify({
        ...SAMPLE_PROFILE, username: account,
      })), { ...metadata, source: `https://twitter.com/${account}`, tool: 'twitter-scraper' });
      await collectArtifact(env, new TextEncoder().encode(JSON.stringify([{
        id: `post-${index}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 12, index)).toISOString(),
        inReplyToId: 'shared-post',
        inReplyToUsername: 'news_outlet',
        text: 'Fixture reply',
      }])), { ...metadata, source: `https://twitter.com/${account}/timeline`, tool: 'apify-twitter-timeline' });
    }
    await db.prepare(
      "INSERT INTO ingest_jobs (job_id, investigation_id, provider, status, created_at) VALUES (?, ?, 'twitter', 'running', ?)"
    ).bind(ingestJobId, investigationId, new Date().toISOString()).run();

    const runnerEnv = { DB: db, ARCHIVE: env.ARCHIVE };
    if (feature === 'pair') {
      await accountRunner(runnerEnv, { investigationId });
      await eventRunner(runnerEnv, { investigationId });
    }
    const options = { investigationId, ingestJobId };
    await run(runnerEnv, options);

    const readFeatures = async () => (await db.prepare(
      `SELECT f.id, f.superseded_at, p.artifact_hash, p.manifest_entry_hash
       FROM ${feature}_features f
       LEFT JOIN ${feature}_feature_provenance p ON p.${feature}_feature_id = f.id
       WHERE f.investigation_id = ? ORDER BY f.id, p.artifact_hash, p.manifest_entry_hash`
    ).bind(investigationId).all<{ artifact_hash: string | null }>()).results;
    const before = await readFeatures();
    expect(before?.length).toBeGreaterThan(0);
    expect(before?.every(row => row.artifact_hash !== null)).toBe(true);

    const publish = featureWritePolicy.withFeatureWriteTransaction;
    const spy = vi.spyOn(featureWritePolicy, 'withFeatureWriteTransaction')
      .mockImplementationOnce(async (...args) => {
        await failIngestJob(db, ingestJobId, 'Synthetic terminal state');
        return publish(...args);
      });
    try {
      await expect(run(runnerEnv, options))
        .rejects.toMatchObject({ code: 'not_found', message: 'Running ingest job not found.' });
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }

    expect(await readFeatures()).toEqual(before);
    const runs = await db.prepare('SELECT status FROM extractor_runs WHERE ingest_job_id = ? ORDER BY id')
      .bind(ingestJobId).all<{ status: string }>();
    expect(runs.results?.map(row => row.status)).toEqual(['completed', 'failed']);
  });
});

describe('runAccountExtractors', () => {
  it('extracts Twitter account metadata from a profile artifact', async () => {
    const investigationId = `extractor-account-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });

    await collectArtifact(env, new TextEncoder().encode(JSON.stringify(SAMPLE_PROFILE)), {
      source: 'https://twitter.com/alice',
      investigationId,
      account: 'alice',
      tool: 'twitter-scraper',
      toolVersion: '1.0.0',
      mimeType: 'application/json',
    });

    const results = await runAccountExtractors(
      { DB: testDb(), ARCHIVE: env.ARCHIVE },
      {
        investigationId,
        extractors: [new TwitterAccountMetadataExtractor()],
      }
    );

    expect(results).toHaveLength(1);
    expect(results[0].outputFeatureCount).toBeGreaterThan(0);

    const rows = await testDb()
      .prepare(
        `SELECT feature_name, feature_value_text
         FROM account_features
         WHERE investigation_id = ? AND account_identifier = 'alice'
         ORDER BY feature_name`
      )
      .bind(investigationId)
      .all<{ feature_name: string; feature_value_text: string | null }>();

    const byName = Object.fromEntries(
      (rows.results ?? []).map(r => [r.feature_name, r.feature_value_text])
    );
    expect(byName.username).toBe('alice');
    expect(byName.display_name).toBe('Alice Example');
  });

  it('refuses a feature replacement if the investigation seals during extraction', async () => {
    const investigationId = `feature-seal-${crypto.randomUUID()}`;
    const db = unscoped(testDb());
    await createInvestigation(db, { id: investigationId });
    await collectArtifact(env, new TextEncoder().encode(JSON.stringify(SAMPLE_PROFILE)), {
      source: 'https://twitter.com/alice',
      investigationId,
      account: 'alice',
      tool: 'twitter-scraper',
      toolVersion: '1.0.0',
      mimeType: 'application/json',
    });
    const runnerEnv = { DB: db, ARCHIVE: env.ARCHIVE };
    const options = { investigationId, extractors: [new TwitterAccountMetadataExtractor()] };
    await runAccountExtractors(runnerEnv, options);
    const readRows = () => db.prepare(
      'SELECT id, feature_name FROM account_features WHERE investigation_id = ? ORDER BY id'
    ).bind(investigationId).all();
    const before = (await readRows()).results;
    expect(before?.length).toBeGreaterThan(0);

    const transact = db.withTransaction.bind(db);
    const spy = vi.spyOn(db, 'withTransaction').mockImplementationOnce(async (write) => {
      expect(await sealInvestigationIfActive(env.DB, investigationId, new Date().toISOString())).toBe(true);
      return transact(write);
    });
    try {
      await expect(runAccountExtractors(runnerEnv, options)).rejects.toMatchObject({ code: 'read_only' });
    } finally {
      spy.mockRestore();
    }
    expect((await readRows()).results).toEqual(before);
  });

  it('keeps the prior feature and provenance visible when a replacement fails', async () => {
    const investigationId = `extractor-rollback-${crypto.randomUUID()}`;
    const db = unscoped(testDb());
    await createInvestigation(db, { id: investigationId });
    await collectArtifact(env, new TextEncoder().encode(JSON.stringify(SAMPLE_PROFILE)), {
      source: 'https://twitter.com/alice',
      investigationId,
      account: 'alice',
      tool: 'twitter-scraper',
      toolVersion: '1.0.0',
      mimeType: 'application/json',
    });

    const options = { investigationId, extractors: [new TwitterAccountMetadataExtractor()] };
    const runnerEnv = { DB: db, ARCHIVE: env.ARCHIVE };
    const readFeatures = () => db.prepare(
      `SELECT f.id, f.feature_name, f.feature_value_text, p.artifact_hash
       FROM account_features f
       JOIN account_feature_provenance p ON p.account_feature_id = f.id
       WHERE f.investigation_id = ?
       ORDER BY f.id`
    ).bind(investigationId).all();

    await runAccountExtractors(runnerEnv, options);
    const before = (await readFeatures()).results;
    expect(before?.length).toBeGreaterThan(0);

    const transact = db.withTransaction.bind(db);
    const spy = vi.spyOn(db, 'withTransaction').mockImplementation((write) =>
      transact((transaction) => write({
        prepare(sql) {
          const statement = transaction.prepare(sql);
          if (sql.includes('INSERT INTO account_feature_provenance')) {
            vi.spyOn(statement, 'run').mockImplementation(async () => {
              expect((await readFeatures()).results).toEqual(before);
              throw new Error('fixture provenance write failed');
            });
          }
          return statement;
        },
      }))
    );
    try {
      // The batch reports the failure without the driver message (#378).
      await expect(runAccountExtractors(runnerEnv, options)).rejects.toThrow('Feature batch write failed');
    } finally {
      spy.mockRestore();
    }

    expect((await readFeatures()).results).toEqual(before);
    const rows = await db.prepare(
      'SELECT COUNT(*) AS count FROM account_features WHERE investigation_id = ?'
    ).bind(investigationId).first<{ count: number }>();
    expect(Number(rows?.count)).toBe(before?.length);
  });

  it('passes manifest entry metadata to network extractors', async () => {
    const investigationId = `extractor-network-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });

    const followers = [{ username: 'fan_one' }, { username: 'fan_two' }];
    await collectArtifact(env, new TextEncoder().encode(JSON.stringify(followers)), {
      source: 'https://twitter.com/alice/followers',
      investigationId,
      account: 'alice',
      tool: 'twitter-followers',
      toolVersion: '1.0.0',
      mimeType: 'application/json',
    });

    const results = await runAccountExtractors(
      { DB: testDb(), ARCHIVE: env.ARCHIVE },
      {
        investigationId,
        extractors: [new TwitterNetworkExtractor()],
      }
    );

    expect(results[0].outputFeatureCount).toBe(2);

    const followerSet = await testDb()
      .prepare(
        `SELECT feature_value_json
         FROM account_features
         WHERE investigation_id = ?
           AND account_identifier = 'alice'
           AND feature_name = 'follower_set'`
      )
      .bind(investigationId)
      .first<{ feature_value_json: string }>();

    expect(JSON.parse(followerSet!.feature_value_json)).toEqual(['fan_one', 'fan_two']);
  });

  it('passes manifest entry metadata to image hash extractors', async () => {
    const investigationId = `extractor-visual-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });

    const width = 9;
    const height = 8;
    const rgba = rgba9x8();
    const expectedDhash = dhashToHex(dhash(rgba, width, height));
    const expectedPhash = FIXED_POINT_PHASH_PREFIX + fixedPointPhash(rgba, width, height);

    const entry = await collectArtifact(env, rgba, {
      source: 'https://twitter.com/alice/profile_images/avatar.png',
      investigationId,
      account: 'alice',
      tool: 'twitter-profile-image',
      toolVersion: '1.0.0',
      mimeType: 'application/x-rgba8',
      platformMetadata: { width, height, imageType: 'profile' },
    });

    const results = await runAccountExtractors(
      { DB: testDb(), ARCHIVE: env.ARCHIVE },
      {
        investigationId,
        extractors: [new ImageHashExtractor()],
      }
    );

    expect(results[0].outputFeatureCount).toBeGreaterThanOrEqual(4);

    const rows = await testDb()
      .prepare(
        `SELECT feature_name, feature_value_text, feature_value_numeric
         FROM account_features
         WHERE investigation_id = ?
           AND account_identifier = 'alice'
           AND feature_category = 'visual'`
      )
      .bind(investigationId)
      .all<{
        feature_name: string;
        feature_value_text: string | null;
        feature_value_numeric: number | null;
      }>();

    const byName = Object.fromEntries(
      (rows.results ?? []).map(r => [r.feature_name, r])
    );
    expect(byName.profile_image_sha256.feature_value_text).toBe(entry.hash);
    expect(byName.profile_image_dhash.feature_value_text).toBe(expectedDhash);
    expect(byName.profile_image_phash.feature_value_text).toBe(expectedPhash);
    expect(byName.profile_image_width.feature_value_numeric).toBe(width);
    expect(byName.profile_image_height.feature_value_numeric).toBe(height);
  });
});

describe('runPairExtractors', () => {
  it.each([
    ['marginal', 'marginal'],
    ['sufficient', 'sufficient'],
  ] as const)(
    'caps a stylometric pair feature by the account flags (accounts %s => pair %s) (#510)',
    async (accountFlag, expected) => {
      const investigationId = `pair-sample-cap-${crypto.randomUUID()}`;
      const db = unscoped(testDb());
      await createInvestigation(db, { id: investigationId });
      for (const account of ['alice', 'bob']) {
        await addSeedAccount(db, { investigationId, platform: 'twitter', account });
        await insertAccountFeature(db, {
          investigationId,
          platform: 'twitter',
          account,
          category: 'stylometric',
          name: 'function_word_frequencies',
          value: {
            kind: 'json',
            value: Array.from({ length: FUNCTION_WORD_VECTOR_LENGTH }, (_, i) =>
              (i + (account === 'alice' ? 1 : 2)) / 1000
            ),
          },
          confidenceFlag: accountFlag,
        });
      }

      await collectArtifact(env, new TextEncoder().encode('{}'), {
        source: 'https://example.com/manifest-seed',
        investigationId,
        account: 'manifest-seed',
        tool: 'test',
        toolVersion: '1.0.0',
        mimeType: 'application/json',
      });

      await runPairExtractors(
        { DB: testDb(), ARCHIVE: env.ARCHIVE },
        { investigationId, extractors: [new BurrowsDeltaExtractor()] }
      );

      const row = await db
        .prepare(
          `SELECT confidence_flag FROM pair_features
           WHERE investigation_id = ? AND feature_name = 'burrows_delta'`
        )
        .bind(investigationId)
        .first<{ confidence_flag: string }>();
      expect(row?.confidence_flag).toBe(expected);
    }
  );

  it('writes canonical pair features with platform columns', async () => {
    const investigationId = `extractor-pair-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });

    await addSeedAccount(testDb(), {
      investigationId,
      platform: 'twitter',
      account: 'alice',
    });
    await addSeedAccount(testDb(), {
      investigationId,
      platform: 'twitter',
      account: 'bob',
    });

    // Seed account features via account runner (username for handle-reuse).
    for (const [account, username] of [
      ['alice', 'operator2024'],
      ['bob', 'operator2025'],
    ] as const) {
      const profile = { ...SAMPLE_PROFILE, username };
      await collectArtifact(env, new TextEncoder().encode(JSON.stringify(profile)), {
        source: `https://twitter.com/${account}`,
        investigationId,
        account,
        tool: 'twitter-scraper',
        toolVersion: '1.0.0',
        mimeType: 'application/json',
      });
    }

    await runAccountExtractors(
      { DB: testDb(), ARCHIVE: env.ARCHIVE },
      {
        investigationId,
        extractors: [new TwitterAccountMetadataExtractor()],
      }
    );

    const pairResults = await runPairExtractors(
      { DB: testDb(), ARCHIVE: env.ARCHIVE },
      {
        investigationId,
        extractors: [new HandleReuseExtractor()],
      }
    );

    expect(pairResults[0].pairCount).toBe(1);
    expect(pairResults[0].outputFeatureCount).toBeGreaterThan(0);

    const pairRow = await testDb()
      .prepare(
        `SELECT account_a, account_b, platform_a, platform_b, feature_name, feature_value_text
         FROM pair_features
         WHERE investigation_id = ?
           AND feature_name = 'handle_match_variant'`
      )
      .bind(investigationId)
      .first<{
        account_a: string;
        account_b: string;
        platform_a: string;
        platform_b: string;
        feature_name: string;
        feature_value_text: string;
      }>();

    expect(pairRow!.account_a).toBe('alice');
    expect(pairRow!.account_b).toBe('bob');
    expect(pairRow!.platform_a).toBe('twitter');
    expect(pairRow!.platform_b).toBe('twitter');
    expect(pairRow!.feature_value_text).toBe('year_suffix');
  });

  it('loads provenance in one batch per extractor and records only the sources for each pair', async () => {
    const investigationId = `pair-provenance-${crypto.randomUUID()}`;
    const db = unscoped(testDb());
    await createInvestigation(db, { id: investigationId });
    const artifacts = new Map<string, { profile: string; timeline: string }>();
    for (const [index, account] of ['alice', 'bob', 'carol'].entries()) {
      await addSeedAccount(db, { investigationId, platform: 'twitter', account });
      const meta = {
        investigationId,
        account,
        toolVersion: '1.0.0',
        mimeType: 'application/json',
      };
      const profile = await collectArtifact(env, new TextEncoder().encode(JSON.stringify({
        ...SAMPLE_PROFILE,
        username: account,
      })), { ...meta, source: `https://twitter.com/${account}/profile`, tool: 'twitter-scraper' });
      const timeline = await collectArtifact(env, new TextEncoder().encode(JSON.stringify([{
        id: `post-${account}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 12, index)).toISOString(),
        inReplyToId: 'shared-post',
        inReplyToUsername: 'news_outlet',
        text: 'Fixture reply',
      }])), { ...meta, source: `https://twitter.com/${account}/timeline`, tool: 'apify-twitter-timeline' });
      artifacts.set(account, { profile: profile.hash, timeline: timeline.hash });
    }
    const runnerEnv = { DB: db, ARCHIVE: env.ARCHIVE };
    await runAccountExtractors(runnerEnv, {
      investigationId,
      extractors: [new TwitterAccountMetadataExtractor()],
    });
    await runEventExtractors(runnerEnv, {
      investigationId,
      extractors: [new TwitterEngagementEventExtractor()],
    });

    const prepare = vi.spyOn(db, 'prepare');
    try {
      const [accountRun] = await runPairExtractors(runnerEnv, {
        investigationId,
        extractors: [new HandleReuseExtractor()],
      });
      const [eventRun] = await runEngagementPairExtractors(runnerEnv, {
        investigationId,
        extractors: [new CoEngagementTimingExtractor()],
      });
      expect(accountRun.pairCount).toBe(3);
      expect(eventRun.pairCount).toBe(3);
      expect(prepare.mock.calls.filter(([sql]) => sql.includes('FROM account_feature_provenance'))).toHaveLength(1);
      expect(prepare.mock.calls.filter(([sql]) => sql.includes('FROM event_feature_provenance'))).toHaveLength(1);
    } finally {
      prepare.mockRestore();
    }

    const { results } = await db.prepare(
      `SELECT f.feature_name, f.account_a, f.account_b, p.artifact_hash, p.manifest_entry_hash
       FROM pair_features f
       JOIN pair_feature_provenance p ON f.id = p.pair_feature_id
       WHERE f.investigation_id = ?
         AND f.feature_name IN ('handle_match_variant', 'co_engagement_delta_min_ms')`
    ).bind(investigationId).all<{
      feature_name: string;
      account_a: string;
      account_b: string;
      artifact_hash: string;
      manifest_entry_hash: string;
    }>();
    expect(results).toHaveLength(12);
    for (const [a, b] of [['alice', 'bob'], ['alice', 'carol'], ['bob', 'carol']]) {
      const pair = results?.filter(row => row.account_a === a && row.account_b === b);
      expect(pair).toEqual(expect.arrayContaining(
        [a, b].flatMap(account => {
          const { profile, timeline } = artifacts.get(account)!;
          return [
            expect.objectContaining({
              feature_name: 'handle_match_variant',
              artifact_hash: profile,
              manifest_entry_hash: profile,
            }),
            expect.objectContaining({
              feature_name: 'co_engagement_delta_min_ms',
              artifact_hash: timeline,
              manifest_entry_hash: timeline,
            }),
          ];
        })
      ));
    }
  });

  it('writes platform columns for cross-platform pairs', async () => {
    const investigationId = `extractor-pair-cross-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });

    await addSeedAccount(testDb(), {
      investigationId,
      platform: 'twitter',
      account: 'alice',
    });
    await addSeedAccount(testDb(), {
      investigationId,
      platform: 'reddit',
      account: 'bob',
    });

    await collectArtifact(env, new TextEncoder().encode('{}'), {
      source: 'https://example.com/manifest-seed',
      investigationId,
      account: 'manifest-seed',
      tool: 'test',
      toolVersion: '1.0.0',
      mimeType: 'application/json',
    });

    await insertAccountFeature(testDb(), {
      investigationId,
      platform: 'twitter',
      account: 'alice',
      category: 'account_metadata',
      name: 'username',
      value: { kind: 'text', value: 'operator2024' },
    });
    await insertAccountFeature(testDb(), {
      investigationId,
      platform: 'reddit',
      account: 'bob',
      category: 'account_metadata',
      name: 'username',
      value: { kind: 'text', value: 'operator2025' },
    });

    const pairResults = await runPairExtractors(
      { DB: testDb(), ARCHIVE: env.ARCHIVE },
      {
        investigationId,
        extractors: [new HandleReuseExtractor()],
      }
    );

    expect(pairResults[0].pairCount).toBe(1);

    const pairRow = await testDb()
      .prepare(
        `SELECT platform_a, platform_b
         FROM pair_features
         WHERE investigation_id = ?
         LIMIT 1`
      )
      .bind(investigationId)
      .first<{ platform_a: string; platform_b: string }>();

    expect(pairRow!.platform_a).toBe('twitter');
    expect(pairRow!.platform_b).toBe('reddit');
  });

  it('writes pair_features for same-identifier cross-platform seeds', async () => {
    const investigationId = `extractor-pair-same-id-${Date.now()}`;
    await createInvestigation(testDb(), { id: investigationId });

    await addSeedAccount(testDb(), {
      investigationId,
      platform: 'twitter',
      account: 'bob',
    });
    await addSeedAccount(testDb(), {
      investigationId,
      platform: 'reddit',
      account: 'bob',
    });

    await collectArtifact(env, new TextEncoder().encode('{}'), {
      source: 'https://example.com/manifest-seed',
      investigationId,
      account: 'manifest-seed',
      tool: 'test',
      toolVersion: '1.0.0',
      mimeType: 'application/json',
    });

    await insertAccountFeature(testDb(), {
      investigationId,
      platform: 'twitter',
      account: 'bob',
      category: 'account_metadata',
      name: 'username',
      value: { kind: 'text', value: 'bob' },
    });
    await insertAccountFeature(testDb(), {
      investigationId,
      platform: 'reddit',
      account: 'bob',
      category: 'account_metadata',
      name: 'username',
      value: { kind: 'text', value: 'u/bob' },
    });

    const pairResults = await runPairExtractors(
      { DB: testDb(), ARCHIVE: env.ARCHIVE },
      {
        investigationId,
        extractors: [new HandleReuseExtractor()],
      }
    );

    expect(pairResults[0].pairCount).toBe(1);
    expect(pairResults[0].outputFeatureCount).toBeGreaterThan(0);

    const pairRow = await testDb()
      .prepare(
        `SELECT account_a, account_b, platform_a, platform_b, feature_value_text
         FROM pair_features
         WHERE investigation_id = ?
           AND feature_name = 'handle_match_variant'`
      )
      .bind(investigationId)
      .first<{
        account_a: string;
        account_b: string;
        platform_a: string;
        platform_b: string;
        feature_value_text: string;
      }>();

    expect(pairRow!.account_a).toBe('bob');
    expect(pairRow!.account_b).toBe('bob');
    expect(pairRow!.platform_a).toBe('reddit');
    expect(pairRow!.platform_b).toBe('twitter');
    expect(pairRow!.feature_value_text).toBe('exact');
  });
});


describe('read-time sample cap for standalone stylometric extractors (#510)', () => {
  const FILLER = ['river', 'stone', 'market', 'signal', 'window', 'garden', 'engine', 'paper'];

  /** A post of `n` words that carries typos, so the typo extractor has data. */
  function postText(n: number, seed: number): string {
    const words = ['I', 'dont', 'know', 'teh', 'plan'];
    while (words.length < n) words.push(FILLER[(words.length * 5 + seed) % FILLER.length]);
    return words.join(' ') + '.';
  }

  async function seed(posts: number, wordsPerPost: number, withStylometricSample: boolean) {
    const investigationId = `sample-cap-${crypto.randomUUID()}`;
    const db = unscoped(testDb());
    await createInvestigation(db, { id: investigationId });
    for (const account of ['alice', 'bob']) {
      await addSeedAccount(db, { investigationId, platform: 'twitter', account });
      const timeline = Array.from({ length: posts }, (_, i) => ({
        id: `${account}-${i}`,
        text: postText(wordsPerPost, i),
        lang: 'en',
        createdAt: new Date(Date.UTC(2026, 0, 1, 9 + i, 0)).toISOString(),
      }));
      await collectArtifact(env, new TextEncoder().encode(JSON.stringify(timeline)), {
        source: `https://twitter.com/${account}/timeline`,
        investigationId,
        account,
        tool: 'apify-twitter-timeline',
        toolVersion: '1.0.0',
        mimeType: 'application/json',
      });
    }
    // The typo extractor does not emit token_count. The platform stylometric
    // extractor does. It runs AFTER the typo extractor, so a write-time cap
    // that reads one extractor batch cannot see the sample (the 3a9be0e defect).
    const extractors = withStylometricSample
      ? [new TwitterTypoErrorExtractor(), new TwitterStylometricExtractor()]
      : [new TwitterTypoErrorExtractor()];
    await runAccountExtractors({ DB: db, ARCHIVE: env.ARCHIVE }, { investigationId, extractors });
    await runPairExtractors(
      { DB: db, ARCHIVE: env.ARCHIVE },
      { investigationId, extractors: [new TypoErrorPairExtractor()] }
    );
    const all = await queryInvestigationFeatures(env.DB, { investigationId, scope: 'all' });
    return {
      account: all.account_features.filter((f) => f.feature_category === 'stylometric'),
      pair: all.pair_features.filter((f) => f.feature_category === 'stylometric'),
    };
  }

  it('3 posts, 252 words: no stylometric row, account or pair, reads sufficient', async () => {
    const { account, pair } = await seed(3, 84, true);
    const typoRate = account.filter((f) => f.feature_name === 'typo_error_rate');
    expect(typoRate).toHaveLength(2);
    expect(account.find((f) => f.feature_name === 'token_count')?.value).toEqual({
      kind: 'numeric',
      value: 252,
    });
    expect(pair.length).toBeGreaterThan(0);
    expect(pair.some((f) => f.feature_name.startsWith('typo_error'))).toBe(true);
    expect(account.filter((f) => f.confidence_flag === 'sufficient')).toEqual([]);
    expect(pair.filter((f) => f.confidence_flag === 'sufficient')).toEqual([]);
  });

  it('an account with no stored sample size reads marginal, not sufficient', async () => {
    const { account, pair } = await seed(30, 200, false);
    expect(account.some((f) => f.feature_name === 'typo_error_rate')).toBe(true);
    expect(account.filter((f) => f.confidence_flag === 'sufficient')).toEqual([]);
    expect(pair.filter((f) => f.confidence_flag === 'sufficient')).toEqual([]);
  });

  it('a large sample still reads sufficient', async () => {
    const { account, pair } = await seed(30, 200, true);
    expect(account.find((f) => f.feature_name === 'typo_error_rate')?.confidence_flag).toBe(
      'sufficient'
    );
    expect(pair.find((f) => f.feature_name.startsWith('typo_error'))?.confidence_flag).toBe(
      'sufficient'
    );
  });
});

// #517: the stored manifest_hash_at_run must be the hash of the bytes whose
// entries the run extracted. A bucket that returns other bytes on the second
// manifest read exposes a runner that reads twice.
describe('single manifest read per extractor run (#517)', () => {
  function flipping(real: typeof env.ARCHIVE, path: string, flipped: Uint8Array) {
    const state = { manifestReads: 0 };
    const bucket = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'get') {
          return async (key: string) => {
            if (key !== path) return target.get(key);
            state.manifestReads += 1;
            if (state.manifestReads === 1) return target.get(key);
            return {
              arrayBuffer: async () => flipped.slice().buffer as ArrayBuffer,
              text: async () => new TextDecoder().decode(flipped),
            };
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as typeof env.ARCHIVE;
    return { bucket, state };
  }

  const runners: { name: string; run: (e: RunnerEnv, o: JobOptions) => Promise<unknown> }[] = [
    { name: 'runAccountExtractors', run: accountRunner },
    { name: 'runEventExtractors', run: eventRunner },
    { name: 'runResponseLatencyExtraction', run: runResponseLatencyExtraction },
  ];

  it.each(runners)('$name reads the manifest once and stores the hash of the bytes it extracted', async ({ run }) => {
    const investigationId = `single-read-${crypto.randomUUID()}`;
    const db = testDb();
    await createInvestigation(db, {
      id: investigationId,
      metadata: { triggering_events: [{ id: 'fixture', timestamp: '2026-01-01T00:00:00.000Z' }] },
    });
    const account = 'operator2024';
    await addSeedAccount(db, { investigationId, platform: 'twitter', account });
    const metadata = { investigationId, account, toolVersion: '1.0.0', mimeType: 'application/json' };
    await collectArtifact(env, new TextEncoder().encode(JSON.stringify({
      ...SAMPLE_PROFILE, username: account,
    })), { ...metadata, source: `https://twitter.com/${account}`, tool: 'twitter-scraper' });
    await collectArtifact(env, new TextEncoder().encode(JSON.stringify([{
      id: 'post-0',
      createdAt: new Date(Date.UTC(2026, 0, 1, 12, 0)).toISOString(),
      inReplyToId: 'shared-post',
      inReplyToUsername: 'news_outlet',
      text: 'Fixture reply',
    }])), { ...metadata, source: `https://twitter.com/${account}/timeline`, tool: 'apify-twitter-timeline' });

    const path = investigationManifestPath(investigationId);
    const realHash = await manifestSha256(env.ARCHIVE, investigationId);
    const f = flipping(env.ARCHIVE, path, new TextEncoder().encode('\n'));
    await run({ DB: db, ARCHIVE: f.bucket }, { investigationId });

    expect(f.state.manifestReads).toBe(1);
    const runs = await db.prepare(
      'SELECT manifest_hash_at_run, output_feature_count FROM extractor_runs WHERE investigation_id = ?'
    ).bind(investigationId).all<{ manifest_hash_at_run: string; output_feature_count: number }>();
    expect(runs.results?.length).toBeGreaterThan(0);
    for (const r of runs.results ?? []) expect(r.manifest_hash_at_run).toBe(realHash);
    // Entries came from the first (real) bytes, not the flipped empty ones.
    expect(runs.results?.some((r) => r.output_feature_count > 0)).toBe(true);
  });
});
