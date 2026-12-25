/**
 * Reason texts that are stored, returned or signed are fixed text and a code
 * from a closed list (#537). Each case puts a marker where an old reason text
 * took it from. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchMock } from '../helpers/undici-mock';
import worker from '../../implementation/workers/index';
import { runAttribution } from '../../implementation/reasoner/runner';
import { buildEvidencePacket, buildInvestigationEvidencePacket } from '../../implementation/reporting/evidence-packet';
import { investigationManifestPath, investigationSignaturesPath } from '../../implementation/archive/paths';
import {
  shownSignedAt,
  shownSignerId,
  SIGNED_AT_NOT_SHOWN,
  SIGNER_ID_NOT_SHOWN,
  verifyManifestSignature,
  verifyPacketSignature,
} from '../../implementation/archive/signing';
import { addSeedAccount, createInvestigation, insertPairFeature, readAttributionRuns, startExtractorRun } from '../helpers/db';
import { storedReason } from '../../implementation/reason-codes';
import { env, testDb, testReasonerEnv } from '../helpers/test-env';
import { mockReasoningMalformed } from '../helpers/llm';

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterAll(() => {
  fetchMock.assertNoPendingInterceptors();
});

async function pairInvestigation(): Promise<string> {
  const db = testDb();
  const { id } = await createInvestigation(db, { id: `stored-reason-${crypto.randomUUID()}` });
  for (const account of ['alpha_synth', 'beta_synth']) {
    await addSeedAccount(db, { investigationId: id, platform: 'twitter', account, basisStatement: 'synthetic' });
  }
  const extractorRunId = await startExtractorRun(db, { investigationId: id, extractorName: 'synthetic', status: 'completed' });
  await insertPairFeature(db, {
    investigationId: id,
    accountA: 'alpha_synth',
    accountB: 'beta_synth',
    platformA: 'twitter',
    platformB: 'twitter',
    category: 'network',
    name: 'follower_overlap_jaccard',
    value: { kind: 'numeric', value: 0.8 },
    extractorRunId,
  });
  const line = {
    hash: '1'.padStart(64, '0'),
    source: 'synthetic',
    collectedAt: new Date().toISOString(),
    investigationId: id,
    collectionMethod: { tool: 'test', version: '1' },
    status: 'present',
  };
  await env.ARCHIVE.put(investigationManifestPath(id), new TextEncoder().encode(JSON.stringify(line) + '\n'));
  return id;
}

/** Run one attribution and return everything that it stored or signs. */
async function attributionTexts(investigationId: string): Promise<{ summary: string; everything: string }> {
  await runAttribution(testReasonerEnv(), { investigationId, skipTriage: true, maxRetries: 1 });
  const [row] = await readAttributionRuns(testDb(), investigationId);
  const packet = await buildInvestigationEvidencePacket(env.DB, env.ARCHIVE, investigationId);
  return {
    summary: row.output_summary,
    everything: [row.output_summary, row.output_json, JSON.stringify(packet)].join('\n'),
  };
}

describe('a declined reasoning call stores no model output', () => {
  it('a response that is not JSON', async () => {
    const id = await pairInvestigation();
    mockReasoningMalformed('{"a": ZQMARK_1}');

    const { summary, everything } = await attributionTexts(id);
    expect(everything).not.toContain('ZQMARK');
    expect(summary).toContain('(response_not_json)');
  });

  it('a response that names its own signal and band', async () => {
    const id = await pairInvestigation();
    mockReasoningMalformed(JSON.stringify({
      claims: [{
        subject: { type: 'pair' },
        confidence_band: 'ZQMARK_BAND',
        reasoning: 'synthetic',
        citations: [{ signal_id: 'ZQMARK_2' }],
      }],
      alternative_explanations: [],
      declined_pairs: [],
    }));

    const { summary, everything } = await attributionTexts(id);
    expect(everything).not.toContain('ZQMARK');
    expect(summary).toContain('(confidence_band_invalid)');
    expect(summary).toContain('(signal_id_malformed)');
  });
});

describe('a transport failure stores no provider or runtime text', () => {
  const gateway = () => fetchMock.get('https://gateway.example.test').intercept({ path: /.*/, method: 'POST' });

  it('the keys of a response with no content array', async () => {
    const id = await pairInvestigation();
    gateway().reply(200, { ZQMARK_KEY: 1 }, { headers: { 'content-type': 'application/json' } });
    const reasonerEnv = { ...testReasonerEnv(), AI_GATEWAY_URL: 'https://gateway.example.test' };

    await runAttribution(reasonerEnv, { investigationId: id, skipTriage: true, maxRetries: 1 });
    const [row] = await readAttributionRuns(testDb(), id);
    expect(row.output_summary + row.output_json).not.toContain('ZQMARK');
    expect(row.output_summary).toContain('(model_response_invalid)');
  });

  it('the text of a network error', async () => {
    const id = await pairInvestigation();
    gateway().replyWithError(new Error('ZQMARK_NET')).times(3);
    const reasonerEnv = { ...testReasonerEnv(), AI_GATEWAY_URL: 'https://gateway.example.test' };

    await runAttribution(reasonerEnv, { investigationId: id, skipTriage: true, maxRetries: 1 });
    const [row] = await readAttributionRuns(testDb(), id);
    expect(row.output_summary + row.output_json).not.toContain('ZQMARK');
    expect(row.output_summary).toContain('(model_request_failed)');
  }, 30_000);
});

