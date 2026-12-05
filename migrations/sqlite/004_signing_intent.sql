-- Signing intent & signature attribution metadata (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/004_signing_intent.sql.

ALTER TABLE submissions ADD COLUMN signer_name TEXT;
ALTER TABLE submissions ADD COLUMN signed_at TEXT;
ALTER TABLE submissions ADD COLUMN signature_intent TEXT;
ALTER TABLE submissions ADD COLUMN signature_sha256 TEXT;

ALTER TABLE batch_documents ADD COLUMN signature_intent TEXT;
