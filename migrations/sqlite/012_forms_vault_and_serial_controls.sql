-- Forms Vault (catalog, DB persistence & active distribution) and generalized per-form serial controls (SQLite).
-- Keep in step with migrations/postgres/012_forms_vault_and_serial_controls.sql.

ALTER TABLE forms ADD COLUMN origin TEXT NOT NULL DEFAULT 'bundled' CHECK (origin IN ('bundled', 'custom'));
ALTER TABLE forms ADD COLUMN category TEXT NOT NULL DEFAULT '';
ALTER TABLE forms ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1));
ALTER TABLE forms ADD COLUMN status TEXT NOT NULL DEFAULT 'configured' CHECK (status IN ('staged', 'configured'));
ALTER TABLE forms ADD COLUMN definition TEXT CHECK (definition IS NULL OR json_valid(definition));
ALTER TABLE forms ADD COLUMN template_pdf BLOB;
ALTER TABLE forms ADD COLUMN serial_config TEXT CHECK (serial_config IS NULL OR json_valid(serial_config));
ALTER TABLE forms ADD COLUMN activated_at TEXT;
ALTER TABLE forms ADD COLUMN activated_by INTEGER REFERENCES users (id) ON DELETE SET NULL;

ALTER TABLE serial_scopes ADD COLUMN form_id TEXT REFERENCES forms (id);
ALTER TABLE serial_scopes ADD COLUMN line_key TEXT;
ALTER TABLE serial_scopes ADD COLUMN label TEXT NOT NULL DEFAULT '';
ALTER TABLE serial_scopes ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1));

CREATE UNIQUE INDEX serial_scopes_form_line_key
  ON serial_scopes (form_id, line_key)
  WHERE form_id IS NOT NULL AND line_key IS NOT NULL;

CREATE INDEX serial_scopes_form_idx
  ON serial_scopes (form_id)
  WHERE form_id IS NOT NULL;

UPDATE serial_scopes
SET form_id = (
      SELECT MIN(sub.form_id)
      FROM serials ser
      JOIN submissions sub ON sub.id = ser.submission_id
      WHERE ser.scope = serial_scopes.scope
    ),
    line_key = CASE WHEN scope = 'global' THEN 'default' ELSE scope END,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE form_id IS NULL
  AND scope <> 'DA'
  AND (
    SELECT COUNT(DISTINCT sub.form_id)
    FROM serials ser
    JOIN submissions sub ON sub.id = ser.submission_id
    WHERE ser.scope = serial_scopes.scope
  ) = 1
  AND NOT (
    scope = 'global' AND EXISTS (
      SELECT 1 FROM serial_scopes other
      WHERE other.scope = 'default'
    )
  );
