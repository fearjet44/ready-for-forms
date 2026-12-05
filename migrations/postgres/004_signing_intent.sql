-- Signing intent & signature attribution metadata (Postgres).

ALTER TABLE submissions
  ADD COLUMN signer_name TEXT,
  ADD COLUMN signed_at TIMESTAMPTZ,
  ADD COLUMN signature_intent TEXT,
  ADD COLUMN signature_sha256 TEXT;

ALTER TABLE batch_documents
  ADD COLUMN signature_intent TEXT;
