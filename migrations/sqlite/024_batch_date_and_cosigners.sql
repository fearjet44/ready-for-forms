-- Independently placeable Date Signed fields stay on placement JSON (#96).
-- Sequential co-signer routing and one-time guest links for uploaded PDFs (#97) (SQLite).
-- Keep in step with migrations/postgres/024_batch_date_and_cosigners.sql.

ALTER TABLE batch_documents ADD COLUMN routing_status TEXT
  CHECK (routing_status IS NULL OR routing_status IN ('held', 'in_progress', 'completed', 'cancelled'));
ALTER TABLE batch_documents ADD COLUMN stage_count INTEGER NOT NULL DEFAULT 1 CHECK (stage_count >= 1);
ALTER TABLE batch_documents ADD COLUMN current_stage_index INTEGER NOT NULL DEFAULT 0 CHECK (current_stage_index >= 0);
ALTER TABLE batch_documents ADD COLUMN routing_pdf BLOB;
ALTER TABLE batch_documents ADD COLUMN routing_sha256 TEXT;

CREATE TABLE batch_document_signers (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id        INTEGER NOT NULL REFERENCES batch_documents (id),
  stage_index        INTEGER NOT NULL CHECK (stage_index >= 0),
  kind               TEXT NOT NULL CHECK (kind IN ('workspace', 'guest')),
  status             TEXT NOT NULL DEFAULT 'waiting'
                       CHECK (status IN ('waiting', 'pending', 'signed', 'revoked', 'expired', 'cancelled')),
  recipient_name     TEXT,
  recipient_email    TEXT,
  require_email_code INTEGER NOT NULL DEFAULT 0 CHECK (require_email_code IN (0, 1)),
  placement          TEXT NOT NULL CHECK (json_valid(placement)),
  signer_name        TEXT,
  signer_user_id     INTEGER REFERENCES users (id),
  signed_at          TEXT,
  signature_intent   TEXT,
  signature_sha256   TEXT,
  signature_png      BLOB,
  date_text          TEXT,
  prev_hash          TEXT,
  stage_hash         TEXT,
  pdf_sha256         TEXT,
  signed_pdf         BLOB,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT batch_document_signers_stage_key UNIQUE (document_id, stage_index)
);

CREATE TRIGGER batch_document_signers_signed_immutable
BEFORE UPDATE ON batch_document_signers
WHEN OLD.status = 'signed'
BEGIN
  SELECT RAISE(ABORT, 'signed batch document stages are immutable');
END;

CREATE TRIGGER batch_document_signers_no_delete
BEFORE DELETE ON batch_document_signers
WHEN OLD.status = 'signed'
  AND EXISTS (SELECT 1 FROM batch_documents d WHERE d.id = OLD.document_id AND d.status = 'signed')
BEGIN
  SELECT RAISE(ABORT, 'signed batch document stages are permanent');
END;

CREATE TABLE batch_guest_invites (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  token_sha256          TEXT NOT NULL UNIQUE,
  token_prefix          TEXT NOT NULL,
  document_id           INTEGER NOT NULL REFERENCES batch_documents (id),
  signer_id             INTEGER NOT NULL REFERENCES batch_document_signers (id),
  recipient_name        TEXT,
  recipient_email       TEXT,
  require_email_code    INTEGER NOT NULL DEFAULT 0 CHECK (require_email_code IN (0, 1)),
  email_code_sha256     TEXT,
  email_code_expires_at TEXT,
  email_code_attempts   INTEGER NOT NULL DEFAULT 0 CHECK (email_code_attempts >= 0),
  email_verified_at     TEXT,
  signer_name           TEXT,
  expires_at            TEXT NOT NULL,
  consumed_at           TEXT,
  revoked_at            TEXT,
  created_by_user_id    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX batch_guest_invites_document_idx ON batch_guest_invites (document_id, created_at DESC, id DESC);
CREATE INDEX batch_guest_invites_signer_idx ON batch_guest_invites (signer_id);
CREATE INDEX batch_guest_invites_expires_idx ON batch_guest_invites (expires_at);
CREATE INDEX batch_document_signers_document_idx ON batch_document_signers (document_id, stage_index);
