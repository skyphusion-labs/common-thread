-- Bind an attribution Workflow job to its pair plan (issue #528).
--
-- The `plan` step stores a SHA-256 over the job id, the investigation id, the
-- manifest hash and the ordered pair list. Each later step computes it again and
-- stops when an account or the manifest changed. The value stays on this row,
-- which purge deletes; it is never in a Workflow step output or a log. NULL on
-- an inline or not yet planned job, and on a job planned before this migration:
-- a running Workflow job with NULL is refused at its next step.
USE common_thread;

ALTER TABLE attribution_jobs
  ADD COLUMN plan_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL;

UPDATE schema_metadata
SET value = '0026'
WHERE `key` = 'schema_version';
