-- Retain the generation needed to finish cleanup after purge (paper section 3.1).
USE common_thread;

CREATE TABLE retired_archive_generations (
  archive_generation CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  retired_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_archive_generations_retired_at (retired_at, archive_generation)
) ENGINE=InnoDB;

UPDATE schema_metadata
SET value = '0020'
WHERE `key` = 'schema_version';
