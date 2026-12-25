/**
 * The failure record of an extractor run (#529, paper section 3.4).
 *
 * A failed run must not stay `running`, the caller must get the original error,
 * and the stored message must never quote the text of that error.
 */

import { describe, expect, it, vi } from 'vitest';
import { env, testDb } from '../helpers/test-env';
import { addSeedAccount, createInvestigation } from '../helpers/db';
import type { DatabaseClient } from '../../implementation/db';
import { collectArtifact } from '../../implementation/archive/example';
import { runAccountExtractors } from '../../implementation/extractors/runner';
import { runPairExtractors } from '../../implementation/extractors/pair-runner';
import { runEventExtractors } from '../../implementation/extractors/event-runner';
import { runEngagementPairExtractors } from '../../implementation/extractors/engagement-pair-runner';
import { runResponseLatencyExtraction } from '../../implementation/extractors/temporal/response-latency';
import { TwitterAccountMetadataExtractor } from '../../implementation/extractors/account-metadata/twitter';
import { HandleReuseExtractor } from '../../implementation/extractors/cross-platform/handle-reuse';
import { TwitterEngagementEventExtractor } from '../../implementation/extractors/network/engagement-events';
import { CoEngagementTimingExtractor } from '../../implementation/extractors/network/co-engagement-timing';
import * as featureWritePolicy from '../../implementation/extractors/feature-write-policy';
import { FeatureBatchWriteError, IDENTITY_COLLISION } from '../../implementation/extractors/feature-batch';

type RunnerEnv = Parameters<typeof runAccountExtractors>[0];
type Run = (runnerEnv: RunnerEnv, investigationId: string) => Promise<unknown>;

const accountRun: Run = (runnerEnv, investigationId) => runAccountExtractors(
  runnerEnv, { investigationId, extractors: [new TwitterAccountMetadataExtractor()] }
);
const eventRun: Run = (runnerEnv, investigationId) => runEventExtractors(
  runnerEnv, { investigationId, extractors: [new TwitterEngagementEventExtractor()] }
);

const runners: { name: string; prepare: Run[]; run: Run }[] = [
  { name: 'account', prepare: [], run: accountRun },
  { name: 'event', prepare: [], run: eventRun },
  {
    name: 'pair',
    prepare: [accountRun],
    run: (runnerEnv, investigationId) => runPairExtractors(
      runnerEnv, { investigationId, extractors: [new HandleReuseExtractor()] }
    ),
  },
  {
    name: 'engagement pair',
    prepare: [eventRun],
    run: (runnerEnv, investigationId) => runEngagementPairExtractors(
      runnerEnv, { investigationId, extractors: [new CoEngagementTimingExtractor()] }
    ),
  },
  {
    name: 'response latency',
    prepare: [],
    run: (runnerEnv, investigationId) => runResponseLatencyExtraction(runnerEnv, { investigationId }),
  },
];

