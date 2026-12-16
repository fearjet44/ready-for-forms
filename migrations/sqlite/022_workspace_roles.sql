-- sqlite:rebuild-foreign-keys
-- Workspace-defined roles & flexible user role slugs (SQLite).
-- Keep in step with migrations/postgres/022_workspace_roles.sql.

CREATE TABLE workspace_roles (
  slug        TEXT PRIMARY KEY CHECK (length(slug) BETWEEN 1 AND 40 AND slug = lower(slug) AND trim(slug) = slug),
  label       TEXT NOT NULL CHECK (trim(label) <> '' AND length(label) <= 60),
  can_sign    INTEGER NOT NULL DEFAULT 1 CHECK (can_sign IN (0, 1)),
  is_system   INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  sort_order  INTEGER NOT NULL DEFAULT 100,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT OR IGNORE INTO workspace_roles (slug, label, can_sign, is_system, sort_order) VALUES
  ('admin', 'Admin', 1, 1, 10),
  ('pilot', 'Pilot', 1, 0, 20),
  ('mechanic', 'Mechanic', 1, 0, 30),
  ('viewer', 'Viewer', 0, 1, 900);

INSERT OR IGNORE INTO workspace_roles (slug, label, can_sign, is_system, sort_order)
SELECT DISTINCT lower(role), lower(role), 1, 0, 100
FROM users
WHERE lower(role) NOT IN ('admin', 'pilot', 'mechanic', 'viewer');

CREATE TABLE users_new (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  email                TEXT NOT NULL,
  display_name         TEXT NOT NULL,
  role                 TEXT NOT NULL DEFAULT 'viewer' CHECK (length(role) BETWEEN 1 AND 40 AND role = lower(role) AND trim(role) = role),
  pin_hash             TEXT,
  active               INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  password_hash        TEXT,
  pin_failed_attempts  INTEGER NOT NULL DEFAULT 0 CHECK (pin_failed_attempts >= 0),
  pin_locked_until     TEXT,
  last_login_at        TEXT,
  mfa_secret           TEXT,
  mfa_counter          INTEGER NOT NULL DEFAULT -1,
  mfa_email_enabled    INTEGER NOT NULL DEFAULT 0 CHECK (mfa_email_enabled IN (0, 1)),
  mfa_passkey_count    INTEGER NOT NULL DEFAULT 0 CHECK (mfa_passkey_count >= 0)
);

INSERT INTO users_new (
  id, email, display_name, role, pin_hash, active, created_at, updated_at,
  password_hash, pin_failed_attempts, pin_locked_until, last_login_at,
  mfa_secret, mfa_counter, mfa_email_enabled, mfa_passkey_count
)
SELECT
  id, email, display_name, lower(role), pin_hash, active, created_at, updated_at,
  password_hash, pin_failed_attempts, pin_locked_until, last_login_at,
  mfa_secret, mfa_counter, mfa_email_enabled, mfa_passkey_count
FROM users;

DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
CREATE UNIQUE INDEX users_email_lower_key ON users (lower(email));
