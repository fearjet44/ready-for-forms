-- Hash-chained audit log columns (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/005_audit_chain.sql.
-- Existing pre-migration rows stay NULL (legacy unchained prefix).

ALTER TABLE audit_log ADD COLUMN prev_hash TEXT;
ALTER TABLE audit_log ADD COLUMN entry_hash TEXT;
