-- Per-job salt for the Workflow key handoff (issue #379, TM-CT1211-ERNST MUST 3).
--
-- The investigation key reaches a Workflow instance as a sealed blob in the
-- instance params. The blob is wrapped under a key derived from
-- WORKFLOW_HANDOFF_SECRET and the random `job_salt` stored here. Deleting the
-- row (job end, seal, purge) makes the retained blob undecryptable even for a
-- holder of every Worker secret. The row holds a random salt, never the
-- investigation key and never a token.
USE common_thread;

CREATE TABLE workflow_key_handoffs (
  job_id            VARCHAR(255) PRIMARY KEY,
  investigation_id  VARCHAR(255) NOT NULL,
  workflow_kind     VARCHAR(16) NOT NULL,
  job_salt          VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at        VARCHAR(64) NOT NULL,
  INDEX idx_workflow_key_handoffs_investigation (investigation_id),
  CONSTRAINT chk_workflow_key_handoffs_kind CHECK (workflow_kind IN ('ingest', 'attribution')),
  CONSTRAINT fk_workflow_key_handoffs_investigation
    FOREIGN KEY (investigation_id) REFERENCES investigations(id)
) ENGINE=InnoDB;

UPDATE schema_metadata
SET value = '0022'
WHERE `key` = 'schema_version';
