-- Optional batch name/label, generic batch default kind, and optional serials (#74, #75) (SQLite).
-- Keep in step with migrations/postgres/021_batch_name_and_generic_kind.sql.

ALTER TABLE batches ADD COLUMN name TEXT;
ALTER TABLE batches ADD COLUMN serial_enabled INTEGER NOT NULL DEFAULT 1 CHECK (serial_enabled IN (0, 1));
