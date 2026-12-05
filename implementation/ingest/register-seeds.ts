import type { DatabaseClient } from '../db';
import { packTextCell } from '../crypto/feature-cells';
import { insertSeedIfActive } from '../investigations/write-guard';

export async function registerIngestSeeds(
  db: DatabaseClient,
  handles: readonly string[],
  options: {
    investigationId: string;
    platform: string;
    basisStatement: string;
    now: string;
    encKey?: CryptoKey | null;
  }
): Promise<number> {
  let inserted = 0;
  for (const account of handles) {
    const basis = await packTextCell(options.basisStatement, {
      key: options.encKey ?? null,
      investigationId: options.investigationId,
      column: 'seed_accounts.basis_statement',
    });
    if (await insertSeedIfActive(db, {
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
