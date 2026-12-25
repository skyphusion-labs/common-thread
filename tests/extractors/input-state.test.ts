/**
 * A value from a run that is not clean is never shown as sufficient (#546,
 * paper sections 3.4, 6.4.1, 5.1.4 and 8.1), and one identifier on two
 * platforms is two accounts (#561, section 4.4).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fetchMock } from '../helpers/undici-mock';
import { collectArtifact } from '../../implementation/archive/example';
import { toPresentationConfidence } from '../../implementation/extractors/confidence';
import { runEngagementPairExtractors } from '../../implementation/extractors/engagement-pair-runner';
import type { EngagementPairFeatureExtractor } from '../../implementation/extractors/event-types';
import { runPairExtractors } from '../../implementation/extractors/pair-runner';
import { AmplificationExtractor } from '../../implementation/extractors/network/amplification';
import { CoEngagementTimingExtractor } from '../../implementation/extractors/network/co-engagement-timing';
import { BackgroundNoveltyPairExtractor } from '../../implementation/extractors/stylometric/background-novelty-pair';
import type { AccountFeatureMap, PairFeatureExtractor } from '../../implementation/extractors/pair-types';
import { queryInvestigationFeatures } from '../../implementation/features/query';
import { annotateControlComparisons } from '../../implementation/reasoner/control-comparison';
import { runAttribution } from '../../implementation/reasoner/runner';
import type { PresentedSignal, ReasoningOutput } from '../../implementation/reasoner/types';
import { buildInvestigationEvidencePacket } from '../../implementation/reporting/evidence-packet';
import {
  addSeedAccount,
  createInvestigation,
  insertAccountFeature,
  insertPairFeature,
  startExtractorRun,
} from '../helpers/db';
import { mockTriageResponse } from '../helpers/llm';
import { env, testDb, testReasonerEnv } from '../helpers/test-env';

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterAll(() => {
  fetchMock.deactivate();
});

async function investigation(accounts: Array<[string, string]>): Promise<string> {
  const id = `input-state-${crypto.randomUUID()}`;
  await createInvestigation(testDb(), { id });
  for (const [platform, account] of accounts) {
    await addSeedAccount(testDb(), { investigationId: id, platform, account });
  }
  await artifact(id);
  return id;
}

function run(
  investigationId: string,
  status: 'running' | 'completed' | 'failed' | 'partial',
  errorMessage: string | null = null
): Promise<number> {
  return startExtractorRun(testDb(), {
    investigationId,
    extractorName: `source_${status}`,
    status,
    errorMessage,
  });
}

function accountRow(
  investigationId: string,
  account: string,
  extractorRunId: number | undefined,
  name = 'vocabulary'
): Promise<number> {
  return insertAccountFeature(testDb(), {
    investigationId,
    platform: 'twitter',
    account,
    category: 'network',
    name,
    value: { kind: 'numeric', value: 1 },
    confidenceFlag: 'sufficient',
    extractorRunId,
    artifactHashes: [`${account}-${name}`.padEnd(64, '0')],
  });
}

function pairRow(
  investigationId: string,
  left: string,
  right: string,
  name: string,
  extractorRunId: number
): Promise<number> {
  return insertPairFeature(testDb(), {
    investigationId,
    platformA: 'twitter',
    platformB: 'twitter',
    accountA: left,
    accountB: right,
    category: 'network',
    name,
    value: { kind: 'numeric', value: 1 },
    extractorRunId,
    artifactHashes: ['f'.repeat(64)],
  });
}

async function pairStates(investigationId: string): Promise<Record<string, string | null>> {
  const { results } = await testDb()
    .prepare(
      `SELECT account_a, account_b, input_state FROM pair_features
       WHERE investigation_id = ? AND superseded_at IS NULL ORDER BY id`
    )
    .bind(investigationId)
    .all<{ account_a: string; account_b: string; input_state: string | null }>();
  return Object.fromEntries((results ?? []).map((r) => [`${r.account_a}:${r.account_b}`, r.input_state]));
}

/** A pair extractor with one value. The runner does the input record. */
function fakePairExtractor(withContext: boolean): PairFeatureExtractor {
  return {
    name: withContext ? 'fake_pair_context' : 'fake_pair',
    version: '1.0.0',
    category: 'network',
    requiredAccountFeatures: ['vocabulary'],
    contextAccountFeatures: withContext ? ['background'] : [],
    ...(withContext ? { buildContext: () => ({}) } : {}),
    extract: () => [{ category: 'network', name: 'fake', value: { kind: 'numeric', value: 1 } }],
  } as PairFeatureExtractor;
}

