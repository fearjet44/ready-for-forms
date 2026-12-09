-- Conditional stage skips (Postgres).
-- Skipped stages (elective or auto-skipped via skipIf) still append an immutable row
-- to submission_signatures so the per-submission SHA-256 hash chain stays continuous.

ALTER TABLE submission_signatures
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'signed' CHECK (kind IN ('signed', 'skipped')),
  ADD COLUMN skip_condition JSONB,
  ALTER COLUMN signature_sha256 DROP NOT NULL,
  ALTER COLUMN signature_png DROP NOT NULL,
  ADD CONSTRAINT submission_signatures_kind_signature_check
    CHECK (kind = 'skipped' OR (signature_png IS NOT NULL AND signature_sha256 IS NOT NULL));
