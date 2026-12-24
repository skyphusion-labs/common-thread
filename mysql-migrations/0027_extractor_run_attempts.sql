-- One extractor run row for each attempt of an ingest Workflow step (issue #543).
--
-- Before, a retried step reset its run row and superseded the rows of the first
-- attempt at once. Now each attempt has its own row, so a feature row stays tied
-- to the manifest hash and start time of the attempt that wrote it (paper
-- sections 3.4 and 8.1). `attempt` counts from 1 for each (ingest job, step key).
-- Existing rows get 1. The unique key includes the attempt. Rows of the inline
-- path have a NULL step_key and stay outside the key. No foreign key uses this
-- index.
USE common_thread;

ALTER TABLE extractor_runs
  ADD COLUMN attempt INT UNSIGNED NOT NULL DEFAULT 1 AFTER step_key,
  DROP INDEX uniq_extractor_runs_job_step,
  ADD UNIQUE KEY uniq_extractor_runs_job_step (ingest_job_id, step_key, attempt);

UPDATE schema_metadata
SET value = '0027'
WHERE `key` = 'schema_version';
