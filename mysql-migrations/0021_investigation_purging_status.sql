-- Allow the `purging` investigation status (paper section 3.1, issue #376).
--
-- Purge sets `purging` before it deletes archive objects. A purge that stops
-- part way leaves the row `purging`. Seal and every write path refuse that
-- row, and a repeated DELETE finishes the purge.
USE common_thread;

-- One statement, so a failure cannot leave the table with no status CHECK.
ALTER TABLE investigations
  DROP CHECK chk_investigations_status,
  ADD CONSTRAINT chk_investigations_status
    CHECK (status IN ('active', 'archived', 'sealed', 'purging'));

UPDATE schema_metadata
SET value = '0021'
WHERE `key` = 'schema_version';
