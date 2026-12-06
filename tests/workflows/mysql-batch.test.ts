import { expect, it } from 'vitest';
import { createInvestigation } from '../helpers/db';
import { env, testDb } from '../helpers/test-env';
import { lockActiveInvestigation, sealInvestigationIfActive } from '../../implementation/investigations/write-guard';

it('commits a synthetic batch and its progress together and reuses the batch on retry', async () => {
  const db = testDb();
  const investigationId = `workflow-batch-${crypto.randomUUID()}`;
  await createInvestigation(db, { id: investigationId });
  const suffix = crypto.randomUUID().replace(/-/g, '');
  const rows = `workflow_rows_${suffix}`;
  const progress = `workflow_progress_${suffix}`;
  try {
    await db.prepare(
      `CREATE TABLE ${rows} (batch_id INT NOT NULL, value INT NOT NULL) ENGINE=InnoDB`
    ).run();
    await db.prepare(
      `CREATE TABLE ${progress} (batch_id INT PRIMARY KEY, input_hash VARCHAR(64) NOT NULL) ENGINE=InnoDB`
    ).run();

    async function commitBatch(batchId: number, values: number[], interrupt = false) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(values)));
      const inputHash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
      return db.withTransaction(async tx => {
        await lockActiveInvestigation(tx, investigationId);
        const existing = await tx.prepare(
          `SELECT input_hash FROM ${progress} WHERE batch_id = ?`
        ).bind(batchId).first<{ input_hash: string }>();
        if (existing) {
          if (existing.input_hash !== inputHash) throw new Error('Batch input changed.');
          return 'already committed';
        }
        for (const value of values) {
          await tx.prepare(`INSERT INTO ${rows} (batch_id, value) VALUES (?, ?)`).bind(batchId, value).run();
        }
        if (interrupt) throw new Error('Synthetic interruption before the progress write.');
        await tx.prepare(`INSERT INTO ${progress} (batch_id, input_hash) VALUES (?, ?)`)
          .bind(batchId, inputHash).run();
        return 'committed';
      });
    }

    const count = async (table: string) => {
      const row = await db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first<{ count: number }>();
      return Number(row?.count);
    };
    await expect(commitBatch(1, [4, 5], true)).rejects.toThrow('Synthetic interruption');
    expect(await count(rows)).toBe(0);
    expect(await count(progress)).toBe(0);

    const retries = await Promise.all([commitBatch(1, [4, 5]), commitBatch(1, [4, 5])]);
    expect(retries.sort()).toEqual(['already committed', 'committed']);
    expect(await count(rows)).toBe(2);
    expect(await count(progress)).toBe(1);
    await expect(commitBatch(1, [4, 6])).rejects.toThrow('Batch input changed');

    await sealInvestigationIfActive(env.DB, investigationId, new Date().toISOString());
    await expect(commitBatch(2, [6])).rejects.toMatchObject({ code: 'read_only' });
    expect(await count(rows)).toBe(2);
    expect(await count(progress)).toBe(1);
  } finally {
    await db.prepare(`DROP TABLE IF EXISTS ${rows}, ${progress}`).run();
  }
});
