-- Linked forms and lockstep serials (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/011_linked_forms.sql.

ALTER TABLE submissions
  ADD COLUMN parent_submission_id INTEGER REFERENCES submissions (id);

CREATE INDEX submissions_parent_idx ON submissions (parent_submission_id)
  WHERE parent_submission_id IS NOT NULL;

CREATE UNIQUE INDEX serials_one_issued_per_submission_key ON serials (submission_id)
  WHERE submission_id IS NOT NULL AND status = 'issued';

CREATE TRIGGER submissions_no_self_parent
BEFORE INSERT ON submissions
WHEN NEW.parent_submission_id IS NOT NULL AND NEW.parent_submission_id = NEW.id
BEGIN
  SELECT RAISE(ABORT, 'submission cannot link to itself');
END;

DROP TRIGGER submissions_fields_immutable;
CREATE TRIGGER submissions_fields_immutable
BEFORE UPDATE OF form_id, form_version, template_sha256, created_at, stage_count, parent_submission_id ON submissions
WHEN NEW.form_id IS NOT OLD.form_id OR NEW.form_version IS NOT OLD.form_version
  OR NEW.template_sha256 IS NOT OLD.template_sha256 OR NEW.created_at IS NOT OLD.created_at
  OR NEW.stage_count IS NOT OLD.stage_count OR NEW.parent_submission_id IS NOT OLD.parent_submission_id
BEGIN
  SELECT RAISE(ABORT, 'submission record fields are immutable');
END;