const pairEnv = () => ({ DB: testDb(), ARCHIVE: env.ARCHIVE });

/** The pair runner needs a manifest, so the investigation has one artifact. */
function artifact(investigationId: string): Promise<unknown> {
  return collectArtifact(env, new TextEncoder().encode('{}'), {
    source: 'https://example.test/a',
    investigationId,
    account: 'alice',
    tool: 'test',
    toolVersion: '1.0.0',
    mimeType: 'application/json',
  });
}

/** Run attribution and return the signal table that the model saw. */
async function present(investigationId: string): Promise<Record<string, string>> {
  mockTriageResponse({ verdict: 'obviously_not_coordinated' });
  const fetch = vi.spyOn(globalThis, 'fetch');
  try {
    await runAttribution(testReasonerEnv(), { investigationId });
    const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)) as { messages: [{ content: string }] };
    const [, json] = body.messages[0].content.split('\n\n[', 2);
    const signals = JSON.parse('[' + json.split('\n\nProduce the JSON verdict')[0]) as PresentedSignal[];
    return Object.fromEntries(signals.map((s) => [s.signal_id, s.confidence_flag]));
  } finally {
    fetch.mockRestore();
  }
}

/** Cite the signals in the stored output, so that the packet appendix holds them. */
async function cite(investigationId: string, signalIds: string[]): Promise<void> {
  const stored = await testDb()
    .prepare('SELECT id, output_json FROM attribution_runs WHERE investigation_id = ? ORDER BY id DESC LIMIT 1')
    .bind(investigationId)
    .first<{ id: number; output_json: string }>();
  const output = JSON.parse(stored!.output_json) as ReasoningOutput;
  output.claims = [{
    subject: { type: 'pair', account_a: 'alice', account_b: 'bob' },
    confidence_band: 'insufficient',
    citations: signalIds.map((signal_id) => ({ signal_id })),
    reasoning: 'test',
  }] as unknown as ReasoningOutput['claims'];
  await testDb()
    .prepare('UPDATE attribution_runs SET output_json = ? WHERE id = ?')
    .bind(JSON.stringify(output), stored!.id)
    .run();
}

describe('shown confidence (#546)', () => {
  it('N1: a stored sufficient does not hide a run that is not clean', () => {
    expect(toPresentationConfidence('sufficient', false)).toBe('degraded');
    expect(toPresentationConfidence('sufficient', true, false)).toBe('degraded');
    expect(toPresentationConfidence('sufficient', true)).toBe('sufficient');
    expect(toPresentationConfidence('marginal', true)).toBe('degraded');
    expect(toPresentationConfidence(null, true)).toBe('sufficient');
  });

  async function mixedRows() {
    const id = await investigation([['twitter', 'alice'], ['twitter', 'bob']]);
    const clean = await run(id, 'completed');
    const failed = await run(id, 'failed', 'MARKER');
    const withErrors = await run(id, 'completed', 'MARKER');

    const underFailed = await accountRow(id, 'alice', failed, 'under_failed');
    const underClean = await accountRow(id, 'bob', clean, 'under_clean');
    const noRun = await accountRow(id, 'bob', undefined, 'no_run');
    const underErrors = await accountRow(id, 'alice', withErrors, 'under_errors');
    const noRecord = await pairRow(id, 'alice', 'bob', 'no_record', clean);
    const recordedClean = await pairRow(id, 'alice', 'bob', 'recorded_clean', clean);
    const contextNot = await pairRow(id, 'alice', 'bob', 'context_not', clean);
    for (const [rowId, state] of [[noRecord, null], [recordedClean, 'clean'], [contextNot, 'context_not_clean']] as const) {
      await testDb()
        .prepare("UPDATE pair_features SET confidence_flag = 'sufficient', input_state = ? WHERE id = ?")
        .bind(state, rowId)
        .run();
    }
    const expected: Record<string, string> = {
      [`account:${underFailed}`]: 'degraded',
      [`account:${underClean}`]: 'sufficient',
      [`account:${noRun}`]: 'degraded',
      [`account:${underErrors}`]: 'degraded',
      [`pair:${noRecord}`]: 'degraded',
      [`pair:${recordedClean}`]: 'sufficient',
      [`pair:${contextNot}`]: 'degraded',
    };
    return { id, expected };
  }

  it('N1 and N4: the reasoner shows a row as degraded unless all its records are clean', async () => {
    const { id, expected } = await mixedRows();
    expect(await present(id)).toEqual(expected);
  });

  it('the feature API shows the same flag as the reasoner', async () => {
    const { id, expected } = await mixedRows();
    const features = await queryInvestigationFeatures(env.DB, { investigationId: id });
    const shown = [
      ...features.account_features.map((f) => [`account:${f.id}`, f.confidence_flag]),
      ...features.pair_features.map((f) => [`pair:${f.id}`, f.confidence_flag]),
    ];
    expect(Object.fromEntries(shown)).toEqual(expected);
  });

  it('the evidence packet shows the same flag as the reasoner', async () => {
    const { id, expected } = await mixedRows();
    await present(id);
    await cite(id, Object.keys(expected));
    const packet = await buildInvestigationEvidencePacket(env.DB, env.ARCHIVE, id);
    expect(Object.fromEntries(packet!.signal_appendix.map((r) => [r.signal_id, r.confidence_flag]))).toEqual(expected);
  });

  it('N5: the feature API returns closed words and never the error message', async () => {
    const id = await investigation([['twitter', 'alice']]);
    await accountRow(id, 'alice', await run(id, 'completed', 'MARKER'), 'under_errors');
    await accountRow(id, 'alice', undefined, 'no_run');
    const features = await queryInvestigationFeatures(env.DB, { investigationId: id });
    expect(JSON.stringify(features)).not.toContain('MARKER');
    expect(
      Object.fromEntries(features.account_features.map((f) => [f.feature_name, [f.extractor_run_state, f.extractor_run_attempt]]))
    ).toEqual({ under_errors: ['completed_with_errors', 1], no_run: ['unknown', null] });
  });
});

