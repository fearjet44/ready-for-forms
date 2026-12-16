-- Form version snapshots, edit-by-copy provenance, and guest link version pinning (SQLite).
-- Keep in step with migrations/postgres/019_form_versions_and_lifecycle.sql.

CREATE TABLE form_versions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  form_id          TEXT NOT NULL REFERENCES forms (id) ON DELETE CASCADE,
  version          INTEGER NOT NULL CHECK (version >= 1),
  title            TEXT NOT NULL,
  category         TEXT NOT NULL DEFAULT '',
  template_sha256  TEXT NOT NULL,
  definition       TEXT NOT NULL CHECK (json_valid(definition)),
  template_pdf     BLOB NOT NULL,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  published_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  published_by     INTEGER REFERENCES users (id) ON DELETE SET NULL,
  retired_at       TEXT,
  retired_by       INTEGER REFERENCES users (id) ON DELETE SET NULL,
  source_draft_id  TEXT,
  UNIQUE (form_id, version)
);

CREATE INDEX form_versions_form_idx ON form_versions (form_id, version DESC);

ALTER TABLE forms ADD COLUMN copied_from_form_id TEXT;
ALTER TABLE forms ADD COLUMN copied_from_version INTEGER;

ALTER TABLE guest_invites ADD COLUMN form_version INTEGER NOT NULL DEFAULT 1 CHECK (form_version >= 1);