async function seed(): Promise<string> {
  const investigationId = `run-failure-${crypto.randomUUID()}`;
  await createInvestigation(testDb(), {
    id: investigationId,
    metadata: { triggering_events: [{ id: 'fixture', timestamp: '2026-01-01T00:00:00.000Z' }] },
  });
  for (const [index, account] of ['operator2024', 'operator2025'].entries()) {
    await addSeedAccount(testDb(), { investigationId, platform: 'twitter', account });
    const metadata = { investigationId, account, toolVersion: '1.0.0', mimeType: 'application/json' };
    await collectArtifact(env, new TextEncoder().encode(JSON.stringify({
      id: String(index + 1), username: account, name: 'Fixture', followersCount: 1,
    })), { ...metadata, source: `https://twitter.com/${account}`, tool: 'twitter-scraper' });
    await collectArtifact(env, new TextEncoder().encode(JSON.stringify([{
      id: `post-${index}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 12, index)).toISOString(),
      inReplyToId: 'shared-post',
      inReplyToUsername: 'news_outlet',
      text: 'Fixture reply',
    }])), { ...metadata, source: `https://twitter.com/${account}/timeline`, tool: 'apify-twitter-timeline' });
  }
  return investigationId;
}

/** An error whose text must never reach the run row. */
function syntheticError(): Error {
  return Object.assign(new Error("Duplicate entry 'collected-value' for key"), { code: 'ER_SYNTHETIC', errno: 9999 });
}

async function lastRun(investigationId: string) {
  return testDb().prepare(
    'SELECT status, error_message FROM extractor_runs WHERE investigation_id = ? ORDER BY id DESC LIMIT 1'
  ).bind(investigationId).first<{ status: string; error_message: string | null }>();
}

/** Fail the next feature transaction; with `loseConnection` its ROLLBACK fails too. */
function failNextFeatureWrite(cause: Error, loseConnection: boolean) {
  const publish = featureWritePolicy.withFeatureWriteTransaction;
  return vi.spyOn(featureWritePolicy, 'withFeatureWriteTransaction')
    .mockImplementationOnce((db, investigationId, ingestJobId, extractorRunId) =>
      publish(db, investigationId, ingestJobId, extractorRunId, async (transaction) => {
        if (loseConnection) {
          const connection = await transaction.prepare('SELECT CONNECTION_ID() AS id').first<{ id: number }>();
          await testDb().prepare('KILL CONNECTION ?').bind(connection?.id).run();
        }
        throw cause;
      }));
}

describe('the stored code of a known failure class (#537)', () => {
  const failedWith = async (run: (investigationId: string) => Promise<unknown>) => {
    const investigationId = await seed();
    await expect(run(investigationId)).rejects.toThrow();
    return lastRun(investigationId);
  };
  const runAccounts = (investigationId: string) => accountRun({ DB: testDb(), ARCHIVE: env.ARCHIVE }, investigationId);

  it('read_only: a seal that commits before a feature write', async () => {
    const publish = featureWritePolicy.withFeatureWriteTransaction;
    const spy = vi.spyOn(featureWritePolicy, 'withFeatureWriteTransaction')
      .mockImplementationOnce(async (db, investigationId, ...rest) => {
        await testDb().prepare("UPDATE investigations SET status = 'sealed' WHERE id = ?").bind(investigationId).run();
        return publish(db, investigationId, ...rest);
      });
    try {
      expect(await failedWith(runAccounts)).toEqual({
        status: 'failed',
        error_message: 'Extractor run failed (read_only).',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('feature_identity_collision', async () => {
    const publish = featureWritePolicy.withFeatureWriteTransaction;
    const spy = vi.spyOn(featureWritePolicy, 'withFeatureWriteTransaction')
      .mockImplementation((db, investigationId, ingestJobId, extractorRunId) =>
        publish(db, investigationId, ingestJobId, extractorRunId, async () => {
          throw new FeatureBatchWriteError({ code: IDENTITY_COLLISION, errno: null });
        }));
    try {
      expect(await failedWith(runAccounts)).toEqual({
        status: 'failed',
        error_message: 'Extractor run failed (feature_identity_collision).',
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe.each(runners)('$name runner failure record', ({ prepare, run }) => {
  it('marks the run failed with fixed text when the ROLLBACK fails', async () => {
    const investigationId = await seed();
    const runnerEnv = { DB: testDb(), ARCHIVE: env.ARCHIVE };
    for (const step of prepare) await step(runnerEnv, investigationId);
    const spy = failNextFeatureWrite(syntheticError(), true);
    try {
      await expect(run(runnerEnv, investigationId)).rejects.toThrow();
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
    expect(await lastRun(investigationId)).toEqual({
      status: 'failed',
      error_message: 'Extractor run failed (ER_SYNTHETIC).',
    });
  });

  it('stores the fallback code for a thrown code that no driver and no known class gave (#537)', async () => {
    const investigationId = await seed();
    const runnerEnv = { DB: testDb(), ARCHIVE: env.ARCHIVE };
    for (const step of prepare) await step(runnerEnv, investigationId);
    const spy = failNextFeatureWrite(Object.assign(new Error('synthetic'), { code: 'MARKER' }), false);
    try {
      await expect(run(runnerEnv, investigationId)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(await lastRun(investigationId)).toEqual({
      status: 'failed',
      error_message: 'Extractor run failed (internal_error).',
    });
  });

  it('throws the original error when the failure write also fails', async () => {
    const investigationId = await seed();
    const real = testDb();
    for (const step of prepare) await step({ DB: real, ARCHIVE: env.ARCHIVE }, investigationId);
    const db: DatabaseClient = {
      prepare: (sql) => {
        if (sql.includes("status = 'failed'")) {
          throw Object.assign(new Error('write refused'), { code: 'ER_WRITE_REFUSED' });
        }
        return real.prepare(sql);
      },
      withTransaction: (work) => real.withTransaction(work),
    };
    const cause = syntheticError();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spy = failNextFeatureWrite(cause, false);
    try {
      const thrown = await run({ DB: db, ARCHIVE: env.ARCHIVE }, investigationId)
        .then(() => null, (error: Error & { driver?: { code: string } }) => error);
      // The batched writers wrap the driver error; the others pass it through.
      expect(thrown === cause || thrown?.driver?.code === 'ER_SYNTHETIC').toBe(true);
      const logged = log.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(logged).toContain('ER_WRITE_REFUSED');
      expect(logged).not.toContain('collected-value');
      expect(logged).not.toContain('write refused');
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
  });
});
