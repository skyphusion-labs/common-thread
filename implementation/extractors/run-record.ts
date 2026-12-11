import type { DatabaseClient } from '../db';
import { lockActiveInvestigation } from '../investigations/write-guard';

interface ExtractorRunStart {
  investigationId: string;
  ingestJobId?: string;
  extractorName: string;
  extractorVersion: string;
  manifestHash: string;
  startedAt: string;
  configuration?: unknown;
}

/** Record run provenance and link it to the live ingest claim when available (§3.4). */
export async function beginExtractorRun(db: DatabaseClient, run: ExtractorRunStart): Promise<number> {
  const ingestJobId = run.ingestJobId;
  const insert = async (connection: Pick<DatabaseClient, 'prepare'>) => {
    const result = await connection.prepare(
      `INSERT INTO extractor_runs (
         investigation_id, ingest_job_id, extractor_name, extractor_version,
         manifest_hash_at_run, started_at, status, configuration_json
       ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`
    ).bind(
      run.investigationId, ingestJobId ?? null, run.extractorName, run.extractorVersion,
      run.manifestHash, run.startedAt, run.configuration ? JSON.stringify(run.configuration) : null
    ).run();
    return result.meta.last_row_id;
  };

  return db.withTransaction(async (transaction) => {
    // Take the investigation lock first, in the same order as purge (§3.1.1).
    // Every run record takes it, with or without an ingest job (#376).
    await lockActiveInvestigation(transaction, run.investigationId);
    if (ingestJobId) {
      const job = await transaction.prepare(
        'SELECT status FROM ingest_jobs WHERE job_id = ? AND investigation_id = ? FOR UPDATE'
      ).bind(ingestJobId, run.investigationId).first<{ status: string }>();
      if (job?.status !== 'running') throw new Error('Ingest job is no longer running.');
    }
    return insert(transaction);
  });
}
