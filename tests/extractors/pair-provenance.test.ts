import { expect, it } from 'vitest';
import { insertPairProvenance } from '../../implementation/extractors/pair-provenance';
import { createInvestigation, insertPairFeature } from '../helpers/db';
import { withDatabaseConnection } from '../../implementation/db';
import { testDb } from '../helpers/test-env';

it('writes chunks in one transaction and keeps the first row for a duplicate artifact', async () => {
  const db = testDb();
  const investigationId = `pair-provenance-${crypto.randomUUID()}`;
  await createInvestigation(db, { id: investigationId });
  const featureId = await insertPairFeature(db, {
    investigationId,
    platformA: 'twitter',
    platformB: 'twitter',
    accountA: 'alice',
    accountB: 'bob',
    category: 'temporal',
    name: 'fixture',
    value: { kind: 'numeric', value: 1 },
  });
  const artifacts = Array.from({ length: 128 }, (_, i) => ({
    artifact_hash: i.toString(16).padStart(64, '0'),
    manifest_entry_hash: 'a'.repeat(64),
  }));
  await db.withTransaction(async (transaction) => {
    const readInsertCount = async () => {
      const row = await transaction.prepare("SHOW SESSION STATUS LIKE 'Com_insert'")
        .first<{ Value: string }>();
      return Number(row?.Value);
    };

    const before = await readInsertCount();
    await insertPairProvenance(transaction, featureId, [
      ...artifacts,
      { ...artifacts[0], manifest_entry_hash: 'b'.repeat(64) },
    ]);
    expect(await readInsertCount() - before).toBe(3);
  });

  const rows = await db.prepare(
    'SELECT artifact_hash, manifest_entry_hash FROM pair_feature_provenance WHERE pair_feature_id = ? ORDER BY artifact_hash'
  ).bind(featureId).all();
  expect(rows.results).toEqual(artifacts);
});

it('reuses the connection while keeping each feature transaction independent', async () => {
  const db = testDb();
  const investigationId = `pair-connection-${crypto.randomUUID()}`;
  await createInvestigation(db, { id: investigationId });
  await withDatabaseConnection(db, async scoped => {
    const connection = await scoped.prepare('SELECT CONNECTION_ID() AS id').first<{ id: number }>();
    expect(connection?.id).toBeGreaterThan(0);
    await scoped.withTransaction(async tx => {
      expect(await tx.prepare('SELECT CONNECTION_ID() AS id').first()).toEqual(connection);
      await tx.prepare('UPDATE investigations SET name = ? WHERE id = ?')
        .bind('first committed write', investigationId).run();
    });
    await expect(scoped.withTransaction(async tx => {
      expect(await tx.prepare('SELECT CONNECTION_ID() AS id').first()).toEqual(connection);
      await tx.prepare('UPDATE investigations SET name = ? WHERE id = ?')
        .bind('rolled back write', investigationId).run();
      throw new Error('Synthetic transaction failure');
    })).rejects.toThrow('Synthetic transaction failure');
    expect(await scoped.prepare('SELECT name FROM investigations WHERE id = ?').bind(investigationId).first())
      .toEqual({ name: 'first committed write' });
  });
});

it('discards the scoped connection when rollback fails', async () => {
  const db = testDb();
  const investigationId = `pair-rollback-${crypto.randomUUID()}`;
  await createInvestigation(db, { id: investigationId, name: 'original name' });
  await withDatabaseConnection(db, async scoped => {
    await expect(scoped.withTransaction(async tx => {
      const connection = await tx.prepare('SELECT CONNECTION_ID() AS id').first<{ id: number }>();
      expect(connection?.id).toBeGreaterThan(0);
      await tx.prepare('UPDATE investigations SET name = ? WHERE id = ?')
        .bind('uncommitted write', investigationId).run();
      await db.prepare('KILL CONNECTION ?').bind(connection?.id).run();
      throw new Error('Original transaction failure');
    })).rejects.toThrow('Original transaction failure');
    await expect(scoped.withTransaction(async () => {}))
      .rejects.toThrow('Scoped MySQL connection is unusable');
  });
  expect(await db.prepare('SELECT name FROM investigations WHERE id = ?').bind(investigationId).first())
    .toEqual({ name: 'original name' });
});
