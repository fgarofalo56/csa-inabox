-- ADR-007 outbox: one row per committed FHIR write, NO payload (consumers fetch by id/version).
-- Created idempotently by JdbcOutboxWriter.ensureSchema. Retention: rows older than 7 days after relay.
CREATE TABLE IF NOT EXISTS loom_outbox (
  seq           BIGSERIAL PRIMARY KEY,
  tenant        TEXT        NOT NULL,
  kind          TEXT        NOT NULL CHECK (kind IN ('fhir', 'dicom')),
  resource_type TEXT        NOT NULL,
  id            TEXT        NOT NULL,
  version_id    TEXT        NOT NULL,
  op            TEXT        NOT NULL CHECK (op IN ('create', 'update', 'delete')),
  occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  hash          TEXT        NOT NULL,
  relayed_at    TIMESTAMPTZ NULL
);
CREATE INDEX IF NOT EXISTS loom_outbox_unrelayed ON loom_outbox (seq) WHERE relayed_at IS NULL;
