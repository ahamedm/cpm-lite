-- ADR 0012: durable, reusable CSV model sources.
--
-- Uploaded sample data is materialised as a Parquet file and registered here.
-- The row stores only catalog metadata; column profiles are derived from the
-- Parquet file so the registry cannot drift from the data. CSV sources are
-- authoring/preview only in this slice: publishing them to Cube would require
-- the analytical store, which is out of scope for ADR 0012.

CREATE TABLE IF NOT EXISTS orchestrator.model_source (
  source_id VARCHAR PRIMARY KEY,
  name VARCHAR NOT NULL,
  description TEXT,
  grain_key VARCHAR NOT NULL,
  parquet_path VARCHAR NOT NULL,
  row_count BIGINT NOT NULL DEFAULT 0,
  owner_department_code VARCHAR NOT NULL REFERENCES orchestrator.department(department_code),
  created_by VARCHAR NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ADR 0012 adds an auditable catalogue action. DuckDB cannot add a CHECK
-- constraint in place, so the append-only audit table is rebuilt with the same
-- columns and a wider entity_type vocabulary. Existing rows are preserved.
DROP TABLE IF EXISTS orchestrator.audit_event_v2;
CREATE TABLE orchestrator.audit_event_v2 (
  audit_event_id VARCHAR PRIMARY KEY,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_subject VARCHAR NOT NULL,
  actor_department_code VARCHAR,
  action VARCHAR NOT NULL,
  entity_type VARCHAR NOT NULL
    CHECK (entity_type IN ('model', 'model_version', 'model_source', 'scenario', 'scenario_version', 'job', 'rule', 'rule_version', 'submission', 'promotion', 'plan', 'plan_version')),
  entity_id VARCHAR NOT NULL,
  entity_version INTEGER,
  correlation_id VARCHAR NOT NULL,
  request_id VARCHAR,
  before_state JSON,
  after_state JSON,
  metadata JSON
);

INSERT INTO orchestrator.audit_event_v2
SELECT audit_event_id, occurred_at, actor_subject, actor_department_code, action,
       entity_type, entity_id, entity_version, correlation_id, request_id,
       before_state, after_state, metadata
FROM orchestrator.audit_event;

DROP TABLE orchestrator.audit_event;
ALTER TABLE orchestrator.audit_event_v2 RENAME TO audit_event;

CREATE INDEX IF NOT EXISTS ix_audit_entity ON orchestrator.audit_event(entity_type, entity_id, occurred_at);
CREATE INDEX IF NOT EXISTS ix_audit_occurred ON orchestrator.audit_event(occurred_at);
