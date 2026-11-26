-- Batch signing (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/002_batch_signing.sql.

CREATE TABLE signer_profiles (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id           INTEGER REFERENCES users (id),
  name              TEXT NOT NULL CHECK (trim(name) <> ''),
  signature_png     BLOB,
  signature_sha256  TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE batches (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  kind               TEXT NOT NULL DEFAULT 'duty-assignment',
  serial_scope       TEXT NOT NULL,
  timezone           TEXT NOT NULL DEFAULT 'UTC',
  signer_profile_id  INTEGER REFERENCES signer_profiles (id),
  signer_name        TEXT,
  signature_png      BLOB,
  signature_sha256   TEXT,
  placement          TEXT CHECK (placement IS NULL OR json_valid(placement)),
  created_by         INTEGER REFERENCES users (id),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE batch_documents (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id          INTEGER NOT NULL REFERENCES batches (id),
  position          INTEGER NOT NULL CHECK (position >= 1),
  filename          TEXT NOT NULL,
  original_sha256   TEXT NOT NULL,
  original_size     INTEGER NOT NULL,
  original_pdf      BLOB NOT NULL,
  page_count        INTEGER NOT NULL CHECK (page_count >= 1),
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'signing', 'signed', 'skipped')),
  placement         TEXT CHECK (placement IS NULL OR json_valid(placement)),
  claimed_at        TEXT,
  signed_at         TEXT,
  signer_name       TEXT,
  signature_sha256  TEXT,
  signed_pdf        BLOB,
  signed_sha256     TEXT,
  last_error        TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT batch_documents_position_key UNIQUE (batch_id, position),
  CONSTRAINT batch_documents_signed_consistent CHECK ((status = 'signed') = (signed_pdf IS NOT NULL AND signed_sha256 IS NOT NULL AND signed_at IS NOT NULL))
);

CREATE TRIGGER batch_documents_no_delete BEFORE DELETE ON batch_documents
BEGIN
  SELECT RAISE(ABORT, 'batch documents are permanent');
END;

CREATE TRIGGER batch_documents_original_immutable
BEFORE UPDATE OF batch_id, position, filename, original_sha256, original_size, original_pdf, page_count ON batch_documents
BEGIN
  SELECT RAISE(ABORT, 'batch document originals are immutable');
END;

CREATE TRIGGER batch_documents_signed_immutable BEFORE UPDATE ON batch_documents
WHEN OLD.status = 'signed'
BEGIN
  SELECT RAISE(ABORT, 'signed batch documents are immutable');
END;

ALTER TABLE serials ADD COLUMN batch_document_id INTEGER REFERENCES batch_documents (id);
CREATE UNIQUE INDEX serials_batch_document_issued_key ON serials (batch_document_id) WHERE status = 'issued';

CREATE TRIGGER serials_document_immutable BEFORE UPDATE ON serials
WHEN NEW.batch_document_id IS NOT OLD.batch_document_id
BEGIN
  SELECT RAISE(ABORT, 'serial document link is immutable');
END;