describe('pair input state (#546)', () => {
  it.each(['failed', 'running', 'partial'] as const)(
    'N2: an input row under a %s run marks the pair and the pair run still completes',
    async (status) => {
      const id = await investigation([['twitter', 'alice'], ['twitter', 'bob']]);
      await accountRow(id, 'alice', await run(id, status));
      await accountRow(id, 'bob', await run(id, 'completed'));
      const [result] = await runPairExtractors(pairEnv(), { investigationId: id, extractors: [fakePairExtractor(false)] });
      expect(await pairStates(id)).toEqual({ 'alice:bob': 'input_not_clean' });
      const stored = await testDb()
        .prepare('SELECT status FROM extractor_runs WHERE id = ?')
        .bind(result.extractorRunId)
        .first<{ status: string }>();
      expect(stored!.status).toBe('completed');
    }
  );

  it('N3: a context row that is not clean marks the pair of two clean accounts', async () => {
    const id = await investigation([['twitter', 'alice'], ['twitter', 'bob'], ['twitter', 'carol']]);
    const clean = await run(id, 'completed');
    await accountRow(id, 'alice', clean);
    await accountRow(id, 'bob', clean);
    await accountRow(id, 'carol', await run(id, 'failed'), 'background');
    await runPairExtractors(pairEnv(), { investigationId: id, extractors: [fakePairExtractor(true)] });
    expect(await pairStates(id)).toEqual({ 'alice:bob': 'context_not_clean' });
  });

  it('records clean when every row comes from a clean run', async () => {
    const id = await investigation([['twitter', 'alice'], ['twitter', 'bob']]);
    const clean = await run(id, 'completed');
    await accountRow(id, 'alice', clean);
    await accountRow(id, 'bob', clean);
    await runPairExtractors(pairEnv(), { investigationId: id, extractors: [fakePairExtractor(true)] });
    expect(await pairStates(id)).toEqual({ 'alice:bob': 'clean' });
  });

  it('#561: a control flag belongs to one platform only', async () => {
    const id = await investigation([['twitter', 'xavier'], ['mastodon', 'xavier']]);
    await testDb()
      .prepare("UPDATE seed_accounts SET is_control = 1 WHERE investigation_id = ? AND platform = 'twitter'")
      .bind(id)
      .run();
    const clean = await run(id, 'completed');
    for (const platform of ['twitter', 'mastodon']) {
      await insertAccountFeature(testDb(), {
        investigationId: id, platform, account: 'xavier', category: 'network', name: 'vocabulary',
        value: { kind: 'numeric', value: 1 }, extractorRunId: clean, artifactHashes: [platform.padEnd(64, '0')],
      });
    }
    const seen: boolean[] = [];
    const extractor = {
      ...fakePairExtractor(false),
      buildContext: (accounts: ReadonlyArray<{ isControl?: boolean }>) => {
        seen.push(...accounts.map((a) => a.isControl === true));
        return {};
      },
    } as PairFeatureExtractor;
    await runPairExtractors(pairEnv(), { investigationId: id, extractors: [extractor] });
    expect(seen.sort()).toEqual([false, true]);
  });
});

