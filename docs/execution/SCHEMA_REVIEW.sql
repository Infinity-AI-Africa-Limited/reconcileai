-- REVIEW CANDIDATE ONLY: not registered in drizzle/meta/_journal.json or config.
-- No runtime code applies this SQL. Apply only through a separately reviewed migration.
-- IF NOT EXISTS makes repeated creation non-destructive; it does NOT detect or repair
-- pre-existing incompatible tables. Review schema drift before any real migration.
-- execution_runs.snapshot is the authoritative ExecutionRun JSON aggregate. Steps,
-- attempts, evidence, events, and outbox are projections committed on the same SQL
-- connection/transaction. Appends never UPDATE/DELETE historical event/evidence rows.
-- Use a least-privilege runtime principal without UPDATE/DELETE on events/evidence;
-- restrict outbox UPDATE to dispatched_at where the database deployment supports it.
-- IDs/request keys/digests are ASCII and case-sensitive. JSON summaries may be Unicode.
-- No financial-source tables or budget ledger: this version has no paid tools.

CREATE TABLE IF NOT EXISTS execution_runs (
  organization_id INT UNSIGNED NOT NULL,
  id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_key VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision BIGINT UNSIGNED NOT NULL,
  state VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  snapshot JSON NOT NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  deadline_at BIGINT UNSIGNED NOT NULL,
  lease_until BIGINT UNSIGNED NULL,
  wake_at BIGINT UNSIGNED NULL,
  PRIMARY KEY (organization_id,id),
  UNIQUE KEY uq_execution_request (organization_id,request_key),
  KEY idx_execution_org_updated (organization_id,updated_at),
  KEY idx_execution_wake (wake_at,id,organization_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS execution_steps (
  organization_id INT UNSIGNED NOT NULL,
  run_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  step_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  input_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  output_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  completed_at BIGINT UNSIGNED NULL,
  PRIMARY KEY (organization_id,run_id,step_key),
  CONSTRAINT fk_execution_step_run FOREIGN KEY (organization_id,run_id)
    REFERENCES execution_runs (organization_id,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS execution_attempts (
  organization_id INT UNSIGNED NOT NULL,
  run_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  step_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt_number INT UNSIGNED NOT NULL,
  fence BIGINT UNSIGNED NOT NULL,
  invocation_key VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  outcome VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  started_at BIGINT UNSIGNED NOT NULL,
  finished_at BIGINT UNSIGNED NULL,
  error_code VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NULL,
  PRIMARY KEY (organization_id,id),
  UNIQUE KEY uq_execution_invocation (organization_id,invocation_key),
  UNIQUE KEY uq_execution_attempt_number (organization_id,run_id,step_key,attempt_number),
  CONSTRAINT fk_execution_attempt_step FOREIGN KEY (organization_id,run_id,step_key)
    REFERENCES execution_steps (organization_id,run_id,step_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS execution_evidence (
  organization_id INT UNSIGNED NOT NULL,
  run_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  step_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  summary TEXT NOT NULL,
  PRIMARY KEY (organization_id,id),
  KEY idx_execution_evidence_run (organization_id,run_id),
  CONSTRAINT fk_execution_evidence_run FOREIGN KEY (organization_id,run_id)
    REFERENCES execution_runs (organization_id,id),
  CONSTRAINT fk_execution_evidence_step FOREIGN KEY (organization_id,run_id,step_key)
    REFERENCES execution_steps (organization_id,run_id,step_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS execution_events (
  organization_id INT UNSIGNED NOT NULL,
  run_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sequence BIGINT UNSIGNED NOT NULL,
  event_type VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  occurred_at BIGINT UNSIGNED NOT NULL,
  actor_id INT UNSIGNED NULL,
  summary TEXT NOT NULL,
  PRIMARY KEY (organization_id,run_id,sequence),
  UNIQUE KEY uq_execution_event_id (organization_id,id),
  CONSTRAINT fk_execution_event_run FOREIGN KEY (organization_id,run_id)
    REFERENCES execution_runs (organization_id,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS execution_outbox (
  id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  organization_id INT UNSIGNED NOT NULL,
  run_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  event_sequence BIGINT UNSIGNED NOT NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  dispatched_at BIGINT UNSIGNED NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_execution_outbox_event (organization_id,run_id,event_sequence),
  KEY idx_execution_outbox_pending (dispatched_at,created_at,id),
  CONSTRAINT fk_execution_outbox_event FOREIGN KEY (organization_id,run_id,event_sequence)
    REFERENCES execution_events (organization_id,run_id,sequence)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
