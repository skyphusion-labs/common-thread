/**
 * A seed write reads the investigation row with FOR SHARE (#540), so it cannot
 * pass a seal that is not committed yet. The writes run at READ COMMITTED,
 * where a read with no locking clause returns the old row at once. Synthetic
 * data only.
 */
import { describe, expect, it } from 'vitest';
import type { DatabaseClient } from '../../implementation/db';
import { insertSeedIfActive, softDeleteSeedIfActive } from '../../implementation/investigations/write-guard';
import { addSeedAccount, createInvestigation } from '../helpers/db';
import { testDb } from '../helpers/test-env';

/** Start `write` while a seal holds the investigation row, then commit the seal. */
async function duringSeal<T>(investigationId: string, write: (db: DatabaseClient) => Promise<T>) {
  return testDb().withConnection(async (writer) => {
    await writer.prepare('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED').run();
    let pending: Promise<T> | undefined;
    let settled = false;
    let waited = false;
    await testDb().withTransaction(async (seal) => {
      await seal.prepare('SELECT id FROM investigations WHERE id = ? FOR UPDATE').bind(investigationId).first();
      await seal.prepare("UPDATE investigations SET status = 'sealed' WHERE id = ?").bind(investigationId).run();
      pending = write(writer).finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 500));
      waited = !settled;
    });
    return { waited, result: await pending };
  });
}

async function seeds(investigationId: string): Promise<number> {
  const row = await testDb().prepare(
    'SELECT COUNT(*) AS c FROM seed_accounts WHERE investigation_id = ? AND removed_at IS NULL'
  ).bind(investigationId).first<{ c: number }>();
  return Number(row?.c);
}

const account = { platform: 'twitter', account: 'alpha_synth' };

describe('#540: a seed write waits for a seal in progress', () => {
  it('the insert waits, then inserts nothing', async () => {
    const { id } = await createInvestigation(testDb(), { id: `seed-lock-${crypto.randomUUID()}` });

    const outcome = await duringSeal(id, (db) => insertSeedIfActive(db, {
      ...account,
      investigationId: id,
      basis: 'synthetic',
      now: new Date().toISOString(),
      addedBy: 'test',
      isControl: 0,
    }));

    expect(outcome).toEqual({ waited: true, result: false });
    expect(await seeds(id)).toBe(0);
  });

  it('the soft delete waits, then removes nothing', async () => {
    const { id } = await createInvestigation(testDb(), { id: `seed-lock-${crypto.randomUUID()}` });
    await addSeedAccount(testDb(), { investigationId: id, ...account, basisStatement: 'synthetic' });

    const outcome = await duringSeal(id, (db) => softDeleteSeedIfActive(db, {
      ...account,
      investigationId: id,
      now: new Date().toISOString(),
      reason: 'synthetic',
    }));

    expect(outcome).toEqual({ waited: true, result: 0 });
    expect(await seeds(id)).toBe(1);
  });
});
