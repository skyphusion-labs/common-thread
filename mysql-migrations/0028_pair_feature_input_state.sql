-- What the run state of its inputs was when a pair row was written (issue #546,
-- paper sections 3.4 and 6.4.1).
--
-- A pair value is computed from account or event rows. Provenance names the
-- artifacts and not those rows or their extractor runs, so the pair runner
-- records the state at write time. NULL means no record (a row from before this
-- migration, or from an older Worker). NULL is shown as degraded. No backfill.
USE common_thread;

ALTER TABLE pair_features
  ADD COLUMN input_state VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD CONSTRAINT chk_pair_features_input_state
    CHECK (input_state IN ('clean', 'input_not_clean', 'context_not_clean'));

UPDATE schema_metadata
SET value = '0028'
WHERE `key` = 'schema_version';
