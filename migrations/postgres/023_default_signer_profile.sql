-- Per-user default saved signature flag on signer_profiles (Postgres).
-- Keep in step with migrations/sqlite/023_default_signer_profile.sql.

ALTER TABLE signer_profiles ADD COLUMN is_default BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX signer_profiles_user_default_idx
  ON signer_profiles (user_id)
  WHERE is_default = TRUE AND user_id IS NOT NULL;
