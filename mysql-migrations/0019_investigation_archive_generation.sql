-- Give each new investigation its own archive generation (paper sections 3.1.1 and 3.1.2).
USE common_thread;

ALTER TABLE investigations
  ADD COLUMN archive_generation CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD UNIQUE INDEX uniq_investigation_archive_generation (archive_generation);

UPDATE schema_metadata
SET value = '0019'
WHERE `key` = 'schema_version';
