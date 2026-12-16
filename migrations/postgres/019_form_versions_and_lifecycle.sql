-- Form version snapshots, edit-by-copy provenance, and guest link version pinning (Postgres).
-- Keep in step with migrations/sqlite/019_form_versions_and_lifecycle.sql.

CREATE TABLE form_versions (
  id               BIGSERIAL PRIMARY KEY,
  form_id          TEXT NOT NULL REFERENCES forms (id) ON DELETE CASCADE,
  version          INTEGER NOT NULL CHECK (version >= 1),
  title            TEXT NOT NULL,
  category         TEXT NOT NULL DEFAULT '',
  template_sha256  TEXT NOT NULL,
  definition       JSONB NOT NULL,
  template_pdf     BYTEA NOT NULL,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  published_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_by     BIGINT REFERENCES users (id) ON DELETE SET NULL,
  retired_at       TIMESTAMPTZ,
  retired_by       BIGINT REFERENCES users (id) ON DELETE SET NULL,
  source_draft_id  TEXT,
  UNIQUE (form_id, version)
);

CREATE INDEX form_versions_form_idx ON form_versions (form_id, version DESC);

ALTER TABLE forms
  ADD COLUMN copied_from_form_id TEXT,
  ADD COLUMN copied_from_version INTEGER;

ALTER TABLE guest_invites
  ADD COLUMN form_version INTEGER NOT NULL DEFAULT 1 CHECK (form_version >= 1);
