-- Linked forms and lockstep serials (Postgres).
-- Adds parent_submission_id on submissions, enforces at most one issued serial
-- per submission, and keeps parent_submission_id immutable once set.

ALTER TABLE submissions
  ADD COLUMN parent_submission_id BIGINT REFERENCES submissions (id)
  CHECK (parent_submission_id IS NULL OR parent_submission_id <> id);

CREATE INDEX submissions_parent_idx ON submissions (parent_submission_id)
  WHERE parent_submission_id IS NOT NULL;

CREATE UNIQUE INDEX serials_one_issued_per_submission_key ON serials (submission_id)
  WHERE submission_id IS NOT NULL AND status = 'issued';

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
       OR NEW.stage_count IS DISTINCT FROM OLD.stage_count
       OR NEW.parent_submission_id IS DISTINCT FROM OLD.parent_submission_id THEN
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
  BEFORE UPDATE OF form_id, form_version, template_sha256, created_at, stage_count, parent_submission_id ON submissions
  FOR EACH ROW EXECUTE FUNCTION submissions_guard();
