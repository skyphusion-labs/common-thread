-- Recover stalled jobs with a bounded sweep. Null heartbeats identify legacy jobs.
USE common_thread;

ALTER TABLE ingest_jobs
  ADD COLUMN heartbeat_at VARCHAR(64) NULL AFTER started_at,
  ADD INDEX idx_ingest_jobs_queued_deadline (status, created_at),
  ADD INDEX idx_ingest_jobs_heartbeat (status, heartbeat_at);

ALTER TABLE attribution_jobs
  ADD COLUMN heartbeat_at VARCHAR(64) NULL AFTER started_at,
  ADD INDEX idx_attribution_jobs_queued_deadline (status, created_at),
  ADD INDEX idx_attribution_jobs_heartbeat (status, heartbeat_at);

UPDATE schema_metadata
SET value = '0017'
WHERE `key` = 'schema_version';
