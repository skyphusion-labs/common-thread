import { expect, it } from 'vitest';
import { buildEvidencePacket, buildInvestigationEvidencePacket } from '../../implementation/reporting/evidence-packet';
import { createInvestigation, insertAccountFeature } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';
import { collectArtifact } from '../../implementation/archive/example';
import { queryInvestigationFeatures } from '../../implementation/features/query';
import { TwitterAccountMetadataExtractor } from '../../implementation/extractors/account-metadata/twitter';
import { runAccountExtractors } from '../../implementation/extractors/runner';
import { investigationManifestPath } from '../../implementation/archive/paths';
import { CorruptManifestLineError } from '../../implementation/archive/manifest';

it('reports a cited signal that was removed after attribution in both packet scopes', async () => {
  const db = testDb();
  const { id } = await createInvestigation(db, { id: `missing-signal-${crypto.randomUUID()}` });
  const feature = {
    investigationId: id,
    platform: 'twitter',
    account: 'alpha_synth',
    category: 'temporal',
    name: 'post_count',
    value: { kind: 'numeric', value: 5 },
  } as const;
  const retained = await insertAccountFeature(db, feature);
  const removed = await insertAccountFeature(db, { ...feature, name: 'post_count_prior' });
  const output = {
    claims: [{ citations: [{ signal_id: `account:${retained}` }, { signal_id: `account:${removed}` }] }],
  };
  const now = new Date().toISOString();
  const run = await db.prepare(
    `INSERT INTO attribution_runs (
       investigation_id, account_a, account_b, platform_a, platform_b,
       model_name, model_version, reasoning_prompt_version, input_feature_count,
       confidence_band, output_summary, output_json, started_at, completed_at, manifest_hash_at_run
     ) VALUES (?, 'alpha_synth', 'beta_synth', 'twitter', 'twitter',
       'test-model', 'test', 'test', 2, 'insufficient', 'Synthetic run', ?, ?, ?, 'test')`
  ).bind(id, JSON.stringify(output), now, now).run();
  await db.prepare('DELETE FROM account_features WHERE investigation_id = ? AND id = ?')
    .bind(id, removed)
    .run();

  const pair = await buildEvidencePacket(env.DB, env.ARCHIVE, id, Number(run.meta.last_row_id));
  const investigation = await buildInvestigationEvidencePacket(env.DB, env.ARCHIVE, id);

  for (const packet of [pair, investigation]) {
    expect(packet?.signal_appendix.map((row) => row.signal_id)).toEqual([`account:${retained}`]);
    expect(packet?.missing_signal_ids).toEqual([`account:${removed}`]);
    expect(packet?.markdown).toContain('### Cited signals missing from the appendix');
    expect(packet?.markdown).toContain(`~~~json\n[\n  "account:${removed}"\n]\n~~~`);
  }

  // Both packet scopes must refuse an incomplete manifest, even when the
  // corrupt line follows an otherwise valid entry (§3.1.2, §5.4.3).
  const manifestPath = investigationManifestPath(id);
  await env.ARCHIVE.put(manifestPath, `${JSON.stringify({
    hash: 'a'.repeat(64), source: 'https://example.test/post', investigationId: id,
    collectedAt: now, status: 'present', collectionMethod: { tool: 'test', version: '1' },
  })}\n{broken\n`);
  for (const read of [
    () => buildEvidencePacket(env.DB, env.ARCHIVE, id, Number(run.meta.last_row_id)),
    () => buildInvestigationEvidencePacket(env.DB, env.ARCHIVE, id),
  ]) {
    await expect(read()).rejects.toMatchObject({
      name: CorruptManifestLineError.name, lineNumber: 2,
    });
  }
});

it('keeps the original cited feature and provenance after same-version re-extraction', async () => {
  const db = testDb();
  const { id } = await createInvestigation(db, { id: `retained-signal-${crypto.randomUUID()}` });
  const collectProfile = (name: string) => collectArtifact(
    env,
    new TextEncoder().encode(JSON.stringify({ id: '100', username: 'alpha_synth', name })),
    {
      source: 'https://x.com/alpha_synth/profile',
      investigationId: id,
      account: 'alpha_synth',
      tool: 'apify-twitter-profile',
      toolVersion: '1',
      mimeType: 'application/json',
    }
  );
  const extract = () => runAccountExtractors({ DB: db, ARCHIVE: env.ARCHIVE }, {
    investigationId: id,
    extractors: [new TwitterAccountMetadataExtractor()],
  });
  const currentNames = async () => (await queryInvestigationFeatures(env.DB, {
    investigationId: id,
    scope: 'account',
  })).account_features.filter((feature) => feature.feature_name === 'display_name');

  const original = await collectProfile('Original Display Name');
  await extract();
  const [prior] = await currentNames();
  expect(prior?.value).toEqual({ kind: 'text', value: 'Original Display Name' });

  const cited = `account:${prior.id}`;
  const output = { claims: [{ citations: [{ signal_id: cited }] }] };
  const now = new Date().toISOString();
  const run = await db.prepare(
    `INSERT INTO attribution_runs (
       investigation_id, account_a, account_b, platform_a, platform_b,
       model_name, model_version, reasoning_prompt_version, input_feature_count,
       confidence_band, output_summary, output_json, started_at, completed_at, manifest_hash_at_run
     ) VALUES (?, 'alpha_synth', 'beta_synth', 'twitter', 'twitter',
       'test-model', 'test', 'test', 1, 'insufficient', 'Synthetic run', ?, ?, ?, 'test')`
  ).bind(id, JSON.stringify(output), now, now).run();

  await collectProfile('Updated Display Name');
  await extract();
  const current = await currentNames();
  expect(current).toHaveLength(1);
  expect(current[0].id).not.toBe(prior.id);
  expect(current[0].value).toEqual({ kind: 'text', value: 'Updated Display Name' });

  const packets = await Promise.all([
    buildEvidencePacket(env.DB, env.ARCHIVE, id, Number(run.meta.last_row_id)),
    buildInvestigationEvidencePacket(env.DB, env.ARCHIVE, id),
  ]);
  for (const packet of packets) {
    expect(packet?.signal_appendix).toEqual([
      expect.objectContaining({
        signal_id: cited,
        value: { kind: 'text', value: 'Original Display Name' },
        provenance: [expect.objectContaining({ artifact_hash: original.hash })],
      }),
    ]);
    expect(packet?.missing_signal_ids).toEqual([]);
  }
});
