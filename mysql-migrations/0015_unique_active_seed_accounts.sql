-- Paper §5.1: preserve seed history and keep one active row per identity.
USE common_thread;

-- Keep a control row when present. Within the same control status, keep the
-- first registration. Archive duplicates without changing the original basis.
UPDATE seed_accounts AS duplicate_seed
JOIN seed_accounts AS keeper
  ON keeper.investigation_id = duplicate_seed.investigation_id
 AND keeper.platform = duplicate_seed.platform
 AND keeper.account_identifier = duplicate_seed.account_identifier
 AND keeper.removed_at IS NULL
 AND (keeper.is_control > duplicate_seed.is_control
      OR (keeper.is_control = duplicate_seed.is_control AND keeper.id < duplicate_seed.id))
SET duplicate_seed.removed_at = DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.%fZ'),
    duplicate_seed.removed_reason = 'Duplicate active seed (schema migration 0015)'
WHERE duplicate_seed.removed_at IS NULL;

ALTER TABLE seed_accounts
  ADD COLUMN active_seed_slot TINYINT
    GENERATED ALWAYS AS (CASE WHEN removed_at IS NULL THEN 1 END) VIRTUAL,
  ADD UNIQUE KEY uniq_active_seed (investigation_id, platform, account_identifier, active_seed_slot),
  DROP INDEX uniq_seed;

UPDATE schema_metadata
SET value = '0015'
WHERE `key` = 'schema_version';
