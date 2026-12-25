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
      if (await hasActiveSeed(client, options.investigationId, options.platform, account)) continue;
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

/**
 * True when the active seed identity of paper §5.1 is already registered (#574).
 * A duplicate INSERT leaves an exclusive lock on the end gap of PRIMARY, and
 * two ingests that each send two of them can deadlock. So no duplicate is sent.
 * The database compares the identifier, so the collation of uniq_active_seed
 * decides. The read is not a locking read, because a locking read of a missing
 * row takes a gap lock of its own. In a transaction the investigation row lock
 * comes first, so the read sees each seed write that committed before it.
 */
async function hasActiveSeed(
  client: Pick<DatabaseClient, 'prepare'>,
  investigationId: string,
  platform: string,
  account: string
): Promise<boolean> {
  const row = await client.prepare(
    `SELECT 1 AS found FROM seed_accounts
     WHERE investigation_id = ? AND platform = ? AND account_identifier = ? AND removed_at IS NULL
     LIMIT 1`
  ).bind(investigationId, platform, account).first();
  return row !== null;
}
