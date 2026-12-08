-- Multi-step / multi-signature form stages (SQLite, local dev/tests only).
-- Keep in step with migrations/postgres/009_multistage_forms.sql.
--
-- SQLite cannot alter a CHECK constraint, so submissions is rebuilt (the
-- documented 12-step procedure). SqliteRepository.migrate() runs this file with
-- PRAGMA foreign_keys = OFF and verifies PRAGMA foreign_key_check before commit.
-- sqlite:rebuild-foreign-keys

CREATE TABLE submissions_new (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  form_id             TEXT NOT NULL REFERENCES forms (id),
  form_version        INTEGER NOT NULL,
  template_sha256     TEXT NOT NULL,
  user_id             INTEGER REFERENCES users (id),
  tail                TEXT,
  status              TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('draft', 'in_progress', 'submitted', 'emailed', 'void')),
  data                TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
  pdf_sha256          TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  signer_name         TEXT,
  signed_at           TEXT,
  signature_intent    TEXT,
  signature_sha256    TEXT,
  signed_pdf          BLOB,
  stage_count         INTEGER NOT NULL DEFAULT 1 CHECK (stage_count >= 1),
  current_stage_index INTEGER NOT NULL DEFAULT 0 CHECK (current_stage_index >= 0),
  current_stage_id    TEXT,
  void_reason         TEXT,
  voided_at           TEXT,
  voided_by           INTEGER REFERENCES users (id)
);

INSERT INTO submissions_new (id, form_id, form_version, template_sha256, user_id, tail, status, data, pdf_sha256,
    created_at, updated_at, signer_name, signed_at, signature_intent, signature_sha256, signed_pdf)
  SELECT id, form_id, form_version, template_sha256, user_id, tail, status, data, pdf_sha256,
    created_at, updated_at, signer_name, signed_at, signature_intent, signature_sha256, signed_pdf
  FROM submissions;

DROP TABLE submissions;
ALTER TABLE submissions_new RENAME TO submissions;

CREATE INDEX submissions_form_created_idx ON submissions (form_id, created_at DESC);
CREATE INDEX submissions_tail_created_idx ON submissions (tail, created_at DESC);
CREATE INDEX submissions_created_idx ON submissions (created_at DESC, id DESC);
CREATE INDEX submissions_open_idx ON submissions (status, updated_at DESC) WHERE status IN ('draft', 'in_progress');

CREATE TRIGGER submissions_no_delete BEFORE DELETE ON submissions
BEGIN
  SELECT RAISE(ABORT, 'submissions are permanent; void instead of deleting');
END;

CREATE TRIGGER submissions_fields_immutable
BEFORE UPDATE OF form_id, form_version, template_sha256, created_at, stage_count ON submissions
WHEN NEW.form_id IS NOT OLD.form_id OR NEW.form_version IS NOT OLD.form_version
  OR NEW.template_sha256 IS NOT OLD.template_sha256 OR NEW.created_at IS NOT OLD.created_at
  OR NEW.stage_count IS NOT OLD.stage_count
BEGIN
  SELECT RAISE(ABORT, 'submission record fields are immutable');
END;

CREATE TRIGGER submissions_final_immutable
BEFORE UPDATE OF user_id, tail, data, signer_name, signed_at, signature_intent, signature_sha256, current_stage_index, current_stage_id ON submissions
WHEN OLD.status NOT IN ('draft', 'in_progress')
BEGIN
  SELECT RAISE(ABORT, 'submission record fields are immutable');
END;

CREATE TRIGGER submissions_tail_locked
BEFORE UPDATE OF tail ON submissions
WHEN OLD.status = 'in_progress' AND NEW.tail IS NOT OLD.tail
BEGIN
  SELECT RAISE(ABORT, 'submission tail is immutable once signing has begun');
END;

CREATE TRIGGER submissions_creator_locked
BEFORE UPDATE OF user_id ON submissions
WHEN OLD.status = 'in_progress' AND NEW.user_id IS NOT OLD.user_id
BEGIN
  SELECT RAISE(ABORT, 'submission creator is immutable once signing has begun');
END;

CREATE TRIGGER submissions_void_immutable
BEFORE UPDATE OF void_reason, voided_at, voided_by ON submissions
WHEN OLD.voided_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'submission void metadata is immutable');
END;

CREATE TRIGGER submissions_pdf_immutable
BEFORE UPDATE OF pdf_sha256, signed_pdf ON submissions
WHEN NOT (OLD.status IN ('draft', 'in_progress')
          OR (OLD.status = 'submitted' AND OLD.pdf_sha256 IS NULL AND OLD.signed_pdf IS NULL))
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
WHEN OLD.status = 'submitted' AND NEW.status IN ('draft', 'in_progress')
BEGIN
  SELECT RAISE(ABORT, 'submitted submissions cannot revert to draft');
END;

CREATE TRIGGER submissions_no_revert_in_progress BEFORE UPDATE OF status ON submissions
WHEN OLD.status = 'in_progress' AND NEW.status = 'draft'
BEGIN
  SELECT RAISE(ABORT, 'in-progress submissions cannot revert to draft');
END;

CREATE TABLE submission_signatures (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id     INTEGER NOT NULL REFERENCES submissions (id),
  stage_index       INTEGER NOT NULL CHECK (stage_index >= 0),
  stage_id          TEXT NOT NULL CHECK (stage_id <> ''),
  signer_user_id    INTEGER REFERENCES users (id),
  signer_name       TEXT NOT NULL,
  signed_at         TEXT NOT NULL,
  signature_intent  TEXT,
  signature_sha256  TEXT NOT NULL,
  signature_png     BLOB NOT NULL,
  stage_data        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(stage_data)),
  fields_hash       TEXT NOT NULL,
  prev_hash         TEXT,
  stage_hash        TEXT NOT NULL,
  pdf_sha256        TEXT NOT NULL,
  signed_pdf        BLOB,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CONSTRAINT submission_signatures_stage_index_key UNIQUE (submission_id, stage_index),
  CONSTRAINT submission_signatures_stage_id_key UNIQUE (submission_id, stage_id)
);

CREATE TRIGGER submission_signatures_no_update BEFORE UPDATE ON submission_signatures
BEGIN
  SELECT RAISE(ABORT, 'submission_signatures is append-only');
END;

CREATE TRIGGER submission_signatures_no_delete BEFORE DELETE ON submission_signatures
BEGIN
  SELECT RAISE(ABORT, 'submission_signatures is append-only');
END;
