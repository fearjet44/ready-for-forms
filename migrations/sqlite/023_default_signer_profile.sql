-- Per-user default saved signature flag on signer_profiles (SQLite).
-- Keep in step with migrations/postgres/023_default_signer_profile.sql.

ALTER TABLE signer_profiles ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1));
CREATE UNIQUE INDEX signer_profiles_user_default_idx
  ON signer_profiles (user_id)
  WHERE is_default = 1 AND user_id IS NOT NULL;
