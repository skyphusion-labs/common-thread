import type { DatabaseClient } from '../db';

export async function loadActiveSeedAccounts(
  db: Pick<DatabaseClient, 'prepare'>,
  investigationId: string
): Promise<Array<{ account: string; platform: string }>> {
  // Paper §5.1: a seed is a platform/account identity. DISTINCT also supports
  // databases that have yet to retire duplicate rows.
  const { results } = await db
    .prepare(
      `SELECT DISTINCT account_identifier, platform
       FROM seed_accounts
       WHERE investigation_id = ? AND removed_at IS NULL
       ORDER BY account_identifier ASC, platform ASC`
    )
    .bind(investigationId)
    .all<{ account_identifier: string; platform: string }>();
  return (results ?? []).map((row) => ({
    account: row.account_identifier,
    platform: row.platform,
  }));
}
