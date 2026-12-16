-- Optional batch name/label, generic batch default kind, and optional serials (#74, #75) (Postgres).
-- Keep in step with migrations/sqlite/021_batch_name_and_generic_kind.sql.

ALTER TABLE batches
  ADD COLUMN name TEXT,
  ADD COLUMN serial_enabled BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE batches
  ALTER COLUMN kind SET DEFAULT 'generic';
