-- ADR 0012 follow-up: a grain is a composite key, not a single column.
--
-- DuckDB cannot drop a column that participates in the primary-key index, so
-- the catalogue table is rebuilt. Existing uploads keep their one key as a
-- one-element JSON array.

DROP TABLE IF EXISTS orchestrator.model_source_v2;

CREATE TABLE orchestrator.model_source_v2 (
  source_id VARCHAR PRIMARY KEY,
  name VARCHAR NOT NULL,
  description TEXT,
  grain_keys JSON NOT NULL,
  parquet_path VARCHAR NOT NULL,
  row_count BIGINT NOT NULL DEFAULT 0,
  owner_department_code VARCHAR NOT NULL REFERENCES orchestrator.department(department_code),
  created_by VARCHAR NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO orchestrator.model_source_v2
  (source_id, name, description, grain_keys, parquet_path, row_count,
   owner_department_code, created_by, created_at, refreshed_at)
SELECT source_id, name, description, to_json([grain_key]), parquet_path, row_count,
       owner_department_code, created_by, created_at, refreshed_at
FROM orchestrator.model_source;

DROP TABLE orchestrator.model_source;
ALTER TABLE orchestrator.model_source_v2 RENAME TO model_source;
