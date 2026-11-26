-- Batch signing: signer profiles, batches of uploaded PDFs, and their signed copies.
-- PDFs live in the database (bytea), never on the instance disk, so a restart or
-- redeploy on an ephemeral host keeps every batch.

CREATE TABLE signer_profiles (
  id                BIGSERIAL PRIMARY KEY,
  user_id           BIGINT REFERENCES users (id),
  name              TEXT NOT NULL CHECK (btrim(name) <> ''),
  signature_png     BYTEA,
  signature_sha256  TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE batches (
  id                 BIGSERIAL PRIMARY KEY,
  kind               TEXT NOT NULL DEFAULT 'duty-assignment',
  serial_scope       TEXT NOT NULL,
  timezone           TEXT NOT NULL DEFAULT 'UTC',
  signer_profile_id  BIGINT REFERENCES signer_profiles (id),
  signer_name        TEXT,
  signature_png      BYTEA,
  signature_sha256   TEXT,
  placement          JSONB,
  created_by         BIGINT REFERENCES users (id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE batch_documents (
  id                BIGSERIAL PRIMARY KEY,
  batch_id          BIGINT NOT NULL REFERENCES batches (id),
  position          INTEGER NOT NULL CHECK (position >= 1),
  filename          TEXT NOT NULL,
  original_sha256   TEXT NOT NULL,
  original_size     INTEGER NOT NULL,
  original_pdf      BYTEA NOT NULL,
  page_count        INTEGER NOT NULL CHECK (page_count >= 1),
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'signing', 'signed', 'skipped')),
  placement         JSONB,
  claimed_at        TIMESTAMPTZ,
  signed_at         TIMESTAMPTZ,
  signer_name       TEXT,
  signature_sha256  TEXT,
  signed_pdf        BYTEA,
  signed_sha256     TEXT,
  last_error        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT batch_documents_position_key UNIQUE (batch_id, position),
  CONSTRAINT batch_documents_signed_consistent CHECK ((status = 'signed') = (signed_pdf IS NOT NULL AND signed_sha256 IS NOT NULL AND signed_at IS NOT NULL))
);

-- Originals are never rewritten and a signed document is frozen. The column-list trigger
-- avoids comparing multi-megabyte blobs on every status update.
CREATE FUNCTION batch_documents_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'batch documents are permanent' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_NAME = 'batch_documents_original_immutable' THEN
    RAISE EXCEPTION 'batch document originals are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status = 'signed' THEN
    RAISE EXCEPTION 'signed batch documents are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER batch_documents_guard BEFORE UPDATE OR DELETE ON batch_documents
  FOR EACH ROW EXECUTE FUNCTION batch_documents_guard();
CREATE TRIGGER batch_documents_original_immutable
  BEFORE UPDATE OF batch_id, position, filename, original_sha256, original_size, original_pdf, page_count ON batch_documents
  FOR EACH ROW EXECUTE FUNCTION batch_documents_guard();

-- A serial issued for a batch document points back at it. The partial unique index means a
-- document can hold at most one issued serial: a double sign can't get past the schema.
-- A voided serial keeps its link (so the record shows which document it was for) and frees
-- the slot for a retry.
ALTER TABLE serials ADD COLUMN batch_document_id BIGINT REFERENCES batch_documents (id);
CREATE UNIQUE INDEX serials_batch_document_issued_key ON serials (batch_document_id) WHERE status = 'issued';

CREATE OR REPLACE FUNCTION serials_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'serials are permanent; void instead of deleting' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.scope <> OLD.scope OR NEW.number <> OLD.number OR NEW.formatted <> OLD.formatted
     OR NEW.batch_document_id IS DISTINCT FROM OLD.batch_document_id THEN
    RAISE EXCEPTION 'serial scope/number/formatted/document are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status = 'void' AND NEW.status <> 'void' THEN
    RAISE EXCEPTION 'voided serials cannot be reinstated' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
