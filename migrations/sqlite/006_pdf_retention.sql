-- Immutable signed PDF retention on submissions (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/006_pdf_retention.sql.

ALTER TABLE submissions ADD COLUMN signed_pdf BLOB;
CREATE INDEX submissions_created_idx ON submissions (created_at DESC, id DESC);

CREATE TRIGGER submissions_no_delete BEFORE DELETE ON submissions
BEGIN
  SELECT RAISE(ABORT, 'submissions are permanent; void instead of deleting');
END;

CREATE TRIGGER submissions_fields_immutable
BEFORE UPDATE OF form_id, form_version, template_sha256, user_id, tail, data, signer_name, signed_at, signature_intent, signature_sha256, created_at ON submissions
BEGIN
  SELECT RAISE(ABORT, 'submission record fields are immutable');
END;

CREATE TRIGGER submissions_pdf_immutable
BEFORE UPDATE OF pdf_sha256, signed_pdf ON submissions
WHEN OLD.pdf_sha256 IS NOT NULL OR OLD.signed_pdf IS NOT NULL OR OLD.status NOT IN ('draft', 'submitted')
BEGIN
  SELECT RAISE(ABORT, 'submission PDF and hash are immutable once recorded');
END;

CREATE TRIGGER submissions_no_reinstate BEFORE UPDATE OF status ON submissions
WHEN OLD.status = 'void' AND NEW.status <> 'void'
BEGIN
  SELECT RAISE(ABORT, 'voided submissions cannot be reinstated');
END;

CREATE TRIGGER submissions_emailed_immutable BEFORE UPDATE OF status ON submissions
WHEN OLD.status = 'emailed' AND NEW.status NOT IN ('emailed', 'void')
BEGIN
  SELECT RAISE(ABORT, 'emailed submissions are immutable except voiding');
END;

CREATE TRIGGER submissions_no_revert_draft BEFORE UPDATE OF status ON submissions
WHEN OLD.status = 'submitted' AND NEW.status = 'draft'
BEGIN
  SELECT RAISE(ABORT, 'submitted submissions cannot revert to draft');
END;
