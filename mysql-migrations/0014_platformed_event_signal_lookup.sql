-- Support bounded, chronological reasoner reads for one platform/account (§7.4.1).
USE common_thread;

ALTER TABLE event_features
  ADD INDEX idx_event_features_by_platform_account_time
    (investigation_id, platform, account_identifier, event_timestamp, event_type);

UPDATE schema_metadata
SET value = '0014'
WHERE `key` = 'schema_version';
