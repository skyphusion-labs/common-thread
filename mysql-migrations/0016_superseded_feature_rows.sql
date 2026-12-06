-- Retain feature IDs and provenance for historical citations (paper §8.1).
USE common_thread;

ALTER TABLE account_features
  ADD COLUMN superseded_at VARCHAR(64) NULL,
  ADD INDEX idx_account_features_current (investigation_id, superseded_at);
ALTER TABLE pair_features
  ADD COLUMN superseded_at VARCHAR(64) NULL,
  ADD INDEX idx_pair_features_current (investigation_id, superseded_at);
ALTER TABLE event_features
  ADD COLUMN superseded_at VARCHAR(64) NULL,
  ADD INDEX idx_event_features_current (investigation_id, superseded_at);

UPDATE schema_metadata
SET value = '0016'
WHERE `key` = 'schema_version';
