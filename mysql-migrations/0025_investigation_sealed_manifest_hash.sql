-- Store the manifest hash at seal (issue #511, paper section 3.1.3).
--
-- The Worker signs a sealed manifest only when its SHA-256 equals this value.
-- The value lives in MySQL, not in the archive bucket, so a writer who can only
-- change the bucket cannot make the Worker sign changed bytes. NULL on a row
-- sealed before this migration: a repeat seal stores the hash then (trust on
-- first use). A missing or empty manifest at seal stores the hash of zero bytes.
USE common_thread;

ALTER TABLE investigations
  ADD COLUMN sealed_manifest_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL;

UPDATE schema_metadata
SET value = '0025'
WHERE `key` = 'schema_version';
