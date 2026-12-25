/**
 * Integration test for reasoner/runner.ts.
 *
 * Exercises the full runAttribution flow: candidate resolution from
 * seed_accounts, signal-table assembly via SQL JOINs against pair_features,
 * account_features, and extractor_runs, triage call, conditional reasoning
 * call, and attribution_runs INSERT. The AI Gateway is intercepted via
 * fetchMock; ManifestStore is mocked at the module level.
 *
 * The schema is applied to the test MySQL database in tests/setup.ts. This
 * file seeds the database with a minimal investigation containing two
 * accounts and a handful of features sufficient to populate a non-empty
 * signal table.
 *
 * Test scope:
 *   1. Triage filter path: triage returns 'obviously_not_coordinated',
 *      runner records an 'insufficient' attribution_runs row, reasoning
 *      is not invoked.
 *   2. Triage escalation + reasoning success path with multi-category
 *      seeding: triage escalates, reasoning returns a valid 'consistent'
 *      claim citing signals from three distinct categories (the §7.3.1
 *      minimum), runner records a 'consistent' row.
 *   3. Canonical account ordering on insert.
 *
 * Module-level unit tests for triage and reasoner behavior live in
 * triage.test.ts and reasoner.test.ts. This file covers the
 * orchestrator integration; the per-module suites cover triage's
 * conservative-escalation paths and the reasoner retry loop / declination.
 *
 * Still deferred:
 *   - Cluster claim handling in derivePairBand (the cluster band is
 *     persisted in output_json but not selected for the pair row's
 *     confidence_band; covered conceptually in derivePairBand's spec
 *     comment, no test yet).
 *   - Determinism: seededShuffle reproducibility test.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchMock } from '../helpers/undici-mock';

// Mock ManifestStore at the module level. Hoisted by vi.mock; must
// appear before any import that transitively imports the manifest
// module. The runner only uses .manifestHash().
const manifestReads = vi.hoisted(() => ({ onRead: () => {} }));

vi.mock('../../implementation/archive/manifest', () => ({
  ManifestStore: class {
    constructor(_opts: { bucket: R2Bucket }) {}
    async manifestHash(): Promise<string> {
      manifestReads.onRead();
      return TEST_MANIFEST_HASH;
    }
  },
}));

import { queryInvestigationFeatures } from '../../implementation/features/query';
import { runAttribution } from '../../implementation/reasoner/runner';
import worker from '../../implementation/workers/index';
import { hashAccessToken } from '../../implementation/investigations/access';
import * as attributionMetadata from '../../implementation/investigations/attribution-metadata';
import { purgeInvestigation } from '../../implementation/investigations/purge';
import { sealInvestigationIfActive } from '../../implementation/investigations/write-guard';
import type { PresentedSignal, ReasoningClaim } from '../../implementation/reasoner/types';
import {
  TEST_MANIFEST_HASH,
  addSeedAccount,
  createInvestigation,
  insertAccountFeature,
  insertPairFeature,
  readAttributionRuns,
  startExtractorRun,
} from '../helpers/db';
import { env, testDb, testReasonerEnv } from '../helpers/test-env';
import type { DatabaseClient } from '../../implementation/db';
import {
  mockGatewayHttpError,
  mockReasoningResponse,
  mockTriageResponse,
} from '../helpers/llm';

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

beforeEach(async () => {
  // Each test gets a fresh investigation ID to avoid cross-test
  // pollution against the shared test MySQL database. The schema is
  // applied once in tests/setup.ts; data accumulates within a run
  // unless tests scope themselves.
  fetchMock.assertNoPendingInterceptors();
});

// ---------------------------------------------------------------------------
// Scenario builder: minimal two-account investigation
// ---------------------------------------------------------------------------

interface ScenarioOpts {
  investigationId: string;
  /** Account A's identifier; will be canonicalized to < account_b. */
  accountA?: string;
  accountB?: string;
  /** If true, include some pair features in addition to account features. */
  withPairFeatures?: boolean;
}

