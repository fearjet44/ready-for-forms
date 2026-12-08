-- Multi-step / multi-signature form stages (Postgres).
-- submissions becomes the unified form-instance record: it gains an 'in_progress'
-- status, stage progress columns and void metadata. Each signed stage is one
-- immutable row in the append-only submission_signatures table.

ALTER TABLE submissions DROP CONSTRAINT IF EXISTS submissions_status_check;
ALTER TABLE submissions ADD CONSTRAINT submissions_status_check
  CHECK (status IN ('draft', 'in_progress', 'submitted', 'emailed', 'void'));

ALTER TABLE submissions
  ADD COLUMN stage_count         INTEGER NOT NULL DEFAULT 1 CHECK (stage_count >= 1),
  ADD COLUMN current_stage_index INTEGER NOT NULL DEFAULT 0 CHECK (current_stage_index >= 0),
  ADD COLUMN current_stage_id    TEXT,
  ADD COLUMN void_reason         TEXT,
  ADD COLUMN voided_at           TIMESTAMPTZ,
  ADD COLUMN voided_by           BIGINT REFERENCES users (id);

CREATE INDEX submissions_open_idx ON submissions (status, updated_at DESC) WHERE status IN ('draft', 'in_progress');

-- Replace the guard so drafts / in-progress instances stay editable while every
-- locked stage's data lives immutably in submission_signatures.
CREATE OR REPLACE FUNCTION submissions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'submissions are permanent; void instead of deleting' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_NAME = 'submissions_fields_immutable' THEN
    IF NEW.form_id IS DISTINCT FROM OLD.form_id
       OR NEW.form_version IS DISTINCT FROM OLD.form_version
       OR NEW.template_sha256 IS DISTINCT FROM OLD.template_sha256
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.stage_count IS DISTINCT FROM OLD.stage_count THEN
      RAISE EXCEPTION 'submission record fields are immutable' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF TG_NAME = 'submissions_final_immutable' THEN
    IF OLD.status NOT IN ('draft', 'in_progress') THEN
      RAISE EXCEPTION 'submission record fields are immutable' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.status = 'in_progress' AND NEW.tail IS DISTINCT FROM OLD.tail THEN
      RAISE EXCEPTION 'submission tail is immutable once signing has begun' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.status = 'in_progress' AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'submission creator is immutable once signing has begun' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF TG_NAME = 'submissions_void_immutable' THEN
    IF OLD.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'submission void metadata is immutable' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF TG_NAME = 'submissions_pdf_immutable' THEN
    IF NOT (OLD.status IN ('draft', 'in_progress')
            OR (OLD.status = 'submitted' AND OLD.pdf_sha256 IS NULL AND OLD.signed_pdf IS NULL)) THEN
      RAISE EXCEPTION 'submission PDF and hash are immutable once recorded' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF TG_NAME = 'submissions_status_guard' THEN
    IF OLD.status = 'void' AND NEW.status <> 'void' THEN
      RAISE EXCEPTION 'voided submissions cannot be reinstated' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.status = 'emailed' AND NEW.status NOT IN ('emailed', 'void') THEN
      RAISE EXCEPTION 'emailed submissions are immutable except voiding' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.status = 'submitted' AND NEW.status IN ('draft', 'in_progress') THEN
      RAISE EXCEPTION 'submitted submissions cannot revert to draft' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.status = 'in_progress' AND NEW.status = 'draft' THEN
      RAISE EXCEPTION 'in-progress submissions cannot revert to draft' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER submissions_fields_immutable ON submissions;
CREATE TRIGGER submissions_fields_immutable
  BEFORE UPDATE OF form_id, form_version, template_sha256, created_at, stage_count ON submissions
  FOR EACH ROW EXECUTE FUNCTION submissions_guard();
CREATE TRIGGER submissions_final_immutable
  BEFORE UPDATE OF user_id, tail, data, signer_name, signed_at, signature_intent, signature_sha256, current_stage_index, current_stage_id ON submissions
  FOR EACH ROW EXECUTE FUNCTION submissions_guard();
CREATE TRIGGER submissions_void_immutable
  BEFORE UPDATE OF void_reason, voided_at, voided_by ON submissions
  FOR EACH ROW EXECUTE FUNCTION submissions_guard();

CREATE TABLE submission_signatures (
  id                BIGSERIAL PRIMARY KEY,
  submission_id     BIGINT NOT NULL REFERENCES submissions (id),
  stage_index       INTEGER NOT NULL CHECK (stage_index >= 0),
  stage_id          TEXT NOT NULL CHECK (stage_id <> ''),
  signer_user_id    BIGINT REFERENCES users (id),
  signer_name       TEXT NOT NULL,
  signed_at         TIMESTAMPTZ NOT NULL,
  signature_intent  TEXT,
  signature_sha256  TEXT NOT NULL,
  signature_png     BYTEA NOT NULL,
  stage_data        JSONB NOT NULL DEFAULT '{}'::jsonb,
  fields_hash       TEXT NOT NULL,
  prev_hash         TEXT,
  stage_hash        TEXT NOT NULL,
  pdf_sha256        TEXT NOT NULL,
  signed_pdf        BYTEA,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT submission_signatures_stage_index_key UNIQUE (submission_id, stage_index),
  CONSTRAINT submission_signatures_stage_id_key UNIQUE (submission_id, stage_id)
);

CREATE FUNCTION submission_signatures_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'submission_signatures is append-only' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

CREATE TRIGGER submission_signatures_no_update BEFORE UPDATE ON submission_signatures
  FOR EACH ROW EXECUTE FUNCTION submission_signatures_guard();
CREATE TRIGGER submission_signatures_no_delete BEFORE DELETE ON submission_signatures
  FOR EACH ROW EXECUTE FUNCTION submission_signatures_guard();
