-- Immutable signed PDF retention on submissions (Postgres).

ALTER TABLE submissions ADD COLUMN signed_pdf BYTEA;
CREATE INDEX submissions_created_idx ON submissions (created_at DESC, id DESC);

CREATE FUNCTION submissions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'submissions are permanent; void instead of deleting' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_NAME = 'submissions_fields_immutable' THEN
    RAISE EXCEPTION 'submission record fields are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_NAME = 'submissions_pdf_immutable' THEN
    IF OLD.pdf_sha256 IS NOT NULL OR OLD.signed_pdf IS NOT NULL OR OLD.status NOT IN ('draft', 'submitted') THEN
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
    IF OLD.status = 'submitted' AND NEW.status = 'draft' THEN
      RAISE EXCEPTION 'submitted submissions cannot revert to draft' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER submissions_no_delete BEFORE DELETE ON submissions
  FOR EACH ROW EXECUTE FUNCTION submissions_guard();
CREATE TRIGGER submissions_fields_immutable
  BEFORE UPDATE OF form_id, form_version, template_sha256, user_id, tail, data, signer_name, signed_at, signature_intent, signature_sha256, created_at ON submissions
  FOR EACH ROW EXECUTE FUNCTION submissions_guard();
CREATE TRIGGER submissions_pdf_immutable
  BEFORE UPDATE OF pdf_sha256, signed_pdf ON submissions
  FOR EACH ROW EXECUTE FUNCTION submissions_guard();
CREATE TRIGGER submissions_status_guard
  BEFORE UPDATE OF status ON submissions
  FOR EACH ROW EXECUTE FUNCTION submissions_guard();
