import type { DatabaseClient } from '../db';

export interface ArtifactProvenance {
  artifact_hash: string;
  manifest_entry_hash: string | null;
}

export type FeatureProvenanceIndex = Map<number, ArtifactProvenance[]>;

const PROVENANCE_SOURCE = {
  account: { table: 'account_feature_provenance', id: 'account_feature_id' },
  event: { table: 'event_feature_provenance', id: 'event_feature_id' },
} as const;

const BATCH_SIZE = 1_000;
const WRITE_BATCH_SIZE = 64;

/** Read each feature's provenance once per extractor run (paper §6.3). */
export async function loadFeatureProvenance(
  db: DatabaseClient,
  source: keyof typeof PROVENANCE_SOURCE,
  featureIds: number[]
): Promise<FeatureProvenanceIndex> {
  const { table, id } = PROVENANCE_SOURCE[source];
  const ids = [...new Set(featureIds)];
  const byFeature: FeatureProvenanceIndex = new Map();
  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    const batch = ids.slice(offset, offset + BATCH_SIZE);
    const placeholders = batch.map(() => '?').join(', ');
    const rows = await db.prepare(
      `SELECT ${id} AS feature_id, artifact_hash, manifest_entry_hash
       FROM ${table}
       WHERE ${id} IN (${placeholders})`
    ).bind(...batch).all<ArtifactProvenance & { feature_id: number }>();
    for (const { feature_id, ...provenance } of rows.results ?? []) {
      const artifacts = byFeature.get(feature_id);
      if (artifacts) {
        artifacts.push(provenance);
      } else {
        byFeature.set(feature_id, [provenance]);
      }
    }
  }
  return byFeature;
}

/** Attach only provenance from the rows that contribute to this pair. */
export function collectPairProvenance(
  byFeature: FeatureProvenanceIndex,
  featureIds: number[]
): ArtifactProvenance[] {
  const unique = new Map<string, ArtifactProvenance>();
  for (const id of featureIds) {
    for (const provenance of byFeature.get(id) ?? []) {
      const key = JSON.stringify([provenance.artifact_hash, provenance.manifest_entry_hash]);
      unique.set(key, provenance);
    }
  }
  return [...unique.values()];
}

/** Write provenance inside the pair feature transaction (paper §6.3). */
export async function insertPairProvenance(
  transaction: Pick<DatabaseClient, 'prepare'>,
  pairFeatureId: number,
  artifacts: ArtifactProvenance[]
): Promise<void> {
  for (let offset = 0; offset < artifacts.length; offset += WRITE_BATCH_SIZE) {
    const batch = artifacts.slice(offset, offset + WRITE_BATCH_SIZE);
    const placeholders = batch.map(() => '(?, ?, ?)').join(', ');
    const values = batch.flatMap(({ artifact_hash, manifest_entry_hash }) => [
      pairFeatureId, artifact_hash, manifest_entry_hash,
    ]);
    await transaction.prepare(
      `INSERT IGNORE INTO pair_feature_provenance (
         pair_feature_id, artifact_hash, manifest_entry_hash
       ) VALUES ${placeholders}`
    ).bind(...values).run();
  }
}
