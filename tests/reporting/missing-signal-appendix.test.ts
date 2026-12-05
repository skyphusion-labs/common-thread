import { expect, it } from 'vitest';
import { buildEvidencePacket, buildInvestigationEvidencePacket } from '../../implementation/reporting/evidence-packet';
import { createInvestigation, insertAccountFeature } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';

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
});
