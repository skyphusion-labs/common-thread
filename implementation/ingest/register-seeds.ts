import type { DatabaseClient } from '../db';
import { packTextCell } from '../crypto/feature-cells';
import { insertSeedIfActive } from '../investigations/write-guard';
import { lockIngestWrite } from './jobs';

export async function registerIngestSeeds(
  db: DatabaseClient,
  handles: readonly string[],
  options: {
    investigationId: string;
    platform: string;
    basisStatement: string;
    now: string;
    encKey?: CryptoKey | null;
    expectedAccessTokenHash?: string;
    runningIngestJobId?: string;
  }
): Promise<number> {
  if (handles.length === 0) return 0;

  async function register(client: Pick<DatabaseClient, 'prepare'>): Promise<number> {
    let inserted = 0;
    for (const account of handles) {
      const basis = await packTextCell(options.basisStatement, {
        key: options.encKey ?? null,
        investigationId: options.investigationId,
        column: 'seed_accounts.basis_statement',
      });
      if (await insertSeedIfActive(client, {
        investigationId: options.investigationId,
        platform: options.platform,
        account,
        basis,
        now: options.now,
        addedBy: null,
        isControl: 0,
      })) {
        inserted++;
      }
    }
    return inserted;
  }

  const { investigationId, expectedAccessTokenHash, runningIngestJobId } = options;
  if (expectedAccessTokenHash === undefined && runningIngestJobId === undefined) return register(db);

  // Paper §3.1 and §5.1. Keep the identity check and the seed writes under
  // the same lock so the basis can never reach a replacement investigation.
  return db.withTransaction(async tx => {
    await lockIngestWrite(tx, investigationId, expectedAccessTokenHash, runningIngestJobId);
    return register(tx);
  });
}
