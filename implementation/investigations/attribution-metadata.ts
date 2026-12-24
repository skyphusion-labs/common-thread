/**
 * Attribution-derived investigation metadata persisted in metadata_json.
 */

import type { DatabaseClient, TransactionHandle } from '../db';
import type { InvestigationComposition } from '../reasoner/cluster-composition';
import type { InvestigationLanguageProfile } from '../reasoner/investigation-language';
import { packTextCell, readTextCell } from '../crypto/feature-cells';
import { lockActiveInvestigation } from './write-guard';

export interface AttributionMetadataFields {
  investigation_language?: InvestigationLanguageProfile;
  cluster_composition?: InvestigationComposition;
}

export function mergeAttributionMetadataJson(
  existingJson: string | null,
  fields: AttributionMetadataFields
): string {
  let base: Record<string, unknown> = {};
  if (existingJson) {
    try {
      base = JSON.parse(existingJson) as Record<string, unknown>;
    } catch {
      base = {};
    }
  }

  if (fields.investigation_language) {
    base.investigation_language = fields.investigation_language;
  }
  if (fields.cluster_composition) {
    base.cluster_composition = fields.cluster_composition;
  }

  return JSON.stringify(base);
}

export function parseAttributionMetadata(
  metadataJson: string | null
): AttributionMetadataFields {
  if (!metadataJson) return {};
  try {
    const parsed = JSON.parse(metadataJson) as Record<string, unknown>;
    const out: AttributionMetadataFields = {};
    if (parsed.investigation_language && typeof parsed.investigation_language === 'object') {
      out.investigation_language = parsed.investigation_language as InvestigationLanguageProfile;
    }
    if (parsed.cluster_composition && typeof parsed.cluster_composition === 'object') {
      out.cluster_composition = parsed.cluster_composition as InvestigationComposition;
    }
    return out;
  } catch {
    return {};
  }
}

export async function persistAttributionMetadata(
  db: DatabaseClient,
  investigationId: string,
  fields: AttributionMetadataFields,
  encKey: CryptoKey | null = null,
  expectedAccessTokenHash?: string,
  /** The job check of a Workflow step. Runs after the lock and before the first plain read. */
  guard?: (transaction: TransactionHandle) => Promise<void>
): Promise<void> {
  // Paper §3.1: merge derived metadata only while the investigation is writable.
  await db.withTransaction(async (transaction) => {
    await lockActiveInvestigation(transaction, investigationId, expectedAccessTokenHash);
    await guard?.(transaction);
    const row = await transaction
      .prepare('SELECT metadata_json FROM investigations WHERE id = ?')
      .bind(investigationId)
      .first<{ metadata_json: string | null }>();

    const existingPlain = await readTextCell(row?.metadata_json ?? null, {
      key: encKey,
      investigationId,
      column: 'investigations.metadata_json',
    });
    const merged = mergeAttributionMetadataJson(existingPlain, fields);
    const stored = await packTextCell(merged, {
      key: encKey,
      investigationId,
      column: 'investigations.metadata_json',
    });
    const now = new Date().toISOString();
    await transaction
      .prepare('UPDATE investigations SET metadata_json = ?, updated_at = ? WHERE id = ?')
      .bind(stored, now, investigationId)
      .run();
  });
}
