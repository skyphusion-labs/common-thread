-- Idempotent attribution runs for the Workflow executor (issue #379, PR B1).
--
-- A Workflow step can run again after a partial failure or a restart. The
-- unique key makes a replayed pair write nothing: one row per
-- (job, pair, manifest hash). `pair_key` is the SHA-256 of the canonical pair
-- (account and platform of both sides), so the key stays under the InnoDB
-- index size limit. Rows written by the inline path and before this migration
-- have job_id NULL; MySQL allows any number of NULLs in a unique key, so they
-- are unaffected.
USE common_thread;

ALTER TABLE attribution_runs
  ADD COLUMN job_id   VARCHAR(255) NULL AFTER manifest_hash_at_run,
  ADD COLUMN pair_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER job_id,
  ADD UNIQUE KEY uniq_attribution_runs_job_pair (job_id, pair_key, manifest_hash_at_run);

UPDATE schema_metadata
SET value = '0023'
WHERE `key` = 'schema_version';