it('GET /verify and the packet show nothing from a signature record but a checked signer id and time', async () => {
  const db = testDb();
  const sigId = `stored-reason-sig-${crypto.randomUUID()}`;
  const { accessToken } = await createInvestigation(db, { id: sigId });
  await env.ARCHIVE.put(investigationManifestPath(sigId), new TextEncoder().encode('{}\n'));
  const record = { publicKey: 'x', signature: 'x', signedAt: 'ZQMARK_TIME', signerId: '<ZQMARK_SIGNER>' };
  await env.ARCHIVE.put(investigationSignaturesPath(sigId), new TextEncoder().encode([
    { ...record, algorithm: 'ZQMARK_3', manifestHash: 'x' },
    { ...record, algorithm: 'ed25519', manifestHash: 'ZQMARK_HASH' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n'));

  const response = await worker.fetch(
    new Request(`http://localhost/verify?investigation=${sigId}`, { headers: { 'X-Investigation-Token': accessToken } }),
    env
  );
  const body = await response.text();
  expect(response.status).toBe(200);
  expect(body).not.toContain('ZQMARK');
  expect(body).toContain('(unsupported_algorithm)');
  expect(body).toContain('(manifest_hash_mismatch)');
  expect(body).toContain(SIGNER_ID_NOT_SHOWN);

  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO attribution_runs (
       investigation_id, account_a, account_b, platform_a, platform_b,
       model_name, model_version, reasoning_prompt_version, input_feature_count,
       confidence_band, output_summary, output_json, started_at, completed_at, manifest_hash_at_run
     ) VALUES (?, 'alpha_synth', 'beta_synth', 'twitter', 'twitter',
       'test-model', 'test', 'test', 0, 'insufficient', 'Synthetic run', '{"claims":[]}', ?, ?, 'test')`
  ).bind(sigId, now, now).run();
  const packet = await buildInvestigationEvidencePacket(env.DB, env.ARCHIVE, sigId);
  expect(packet?.manifest_signature_status.signatures).toHaveLength(2);
  expect(JSON.stringify(packet)).not.toContain('ZQMARK');
});

it('the signer id has a length limit and a character set', () => {
  for (const shown of ['operator@example.org', "Zoë O'Brien (Trust & Safety)", 'a'.repeat(128)]) {
    expect(shownSignerId(shown)).toBe(shown);
  }
  for (const hidden of ['a'.repeat(129), '', 'two\nlines', '<b>x</b>', 'a|b', 'a`b', 7, {}]) {
    expect(shownSignerId(hidden)).toBe(SIGNER_ID_NOT_SHOWN);
  }
  expect(shownSignerId(undefined)).toBeUndefined();
});

it('the signed time is an ISO 8601 time with a zone, or a fixed marker', () => {
  for (const shown of ['2026-12-25T01:02:03.004Z', '2026-12-25T01:02:03+00:00', '2026-12-25T01:02:03.004-05:30']) {
    expect(shownSignedAt(shown)).toBe(shown);
  }
  for (const hidden of ['yesterday', '2026-12-25T01:02:03', '2026-12-25T01:02:03+0000', '', 7, undefined]) {
    expect(shownSignedAt(hidden)).toBe(SIGNED_AT_NOT_SHOWN);
  }
});

it('the single-run packet limits the signer id and the signed time', async () => {
  const id = await pairInvestigation();
  mockReasoningMalformed('{}');
  await runAttribution(testReasonerEnv(), { investigationId: id, skipTriage: true, maxRetries: 1 });
  const [run] = await readAttributionRuns(testDb(), id);
  await env.ARCHIVE.put(investigationSignaturesPath(id), new TextEncoder().encode(JSON.stringify({
    algorithm: 'ed25519', publicKey: 'x', signature: 'x', manifestHash: 'x',
    signedAt: 'ZQMARK_TIME', signerId: '<ZQMARK_SIGNER>',
  }) + '\n'));

  const packet = await buildEvidencePacket(env.DB, env.ARCHIVE, id, run.id);

  expect(packet?.manifest_signature_status.signatures).toEqual([
    expect.objectContaining({ signer_id: SIGNER_ID_NOT_SHOWN, signed_at: SIGNED_AT_NOT_SHOWN }),
  ]);
  expect(JSON.stringify(packet)).not.toContain('ZQMARK');
});

it('a check that cannot run gives the fixed reason, not the error text', async () => {
  const hash = '2'.padStart(64, '0');
  const record = {
    algorithm: 'ed25519' as const,
    publicKey: 'ZQMARK not a key!',
    signature: 'x',
    signedAt: '2026-12-25T01:02:03Z',
  };

  const manifest = await verifyManifestSignature({ ...record, manifestHash: hash }, hash);
  const packet = await verifyPacketSignature({ ...record, packetSha256: hash }, hash);

  for (const result of [manifest, packet]) {
    expect(result.valid).toBe(false);
    expect(result.reason).toBe(storedReason('verification_error'));
  }
});
