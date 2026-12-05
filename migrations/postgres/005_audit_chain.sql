-- Hash-chained audit log columns (Postgres).
-- Existing pre-migration rows stay NULL (legacy unchained prefix).

ALTER TABLE audit_log
  ADD COLUMN prev_hash TEXT,
  ADD COLUMN entry_hash TEXT;
