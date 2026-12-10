-- Forms Vault (catalog, DB persistence & active distribution) and generalized per-form serial controls (Postgres).
-- Never mutates existing serials.scope or serial_scopes.scope to preserve immutability triggers and audit chain continuity.

ALTER TABLE forms
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'bundled' CHECK (origin IN ('bundled', 'custom')),
  ADD COLUMN category TEXT NOT NULL DEFAULT '',
  ADD COLUMN active BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN status TEXT NOT NULL DEFAULT 'configured' CHECK (status IN ('staged', 'configured')),
  ADD COLUMN definition JSONB,
  ADD COLUMN template_pdf BYTEA,
  ADD COLUMN serial_config JSONB,
  ADD COLUMN activated_at TIMESTAMPTZ,
  ADD COLUMN activated_by BIGINT REFERENCES users (id) ON DELETE SET NULL;

ALTER TABLE serial_scopes
  ADD COLUMN form_id TEXT REFERENCES forms (id),
  ADD COLUMN line_key TEXT,
  ADD COLUMN label TEXT NOT NULL DEFAULT '',
  ADD COLUMN active BOOLEAN NOT NULL DEFAULT TRUE;

CREATE UNIQUE INDEX serial_scopes_form_line_key
  ON serial_scopes (form_id, line_key)
  WHERE form_id IS NOT NULL AND line_key IS NOT NULL;

CREATE INDEX serial_scopes_form_idx
  ON serial_scopes (form_id)
  WHERE form_id IS NOT NULL;

-- Non-destructive continuity backfill: tag existing bare scopes whose issued serials belong to a single form.
UPDATE serial_scopes sc
SET form_id = matched.form_id,
    line_key = CASE WHEN sc.scope = 'global' THEN 'default' ELSE sc.scope END,
    updated_at = now()
FROM (
  SELECT ser.scope, MIN(sub.form_id) AS form_id
  FROM serials ser
  JOIN submissions sub ON sub.id = ser.submission_id
  GROUP BY ser.scope
  HAVING COUNT(DISTINCT sub.form_id) = 1
) matched
WHERE sc.scope = matched.scope
  AND sc.form_id IS NULL
  AND sc.scope <> 'DA'
  AND NOT (sc.scope = 'global' AND EXISTS (
    SELECT 1 FROM serial_scopes other
    WHERE other.scope = 'default' OR (other.form_id = matched.form_id AND other.line_key = 'default')
  ));