describe('control comparison (#546)', () => {
  it('N6: a control row under a failed run still marks the claim, and an absent row is listed', async () => {
    const id = await investigation([['twitter', 'alice'], ['twitter', 'bob'], ['twitter', 'ctl']]);
    const clean = await run(id, 'completed');
    const target = await pairRow(id, 'alice', 'bob', 'burrows_delta', clean);
    const control = await pairRow(id, 'alice', 'ctl', 'burrows_delta', await run(id, 'failed'));
    const output = await annotateControlComparisons(
      testDb(),
      id,
      { account_a: 'alice', account_b: 'bob', platform_a: 'twitter', platform_b: 'twitter' },
      [{ account: 'ctl', platform: 'twitter' }],
      {
        claims: [{ confidence_band: 'consistent', citations: [{ signal_id: `pair:${target}` }] }],
      } as unknown as ReasoningOutput
    );
    expect(output.unreliable_claim_indices).toEqual([0]);
    expect(output.control_comparisons?.[0].matching_features[0]).toMatchObject({
      control_signal_id: `pair:${control}`,
      control_state: 'run_not_clean',
    });
    expect(output.control_rows_absent).toEqual([
      expect.objectContaining({ target_account: 'bob', control_account: 'ctl', feature_name: 'burrows_delta' }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Engagement pairs
// ---------------------------------------------------------------------------

const T0 = Date.parse('2026-01-05T10:00:00.000Z');
let eventNumber = 0;

async function event(
  investigationId: string,
  platform: string,
  account: string,
  targetAuthor: string,
  targetPostId: string,
  offsetSeconds: number,
  extractorRunId: number
): Promise<void> {
  const inserted = await testDb()
    .prepare(
      `INSERT INTO event_features (
         investigation_id, platform, account_identifier, event_timestamp, event_type,
         event_data_json, extracted_at, extractor_name, extractor_version, extractor_run_id
       ) VALUES (?, ?, ?, ?, 'reply', ?, ?, 'test_events', '1.0.0', ?)`
    )
    .bind(
      investigationId,
      platform,
      account,
      new Date(T0 + offsetSeconds * 1000).toISOString(),
      JSON.stringify({ engagement_kind: 'reply', target_author: targetAuthor, target_post_id: targetPostId }),
      new Date().toISOString(),
      extractorRunId
    )
    .run();
  await testDb()
    .prepare('INSERT INTO event_feature_provenance (event_feature_id, artifact_hash) VALUES (?, ?)')
    .bind(inserted.meta.last_row_id, String(++eventNumber).padStart(64, 'e'))
    .run();
}

describe('engagement pairs', () => {
  it('#561: keeps one identifier on two platforms apart and stores no combined key', async () => {
    const id = await investigation([['twitter', 'xavier'], ['mastodon', 'xavier'], ['twitter', 'bob']]);
    const clean = await run(id, 'completed');
    await event(id, 'twitter', 'xavier', 'news', 'p1', 0, clean);
    await event(id, 'mastodon', 'xavier', 'news', 'p1', 5, clean);
    await event(id, 'twitter', 'bob', 'news', 'p1', 60, clean);
    await event(id, 'twitter', 'bob', 'xavier', 'own-post', 90, clean);
    // On mastodon, "bob" is another account than twitter:bob.
    await event(id, 'mastodon', 'xavier', 'bob', 'other-post', 95, clean);

    await runEngagementPairExtractors(pairEnv(), {
      investigationId: id,
      extractors: [new CoEngagementTimingExtractor(), new AmplificationExtractor()],
    });

    const { results } = await testDb()
      .prepare(
        `SELECT platform_a, account_a, platform_b, account_b, feature_name,
                feature_value_numeric, CAST(feature_value_json AS CHAR) AS json
         FROM pair_features WHERE investigation_id = ? AND superseded_at IS NULL`
      )
      .bind(id)
      .all<{ platform_a: string; account_a: string; platform_b: string; account_b: string; feature_name: string; feature_value_numeric: number | null; json: string | null }>();
    const rows = results ?? [];
    expect(new Set(rows.map((r) => `${r.platform_a}:${r.account_a}+${r.platform_b}:${r.account_b}`)))
      // The two xavier accounts are a pair of their own: bob engaged with one.
      .toEqual(new Set(['twitter:bob+twitter:xavier', 'mastodon:xavier+twitter:xavier']));
    const value = (name: string) =>
      rows.find((r) => r.feature_name === name && r.account_a === 'bob' && r.platform_b === 'twitter');
    // No seed account engaged with mastodon:xavier.
    expect(
      rows.find((r) => r.feature_name === 'amplification_seed_engagement_on_a_count' && r.platform_a === 'mastodon')
        ?.feature_value_numeric
    ).toBe(0);
    expect(value('co_engagement_delta_min_ms')?.feature_value_numeric).toBe(60_000);
    expect(value('amplification_a_of_b_count')?.feature_value_numeric).toBe(1);
    expect(value('amplification_b_of_a_count')?.feature_value_numeric).toBe(0);
    expect(JSON.parse(value('co_engagement_shared_targets')!.json!)).toEqual([
      { target_key: 'news:p1', target_author: 'news', target_post_id: 'p1', delta_ms: 60_000 },
    ]);

    const features = await queryInvestigationFeatures(env.DB, {
      investigationId: id,
      includeProvenance: true,
    });
    // NUL is the separator of the in-memory key. JSON writes it as \u0000.
    expect(JSON.stringify([rows, features])).not.toContain('\\u0000');

    // Three seed accounts make three pairs. present() mocks one response.
    for (let i = 0; i < 2; i++) mockTriageResponse({ verdict: 'obviously_not_coordinated' });
    await present(id);
    await cite(id, features.pair_features.map((f) => `pair:${f.id}`));
    const packet = await buildInvestigationEvidencePacket(env.DB, env.ARCHIVE, id);
    expect(packet!.signal_appendix.length).toBeGreaterThan(0);
    expect(JSON.stringify(packet)).not.toContain('\\u0000');
  });

  it('#561: an engagement control flag belongs to one platform only', async () => {
    const id = await investigation([['twitter', 'xavier'], ['mastodon', 'xavier']]);
    await testDb()
      .prepare("UPDATE seed_accounts SET is_control = 1 WHERE investigation_id = ? AND platform = 'twitter'")
      .bind(id)
      .run();
    const clean = await run(id, 'completed');
    await event(id, 'twitter', 'xavier', 'news', 'p1', 0, clean);
    await event(id, 'mastodon', 'xavier', 'news', 'p1', 5, clean);

    const seen: Array<[string, boolean]> = [];
    const extractor = {
      name: 'fake_engagement_control',
      version: '1.0.0',
      category: 'network',
      requiredEventTypes: ['reply'],
      buildContext: (accounts: ReadonlyArray<{ events: ReadonlyArray<{ platform: string }>; isControl?: boolean }>) => {
        seen.push(...accounts.map((a): [string, boolean] => [a.events[0].platform, a.isControl === true]));
        return {};
      },
      extract: () => [],
    } as unknown as EngagementPairFeatureExtractor;
    await runEngagementPairExtractors(pairEnv(), { investigationId: id, extractors: [extractor] });

    expect(Object.fromEntries(seen)).toEqual({ twitter: true, mastodon: false });
  });

  it('N2 and N3: records the state of event inputs and of the shared context', async () => {
    const id = await investigation([['twitter', 'alice'], ['twitter', 'bob'], ['twitter', 'carol']]);
    const clean = await run(id, 'completed');
    await event(id, 'twitter', 'alice', 'news', 'p1', 0, clean);
    await event(id, 'twitter', 'bob', 'news', 'p1', 60, clean);
    await event(id, 'twitter', 'carol', 'news', 'p1', 90, await run(id, 'failed'));

    await runEngagementPairExtractors(pairEnv(), { investigationId: id, extractors: [new CoEngagementTimingExtractor()] });

    expect(await pairStates(id)).toEqual({
      'alice:bob': 'context_not_clean',
      'alice:carol': 'input_not_clean',
      'bob:carol': 'input_not_clean',
    });
  });
});

describe('background novelty (#561)', () => {
  const terms = (counts: Record<string, number>): AccountFeatureMap =>
    new Map([['account_term_tf', { kind: 'json' as const, value: counts }]]);

  it('compares the two corpora of one identifier on two platforms', () => {
    const extractor = new BackgroundNoveltyPairExtractor();
    const background: AccountFeatureMap = new Map([
      ['background_doc_count', { kind: 'numeric' as const, value: 100 }],
      ['background_term_df', { kind: 'json' as const, value: { one: 1, two: 1 } }],
    ]);
    const first = terms({ one: 3 });
    const second = terms({ two: 3 });
    const context = extractor.buildContext([
      { account: 'control', features: background, isControl: true },
      { account: 'xavier', features: first },
      { account: 'xavier', features: second },
    ]);
    const overlap = extractor
      .extract('xavier', 'xavier', first, second, context)
      .find((f) => f.name === 'background_tfidf_term_overlap_count');
    expect(overlap?.value).toEqual({ kind: 'numeric', value: 0 });
  });
});
