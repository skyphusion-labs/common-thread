-- Link extractor runs to the ingest job that owns them (paper §3.4).
USE common_thread;

ALTER TABLE extractor_runs
  ADD COLUMN ingest_job_id VARCHAR(255) NULL AFTER investigation_id,
  ADD INDEX idx_extractor_runs_by_ingest_status (status, ingest_job_id);

UPDATE schema_metadata
SET value = '0018'
WHERE `key` = 'schema_version';
