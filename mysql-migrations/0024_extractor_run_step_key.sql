-- Resumable extractor runs for the ingest Workflow (issue #379, PR B2).
--
-- A Workflow step can run again after a partial failure. `step_key` names the
-- run inside its job (`<step>:<extractor>`), and the unique key allows one run
-- row per (ingest job, step key). The retry finds its earlier row: a completed
-- run is skipped, an unfinished one is reset and its own feature rows are
-- superseded (never deleted, paper section 8.1) before the extractor writes
-- again. Rows written by the inline path and before this migration have a NULL
-- step_key; MySQL allows any number of NULLs in a unique key, so they are
-- unaffected.
USE common_thread;

ALTER TABLE extractor_runs
  ADD COLUMN step_key VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER ingest_job_id,
  ADD UNIQUE KEY uniq_extractor_runs_job_step (ingest_job_id, step_key);

UPDATE schema_metadata
SET value = '0024'
WHERE `key` = 'schema_version';
