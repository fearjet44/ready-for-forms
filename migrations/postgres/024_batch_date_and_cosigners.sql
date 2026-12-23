-- Independently placeable Date Signed fields stay on placement JSON (#96).
-- Sequential co-signer routing and one-time guest links for uploaded PDFs (#97) (Postgres).
-- Keep in step with migrations/sqlite/024_batch_date_and_cosigners.sql.

ALTER TABLE batch_documents
  ADD COLUMN routing_status TEXT
    CHECK (routing_status IS NULL OR routing_status IN ('held', 'in_progress', 'completed', 'cancelled')),
  ADD COLUMN stage_count INTEGER NOT NULL DEFAULT 1 CHECK (stage_count >= 1),
  ADD COLUMN current_stage_index INTEGER NOT NULL DEFAULT 0 CHECK (current_stage_index >= 0),
  ADD COLUMN routing_pdf BYTEA,
  ADD COLUMN routing_sha256 TEXT;

CREATE TABLE batch_document_signers (
  id                 BIGSERIAL PRIMARY KEY,
  document_id        BIGINT NOT NULL REFERENCES batch_documents (id),
  stage_index        INTEGER NOT NULL CHECK (stage_index >= 0),
  kind               TEXT NOT NULL CHECK (kind IN ('workspace', 'guest')),
  status             TEXT NOT NULL DEFAULT 'waiting'
                       CHECK (status IN ('waiting', 'pending', 'signed', 'revoked', 'expired', 'cancelled')),
  recipient_name     TEXT,
  recipient_email    TEXT,
  require_email_code BOOLEAN NOT NULL DEFAULT FALSE,
  placement          JSONB NOT NULL,
  signer_name        TEXT,
  signer_user_id     BIGINT REFERENCES users (id),
  signed_at          TIMESTAMPTZ,
  signature_intent   TEXT,
  signature_sha256   TEXT,
  signature_png      BYTEA,
  date_text          TEXT,
  prev_hash          TEXT,
  stage_hash         TEXT,
  pdf_sha256         TEXT,
  signed_pdf         BYTEA,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT batch_document_signers_stage_key UNIQUE (document_id, stage_index)
);

CREATE FUNCTION batch_document_signers_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'signed' AND EXISTS (
      SELECT 1 FROM batch_documents d WHERE d.id = OLD.document_id AND d.status = 'signed'
    ) THEN
      RAISE EXCEPTION 'signed batch document stages are permanent' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'signed' THEN
    RAISE EXCEPTION 'signed batch document stages are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER batch_document_signers_guard
  BEFORE UPDATE OR DELETE ON batch_document_signers
  FOR EACH ROW EXECUTE FUNCTION batch_document_signers_guard();

CREATE TABLE batch_guest_invites (
  id                    BIGSERIAL PRIMARY KEY,
  token_sha256          TEXT NOT NULL UNIQUE,
  token_prefix          TEXT NOT NULL,
  document_id           BIGINT NOT NULL REFERENCES batch_documents (id),
  signer_id             BIGINT NOT NULL REFERENCES batch_document_signers (id),
  recipient_name        TEXT,
  recipient_email       TEXT,
  require_email_code    BOOLEAN NOT NULL DEFAULT FALSE,
  email_code_sha256     TEXT,
  email_code_expires_at TIMESTAMPTZ,
  email_code_attempts   INTEGER NOT NULL DEFAULT 0 CHECK (email_code_attempts >= 0),
  email_verified_at     TIMESTAMPTZ,
  signer_name           TEXT,
  expires_at            TIMESTAMPTZ NOT NULL,
  consumed_at           TIMESTAMPTZ,
  revoked_at            TIMESTAMPTZ,
  created_by_user_id    BIGINT REFERENCES users (id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX batch_guest_invites_document_idx ON batch_guest_invites (document_id, created_at DESC, id DESC);
CREATE INDEX batch_guest_invites_signer_idx ON batch_guest_invites (signer_id);
CREATE INDEX batch_guest_invites_expires_idx ON batch_guest_invites (expires_at);
CREATE INDEX batch_document_signers_document_idx ON batch_document_signers (document_id, stage_index);
