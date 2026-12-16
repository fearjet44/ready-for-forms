-- Workspace-defined roles & flexible user role slugs (Postgres).
-- Keep in step with migrations/sqlite/022_workspace_roles.sql.

CREATE TABLE workspace_roles (
  slug        TEXT PRIMARY KEY CHECK (slug ~ '^[a-z][a-z0-9_-]{0,39}$'),
  label       TEXT NOT NULL CHECK (trim(label) <> '' AND length(label) <= 60),
  can_sign    BOOLEAN NOT NULL DEFAULT TRUE,
  is_system   BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order  INTEGER NOT NULL DEFAULT 100,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO workspace_roles (slug, label, can_sign, is_system, sort_order) VALUES
  ('admin', 'Admin', TRUE, TRUE, 10),
  ('pilot', 'Pilot', TRUE, FALSE, 20),
  ('mechanic', 'Mechanic', TRUE, FALSE, 30),
  ('viewer', 'Viewer', FALSE, TRUE, 900)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO workspace_roles (slug, label, can_sign, is_system, sort_order)
SELECT DISTINCT lower(role), lower(role), TRUE, FALSE, 100
FROM users
WHERE lower(role) NOT IN ('admin', 'pilot', 'mechanic', 'viewer')
ON CONFLICT (slug) DO NOTHING;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ALTER COLUMN role SET DEFAULT 'viewer';
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role ~ '^[a-z][a-z0-9_-]{0,39}$');
