-- REVIEW CANDIDATE ONLY. Not registered as a migration or applied at application startup.
-- All integers are nonnegative and <= JavaScript Number.MAX_SAFE_INTEGER.
-- SQL store validates this bound on every read/write and uses tenant-period -> run -> reservation locks.
-- organization_id + invocation_key is permanent per tenant, including released calls.
-- Run limits/held/consumed are lifetime-scoped; reservations pin their original admission period.
CREATE TABLE IF NOT EXISTS model_budget_tenants (
  organization_id BIGINT UNSIGNED NOT NULL,
  period_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  starts_at BIGINT UNSIGNED NOT NULL,
  ends_at BIGINT UNSIGNED NOT NULL,
  limit_cost_micros BIGINT UNSIGNED NOT NULL,
  limit_input_tokens BIGINT UNSIGNED NOT NULL,
  limit_output_tokens BIGINT UNSIGNED NOT NULL,
  limit_calls BIGINT UNSIGNED NOT NULL,
  held_cost_micros BIGINT UNSIGNED NOT NULL DEFAULT 0,
  held_input_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
  held_output_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
  held_calls BIGINT UNSIGNED NOT NULL DEFAULT 0,
  consumed_cost_micros BIGINT UNSIGNED NOT NULL DEFAULT 0,
  consumed_input_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
  consumed_output_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
  consumed_calls BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, period_id),
  CONSTRAINT model_budget_tenant_period CHECK (starts_at < ends_at AND ends_at <= 9007199254740991),
  CONSTRAINT model_budget_tenant_identity CHECK (organization_id BETWEEN 1 AND 9007199254740991),
  CONSTRAINT model_budget_tenant_safe CHECK (
    limit_cost_micros <= 9007199254740991 AND limit_input_tokens <= 9007199254740991 AND
    limit_output_tokens <= 9007199254740991 AND limit_calls <= 9007199254740991 AND
    held_cost_micros <= 9007199254740991 AND held_input_tokens <= 9007199254740991 AND
    held_output_tokens <= 9007199254740991 AND held_calls <= 9007199254740991 AND
    consumed_cost_micros <= 9007199254740991 AND consumed_input_tokens <= 9007199254740991 AND
    consumed_output_tokens <= 9007199254740991 AND consumed_calls <= 9007199254740991
  )
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS model_budget_runs (
  organization_id BIGINT UNSIGNED NOT NULL,
  run_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  limit_cost_micros BIGINT UNSIGNED NOT NULL,
  limit_input_tokens BIGINT UNSIGNED NOT NULL,
  limit_output_tokens BIGINT UNSIGNED NOT NULL,
  limit_calls BIGINT UNSIGNED NOT NULL,
  held_cost_micros BIGINT UNSIGNED NOT NULL DEFAULT 0,
  held_input_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
  held_output_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
  held_calls BIGINT UNSIGNED NOT NULL DEFAULT 0,
  consumed_cost_micros BIGINT UNSIGNED NOT NULL DEFAULT 0,
  consumed_input_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
  consumed_output_tokens BIGINT UNSIGNED NOT NULL DEFAULT 0,
  consumed_calls BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, run_id),
  CONSTRAINT model_budget_run_identity CHECK (organization_id BETWEEN 1 AND 9007199254740991),
  CONSTRAINT model_budget_run_safe CHECK (
    limit_cost_micros <= 9007199254740991 AND limit_input_tokens <= 9007199254740991 AND
    limit_output_tokens <= 9007199254740991 AND limit_calls <= 9007199254740991 AND
    held_cost_micros <= 9007199254740991 AND held_input_tokens <= 9007199254740991 AND
    held_output_tokens <= 9007199254740991 AND held_calls <= 9007199254740991 AND
    consumed_cost_micros <= 9007199254740991 AND consumed_input_tokens <= 9007199254740991 AND
    consumed_output_tokens <= 9007199254740991 AND consumed_calls <= 9007199254740991
  )
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS model_budget_reservations (
  organization_id BIGINT UNSIGNED NOT NULL,
  period_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  run_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  invocation_key VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  requested_cost_micros BIGINT UNSIGNED NOT NULL,
  requested_input_tokens BIGINT UNSIGNED NOT NULL,
  requested_output_tokens BIGINT UNSIGNED NOT NULL,
  requested_calls BIGINT UNSIGNED NOT NULL,
  state ENUM('reserved','dispatched','unknown','settled','released') NOT NULL,
  dispatch_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  actual_cost_micros BIGINT UNSIGNED NULL,
  actual_input_tokens BIGINT UNSIGNED NULL,
  actual_output_tokens BIGINT UNSIGNED NULL,
  actual_calls BIGINT UNSIGNED NULL,
  receipt_digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  receipt_json JSON NULL,
  PRIMARY KEY (organization_id, invocation_key),
  KEY model_budget_reservation_run (organization_id, run_id),
  CONSTRAINT model_budget_reservation_period FOREIGN KEY (organization_id, period_id)
    REFERENCES model_budget_tenants (organization_id, period_id),
  CONSTRAINT model_budget_reservation_run_scope FOREIGN KEY (organization_id, run_id)
    REFERENCES model_budget_runs (organization_id, run_id),
  CONSTRAINT model_budget_dispatch_state CHECK (
    dispatch_digest IS NULL OR (state NOT IN ('reserved', 'released') AND dispatch_digest REGEXP '^[a-f0-9]{64}$')
  ),
  CONSTRAINT model_budget_reservation_safe CHECK (
    requested_cost_micros <= 9007199254740991 AND requested_input_tokens <= 9007199254740991 AND
    requested_output_tokens <= 9007199254740991 AND requested_calls = 1 AND
    (actual_cost_micros IS NULL OR actual_cost_micros <= 9007199254740991) AND
    (actual_input_tokens IS NULL OR actual_input_tokens <= 9007199254740991) AND
    (actual_output_tokens IS NULL OR actual_output_tokens <= 9007199254740991)
  ),
  CONSTRAINT model_budget_receipt_state CHECK (
    (state = 'settled' AND actual_cost_micros IS NOT NULL AND actual_input_tokens IS NOT NULL AND
      actual_output_tokens IS NOT NULL AND actual_calls = 1 AND receipt_digest IS NOT NULL) OR
    (state <> 'settled' AND actual_cost_micros IS NULL AND actual_input_tokens IS NULL AND
      actual_output_tokens IS NULL AND actual_calls IS NULL AND receipt_digest IS NULL AND receipt_json IS NULL)
  ),
  CONSTRAINT model_budget_receipt_bound CHECK (receipt_json IS NULL OR OCTET_LENGTH(receipt_json) <= 65536)
) ENGINE=InnoDB;
