-- Conditional stage skips (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/010_stage_skips.sql.
--
-- SQLite cannot drop NOT NULL or add table-level CHECK constraints in place,
-- so submission_signatures is rebuilt via the 12-step procedure.
-- sqlite:rebuild-foreign-keys

CREATE TABLE submission_signatures_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id     INTEGER NOT NULL REFERENCES submissions (id),
  stage_index       INTEGER NOT NULL CHECK (stage_index >= 0),
  stage_id          TEXT NOT NULL CHECK (stage_id <> ''),
  kind              TEXT NOT NULL DEFAULT 'signed' CHECK (kind IN ('signed', 'skipped')),
  skip_condition    TEXT CHECK (skip_condition IS NULL OR json_valid(skip_condition)),
  signer_user_id    INTEGER REFERENCES users (id),
  signer_name       TEXT NOT NULL,
  signed_at         TEXT NOT NULL,
  signature_intent  TEXT,
  signature_sha256  TEXT,
  signature_png     BLOB,
  stage_data        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(stage_data)),
  fields_hash       TEXT NOT NULL,
  prev_hash         TEXT,
  stage_hash        TEXT NOT NULL,
  pdf_sha256        TEXT NOT NULL,
  signed_pdf        BLOB,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT submission_signatures_stage_index_key UNIQUE (submission_id, stage_index),
  CONSTRAINT submission_signatures_stage_id_key UNIQUE (submission_id, stage_id),
  CONSTRAINT submission_signatures_kind_signature_check
    CHECK (kind = 'skipped' OR (signature_png IS NOT NULL AND signature_sha256 IS NOT NULL))
);

INSERT INTO submission_signatures_new (
  id, submission_id, stage_index, stage_id, kind, skip_condition,
  signer_user_id, signer_name, signed_at, signature_intent,
  signature_sha256, signature_png, stage_data, fields_hash, prev_hash,
  stage_hash, pdf_sha256, signed_pdf, created_at
)
SELECT
  id, submission_id, stage_index, stage_id, 'signed', NULL,
  signer_user_id, signer_name, signed_at, signature_intent,
  signature_sha256, signature_png, stage_data, fields_hash, prev_hash,
  stage_hash, pdf_sha256, signed_pdf, created_at
FROM submission_signatures;

DROP TABLE submission_signatures;
ALTER TABLE submission_signatures_new RENAME TO submission_signatures;

CREATE TRIGGER submission_signatures_no_update BEFORE UPDATE ON submission_signatures
BEGIN
  SELECT RAISE(ABORT, 'submission_signatures is append-only');
END;

CREATE TRIGGER submission_signatures_no_delete BEFORE DELETE ON submission_signatures
BEGIN
  SELECT RAISE(ABORT, 'submission_signatures is append-only');
END;