async function buildTwoAccountScenario(opts: ScenarioOpts): Promise<{
  pair: { account_a: string; account_b: string; platform_a: string; platform_b: string };
  extractorRunId: number;
  accessToken: string;
}> {
  // Canonicalize so (account_a, platform_a) < (account_b, platform_b).
  const rawA = opts.accountA ?? 'alice';
  const rawB = opts.accountB ?? 'bob';
  const [a, b] = rawA < rawB ? [rawA, rawB] : [rawB, rawA];

  const { accessToken } = await createInvestigation(testDb(), { id: opts.investigationId });
  await addSeedAccount(testDb(), {
    investigationId: opts.investigationId,
    platform: 'twitter',
    account: a,
    basisStatement: `seed reason for ${a}`,
  });
  await addSeedAccount(testDb(), {
    investigationId: opts.investigationId,
    platform: 'twitter',
    account: b,
    basisStatement: `seed reason for ${b}`,
  });

  const extractorRunId = await startExtractorRun(testDb(), {
    investigationId: opts.investigationId,
    extractorName: 'test_stylometric',
    status: 'completed',
  });

  await insertAccountFeature(testDb(), {
    investigationId: opts.investigationId,
    platform: 'twitter',
    account: a,
    category: 'stylometric',
    name: 'function_word_distribution',
    value: { kind: 'json', value: { the: 0.1, a: 0.05 } },
    extractorRunId,
    artifactHashes: ['deadbeef' + '0'.repeat(56)],
  });
  await insertAccountFeature(testDb(), {
    investigationId: opts.investigationId,
    platform: 'twitter',
    account: b,
    category: 'stylometric',
    name: 'function_word_distribution',
    value: { kind: 'json', value: { the: 0.11, a: 0.04 } },
    extractorRunId,
    artifactHashes: ['cafebabe' + '0'.repeat(56)],
  });

  if (opts.withPairFeatures) {
    await insertPairFeature(testDb(), {
      investigationId: opts.investigationId,
      platformA: 'twitter',
      platformB: 'twitter',
      accountA: a,
      accountB: b,
      category: 'stylometric',
      name: 'burrows_delta',
      value: { kind: 'numeric', value: 0.42 },
      extractorRunId,
      artifactHashes: ['deadbeef' + '0'.repeat(56)],
    });
  }

  return {
    pair: { account_a: a, account_b: b, platform_a: 'twitter', platform_b: 'twitter' },
    extractorRunId,
    accessToken,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/**
 * The reads that must not come from the Hyperdrive cache (#544), by a pattern
 * that matches the SQL of each one.
 */
const UNCACHED_READS = {
  'basis statements': /basis_statement/,
  'investigation metadata': /SELECT metadata_json FROM investigations WHERE id = \?$/,
  'control accounts': /is_control = 1/,
  'language profile': /tweet_language_distribution/,
  'account samples': /token_count_recent/,
  'run list': /FROM attribution_runs\s+WHERE investigation_id = \?\s+ORDER BY id/,
};
type UncachedRead = keyof typeof UNCACHED_READS;

/**
 * Run attribution with a client that records which transaction ran each listed
 * read, and whose plain handle refuses the reads in `refused`.
 */
async function runRecordingReads(refused: UncachedRead[] = []): Promise<UncachedRead[][]> {
  const investigationId = `snapshot-${crypto.randomUUID()}`;
  await buildTwoAccountScenario({ investigationId });
  mockTriageResponse({ verdict: 'obviously_not_coordinated' });
  const real = testDb();
  const transactions: UncachedRead[][] = [];
  const named = (sql: string) =>
    (Object.keys(UNCACHED_READS) as UncachedRead[]).filter((name) => UNCACHED_READS[name].test(sql));
  const db: DatabaseClient = {
    prepare: (sql) => {
      const hit = named(sql).filter((name) => refused.includes(name));
      if (hit.length > 0) throw new Error(`plain read: ${hit.join()}`);
      return real.prepare(sql);
    },
    withTransaction: (run) => real.withTransaction((transaction) => {
      const reads: UncachedRead[] = [];
      transactions.push(reads);
      return run({
        ...transaction,
        prepare: (sql) => {
          reads.push(...named(sql));
          return transaction.prepare(sql);
        },
      });
    }),
  };
  await runAttribution({ ...testReasonerEnv(), DB: db }, { investigationId });
  return transactions.filter((reads) => reads.length > 0);
}

describe('attribution reads that must not come from the Hyperdrive cache (#544)', () => {
  // A refused read stops the run before the model call. Drop the unused mock,
  // so one failure does not fail the tests after it.
  afterEach(() => {
    fetchMock.deactivate();
    fetchMock.activate();
    fetchMock.disableNetConnect();
  });

  it.each<UncachedRead>([
    'basis statements',
    'investigation metadata',
    'control accounts',
    'language profile',
    'account samples',
  ])('never reads the %s on the plain client', async (name) => {
    await runRecordingReads([name]);
  });

  it('reads the stored inputs of each step in one transaction', async () => {
    expect(await runRecordingReads()).toEqual([
      ['basis statements', 'investigation metadata', 'control accounts', 'language profile', 'account samples'],
      ['control accounts', 'run list', 'language profile'],
      // The metadata write reads the column again in its own transaction.
      ['investigation metadata'],
    ]);
  });

  it('makes no R2 or model call inside a transaction (#552)', async () => {
    const investigationId = `no-io-in-transaction-${crypto.randomUUID()}`;
    await buildTwoAccountScenario({ investigationId });
    mockTriageResponse({ verdict: 'obviously_not_coordinated' });
    const real = testDb();
    let open = 0;
    const calls: Array<{ kind: 'r2' | 'manifest' | 'model'; inTransaction: boolean }> = [];
    const record = (kind: 'r2' | 'manifest' | 'model') => calls.push({ kind, inTransaction: open > 0 });
    const db: DatabaseClient = {
      prepare: (sql) => real.prepare(sql),
      withTransaction: async (run) => {
        open++;
        try {
          return await real.withTransaction(run);
        } finally {
          open--;
        }
      },
    };
    const bucket = testReasonerEnv().ARCHIVE;
    const archive = new Proxy(bucket, {
      get: (target, property) => {
        const member = Reflect.get(target, property) as unknown;
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => {
          record('r2');
          return (member as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const realFetch = globalThis.fetch;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((...args) => {
      record('model');
      return realFetch(...args);
    });
    manifestReads.onRead = () => record('manifest');
    try {
      await runAttribution({ ...testReasonerEnv(), DB: db, ARCHIVE: archive }, { investigationId });
    } finally {
      manifestReads.onRead = () => {};
      fetch.mockRestore();
    }

    // The run made these calls, so the record can see them.
    expect(calls.map((call) => call.kind)).toEqual(expect.arrayContaining(['manifest', 'model']));
    expect(calls.filter((call) => call.inTransaction)).toEqual([]);
  });

  // This reads the session level. It does not see a level set for one transaction.
  it('runs a transaction at REPEATABLE READ, so its reads share one snapshot', async () => {
    const row = await testDb().withTransaction((transaction) =>
      transaction.prepare('SELECT @@transaction_isolation AS level').first<{ level: string }>()
    );
    expect(row?.level).toBe('REPEATABLE-READ');
  });
});

describe('runAttribution', () => {
  it('excludes unverified legacy deletion signals from new attribution', async () => {
    const investigationId = `legacy-recollection-${crypto.randomUUID()}`;
    await buildTwoAccountScenario({ investigationId });
    const db = testDb();
    const timestamp = '2026-01-01T00:00:00.000Z';
    for (const [eventType, extractor] of [
      ['tweet_deletion', 'recollection_twitter'],
      ['observed_reply', 'test_events'],
    ]) {
      await db.prepare(
        `INSERT INTO event_features (investigation_id, platform, account_identifier,
           event_timestamp, event_type, extracted_at, extractor_name, extractor_version)
         VALUES (?, 'twitter', 'alice', ?, ?, ?, ?, '1.0.0')`
      ).bind(investigationId, timestamp, eventType, timestamp, extractor).run();
    }
    mockTriageResponse({ verdict: 'obviously_not_coordinated' });

    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      await runAttribution(testReasonerEnv(), { investigationId });
      const prompt = String(fetch.mock.calls[0]?.[1]?.body);
      expect(prompt).toContain('observed_reply');
      expect(prompt).not.toContain('tweet_deletion');
    } finally {
      fetch.mockRestore();
    }
    const { event_features: events } = await queryInvestigationFeatures(env.DB, {
      investigationId,
      scope: 'event',
    });
    expect(events.find((event) => event.event_type === 'tweet_deletion'))
      .toMatchObject({ unverified: true });
    expect(events.find((event) => event.event_type === 'observed_reply')?.unverified)
      .toBeUndefined();
  });

  it('records an insufficient row when triage filters the pair', async () => {
    const investigationId = `inv_triage_filter-${Date.now()}`;
    const { pair } = await buildTwoAccountScenario({
      investigationId,
      withPairFeatures: true,
    });

    mockTriageResponse({
      verdict: 'obviously_not_coordinated',
      reason: 'no shared signals of substance',
    });

    const summaries = await runAttribution(testReasonerEnv(), { investigationId });

    expect(summaries).toHaveLength(1);
    const [s] = summaries;
    expect(s.account_a).toBe(pair.account_a);
    expect(s.account_b).toBe(pair.account_b);
    expect(s.confidence_band).toBe('insufficient');
    expect(s.triage_verdict).toBe('obviously_not_coordinated');
    expect(s.reasoning_invoked).toBe(false);
    expect(s.reasoning_declined).toBe(false);

    const rows = await readAttributionRuns(testDb(), investigationId);
    expect(rows).toHaveLength(1);
    expect(rows[0].confidence_band).toBe('insufficient');
    expect(rows[0].account_a).toBe(pair.account_a);
    expect(rows[0].account_b).toBe(pair.account_b);
    expect(rows[0].platform_a).toBe('twitter');
    expect(rows[0].platform_b).toBe('twitter');
    expect(rows[0].manifest_hash_at_run).toBe(TEST_MANIFEST_HASH);
    expect(rows[0].output_summary).toMatch(/Triage filtered/);
    expect(rows[0].output_summary).toMatch(/no shared signals of substance/);
    expect(rows[0].reasoning_prompt_version).toBe('triage-v1');
  });

  it('keeps committed pairs and refuses writes for a pair in progress when the investigation is sealed', async () => {
    const investigationId = `attribution-seal-${crypto.randomUUID()}`;
    await buildTwoAccountScenario({ investigationId });
    const db = testDb();
    await addSeedAccount(db, { investigationId, platform: 'twitter', account: 'carol' });
    for (const reason of ['first pair', 'second pair']) {
      mockTriageResponse({ verdict: 'obviously_not_coordinated', reason });
    }

    const fetchGateway = globalThis.fetch;
    let calls = 0;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
      const response = await fetchGateway(...args);
      if (++calls === 2) {
        expect(await sealInvestigationIfActive(env.DB, investigationId, new Date().toISOString())).toBe(true);
      }
      return response;
    });

    try {
      await expect(runAttribution(testReasonerEnv(), { investigationId }))
        .rejects.toMatchObject({ code: 'read_only' });
      const runs = await readAttributionRuns(db, investigationId);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ account_a: 'alice', account_b: 'bob' });
      expect(fetch).toHaveBeenCalledTimes(2);

      await expect(runAttribution(testReasonerEnv(), { investigationId }))
        .rejects.toMatchObject({ code: 'read_only' });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      fetch.mockRestore();
    }
  });

  it.each(['a pair result', 'derived metadata'] as const)(
    'refuses to publish %s after the authorized investigation is replaced',
    async (boundary) => {
      const investigationId = `attribution-replaced-${crypto.randomUUID()}`;
      const { accessToken } = await buildTwoAccountScenario({ investigationId });
      const expectedHash = await hashAccessToken(accessToken);
      const db = testDb();
      const replacementMetadata = { triggering_events: [{ id: 'keep', timestamp: '2026-01-01T00:00:00Z' }] };
      const readMetadata = () => db.prepare(
        'SELECT metadata_json, updated_at FROM investigations WHERE id = ?'
      ).bind(investigationId).first();
      let before: Awaited<ReturnType<typeof readMetadata>> = null;
      const replaceInvestigation = async () => {
        const existingRuns = await readAttributionRuns(db, investigationId);
        expect(existingRuns).toHaveLength(boundary === 'a pair result' ? 0 : 1);
        await purgeInvestigation(env.DB, env.ARCHIVE, investigationId, expectedHash);
        await createInvestigation(db, { id: investigationId, metadata: replacementMetadata });
        before = await readMetadata();
      };

      mockTriageResponse({ verdict: 'obviously_not_coordinated' });
      const send = globalThis.fetch;
      const persist = attributionMetadata.persistAttributionMetadata;
      const spy = boundary === 'a pair result'
        ? vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (...args) => {
          const response = await send(...args);
          await replaceInvestigation();
          return response;
        })
        : vi.spyOn(attributionMetadata, 'persistAttributionMetadata').mockImplementationOnce(async (...args) => {
          await replaceInvestigation();
          return persist(...args);
        });

      try {
        const response = await worker.fetch(
          new Request(`http://localhost/investigations/${investigationId}/attribute`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}` },
          }),
          {
            ...env,
            AI_GATEWAY_URL: testReasonerEnv().AI_GATEWAY_URL,
            AI_GATEWAY_ALLOWED_HOSTS: 'gateway.test',
          },
        );

        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ code: 'invalid_token' });
        expect(spy).toHaveBeenCalledOnce();
        expect(before).not.toBeNull();
        expect(await readMetadata()).toEqual(before);
        expect(await readAttributionRuns(db, investigationId)).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    }
  );

  it.each([
    { provider: 'anthropic', valid: true },
    { provider: 'openai', valid: true },
    { provider: 'openai', valid: false },
  ] as const)('uses the same evidence and citation gates for $provider (valid citations: $valid)', async ({ provider, valid }) => {
    const investigationId = `inv_reasoning_consistent-${crypto.randomUUID()}`;
    const a = 'alice';
    const b = 'bob';

    // Seed multi-category features so the validator can pass §7.3.1's
    // >=3 distinct categories rule for the 'consistent' band. All
    // features are attached to account `a` for simplicity; the runner
    // pulls account_features for either account in the pair, and a
    // single account contributing >=3 categories is sufficient to
    // satisfy the citation aggregate.
    const { accessToken } = await createInvestigation(testDb(), { id: investigationId });
    await addSeedAccount(testDb(), {
      investigationId,
      platform: 'twitter',
      account: a,
      basisStatement: `seed reason for ${a}`,
    });
    await addSeedAccount(testDb(), {
      investigationId,
      platform: 'twitter',
      account: b,
      basisStatement: `seed reason for ${b}`,
    });
    const erId = await startExtractorRun(testDb(), {
      investigationId,
      extractorName: 'multi_category_test',
      status: 'completed',
    });
    const styloId = await insertAccountFeature(testDb(), {
      investigationId,
      platform: 'twitter',
      account: a,
      category: 'stylometric',
      name: 'function_word_top50',
      value: { kind: 'json', value: { the: 0.1, a: 0.05 } },
      extractorRunId: erId,
    });
    const tempoId = await insertAccountFeature(testDb(), {
      investigationId,
      platform: 'twitter',
      account: a,
      category: 'temporal',
      name: 'active_hour_pattern',
      value: { kind: 'json', value: { hours: [1, 2, 3] } },
      extractorRunId: erId,
    });
    const netId = await insertAccountFeature(testDb(), {
      investigationId,
      platform: 'twitter',
      account: a,
      category: 'network',
      name: 'follower_count_ratio',
      value: { kind: 'numeric', value: 0.42 },
      extractorRunId: erId,
    });

    const triage = { verdict: 'warrants_further_analysis' } as const;

    const claim: ReasoningClaim = {
      subject: {
        type: 'pair',
        account_a: a,
        account_b: b,
        platform_a: 'twitter',
        platform_b: 'twitter',
      },
      confidence_band: 'consistent',
      citations: [
        { signal_id: `account:${styloId}` },
        { signal_id: `account:${tempoId}` },
        { signal_id: `account:${netId}` },
      ],
      reasoning: `Cites account:${styloId} (stylometric), account:${tempoId} (temporal), and account:${netId} (network) across three categories consistent with a common operator.`,
    };
    const reasoning = {
      claims: [claim],
      declined_pairs: [],
      alternative_explanations: [
        {
          claim_index: 0,
          alternative: 'shared_editorial_coordination',
          assessment: 'weighs_against' as const,
          citations: [],
          reasoning: 'No editorial overlap signals are present in the seeded scenario.',
        },
      ],
    };

    let summaries;
    if (provider === 'anthropic') {
      mockTriageResponse(triage);
      mockReasoningResponse(reasoning);
      summaries = await runAttribution(testReasonerEnv(), { investigationId });
    } else {
      const fixtureKey = 'fixture-openai-key';
      const tier = (model: string, effort: string, maxOutputTokens: number, content: unknown) => fetchMock
        .get('https://api.openai.com')
        .intercept({
          method: 'POST',
          path: '/v1/responses',
          headers: { authorization: `Bearer ${fixtureKey}` },
          body(raw) {
            const request = JSON.parse(String(raw));
            return request.model === model && request.store === false && request.reasoning.effort === effort
              && request.max_output_tokens === maxOutputTokens && !('messages' in request)
              && typeof request.instructions === 'string' && request.input.includes('alice');
          },
        })
        .reply(200, {
          status: 'completed', model: model + '-fixture',
          output: [
            { type: 'reasoning', summary: [] },
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(content) }] },
          ],
        });
      if (!valid) reasoning.claims[0].citations[2].signal_id = 'account:9999999';
      tier('gpt-6-luna', 'none', 512, triage);
      tier('gpt-6.2-sol', 'medium', 8192, reasoning);
      const response = await worker.fetch(new Request(`http://localhost/investigations/${investigationId}/attribute`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', 'X-OpenAI-Api-Key': fixtureKey,
        },
        body: JSON.stringify({ provider, maxRetries: 1 }),
      }), { ...env, PUBLIC_BYOK_ONLY: '1' });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result).toMatchObject({ provider: 'openai', credential_source: 'request', mode: 'sync', pair_count: 1 });
      summaries = result.runs;
    }

    expect(summaries).toHaveLength(1);
    const [s] = summaries;
    expect(s.account_a).toBe(a);
    expect(s.account_b).toBe(b);
    const expectedBand = valid ? 'consistent' : 'insufficient';
    expect(s.confidence_band).toBe(expectedBand);
    expect(s.triage_verdict).toBe('warrants_further_analysis');
    expect(s.reasoning_invoked).toBe(true);
    expect(s.reasoning_declined).toBe(!valid);
    expect(s.reasoning_attempts).toBe(1);

    const rows = await readAttributionRuns(testDb(), investigationId);
    expect(rows).toHaveLength(1);
    expect(rows[0].confidence_band).toBe(expectedBand);
    if (provider === 'openai') expect(rows[0].model_version).toBe('gpt-6.2-sol-fixture');
    expect(rows[0].reasoning_prompt_version).toBe('reasoning-v1');
    expect(rows[0].output_summary).toMatch(new RegExp('^' + expectedBand));

    const parsed = JSON.parse(rows[0].output_json) as Record<string, unknown>;
    expect(parsed.triage).toBeTruthy();
    const persistedClaims = parsed.claims as Array<{ confidence_band: string }>;
    expect(persistedClaims).toHaveLength(valid ? 1 : 0);
    if (valid) expect(persistedClaims[0].confidence_band).toBe('consistent');
  });

  it('uses canonical account ordering on insert', async () => {
    // Pass accountA and accountB in non-canonical order (z before a)
    // and confirm the schema's tuple CHECK does not get violated because
    // the runner canonicalizes via canonicalPlatformedPair.
    const investigationId = `inv_canonical_order-${Date.now()}`;
    const { pair } = await buildTwoAccountScenario({
      investigationId,
      accountA: 'zebra',
      accountB: 'aardvark',
      withPairFeatures: true,
    });
    expect(pair.account_a).toBe('aardvark');
    expect(pair.account_b).toBe('zebra');

    mockTriageResponse({ verdict: 'obviously_not_coordinated', reason: 'test' });

    const summaries = await runAttribution(testReasonerEnv(), { investigationId });
    expect(summaries).toHaveLength(1);
    expect(summaries[0].account_a).toBe('aardvark');
    expect(summaries[0].account_b).toBe('zebra');

    const rows = await readAttributionRuns(testDb(), investigationId);
    expect(rows).toHaveLength(1);
    expect(rows[0].account_a).toBe('aardvark');
    expect(rows[0].account_b).toBe('zebra');
  });

  it('warns in the response and stored summary when signals are outside the pair platforms', async () => {
    const investigationId = `unmatched-platform-signals-${crypto.randomUUID()}`;
    const db = testDb();
    await createInvestigation(db, { id: investigationId });
    for (const account of ['alice', 'bob']) {
      await addSeedAccount(db, { investigationId, platform: 'twitter', account });
      await insertAccountFeature(db, {
        investigationId,
        platform: 'unknown',
        account,
        category: 'metadata',
        name: 'fixture_unscoped_feature',
        value: { kind: 'numeric', value: 1 },
      });
    }
    mockTriageResponse({ verdict: 'obviously_not_coordinated', reason: 'no scoped evidence' });

    const [summary] = await runAttribution(testReasonerEnv(), { investigationId });
    expect(summary).toMatchObject({ warning: 'no_scoped_signals', confidence_band: 'insufficient' });
    const [stored] = await readAttributionRuns(db, investigationId);
    expect(stored.input_feature_count).toBe(0);
    expect(stored.output_summary).toContain('No signals matched the account platforms for this pair.');
  });

  it('keeps shared handles scoped to each pair and retains events from both sides', async () => {
    const investigationId = `platform-signals-${crypto.randomUUID()}`;
    const db = testDb();
    const account = 'shared_synth';
    const platforms = ['bluesky', 'mastodon', 'twitter'];
    await createInvestigation(db, { id: investigationId });
    const accountFeatureIds = new Map<string, string>();
    for (const platform of platforms) {
      await addSeedAccount(db, { investigationId, platform, account });
      const id = await insertAccountFeature(db, {
        investigationId,
        platform,
        account,
        category: 'stylometric',
        name: 'fixture_account_feature',
        value: { kind: 'numeric', value: 1 },
      });
      accountFeatureIds.set(platform, `account:${id}`);
    }

    const pairs = [
      ['bluesky', 'mastodon'],
      ['bluesky', 'twitter'],
      ['mastodon', 'twitter'],
    ];
    const pairFeatureIds: string[] = [];
    for (const [platformA, platformB] of pairs) {
      const id = await insertPairFeature(db, {
        investigationId, platformA, platformB, accountA: account, accountB: account,
        category: 'stylometric', name: 'fixture_pair_feature', value: { kind: 'numeric', value: 1 },
      });
      pairFeatureIds.push(`pair:${id}`);
      mockTriageResponse({ verdict: 'obviously_not_coordinated', reason: 'synthetic fixture' });
    }

    const eventRows = [
      ...Array.from({ length: 501 }, () => ['bluesky', '2026-01-01T00:00:00.000Z']),
      ['mastodon', '2026-01-02T00:00:00.000Z'],
      ['twitter', '2026-01-02T00:00:00.000Z'],
    ];
    await db.prepare(
      `INSERT INTO event_features (
         investigation_id, platform, account_identifier, event_timestamp, event_type,
         extracted_at, extractor_name, extractor_version
       ) VALUES ${eventRows.map(() => "(?, ?, ?, ?, 'fixture_event', ?, 'test', '1')").join(', ')}`
    ).bind(...eventRows.flatMap(([platform, time]) => [investigationId, platform, account, time, time])).run();

    const reasonerEnv = testReasonerEnv();
    const prepare = vi.spyOn(reasonerEnv.DB, 'prepare');
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      const runs = await runAttribution(reasonerEnv, { investigationId, randomizationSeed: 'platform-test' });
      expect(runs).toHaveLength(3);
      const persisted = await readAttributionRuns(db, investigationId);
      expect(persisted.map((run) => `${run.platform_a}:${run.platform_b}`).sort())
        .toEqual(pairs.map((pair) => pair.join(':')).sort());
      expect(prepare.mock.calls.filter(([sql]) => sql.includes('FROM account_features af'))).toHaveLength(3);
      expect(prepare.mock.calls.filter(([sql]) => sql.includes('FROM event_features ef'))).toHaveLength(3);

      const prompts = fetch.mock.calls.map(([, init]) => {
        const body = JSON.parse(String(init?.body)) as { messages: [{ content: string }] };
        const [, json] = body.messages[0].content.split('\n\n[', 2);
        return JSON.parse('[' + json.split('\n\nProduce the JSON verdict')[0]) as PresentedSignal[];
      });

      for (const [index, signals] of prompts.entries()) {
        const [left, right] = pairs[index];
        expect(signals.filter((s) => s.signal_id.startsWith('pair:')).map((s) => s.signal_id))
          .toEqual([pairFeatureIds[index]]);
        expect(signals.filter((s) => s.signal_id.startsWith('account:')).map((s) => s.signal_id))
          .toEqual(expect.arrayContaining([accountFeatureIds.get(left), accountFeatureIds.get(right)]));
        expect(signals.filter((s) => s.signal_id.startsWith('account:'))).toHaveLength(2);
        const events = signals.filter((s) => s.signal_id.startsWith('event:'));
        expect(events).toHaveLength(left === 'bluesky' ? 500 : 2);
        expect(new Set(events.flatMap((event) => event.scope.type === 'account' ? [event.scope.platform] : [])))
          .toEqual(new Set([left, right]));
      }
    } finally {
      fetch.mockRestore();
      prepare.mockRestore();
    }
  });

  it('records the OpenAI provider and model on a transport failure', async () => {
    const investigationId = `inv_openai_transport-${crypto.randomUUID()}`;
    await createInvestigation(testDb(), { id: investigationId });
    const erId = await startExtractorRun(testDb(), {
      investigationId, extractorName: 'openai_transport_test', status: 'completed',
    });
    for (const acct of ['alice', 'bob']) {
      await addSeedAccount(testDb(), {
        investigationId, platform: 'twitter', account: acct, basisStatement: `seed reason for ${acct}`,
      });
      await insertAccountFeature(testDb(), {
        investigationId, platform: 'twitter', account: acct, category: 'stylometric',
        name: 'function_word_distribution', value: { kind: 'json', value: { the: 0.1 } }, extractorRunId: erId,
      });
    }
    fetchMock.get('https://api.openai.com').intercept({ method: 'POST', path: '/v1/responses' })
      .reply(400, 'rejected');

    await runAttribution({
      ...testReasonerEnv(),
      LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'fixture', AI_GATEWAY_URL: 'https://api.openai.com',
      TRIAGE_MODEL: 'gpt-6-luna', REASONING_MODEL: 'gpt-6.2-sol',
    }, { investigationId, skipTriage: true });

    const [row] = await readAttributionRuns(testDb(), investigationId);
    expect(row.output_summary).toMatch(/transport failure/i);
    expect(row.model_name).toBe('gpt-6.2-sol');
    expect(JSON.parse(row.output_json).methodology_metadata).toMatchObject({
      model_provider: 'openai', model_identifier: 'gpt-6.2-sol',
    });
  });

  it('isolates a per-pair transport failure: the failing pair declines and later pairs still run (#96)', async () => {
    // Three accounts -> three ordered pairs. With skipTriage the runner
    // makes exactly one reasoning call per pair, so queued gateway
    // intercepts map 1:1 to pairs in canonical order. We fail the
    // middle pair's call with a non-retryable HTTP 400 and assert the
    // loop continues past it (§7.2.3 per-pair isolation, verified in
    // the #88 audit but previously unpinned): the failing pair gets a
    // declined transport-failure row, the surrounding pairs still write
    // rows, and runAttribution does not throw.
    const investigationId = `inv_pair_isolation-${Date.now()}`;
    const accounts = ['alice', 'bob', 'carol']; // already ascending

    await createInvestigation(testDb(), { id: investigationId });
    const erId = await startExtractorRun(testDb(), {
      investigationId,
      extractorName: 'isolation_test',
      status: 'completed',
    });
    for (const acct of accounts) {
      await addSeedAccount(testDb(), {
        investigationId,
        platform: 'twitter',
        account: acct,
        basisStatement: `seed reason for ${acct}`,
      });
      await insertAccountFeature(testDb(), {
        investigationId,
        platform: 'twitter',
        account: acct,
        category: 'stylometric',
        name: 'function_word_distribution',
        value: { kind: 'json', value: { the: 0.1, a: 0.05 } },
        extractorRunId: erId,
      });
    }

    // Three reasoning calls, one per pair (skipTriage). Exactly one of
    // the three fails with a non-retryable HTTP 400; the other two
    // succeed with an empty-claims (insufficient) reasoning output. The
    // isolation contract does not depend on which pair the transport
    // failure lands on, so the assertions pin the invariant (one
    // declined, the rest processed, no throw) rather than a specific
    // pair, which would over-couple to fetchMock interceptor ordering.
    mockReasoningResponse({ claims: [] });
    mockGatewayHttpError(400, "simulated non-retryable gateway failure");
    mockReasoningResponse({ claims: [] });

    const summaries = await runAttribution(testReasonerEnv(), {
      investigationId,
      skipTriage: true,
    });

    // No throw escaped runAttribution and every pair produced a summary.
    expect(summaries).toHaveLength(3);

    // Exactly one pair is the declined transport failure; the other two
    // are not declined. This is the per-pair isolation invariant: a
    // mid-batch transport error does not abort the remaining pairs.
    const failed = summaries.filter((s) => s.reasoning_declined);
    expect(failed).toHaveLength(1);
    expect(failed[0].confidence_band).toBe("insufficient");

    const survived = summaries.filter((s) => !s.reasoning_declined);
    expect(survived).toHaveLength(2);

    // One attribution_runs row per pair regardless of the mid-batch
    // failure: exactly one transport-failure row, two clean rows.
    const rows = await readAttributionRuns(testDb(), investigationId);
    expect(rows).toHaveLength(3);

    const transportRows = rows.filter((r) =>
      /transport failure/i.test(r.output_summary)
    );
    expect(transportRows).toHaveLength(1);
    expect(transportRows[0].confidence_band).toBe("insufficient");

    const cleanRows = rows.filter(
      (r) => !/transport failure/i.test(r.output_summary)
    );
    expect(cleanRows).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Cluster claim handling (deferred)
// ---------------------------------------------------------------------------
//
// derivePairBand intentionally ignores cluster claims when selecting
// the band for an attribution_runs row. The cluster band is still
// persisted in output_json. A future test should seed three accounts,
// mock a reasoning output with two pair claims and one cluster claim,
// and assert that the cluster band appears in the persisted JSON but
// does not influence the per-pair confidence_band column.
