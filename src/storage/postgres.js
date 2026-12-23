import { createHash } from 'node:crypto';
import pg from 'pg';
import { createAuditChainVerifier, prepareAuditRecord } from './audit-chain.js';
import { verifyAllStageChains } from './stage-chain.js';
import { verifyBatchDocumentStageChain } from '../batch/stage-chain.js';
import {
  isValidRoleSlug,
  MAX_WORKSPACE_ROLES,
  normalizeRoleSlug,
  validateRoleLabel,
} from '../auth/roles.js';
import {
  AGENT_INVITE_SELECT,
  BATCH_DOCUMENT_SIGNER_SELECT,
  BATCH_GUEST_INVITE_AUTH_SELECT,
  BATCH_GUEST_INVITE_SELECT,
  BATCH_SELECT,
  checkBatchLimits,
  DELIVERY_ADAPTERS,
  DELIVERY_EVENT_TYPES,
  DELIVERY_JOB_STATUSES,
  DELIVERY_SCOPE_TYPES,
  DOC_SELECT,
  FORM_METADATA_SELECT,
  FORM_ORIGINS,
  FORM_STATUSES,
  FORM_VERSION_METADATA_SELECT,
  FORM_VERSION_STATUSES,
  GUEST_INVITE_AUTH_SELECT,
  GUEST_INVITE_SELECT,
  loadMigrations,
  mapAgentInvite,
  mapAppSetting,
  mapAudit,
  mapApiToken,
  mapBatch,
  mapBatchDocument,
  mapBatchDocumentSigner,
  mapBatchGuestInvite,
  mapBatchGuestInviteAuth,
  mapDeliveryDestination,
  mapDeliveryDestinationWithSecret,
  mapDeliveryDownloadToken,
  mapDeliveryJob,
  mapForm,
  mapFormVersion,
  mapGuestInvite,
  mapGuestInviteAuth,
  mapJoinedUser,
  mapAdminClaimToken,
  mapMfaEmailCode,
  mapPasskey,
  mapPasskeyAuth,
  mapPasswordResetToken,
  mapWebAuthnChallenge,
  mapScope,
  mapScopeSummary,
  mapSerial,
  mapSerialLedger,
  mapSession,
  mapSignerProfile,
  mapSubmission,
  mapSubmissionSignature,
  mapUser,
  mapUserAuth,
  mapVaultForm,
  mapWorkspaceRole,
  MAX_VOID_REASON_LENGTH,
  normalizeVoidReason,
  notFound,
  OPEN_SUBMISSION_STATUSES,
  PASSWORD_RESET_JOIN_SELECT,
  rewriteSelfRegSetting,
  rewriteStageRoleOverridesSetting,
  SERIAL_LEDGER_SELECT,
  SERIAL_SCOPE_SUMMARY_SELECT,
  SERIAL_STATUSES,
  SESSION_USER_JOIN_COLUMNS,
  sha256,
  SIGNER_SELECT,
  SUBMISSION_RETURNING,
  SUBMISSION_SIGNATURE_SELECT,
  SUBMISSION_SELECT,
  SUBMISSION_STATUSES,
  toBuffer,
  TOKEN_USER_JOIN_COLUMNS,
  USER_ROLES,
} from './repository.js';
import {
  formatSerial,
  FORM_ID_SCOPE_RE,
  makeFormScopeKey,
  normalizeLineKey,
  normalizeScope,
  scopeNotFound,
  StorageError,
  validateScopeSettings,
} from './serials.js';

const MIGRATION_LOCK_KEY = 726_100_401; // arbitrary constant for pg_advisory_lock
const AUDIT_LOCK_NS = 726_100_402;

function schemaLockKey(schema = 'public') {
  return createHash('sha256').update(schema).digest().readInt32BE(0);
}

/** Production repository backed by Postgres (e.g. Neon) via DATABASE_URL. */
export class PostgresRepository {
  /**
   * @param {{ connectionString: string, schema?: string, max?: number }} opts
   *   `schema` sets search_path per connection (used by tests for isolation).
   */
  constructor({ connectionString, schema, max = 5 }) {
    if (!connectionString) throw new Error('PostgresRepository requires a connectionString');
    this.dialect = 'postgres';
    this.schema = schema;
    this.auditLockKey = schemaLockKey(schema || 'public');
    this.pool = new pg.Pool({
      connectionString,
      max,
      idleTimeoutMillis: 30_000,
      ...(schema ? { options: `-c search_path=${quoteIdent(schema)}` } : {}),
    });
    this.pool.on('error', (err) => console.error('[db] idle client error', err.message));
  }

  /** Raw SQL escape hatch for tests and maintenance scripts; returns rows. */
  async _raw(sql, params = []) {
    return (await this.run(sql, params)).rows;
  }

  async tx(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Acquire schema-scoped audit lock up front (before row locks) to prevent
      // deadlocks and serialize audit_log id order with prev_hash chaining.
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [AUDIT_LOCK_NS, this.auditLockKey]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw translateError(err);
    } finally {
      client.release();
    }
  }

  async migrate() {
    const client = await this.pool.connect();
    const applied = [];
    try {
      // Serializes concurrent boots (e.g. two instances during a deploy).
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           version TEXT PRIMARY KEY,
           applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
      );
      const { rows } = await client.query('SELECT version FROM schema_migrations');
      const done = new Set(rows.map((r) => r.version));
      for (const m of loadMigrations('postgres')) {
        if (done.has(m.version)) continue;
        await client.query('BEGIN');
        try {
          await client.query(m.sql);
          await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [m.version]);
          await client.query('COMMIT');
          applied.push(m.version);
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`Migration ${m.version} failed: ${err.message}`);
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {});
      client.release();
    }
    return applied;
  }

  async close() {
    await this.pool.end();
  }

  // Workspace roles & users, sessions & API tokens

  async defaultUserRole(db = null) {
    const query = db ? (sql, p = []) => db.query(sql, p) : (sql, p = []) => this.run(sql, p);
    const pilot = await query("SELECT slug FROM workspace_roles WHERE slug = 'pilot'");
    if (pilot.rows.length) return pilot.rows[0].slug;
    const signer = await query("SELECT slug FROM workspace_roles WHERE slug <> 'admin' AND can_sign = TRUE ORDER BY sort_order ASC, lower(label) ASC LIMIT 1");
    if (signer.rows.length) return signer.rows[0].slug;
    const fallback = await query("SELECT slug FROM workspace_roles WHERE slug <> 'admin' ORDER BY sort_order ASC, lower(label) ASC LIMIT 1");
    return fallback.rows.length ? fallback.rows[0].slug : 'viewer';
  }

  async roleExists(slug, db = null) {
    const query = db ? (sql, p = []) => db.query(sql, p) : (sql, p = []) => this.run(sql, p);
    const { rows } = await query('SELECT 1 FROM workspace_roles WHERE slug = $1', [slug]);
    return rows.length > 0;
  }

  async listWorkspaceRoles() {
    const { rows } = await this.run(
      `SELECT r.*, (SELECT count(*)::int FROM users u WHERE u.role = r.slug) AS user_count
       FROM workspace_roles r
       ORDER BY r.sort_order ASC, lower(r.label) ASC, r.slug ASC`,
    );
    return rows.map(mapWorkspaceRole);
  }

  async getWorkspaceRole(slug) {
    const clean = normalizeRoleSlug(slug);
    if (!clean) return null;
    const { rows } = await this.run(
      `SELECT r.*, (SELECT count(*)::int FROM users u WHERE u.role = r.slug) AS user_count
       FROM workspace_roles r
       WHERE r.slug = $1`,
      [clean],
    );
    return mapWorkspaceRole(rows[0]) || null;
  }

  async createWorkspaceRole({ slug, label, canSign = true, sortOrder = 100 } = {}) {
    const cleanSlug = normalizeRoleSlug(slug);
    if (!isValidRoleSlug(cleanSlug)) {
      throw new StorageError('Role slug must start with a lowercase letter and contain only a–z, 0–9, hyphens, or underscores (max 40 chars)', {
        code: 'invalid_role_slug',
      });
    }
    const labelCheck = validateRoleLabel(label);
    if (!labelCheck.ok) {
      throw new StorageError(labelCheck.error, { code: 'invalid_role_label' });
    }
    const cleanSort = Number.isInteger(Number(sortOrder)) ? Number(sortOrder) : 100;
    return this.tx(async (c) => {
      const countRes = await c.query('SELECT count(*)::int AS n FROM workspace_roles');
      if (Number(countRes.rows[0].n) >= MAX_WORKSPACE_ROLES) {
        throw new StorageError(`Workspace role limit of ${MAX_WORKSPACE_ROLES} reached`, { code: 'too_many_roles' });
      }
      const { rows } = await c.query(
        `INSERT INTO workspace_roles (slug, label, can_sign, is_system, sort_order)
         VALUES ($1, $2, $3, FALSE, $4)
         RETURNING *, 0 AS user_count`,
        [cleanSlug, labelCheck.value, Boolean(canSign), cleanSort],
      );
      return mapWorkspaceRole(rows[0]);
    });
  }

  async updateWorkspaceRole(slug, { newSlug, label, canSign, sortOrder } = {}) {
    const currentSlug = normalizeRoleSlug(slug);
    return this.tx(async (c) => {
      const exRes = await c.query(
        `SELECT r.*, (SELECT count(*)::int FROM users u WHERE u.role = r.slug) AS user_count
         FROM workspace_roles r WHERE r.slug = $1 FOR UPDATE`,
        [currentSlug],
      );
      if (!exRes.rows.length) throw notFound('Role', slug);
      const existing = mapWorkspaceRole(exRes.rows[0]);
      if (existing.isSystem) {
        throw new StorageError(`System role "${existing.slug}" cannot be modified`, { code: 'system_role_immutable' });
      }

      const targetSlug = newSlug !== undefined && newSlug !== null ? normalizeRoleSlug(newSlug) : existing.slug;
      if (!isValidRoleSlug(targetSlug)) {
        throw new StorageError('Role slug must start with a lowercase letter and contain only a–z, 0–9, hyphens, or underscores (max 40 chars)', {
          code: 'invalid_role_slug',
        });
      }
      if (targetSlug !== existing.slug && (await this.roleExists(targetSlug, c))) {
        throw new StorageError(`Role "${targetSlug}" already exists`, { code: 'unique_violation', status: 409 });
      }

      let nextLabel = existing.label;
      if (label !== undefined) {
        const labelCheck = validateRoleLabel(label);
        if (!labelCheck.ok) throw new StorageError(labelCheck.error, { code: 'invalid_role_label' });
        nextLabel = labelCheck.value;
      }
      const nextCanSign = canSign !== undefined ? Boolean(canSign) : existing.canSign;
      const nextSortOrder = sortOrder !== undefined && Number.isInteger(Number(sortOrder)) ? Number(sortOrder) : existing.sortOrder;

      await c.query(
        `UPDATE workspace_roles
         SET slug = $1, label = $2, can_sign = $3, sort_order = $4, updated_at = now()
         WHERE slug = $5`,
        [targetSlug, nextLabel, nextCanSign, nextSortOrder, existing.slug],
      );

      let migratedUsers = 0;
      if (targetSlug !== existing.slug) {
        const upd = await c.query('UPDATE users SET role = $1, updated_at = now() WHERE role = $2', [targetSlug, existing.slug]);
        migratedUsers = Number(upd.rowCount ?? 0);

        const selfRegRes = await c.query("SELECT value FROM app_settings WHERE key = 'auth.self_registration' FOR UPDATE");
        if (selfRegRes.rows.length) {
          const val = typeof selfRegRes.rows[0].value === 'string' ? JSON.parse(selfRegRes.rows[0].value) : selfRegRes.rows[0].value;
          const updatedSelfReg = rewriteSelfRegSetting(val, { fromSlug: existing.slug, toSlug: targetSlug });
          if (updatedSelfReg) {
            await c.query("UPDATE app_settings SET value = $1::jsonb, updated_at = now() WHERE key = 'auth.self_registration'", [
              JSON.stringify(updatedSelfReg),
            ]);
          }
        }

        const stageRes = await c.query("SELECT value FROM app_settings WHERE key = 'org.stage_roles' FOR UPDATE");
        if (stageRes.rows.length) {
          const val = typeof stageRes.rows[0].value === 'string' ? JSON.parse(stageRes.rows[0].value) : stageRes.rows[0].value;
          const updatedStage = rewriteStageRoleOverridesSetting(val, { fromSlug: existing.slug, toSlug: targetSlug });
          if (updatedStage) {
            await c.query("UPDATE app_settings SET value = $1::jsonb, updated_at = now() WHERE key = 'org.stage_roles'", [
              JSON.stringify(updatedStage),
            ]);
          }
        }
      }

      if (!nextCanSign && existing.canSign) {
        const stageRes = await c.query("SELECT value FROM app_settings WHERE key = 'org.stage_roles' FOR UPDATE");
        if (stageRes.rows.length) {
          const val = typeof stageRes.rows[0].value === 'string' ? JSON.parse(stageRes.rows[0].value) : stageRes.rows[0].value;
          const updatedStage = rewriteStageRoleOverridesSetting(val, { fromSlug: targetSlug, remove: true });
          if (updatedStage) {
            await c.query("UPDATE app_settings SET value = $1::jsonb, updated_at = now() WHERE key = 'org.stage_roles'", [
              JSON.stringify(updatedStage),
            ]);
          }
        }
      }

      const { rows } = await c.query(
        `SELECT r.*, (SELECT count(*)::int FROM users u WHERE u.role = r.slug) AS user_count
         FROM workspace_roles r WHERE r.slug = $1`,
        [targetSlug],
      );
      return {
        role: mapWorkspaceRole(rows[0]),
        previous: existing,
        migratedUsers,
      };
    });
  }

  async deleteWorkspaceRole(slug, { reassignTo = null } = {}) {
    const cleanSlug = normalizeRoleSlug(slug);
    return this.tx(async (c) => {
      const exRes = await c.query(
        `SELECT r.*, (SELECT count(*)::int FROM users u WHERE u.role = r.slug) AS user_count
         FROM workspace_roles r WHERE r.slug = $1 FOR UPDATE`,
        [cleanSlug],
      );
      if (!exRes.rows.length) throw notFound('Role', slug);
      const existing = mapWorkspaceRole(exRes.rows[0]);
      if (existing.isSystem) {
        throw new StorageError(`System role "${existing.slug}" cannot be deleted`, { code: 'system_role_immutable' });
      }

      const userCount = existing.userCount;
      const cleanReassign = reassignTo ? normalizeRoleSlug(reassignTo) : null;
      let targetRole = null;
      if (cleanReassign) {
        if (cleanReassign === existing.slug) {
          throw new StorageError('Replacement role must differ from the deleted role', { code: 'invalid_role' });
        }
        if (cleanReassign === 'admin') {
          throw new StorageError('Users cannot be bulk-reassigned to admin during role deletion', { code: 'invalid_role' });
        }
        const targetRes = await c.query('SELECT * FROM workspace_roles WHERE slug = $1', [cleanReassign]);
        if (!targetRes.rows.length) {
          throw new StorageError(`Replacement role "${cleanReassign}" not found`, { code: 'invalid_role' });
        }
        targetRole = mapWorkspaceRole(targetRes.rows[0]);
      }

      if (userCount > 0 && !targetRole) {
        throw Object.assign(
          new StorageError(`Role "${existing.label}" is assigned to ${userCount} user(s); choose a replacement role`, {
            code: 'role_in_use',
            status: 409,
          }),
          { userCount },
        );
      }

      if (userCount > 0 && targetRole) {
        await c.query('UPDATE users SET role = $1, updated_at = now() WHERE role = $2', [targetRole.slug, existing.slug]);
      }

      const selfRegRes = await c.query("SELECT value FROM app_settings WHERE key = 'auth.self_registration' FOR UPDATE");
      if (selfRegRes.rows.length) {
        const val = typeof selfRegRes.rows[0].value === 'string' ? JSON.parse(selfRegRes.rows[0].value) : selfRegRes.rows[0].value;
        const updatedSelfReg = rewriteSelfRegSetting(val, {
          fromSlug: existing.slug,
          toSlug: targetRole ? targetRole.slug : 'viewer',
        });
        if (updatedSelfReg) {
          await c.query("UPDATE app_settings SET value = $1::jsonb, updated_at = now() WHERE key = 'auth.self_registration'", [
            JSON.stringify(updatedSelfReg),
          ]);
        }
      }

      const stageRes = await c.query("SELECT value FROM app_settings WHERE key = 'org.stage_roles' FOR UPDATE");
      if (stageRes.rows.length) {
        const val = typeof stageRes.rows[0].value === 'string' ? JSON.parse(stageRes.rows[0].value) : stageRes.rows[0].value;
        const updatedStage = rewriteStageRoleOverridesSetting(val, {
          fromSlug: existing.slug,
          remove: true,
          replacementSlug: targetRole && targetRole.canSign ? targetRole.slug : null,
        });
        if (updatedStage) {
          await c.query("UPDATE app_settings SET value = $1::jsonb, updated_at = now() WHERE key = 'org.stage_roles'", [
            JSON.stringify(updatedStage),
          ]);
        }
      }

      await c.query('DELETE FROM workspace_roles WHERE slug = $1', [existing.slug]);
      return {
        deleted: existing,
        reassignedUsers: userCount,
        reassignTo: userCount > 0 && targetRole ? targetRole.slug : null,
      };
    });
  }

  async createUser({ email, displayName, role, passwordHash = null, pinHash = null, active = true }) {
    const cleanRole = role === undefined ? await this.defaultUserRole() : normalizeRoleSlug(role);
    if (!(await this.roleExists(cleanRole))) throw new StorageError(`Invalid role "${role}"`, { code: 'invalid_role' });
    const { rows } = await this.run(
      'INSERT INTO users (email, display_name, role, password_hash, pin_hash, active) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
      [String(email).trim(), displayName, cleanRole, passwordHash, pinHash, Boolean(active)],
    );
    return mapUser(rows[0]);
  }

  async getUser(id) {
    const { rows } = await this.run('SELECT * FROM users WHERE id = $1', [id]);
    return mapUser(rows[0]) || null;
  }

  async getUserByEmail(email) {
    const { rows } = await this.run('SELECT * FROM users WHERE lower(email) = lower($1)', [String(email).trim()]);
    return mapUser(rows[0]) || null;
  }

  async listUsers() {
    const { rows } = await this.run('SELECT * FROM users ORDER BY id');
    return rows.map(mapUser);
  }

  async countUsers() {
    const { rows } = await this.run('SELECT count(*)::int AS n FROM users');
    return Number(rows[0].n);
  }

  async getUserAuth(id) {
    const { rows } = await this.run('SELECT * FROM users WHERE id = $1', [id]);
    return mapUserAuth(rows[0]) || null;
  }

  async getUserAuthByEmail(email) {
    const { rows } = await this.run('SELECT * FROM users WHERE lower(email) = lower($1)', [String(email).trim()]);
    return mapUserAuth(rows[0]) || null;
  }

  async updateUser(id, fields = {}) {
    const map = {
      displayName: 'display_name',
      role: 'role',
      active: 'active',
      passwordHash: 'password_hash',
      pinHash: 'pin_hash',
      pinFailedAttempts: 'pin_failed_attempts',
      pinLockedUntil: 'pin_locked_until',
      mfaSecret: 'mfa_secret',
      mfaCounter: 'mfa_counter',
      lastLoginAt: 'last_login_at',
    };
    const sets = [];
    const params = [id];
    for (const [k, col] of Object.entries(map)) {
      if (fields[k] === undefined) continue;
      let val = fields[k];
      if (k === 'role') {
        val = normalizeRoleSlug(val);
        if (!(await this.roleExists(val))) {
          throw new StorageError(`Invalid role "${fields[k]}"`, { code: 'invalid_role' });
        }
      }
      params.push(k === 'active' ? Boolean(val) : val);
      sets.push(`${col} = $${params.length}`);
    }
    sets.push('updated_at = now()');
    const { rows } = await this.run(`UPDATE users SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
    if (!rows.length) throw notFound('User', id);
    return mapUser(rows[0]);
  }

  async createSession({ tokenSha256, userId, expiresAt, userAgent = null, ipAddress = null, mfaVerified = false }) {
    const { rows } = await this.run(
      `INSERT INTO sessions (token_sha256, user_id, expires_at, user_agent, ip_address, mfa_verified)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [tokenSha256, userId, expiresAt, userAgent, ipAddress, Boolean(mfaVerified)],
    );
    return mapSession(rows[0]);
  }

  async getSessionByTokenHash(tokenSha256) {
    const { rows } = await this.run(
      `SELECT ${SESSION_USER_JOIN_COLUMNS} FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_sha256 = $1`,
      [tokenSha256],
    );
    if (!rows.length) return null;
    return { session: mapSession(rows[0]), user: mapUser(mapJoinedUser(rows[0])) };
  }

  async touchSession(id, lastSeenAt = new Date().toISOString()) {
    await this.run('UPDATE sessions SET last_seen_at = $2 WHERE id = $1', [id, lastSeenAt]);
  }

  async setSessionBatchPinVerified(id, verifiedAt = new Date().toISOString()) {
    const { rows } = await this.run('UPDATE sessions SET batch_pin_verified_at = $2 WHERE id = $1 RETURNING *', [id, verifiedAt]);
    if (!rows.length) throw notFound('Session', id);
    return mapSession(rows[0]);
  }

  async clearUserBatchPinSessions(userId) {
    await this.run('UPDATE sessions SET batch_pin_verified_at = NULL WHERE user_id = $1', [userId]);
  }

  async deleteSession(id) {
    await this.run('DELETE FROM sessions WHERE id = $1', [id]);
  }

  async deleteSessionByTokenHash(tokenSha256) {
    await this.run('DELETE FROM sessions WHERE token_sha256 = $1', [tokenSha256]);
  }

  async deleteUserSessions(userId) {
    await this.run('DELETE FROM sessions WHERE user_id = $1', [userId]);
  }

  async deleteExpiredSessions(nowIso = new Date().toISOString()) {
    await this.run('DELETE FROM sessions WHERE expires_at <= $1', [nowIso]);
  }

  async createApiToken({ userId, name, tokenPrefix, tokenSha256, scopes, expiresAt = null, createdBy = null }) {
    const { rows } = await this.run(
      `INSERT INTO api_tokens (user_id, name, token_prefix, token_sha256, scopes, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [userId, name, tokenPrefix, tokenSha256, JSON.stringify(scopes), expiresAt, createdBy],
    );
    return mapApiToken(rows[0]);
  }

  async getApiTokenByHash(tokenSha256) {
    const { rows } = await this.run(
      `SELECT ${TOKEN_USER_JOIN_COLUMNS} FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_sha256 = $1`,
      [tokenSha256],
    );
    if (!rows.length) return null;
    return { token: mapApiToken(rows[0]), user: mapUser(mapJoinedUser(rows[0])) };
  }

  async listApiTokens({ userId = null } = {}) {
    const { rows } = await this.run(
      `SELECT t.id, t.user_id, t.name, t.token_prefix, t.scopes, t.expires_at, t.revoked_at, t.last_used_at, t.created_by, t.created_at,
              u.email AS user_email, u.display_name AS user_display_name
       FROM api_tokens t JOIN users u ON u.id = t.user_id
       WHERE ($1::bigint IS NULL OR t.user_id = $1)
       ORDER BY t.id DESC`,
      [userId],
    );
    return rows.map(mapApiToken);
  }

  async revokeApiToken(id, revokedAt = new Date().toISOString()) {
    const { rows } = await this.run(
      'UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, $2) WHERE id = $1 RETURNING *',
      [id, revokedAt],
    );
    if (!rows.length) throw notFound('API token', id);
    return mapApiToken(rows[0]);
  }

  async touchApiToken(id, lastUsedAt = new Date().toISOString()) {
    await this.run('UPDATE api_tokens SET last_used_at = $2 WHERE id = $1', [id, lastUsedAt]);
  }

  async claimInitialAdmin({
    email,
    displayName,
    passwordHash,
    pinHash = null,
    claimTokenSha256 = null,
    enableEmailMfa = false,
    // Consume and check the claim email proof without turning on Email 2FA (Solo plan, #72).
    verifyEmailProofOnly = false,
    recoveryCodeHashes = null,
    hashRecoveryCodes = null,
    claimEmailProofSha256 = null,
    nowIso = new Date().toISOString(),
  }) {
    const cleanEmail = String(email ?? '').trim();
    const now = String(nowIso || new Date().toISOString());
    const nowMs = new Date(now).getTime();
    return this.tx(async (c) => {
      const countRes = await c.query('SELECT count(*)::int AS n FROM users');
      if (Number(countRes.rows[0].n) > 0) {
        throw new StorageError('Administrator seat has already been claimed', { code: 'already_claimed', status: 409 });
      }
      if (enableEmailMfa || (verifyEmailProofOnly && claimEmailProofSha256)) {
        const { rows: proofRows } = claimEmailProofSha256
          ? await c.query(
              `SELECT * FROM mfa_email_codes WHERE proof_sha256 = $1 AND purpose = 'claim_verify' FOR UPDATE`,
              [String(claimEmailProofSha256)],
            )
          : { rows: [] };
        const proofRow = proofRows[0];
        if (
          !proofRow ||
          proofRow.proof_used_at != null ||
          proofRow.revoked_at != null ||
          !proofRow.proof_expires_at ||
          new Date(proofRow.proof_expires_at).getTime() <= nowMs ||
          String(proofRow.email).toLowerCase() !== cleanEmail.toLowerCase()
        ) {
          throw new StorageError('Email verification expired or does not match the administrator email', {
            code: 'invalid_email_proof',
            status: 400,
          });
        }
        const updProof = await c.query(
          'UPDATE mfa_email_codes SET proof_used_at = $2::timestamptz WHERE id = $1 AND proof_used_at IS NULL',
          [proofRow.id, now],
        );
        if (!updProof.rowCount) {
          throw new StorageError('Email verification expired or has already been used', {
            code: 'invalid_email_proof',
            status: 400,
          });
        }
      }
      let consumedTokenId = null;
      if (claimTokenSha256) {
        const { rows: tokenRows } = await c.query(
          'SELECT * FROM admin_claim_tokens WHERE token_sha256 = $1 FOR UPDATE',
          [String(claimTokenSha256)],
        );
        const tokenRow = tokenRows[0];
        if (
          !tokenRow ||
          tokenRow.used_at != null ||
          tokenRow.revoked_at != null ||
          new Date(tokenRow.expires_at).getTime() <= nowMs
        ) {
          throw new StorageError('Setup link or code is invalid or has expired', {
            code: 'invalid_claim_token',
            status: 403,
          });
        }
        const upd = await c.query(
          'UPDATE admin_claim_tokens SET used_at = $2::timestamptz WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL',
          [tokenRow.id, now],
        );
        if (!upd.rowCount) {
          throw new StorageError('Setup link or code is invalid or has expired', {
            code: 'invalid_claim_token',
            status: 403,
          });
        }
        consumedTokenId = Number(tokenRow.id);
        await c.query(
          'UPDATE admin_claim_tokens SET revoked_at = $2::timestamptz WHERE id <> $1 AND used_at IS NULL AND revoked_at IS NULL',
          [consumedTokenId, now],
        );
      } else {
        await c.query(
          'UPDATE admin_claim_tokens SET revoked_at = $1::timestamptz WHERE used_at IS NULL AND revoked_at IS NULL',
          [now],
        );
      }
      const { rows } = await c.query(
        `INSERT INTO users (email, display_name, role, password_hash, pin_hash, active, mfa_email_enabled)
         VALUES ($1, $2, 'admin', $3, $4, TRUE, $5) RETURNING *`,
        [cleanEmail, displayName, passwordHash, pinHash, Boolean(enableEmailMfa)],
      );
      const user = mapUser(rows[0]);
      const resolvedRecoveryHashes =
        enableEmailMfa && typeof hashRecoveryCodes === 'function'
          ? hashRecoveryCodes(user.id)
          : recoveryCodeHashes;
      if (enableEmailMfa && Array.isArray(resolvedRecoveryHashes) && resolvedRecoveryHashes.length) {
        for (const h of resolvedRecoveryHashes) {
          await c.query('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [user.id, h]);
        }
      }
      await insertAudit(c, {
        actorUserId: user.id,
        action: 'admin.claim',
        entityType: 'user',
        entityId: String(user.id),
        details: {
          role: 'admin',
          hasPin: user.hasPin,
          ...(consumedTokenId != null ? { via: 'claim_link', claimTokenId: consumedTokenId } : {}),
          ...(enableEmailMfa ? { mfaMethod: 'email', recoveryCodesCount: resolvedRecoveryHashes?.length || 0 } : {}),
        },
      });
      return user;
    });
  }

  async setSessionMfaPending(sessionId, { encryptedSecret, expiresAt }) {
    const { rowCount } = await this.run(
      'UPDATE sessions SET mfa_pending = $2, mfa_pending_expires = $3 WHERE id = $1',
      [sessionId, encryptedSecret, expiresAt],
    );
    if (!rowCount) throw notFound('Session', sessionId);
  }

  async getSessionMfaPending(sessionId) {
    const { rows } = await this.run('SELECT mfa_pending, mfa_pending_expires FROM sessions WHERE id = $1', [sessionId]);
    if (!rows.length) return null;
    const row = rows[0];
    return {
      mfaPending: row.mfa_pending ?? null,
      mfaPendingExpires: row.mfa_pending_expires instanceof Date ? row.mfa_pending_expires.toISOString() : (row.mfa_pending_expires ?? null),
    };
  }

  async completeMfaEnrollment({
    userId,
    sessionId = null,
    encryptedSecret,
    counter,
    recoveryCodeHashes = null,
    newTokenSha256 = null,
    newExpiresAt = null,
    userAgent = null,
    ipAddress = null,
    allowAdditional = false,
  }) {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `UPDATE users SET mfa_secret = $2, mfa_counter = $3, updated_at = now()
         WHERE id = $1 AND mfa_secret IS NULL RETURNING *`,
        [userId, encryptedSecret, counter],
      );
      if (!rows.length) {
        const exists = await c.query('SELECT id FROM users WHERE id = $1', [userId]);
        if (!exists.rows.length) throw notFound('User', userId);
        throw new StorageError('TOTP authenticator is already enrolled for this user', { code: 'already_enrolled', status: 409 });
      }

      if (allowAdditional) {
        await insertAudit(c, {
          actorUserId: userId,
          action: 'mfa.method_add',
          entityType: 'user',
          entityId: String(userId),
          details: { method: 'totp' },
        });
        return { user: mapUser(rows[0]), session: null };
      }

      await c.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
      for (const h of recoveryCodeHashes) {
        await c.query('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [userId, h]);
      }

      await c.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      const sRes = await c.query(
        `INSERT INTO sessions (token_sha256, user_id, mfa_verified, expires_at, user_agent, ip_address)
         VALUES ($1, $2, TRUE, $3, $4, $5) RETURNING *`,
        [newTokenSha256, userId, newExpiresAt, userAgent, ipAddress],
      );
      const session = mapSession(sRes.rows[0]);
      await insertAudit(c, {
        actorUserId: userId,
        action: 'mfa.enroll',
        entityType: 'user',
        entityId: String(userId),
        details: { method: 'totp', sessionId: session.id, previousSessionId: sessionId, recoveryCodesCount: recoveryCodeHashes.length },
      });
      return { user: mapUser(rows[0]), session };
    });
  }

  async rotateSessionMfaVerified({
    sessionId,
    userId,
    newTokenSha256,
    newExpiresAt,
    userAgent = null,
    ipAddress = null,
    counter = null,
    recoveryCodeHash = null,
    method = null,
    passkeyId = null,
    passkeySignCount = null,
    usedAt = new Date().toISOString(),
    lastLoginAt = null,
  }) {
    return this.tx(async (c) => {
      if (counter !== null) {
        const cRes = await c.query(
          'UPDATE users SET mfa_counter = $2, updated_at = now() WHERE id = $1 AND mfa_counter < $2',
          [userId, counter],
        );
        if (!cRes.rowCount) {
          throw new StorageError('Verification code has already been used; wait for the next code', { code: 'totp_replay', status: 401 });
        }
      }
      if (passkeyId != null && passkeySignCount != null) {
        await c.query(
          'UPDATE mfa_passkeys SET sign_count = $1, last_used_at = $2::timestamptz WHERE id = $3 AND user_id = $4',
          [Number(passkeySignCount), usedAt, passkeyId, userId],
        );
      }
      if (recoveryCodeHash !== null) {
        const rRes = await c.query(
          'UPDATE mfa_recovery_codes SET used_at = $3 WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL',
          [userId, recoveryCodeHash, usedAt],
        );
        if (!rRes.rowCount) {
          throw new StorageError('Invalid or already-used recovery code', { code: 'invalid_recovery_code', status: 401 });
        }
      }

      const del = await c.query('DELETE FROM sessions WHERE id = $1 AND user_id = $2', [sessionId, userId]);
      if (!del.rowCount) {
        throw new StorageError('Session expired or invalidated', { code: 'session_invalid', status: 401 });
      }

      if (lastLoginAt !== null) {
        await c.query('UPDATE users SET last_login_at = $2, updated_at = now() WHERE id = $1', [userId, lastLoginAt]);
      }

      const uRes = await c.query('SELECT * FROM users WHERE id = $1', [userId]);
      if (!uRes.rows.length) throw notFound('User', userId);

      const sRes = await c.query(
        `INSERT INTO sessions (token_sha256, user_id, mfa_verified, expires_at, user_agent, ip_address)
         VALUES ($1, $2, TRUE, $3, $4, $5) RETURNING *`,
        [newTokenSha256, userId, newExpiresAt, userAgent, ipAddress],
      );
      const session = mapSession(sRes.rows[0]);
      const remRes = await c.query('SELECT count(*)::int AS n FROM mfa_recovery_codes WHERE user_id = $1 AND used_at IS NULL', [userId]);
      const remainingRecoveryCodes = Number(remRes.rows[0].n);

      await insertAudit(c, {
        actorUserId: userId,
        action: recoveryCodeHash !== null ? 'mfa.recovery_use' : 'mfa.verify',
        entityType: 'user',
        entityId: String(userId),
        details: {
          sessionId: session.id,
          ...(method ? { method } : {}),
          ...(recoveryCodeHash !== null ? { remainingRecoveryCodes } : {}),
        },
      });
      return { user: mapUser(uRes.rows[0]), session, remainingRecoveryCodes };
    });
  }

  async replaceRecoveryCodes({ userId, counter = null, recoveryCodeHashes, actorUserId = userId }) {
    return this.tx(async (c) => {
      if (counter !== null) {
        const cRes = await c.query(
          'UPDATE users SET mfa_counter = $2, updated_at = now() WHERE id = $1 AND mfa_secret IS NOT NULL AND mfa_counter < $2',
          [userId, counter],
        );
        if (!cRes.rowCount) {
          throw new StorageError('Verification code has already been used; wait for the next code', { code: 'totp_replay', status: 401 });
        }
      } else {
        const uRes = await c.query(
          'SELECT id FROM users WHERE id = $1 AND (mfa_secret IS NOT NULL OR mfa_email_enabled = TRUE OR mfa_passkey_count > 0)',
          [userId],
        );
        if (!uRes.rows.length) throw new StorageError('MFA is not enabled on this account', { code: 'mfa_not_enabled', status: 400 });
      }
      await c.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
      for (const h of recoveryCodeHashes) {
        await c.query('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [userId, h]);
      }
      await insertAudit(c, {
        actorUserId,
        action: 'mfa.recovery_regenerate',
        entityType: 'user',
        entityId: String(userId),
        details: { count: recoveryCodeHashes.length },
      });
      return { count: recoveryCodeHashes.length };
    });
  }

  async countRemainingRecoveryCodes(userId) {
    const { rows } = await this.run('SELECT count(*)::int AS n FROM mfa_recovery_codes WHERE user_id = $1 AND used_at IS NULL', [userId]);
    return Number(rows[0].n);
  }

  async revokeUserApiTokens(userId, revokedAt = new Date().toISOString()) {
    const { rowCount } = await this.run('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, $2) WHERE user_id = $1', [userId, revokedAt]);
    return Number(rowCount || 0);
  }

  async disableUserMfa({ userId, counter = null, actorUserId = userId, revokedAt = new Date().toISOString() }) {
    return this.tx(async (c) => {
      if (counter !== null) {
        const cRes = await c.query(
          `UPDATE users SET mfa_counter = $2, mfa_secret = NULL, updated_at = now()
           WHERE id = $1 AND mfa_secret IS NOT NULL AND mfa_counter < $2`,
          [userId, counter],
        );
        if (!cRes.rowCount) {
          throw new StorageError('Verification code has already been used; wait for the next code', { code: 'totp_replay', status: 401 });
        }
      }
      const { rows } = await c.query(
        'UPDATE users SET mfa_secret = NULL, mfa_counter = -1, mfa_email_enabled = FALSE, mfa_passkey_count = 0, updated_at = now() WHERE id = $1 RETURNING *',
        [userId],
      );
      if (!rows.length) throw notFound('User', userId);
      await c.query('DELETE FROM mfa_passkeys WHERE user_id = $1', [userId]);
      await c.query('DELETE FROM mfa_email_codes WHERE user_id = $1', [userId]);
      await c.query('DELETE FROM mfa_webauthn_challenges WHERE user_id = $1', [userId]);
      await c.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
      await c.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      await c.query('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, $2) WHERE user_id = $1', [userId, revokedAt]);
      await insertAudit(c, {
        actorUserId,
        action: 'mfa.disable',
        entityType: 'user',
        entityId: String(userId),
        details: {},
      });
      return mapUser(rows[0]);
    });
  }

  async operatorResetMfa({ userId, reason, demoteRole = null, revokedAt = new Date().toISOString() }) {
    const cleanDemote = demoteRole == null ? await this.defaultUserRole() : normalizeRoleSlug(demoteRole);
    if (!(await this.roleExists(cleanDemote)) || cleanDemote === 'admin') {
      throw new StorageError(`Invalid demote role "${demoteRole}"`, { code: 'invalid_role' });
    }
    return this.tx(async (c) => {
      const exRes = await c.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!exRes.rows.length) throw notFound('User', userId);
      const existing = exRes.rows[0];
      const nextRole = existing.role === 'admin' ? cleanDemote : existing.role;
      const { rows } = await c.query(
        'UPDATE users SET mfa_secret = NULL, mfa_counter = -1, mfa_email_enabled = FALSE, mfa_passkey_count = 0, role = $2, updated_at = now() WHERE id = $1 RETURNING *',
        [userId, nextRole],
      );
      await c.query('DELETE FROM mfa_passkeys WHERE user_id = $1', [userId]);
      await c.query('DELETE FROM mfa_email_codes WHERE user_id = $1', [userId]);
      await c.query('DELETE FROM mfa_webauthn_challenges WHERE user_id = $1', [userId]);
      await c.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
      await c.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      await c.query('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, $2) WHERE user_id = $1', [userId, revokedAt]);
      await insertAudit(c, {
        actorUserId: null,
        action: 'operator.reset_mfa',
        entityType: 'user',
        entityId: String(userId),
        details: { via: 'operator_cli', reason, previousRole: existing.role, newRole: nextRole },
      });
      return mapUser(rows[0]);
    });
  }

  async createMfaEmailCode({
    userId = null,
    email,
    purpose,
    codeHash,
    salt,
    expiresAt,
    maxAttempts = 5,
    nowIso = new Date().toISOString(),
  }) {
    const cleanEmail = String(email ?? '').trim();
    return this.tx(async (c) => {
      if (userId != null) {
        await c.query(
          'UPDATE mfa_email_codes SET revoked_at = $1::timestamptz WHERE user_id = $2 AND purpose = $3 AND used_at IS NULL AND revoked_at IS NULL',
          [nowIso, userId, purpose],
        );
      } else {
        await c.query(
          'UPDATE mfa_email_codes SET revoked_at = $1::timestamptz WHERE lower(email) = lower($2) AND purpose = $3 AND used_at IS NULL AND revoked_at IS NULL',
          [nowIso, cleanEmail, purpose],
        );
      }
      const { rows } = await c.query(
        `INSERT INTO mfa_email_codes (user_id, email, purpose, code_hash, salt, expires_at, max_attempts)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7) RETURNING *`,
        [userId, cleanEmail, purpose, codeHash, salt, expiresAt, maxAttempts],
      );
      return mapMfaEmailCode(rows[0]);
    });
  }

  async getLatestActiveMfaEmailCode({ userId = null, email = null, purpose, nowIso = new Date().toISOString() }) {
    const { rows } =
      userId != null
        ? await this.run(
            `SELECT * FROM mfa_email_codes
             WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $3::timestamptz
             ORDER BY id DESC LIMIT 1`,
            [userId, purpose, nowIso],
          )
        : await this.run(
            `SELECT * FROM mfa_email_codes
             WHERE lower(email) = lower($1) AND purpose = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $3::timestamptz
             ORDER BY id DESC LIMIT 1`,
            [String(email ?? '').trim(), purpose, nowIso],
          );
    return mapMfaEmailCode(rows[0]) || null;
  }

  async incrementMfaEmailCodeAttempts(id, nowIso = new Date().toISOString()) {
    const { rows } = await this.run(
      `UPDATE mfa_email_codes
       SET attempts = attempts + 1,
           revoked_at = CASE WHEN attempts + 1 >= max_attempts THEN $2::timestamptz ELSE revoked_at END
       WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL
       RETURNING *`,
      [id, nowIso],
    );
    return mapMfaEmailCode(rows[0]) || null;
  }

  async consumeMfaEmailCode({ id, nowIso = new Date().toISOString(), proofSha256 = null, proofExpiresAt = null }) {
    const { rows } = await this.run(
      `UPDATE mfa_email_codes
       SET used_at = $2::timestamptz, proof_sha256 = $3, proof_expires_at = $4::timestamptz
       WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2::timestamptz
       RETURNING *`,
      [id, nowIso, proofSha256, proofExpiresAt],
    );
    return mapMfaEmailCode(rows[0]) || null;
  }

  async consumeClaimEmailProof({ email, proofSha256, nowIso = new Date().toISOString() }) {
    const { rows } = await this.run(
      `UPDATE mfa_email_codes
       SET proof_used_at = $3::timestamptz
       WHERE proof_sha256 = $1 AND purpose = 'claim_verify' AND lower(email) = lower($2)
         AND proof_used_at IS NULL AND revoked_at IS NULL AND proof_expires_at > $3::timestamptz
       RETURNING *`,
      [String(proofSha256), String(email ?? '').trim(), nowIso],
    );
    return mapMfaEmailCode(rows[0]) || null;
  }

  async enableEmailMfa({
    userId,
    sessionId = null,
    recoveryCodeHashes = null,
    newTokenSha256 = null,
    newExpiresAt = null,
    userAgent = null,
    ipAddress = null,
  }) {
    return this.tx(async (c) => {
      const exRes = await c.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!exRes.rows.length) throw notFound('User', userId);
      const existing = exRes.rows[0];
      if (existing.mfa_email_enabled) {
        throw new StorageError('Email 2FA is already enabled on this account', { code: 'already_enrolled', status: 409 });
      }
      const isFirstMfa = !(existing.mfa_secret || existing.mfa_email_enabled || Number(existing.mfa_passkey_count || 0) > 0);
      const { rows } = await c.query(
        'UPDATE users SET mfa_email_enabled = TRUE, updated_at = now() WHERE id = $1 RETURNING *',
        [userId],
      );
      if (isFirstMfa) {
        await c.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
        for (const h of recoveryCodeHashes || []) {
          await c.query('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [userId, h]);
        }
        await c.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
        const sRes = await c.query(
          `INSERT INTO sessions (token_sha256, user_id, mfa_verified, expires_at, user_agent, ip_address)
           VALUES ($1, $2, TRUE, $3, $4, $5) RETURNING *`,
          [newTokenSha256, userId, newExpiresAt, userAgent, ipAddress],
        );
        const session = mapSession(sRes.rows[0]);
        await insertAudit(c, {
          actorUserId: userId,
          action: 'mfa.enroll',
          entityType: 'user',
          entityId: String(userId),
          details: { method: 'email', sessionId: session.id, previousSessionId: sessionId, recoveryCodesCount: (recoveryCodeHashes || []).length },
        });
        return { user: mapUser(rows[0]), session };
      }
      await insertAudit(c, {
        actorUserId: userId,
        action: 'mfa.method_add',
        entityType: 'user',
        entityId: String(userId),
        details: { method: 'email' },
      });
      return { user: mapUser(rows[0]), session: null };
    });
  }

  async removeMfaMethod({ userId, method, actorUserId = userId }) {
    return this.tx(async (c) => {
      const exRes = await c.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!exRes.rows.length) throw notFound('User', userId);
      const existing = exRes.rows[0];
      const hasTotp = Boolean(existing.mfa_secret);
      const hasEmail = Boolean(existing.mfa_email_enabled);
      const passkeyCount = Number(existing.mfa_passkey_count || 0);

      let updatedRows;
      if (method === 'email') {
        if (!hasEmail) throw new StorageError('Email 2FA is not enabled on this account', { code: 'mfa_method_not_enabled', status: 400 });
        if (!hasTotp && passkeyCount <= 0) {
          throw new StorageError('Add another 2FA method before removing Email 2FA', { code: 'last_mfa_method', status: 400 });
        }
        ({ rows: updatedRows } = await c.query(
          'UPDATE users SET mfa_email_enabled = FALSE, updated_at = now() WHERE id = $1 RETURNING *',
          [userId],
        ));
        await c.query('DELETE FROM mfa_email_codes WHERE user_id = $1', [userId]);
      } else if (method === 'totp') {
        if (!hasTotp) throw new StorageError('Authenticator TOTP is not enabled on this account', { code: 'mfa_method_not_enabled', status: 400 });
        if (!hasEmail && passkeyCount <= 0) {
          throw new StorageError('Add another 2FA method before removing Authenticator TOTP', { code: 'last_mfa_method', status: 400 });
        }
        ({ rows: updatedRows } = await c.query(
          'UPDATE users SET mfa_secret = NULL, mfa_counter = -1, updated_at = now() WHERE id = $1 RETURNING *',
          [userId],
        ));
      } else {
        throw new StorageError(`Unsupported MFA method "${method}"`, { code: 'invalid_mfa_method', status: 400 });
      }
      await insertAudit(c, {
        actorUserId,
        action: 'mfa.method_remove',
        entityType: 'user',
        entityId: String(userId),
        details: { method },
      });
      return mapUser(updatedRows[0]);
    });
  }

  async createWebAuthnChallenge({ userId, sessionId = null, purpose, challenge, expiresAt, nowIso = new Date().toISOString() }) {
    return this.tx(async (c) => {
      await c.query(
        'UPDATE mfa_webauthn_challenges SET used_at = $1::timestamptz WHERE user_id = $2 AND purpose = $3 AND used_at IS NULL',
        [nowIso, userId, purpose],
      );
      const { rows } = await c.query(
        `INSERT INTO mfa_webauthn_challenges (user_id, session_id, purpose, challenge, expires_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz) RETURNING *`,
        [userId, sessionId, purpose, challenge, expiresAt],
      );
      return mapWebAuthnChallenge(rows[0]);
    });
  }

  async consumeWebAuthnChallenge({ userId, purpose, challenge, nowIso = new Date().toISOString() }) {
    const { rows } = await this.run(
      `UPDATE mfa_webauthn_challenges
       SET used_at = $4::timestamptz
       WHERE user_id = $1 AND purpose = $2 AND challenge = $3 AND used_at IS NULL AND expires_at > $4::timestamptz
       RETURNING *`,
      [userId, purpose, challenge, nowIso],
    );
    return mapWebAuthnChallenge(rows[0]) || null;
  }

  async createPasskey({
    userId,
    credentialId,
    publicKeySpki,
    algorithm,
    signCount = 0,
    transports = [],
    label = 'Passkey',
    sessionId = null,
    recoveryCodeHashes = null,
    newTokenSha256 = null,
    newExpiresAt = null,
    userAgent = null,
    ipAddress = null,
  }) {
    const cleanLabel = String(label || 'Passkey').trim().slice(0, 80) || 'Passkey';
    const transportsJson = JSON.stringify(Array.isArray(transports) ? transports : []);
    return this.tx(async (c) => {
      const exRes = await c.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!exRes.rows.length) throw notFound('User', userId);
      const existing = exRes.rows[0];
      const isFirstMfa = !(existing.mfa_secret || existing.mfa_email_enabled || Number(existing.mfa_passkey_count || 0) > 0);
      const pkRes = await c.query(
        `INSERT INTO mfa_passkeys (user_id, credential_id, public_key_spki, algorithm, sign_count, transports, label)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [userId, credentialId, publicKeySpki, Number(algorithm), Number(signCount || 0), transportsJson, cleanLabel],
      );
      const { rows } = await c.query(
        'UPDATE users SET mfa_passkey_count = (SELECT count(*)::int FROM mfa_passkeys WHERE user_id = $1), updated_at = now() WHERE id = $1 RETURNING *',
        [userId],
      );
      const passkey = mapPasskey(pkRes.rows[0]);
      if (isFirstMfa) {
        await c.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
        for (const h of recoveryCodeHashes || []) {
          await c.query('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [userId, h]);
        }
        await c.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
        const sRes = await c.query(
          `INSERT INTO sessions (token_sha256, user_id, mfa_verified, expires_at, user_agent, ip_address)
           VALUES ($1, $2, TRUE, $3, $4, $5) RETURNING *`,
          [newTokenSha256, userId, newExpiresAt, userAgent, ipAddress],
        );
        const session = mapSession(sRes.rows[0]);
        await insertAudit(c, {
          actorUserId: userId,
          action: 'mfa.enroll',
          entityType: 'user',
          entityId: String(userId),
          details: {
            method: 'passkey',
            passkeyId: passkey.id,
            label: cleanLabel,
            sessionId: session.id,
            previousSessionId: sessionId,
            recoveryCodesCount: (recoveryCodeHashes || []).length,
          },
        });
        return { user: mapUser(rows[0]), passkey, session };
      }
      await insertAudit(c, {
        actorUserId: userId,
        action: 'mfa.method_add',
        entityType: 'user',
        entityId: String(userId),
        details: { method: 'passkey', passkeyId: passkey.id, label: cleanLabel },
      });
      return { user: mapUser(rows[0]), passkey, session: null };
    });
  }

  async listUserPasskeys(userId) {
    const { rows } = await this.run('SELECT * FROM mfa_passkeys WHERE user_id = $1 ORDER BY id ASC', [userId]);
    return rows.map(mapPasskey);
  }

  async getPasskeyByCredentialId(credentialId, userId = null) {
    const { rows } =
      userId != null
        ? await this.run('SELECT * FROM mfa_passkeys WHERE credential_id = $1 AND user_id = $2', [credentialId, userId])
        : await this.run('SELECT * FROM mfa_passkeys WHERE credential_id = $1', [credentialId]);
    return mapPasskeyAuth(rows[0]) || null;
  }

  async touchPasskeySignCount(passkeyId, signCount, lastUsedAt = new Date().toISOString()) {
    await this.run('UPDATE mfa_passkeys SET sign_count = $1, last_used_at = $2::timestamptz WHERE id = $3', [
      Number(signCount),
      lastUsedAt,
      passkeyId,
    ]);
  }

  async deletePasskey({ userId, passkeyId, actorUserId = userId }) {
    return this.tx(async (c) => {
      const exRes = await c.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!exRes.rows.length) throw notFound('User', userId);
      const existing = exRes.rows[0];
      const pkRes = await c.query('SELECT * FROM mfa_passkeys WHERE id = $1 AND user_id = $2', [passkeyId, userId]);
      if (!pkRes.rows.length) throw notFound('Passkey', passkeyId);
      const pk = pkRes.rows[0];
      const cntRes = await c.query('SELECT count(*)::int AS n FROM mfa_passkeys WHERE user_id = $1', [userId]);
      const totalPasskeys = Number(cntRes.rows[0].n);
      const hasOther = Boolean(existing.mfa_secret) || Boolean(existing.mfa_email_enabled) || totalPasskeys - 1 > 0;
      if (!hasOther) {
        throw new StorageError('Add another 2FA method before removing your last passkey', {
          code: 'last_mfa_method',
          status: 400,
        });
      }
      await c.query('DELETE FROM mfa_passkeys WHERE id = $1 AND user_id = $2', [passkeyId, userId]);
      const { rows } = await c.query(
        'UPDATE users SET mfa_passkey_count = $2, updated_at = now() WHERE id = $1 RETURNING *',
        [userId, totalPasskeys - 1],
      );
      await insertAudit(c, {
        actorUserId,
        action: 'mfa.method_remove',
        entityType: 'user',
        entityId: String(userId),
        details: { method: 'passkey', passkeyId: Number(passkeyId), label: pk.label },
      });
      return { user: mapUser(rows[0]), passkey: mapPasskey(pk) };
    });
  }

  async adminResetUserMfa({
    targetUserId,
    actorUserId,
    reason,
    actorMfaMethod = 'totp',
    revokedAt = new Date().toISOString(),
  }) {
    const cleanReason = String(reason ?? '').trim();
    if (cleanReason.length < 10) {
      throw new StorageError('A reset reason of at least 10 characters is required', { code: 'invalid_reason', status: 400 });
    }
    if (Number(targetUserId) === Number(actorUserId)) {
      throw new StorageError('Administrators cannot reset their own MFA from the web UI', {
        code: 'cannot_self_reset_mfa',
        status: 403,
      });
    }
    return this.tx(async (c) => {
      const exRes = await c.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [targetUserId]);
      if (!exRes.rows.length) throw notFound('User', targetUserId);
      const existing = exRes.rows[0];
      const clearedMethods = [];
      if (existing.mfa_email_enabled) clearedMethods.push('email');
      if (existing.mfa_secret) clearedMethods.push('totp');
      if (Number(existing.mfa_passkey_count || 0) > 0) clearedMethods.push('passkey');
      if (!clearedMethods.length) {
        throw new StorageError('User does not have two-factor authentication enabled', { code: 'mfa_not_enabled', status: 400 });
      }
      const { rows } = await c.query(
        'UPDATE users SET mfa_secret = NULL, mfa_counter = -1, mfa_email_enabled = FALSE, mfa_passkey_count = 0, updated_at = now() WHERE id = $1 RETURNING *',
        [targetUserId],
      );
      await c.query('DELETE FROM mfa_passkeys WHERE user_id = $1', [targetUserId]);
      await c.query('DELETE FROM mfa_email_codes WHERE user_id = $1', [targetUserId]);
      await c.query('DELETE FROM mfa_webauthn_challenges WHERE user_id = $1', [targetUserId]);
      await c.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [targetUserId]);
      await c.query('DELETE FROM sessions WHERE user_id = $1', [targetUserId]);
      await c.query('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, $2) WHERE user_id = $1', [targetUserId, revokedAt]);
      await insertAudit(c, {
        actorUserId,
        action: 'user.mfa_reset',
        entityType: 'user',
        entityId: String(targetUserId),
        details: { via: 'admin_web', reason: cleanReason, targetRole: existing.role, clearedMethods, actorMfaMethod },
      });
      return mapUser(rows[0]);
    });
  }

  async operatorDemoteAdmin({ userId, reason, demoteRole = null, revokedAt = new Date().toISOString() }) {
    const cleanDemote = demoteRole == null ? await this.defaultUserRole() : normalizeRoleSlug(demoteRole);
    if (!(await this.roleExists(cleanDemote)) || cleanDemote === 'admin') {
      throw new StorageError(`Invalid demote role "${demoteRole}"`, { code: 'invalid_role' });
    }
    return this.tx(async (c) => {
      const exRes = await c.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!exRes.rows.length) throw notFound('User', userId);
      const existing = exRes.rows[0];
      if (existing.role !== 'admin') {
        throw new StorageError(`User ${existing.email} is not an admin`, { code: 'not_admin', status: 409 });
      }
      const { rows } = await c.query(
        'UPDATE users SET role = $2, updated_at = now() WHERE id = $1 RETURNING *',
        [userId, cleanDemote],
      );
      await c.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      await c.query('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, $2) WHERE user_id = $1', [userId, revokedAt]);
      await insertAudit(c, {
        actorUserId: null,
        action: 'operator.demote',
        entityType: 'user',
        entityId: String(userId),
        details: { via: 'operator_cli', reason, previousRole: existing.role, newRole: cleanDemote },
      });
      return mapUser(rows[0]);
    });
  }

  async operatorPromoteAdmin({ userId, reason }) {
    return this.tx(async (c) => {
      const exRes = await c.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!exRes.rows.length) throw notFound('User', userId);
      const existing = exRes.rows[0];
      const { rows } = await c.query(
        "UPDATE users SET role = 'admin', active = TRUE, updated_at = now() WHERE id = $1 RETURNING *",
        [userId],
      );
      await insertAudit(c, {
        actorUserId: null,
        action: 'operator.promote',
        entityType: 'user',
        entityId: String(userId),
        details: { via: 'operator_cli', reason, previousRole: existing.role, newRole: 'admin' },
      });
      return mapUser(rows[0]);
    });
  }

  async getAppSetting(key) {
    const { rows } = await this.run('SELECT key, value, updated_by, updated_at FROM app_settings WHERE key = $1', [String(key)]);
    return mapAppSetting(rows[0]) || null;
  }

  async setAppSetting(key, value, { updatedBy = null } = {}) {
    const cleanKey = String(key ?? '').trim();
    if (!cleanKey || !value || typeof value !== 'object' || Array.isArray(value)) {
      throw new StorageError('Invalid app setting', { code: 'invalid_setting', status: 400 });
    }
    const { rows } = await this.run(
      `INSERT INTO app_settings (key, value, updated_by)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE SET
         value = EXCLUDED.value,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING key, value, updated_by, updated_at`,
      [cleanKey, JSON.stringify(value), updatedBy],
    );
    return mapAppSetting(rows[0]);
  }

  // Forms and submissions

  async upsertForm({
    id,
    title,
    version,
    templateSha256,
    origin = 'bundled',
    category = '',
    active = true,
    status = 'configured',
    guestSigningEnabled = false,
  }) {
    if (!FORM_ORIGINS.includes(origin)) throw new StorageError(`Invalid form origin "${origin}"`, { code: 'invalid_origin' });
    if (!FORM_STATUSES.includes(status)) throw new StorageError(`Invalid form status "${status}"`, { code: 'invalid_status' });
    const cleanCat = String(category ?? '').trim().slice(0, 40);
    const { rows } = await this.run(
      `INSERT INTO forms (id, title, version, template_sha256, origin, category, active, status, guest_signing_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         version = EXCLUDED.version,
         template_sha256 = EXCLUDED.template_sha256,
         category = CASE WHEN forms.category = '' THEN EXCLUDED.category ELSE forms.category END,
         updated_at = now()
       RETURNING *`,
      [id, title, version, templateSha256, origin, cleanCat, Boolean(active), status, Boolean(guestSigningEnabled)],
    );
    return mapForm(rows[0]);
  }

  async getForm(id) {
    const { rows } = await this.run('SELECT * FROM forms WHERE id = $1', [id]);
    return mapForm(rows[0]) || null;
  }

  async listForms() {
    const { rows } = await this.run(`${FORM_METADATA_SELECT} ORDER BY id ASC`);
    return rows.map(mapVaultForm);
  }

  async getVaultForm(id) {
    const { rows } = await this.run(`${FORM_METADATA_SELECT} WHERE id = $1`, [id]);
    return mapVaultForm(rows[0]) || null;
  }

  async getFormBundle(id) {
    const { rows } = await this.run('SELECT * FROM forms WHERE id = $1', [id]);
    const row = rows[0];
    if (!row) return null;
    return {
      ...mapVaultForm(row),
      definition: row.definition == null ? null : typeof row.definition === 'string' ? JSON.parse(row.definition) : row.definition,
      templatePdf: toBuffer(row.template_pdf),
    };
  }

  async saveVaultForm({
    id,
    title,
    version = 1,
    templateSha256,
    origin = 'custom',
    category = '',
    status = 'configured',
    active = false,
    setActive = null,
    guestSigningEnabled = false,
    definition = null,
    templatePdf = null,
  }) {
    if (!FORM_ORIGINS.includes(origin)) throw new StorageError(`Invalid form origin "${origin}"`, { code: 'invalid_origin' });
    if (!FORM_STATUSES.includes(status)) throw new StorageError(`Invalid form status "${status}"`, { code: 'invalid_status' });
    const cleanCat = String(category ?? '').trim().slice(0, 40);
    const defJson = definition != null ? JSON.stringify(definition) : null;
    const pdfBytes = templatePdf != null ? Buffer.from(templatePdf) : null;
    const isActive = Boolean(active);
    const setActiveBool = setActive === null || setActive === undefined ? null : Boolean(setActive);
    const isGuestEnabled = Boolean(guestSigningEnabled);
    const { rows } = await this.run(
      `INSERT INTO forms (id, title, version, template_sha256, origin, category, active, status, definition, template_pdf, guest_signing_enabled, activated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $12::boolean, CASE WHEN $7 THEN now() ELSE NULL END)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         version = EXCLUDED.version,
         template_sha256 = EXCLUDED.template_sha256,
         category = CASE WHEN EXCLUDED.category <> '' THEN EXCLUDED.category ELSE forms.category END,
         status = EXCLUDED.status,
         definition = COALESCE(EXCLUDED.definition, forms.definition),
         template_pdf = COALESCE(EXCLUDED.template_pdf, forms.template_pdf),
         active = COALESCE($11::boolean, forms.active),
         activated_at = CASE WHEN $11::boolean IS TRUE AND forms.active = FALSE THEN now() ELSE forms.activated_at END,
         updated_at = now()
       RETURNING id`,
      [id, title, Number(version) || 1, templateSha256, origin, cleanCat, isActive, status, defJson, pdfBytes, setActiveBool, isGuestEnabled],
    );
    return this.getVaultForm(rows[0].id);
  }

  async setFormActive({ id, active, actorUserId = null }) {
    const cleanId = String(id ?? '').trim();
    const isActive = Boolean(active);
    return this.tx(async (c) => {
      const existingRes = await c.query('SELECT id, title, active, status FROM forms WHERE id = $1 FOR UPDATE', [cleanId]);
      if (!existingRes.rows.length) throw notFound('Form', cleanId);
      const existing = existingRes.rows[0];
      await c.query(
        `UPDATE forms SET
           active = $1::boolean,
           activated_at = CASE WHEN $1::boolean THEN now() ELSE activated_at END,
           activated_by = CASE WHEN $1::boolean THEN $2::bigint ELSE activated_by END,
           updated_at = now()
         WHERE id = $3`,
        [isActive, actorUserId, cleanId],
      );
      await insertAudit(c, {
        actorUserId,
        action: isActive ? 'form.activated' : 'form.deactivated',
        entityType: 'form',
        entityId: cleanId,
        details: {
          title: existing.title,
          active: isActive,
          previousActive: Boolean(existing.active),
        },
      });
      const { rows } = await c.query(`${FORM_METADATA_SELECT} WHERE id = $1`, [cleanId]);
      return mapVaultForm(rows[0]);
    });
  }

  async setFormGuestSigning({ id, enabled, actorUserId = null }) {
    const cleanId = String(id ?? '').trim();
    const isEnabled = Boolean(enabled);
    return this.tx(async (c) => {
      const existingRes = await c.query('SELECT id, title, guest_signing_enabled FROM forms WHERE id = $1 FOR UPDATE', [cleanId]);
      if (!existingRes.rows.length) throw notFound('Form', cleanId);
      const existing = existingRes.rows[0];
      await c.query('UPDATE forms SET guest_signing_enabled = $1::boolean, updated_at = now() WHERE id = $2', [isEnabled, cleanId]);
      await insertAudit(c, {
        actorUserId,
        action: isEnabled ? 'form.guest_signing_enabled' : 'form.guest_signing_disabled',
        entityType: 'form',
        entityId: cleanId,
        details: {
          title: existing.title,
          guestSigningEnabled: isEnabled,
          previousGuestSigningEnabled: Boolean(existing.guest_signing_enabled),
        },
      });
      const { rows } = await c.query(`${FORM_METADATA_SELECT} WHERE id = $1`, [cleanId]);
      return mapVaultForm(rows[0]);
    });
  }

  async setFormSerialConfig({ id, serialConfig, actorUserId = null }) {
    const cleanId = String(id ?? '').trim();
    const jsonVal = serialConfig == null ? null : JSON.stringify(serialConfig);
    return this.tx(async (c) => {
      const existingRes = await c.query('SELECT id, title FROM forms WHERE id = $1 FOR UPDATE', [cleanId]);
      if (!existingRes.rows.length) throw notFound('Form', cleanId);
      await c.query('UPDATE forms SET serial_config = $1::jsonb, updated_at = now() WHERE id = $2', [jsonVal, cleanId]);
      await insertAudit(c, {
        actorUserId,
        action: 'form.serial_config_updated',
        entityType: 'form',
        entityId: cleanId,
        details: { serialConfig: serialConfig ?? null },
      });
      const { rows } = await c.query(`${FORM_METADATA_SELECT} WHERE id = $1`, [cleanId]);
      return mapVaultForm(rows[0]);
    });
  }

  async setFormGuestSigning({ id, enabled, actorUserId = null }) {
    const cleanId = String(id ?? '').trim();
    const isEnabled = Boolean(enabled);
    return this.tx(async (c) => {
      const existingRes = await c.query('SELECT id, title, guest_signing_enabled FROM forms WHERE id = $1 FOR UPDATE', [cleanId]);
      if (!existingRes.rows.length) throw notFound('Form', cleanId);
      const existing = existingRes.rows[0];
      await c.query('UPDATE forms SET guest_signing_enabled = $1::boolean, updated_at = now() WHERE id = $2', [isEnabled, cleanId]);
      await insertAudit(c, {
        actorUserId,
        action: isEnabled ? 'form.guest_signing_enabled' : 'form.guest_signing_disabled',
        entityType: 'form',
        entityId: cleanId,
        details: {
          title: existing.title,
          guestSigningEnabled: isEnabled,
          previousGuestSigningEnabled: Boolean(existing.guest_signing_enabled),
        },
      });
      const { rows } = await c.query(`${FORM_METADATA_SELECT} WHERE id = $1`, [cleanId]);
      return mapVaultForm(rows[0]);
    });
  }

  async getFormSubmissionCounts() {
    const { rows } = await this.run(
      `SELECT form_id, COUNT(*) AS n
       FROM submissions s
       WHERE NOT (
         s.status = 'void'
         AND s.signed_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id)
         )
       )
       GROUP BY form_id`,
    );
    const counts = {};
    for (const r of rows) counts[r.form_id] = Number(r.n);
    return counts;
  }

  async upsertFormVersion({
    formId,
    version,
    title,
    category = '',
    templateSha256,
    definition,
    templatePdf,
    status = 'active',
    publishedBy = null,
    retiredAt = null,
    retiredBy = null,
    sourceDraftId = null,
  }) {
    if (!FORM_VERSION_STATUSES.includes(status)) {
      throw new StorageError(`Invalid form version status "${status}"`, { code: 'invalid_version_status' });
    }
    const cleanFormId = String(formId ?? '').trim();
    const ver = Number(version) || 1;
    const cleanCat = String(category ?? '').trim().slice(0, 40);
    const defJson = typeof definition === 'string' ? definition : JSON.stringify(definition);
    const pdfBytes = Buffer.from(templatePdf);
    const { rows: ins } = await this.run(
      `INSERT INTO form_versions
         (form_id, version, title, category, template_sha256, definition, template_pdf, status, published_by, retired_at, retired_by, source_draft_id)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::bigint, $10::timestamptz, $11::bigint, $12)
       ON CONFLICT (form_id, version) DO UPDATE SET
         title = EXCLUDED.title,
         category = EXCLUDED.category,
         template_sha256 = EXCLUDED.template_sha256,
         definition = EXCLUDED.definition,
         template_pdf = EXCLUDED.template_pdf,
         status = EXCLUDED.status,
         retired_at = COALESCE(EXCLUDED.retired_at, form_versions.retired_at),
         retired_by = COALESCE(EXCLUDED.retired_by, form_versions.retired_by),
         source_draft_id = COALESCE(EXCLUDED.source_draft_id, form_versions.source_draft_id)
       RETURNING id`,
      [
        cleanFormId,
        ver,
        String(title || cleanFormId),
        cleanCat,
        String(templateSha256),
        defJson,
        pdfBytes,
        status,
        publishedBy != null ? Number(publishedBy) : null,
        retiredAt ? String(retiredAt) : null,
        retiredBy != null ? Number(retiredBy) : null,
        sourceDraftId || null,
      ],
    );
    const { rows } = await this.run(
      `SELECT fv.id, fv.form_id, fv.version, fv.title, fv.category, fv.template_sha256,
              fv.definition, fv.status, fv.published_at, fv.published_by, fv.retired_at, fv.retired_by, fv.source_draft_id,
              (SELECT COUNT(*) FROM submissions s
               WHERE s.form_id = fv.form_id AND s.form_version = fv.version
                 AND NOT (s.status = 'void' AND s.signed_at IS NULL
                          AND NOT EXISTS (SELECT 1 FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id)))
              ) AS submission_count
       FROM form_versions fv WHERE fv.id = $1`,
      [ins[0].id],
    );
    return mapFormVersion(rows[0]);
  }

  async listFormVersions(formId) {
    const cleanFormId = String(formId ?? '').trim();
    const { rows } = await this.run(
      `SELECT fv.id, fv.form_id, fv.version, fv.title, fv.category, fv.template_sha256,
              fv.definition, fv.status, fv.published_at, fv.published_by, fv.retired_at, fv.retired_by, fv.source_draft_id,
              (SELECT COUNT(*) FROM submissions s
               WHERE s.form_id = fv.form_id AND s.form_version = fv.version
                 AND NOT (s.status = 'void' AND s.signed_at IS NULL
                          AND NOT EXISTS (SELECT 1 FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id)))
              ) AS submission_count
       FROM form_versions fv
       WHERE fv.form_id = $1
       ORDER BY fv.version DESC`,
      [cleanFormId],
    );
    return rows.map(mapFormVersion);
  }

  async getFormVersion(formId, version) {
    const cleanFormId = String(formId ?? '').trim();
    const ver = Number(version);
    if (!Number.isInteger(ver) || ver < 1) return null;
    const { rows } = await this.run(
      `SELECT fv.*,
              (SELECT COUNT(*) FROM submissions s
               WHERE s.form_id = fv.form_id AND s.form_version = fv.version
                 AND NOT (s.status = 'void' AND s.signed_at IS NULL
                          AND NOT EXISTS (SELECT 1 FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id)))
              ) AS submission_count
       FROM form_versions fv
       WHERE fv.form_id = $1 AND fv.version = $2`,
      [cleanFormId, ver],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      ...mapFormVersion(row),
      definition: typeof row.definition === 'string' ? JSON.parse(row.definition) : row.definition,
      templatePdf: toBuffer(row.template_pdf),
    };
  }

  async copyFormToDraft({
    sourceFormId,
    sourceVersion = null,
    draftId,
    draftTitle,
    category = 'Custom',
    templateSha256,
    definition,
    templatePdf,
    actorUserId = null,
    auditDetails = {},
  }) {
    const cleanSourceId = String(sourceFormId ?? '').trim();
    const cleanDraftId = String(draftId ?? '').trim();
    const cleanCat = String(category ?? 'Custom').trim().slice(0, 40) || 'Custom';
    const defJson = typeof definition === 'string' ? definition : JSON.stringify(definition);
    const pdfBytes = Buffer.from(templatePdf);
    return this.tx(async (c) => {
      const existing = await c.query('SELECT id FROM forms WHERE id = $1', [cleanDraftId]);
      if (existing.rows.length) {
        throw new StorageError(`Form "${cleanDraftId}" already exists`, { code: 'form_exists', status: 409 });
      }
      try {
        await c.query(
          `INSERT INTO forms
             (id, title, version, template_sha256, origin, category, active, status, definition, template_pdf, guest_signing_enabled, copied_from_form_id, copied_from_version)
           VALUES ($1, $2, 1, $3, 'custom', $4, FALSE, 'configured', $5::jsonb, $6, FALSE, $7, $8::integer)`,
          [
            cleanDraftId,
            String(draftTitle || cleanDraftId),
            String(templateSha256),
            cleanCat,
            defJson,
            pdfBytes,
            cleanSourceId,
            sourceVersion != null ? Number(sourceVersion) : null,
          ],
        );
      } catch (err) {
        if (err.code === '23505') {
          throw new StorageError(`Form "${cleanDraftId}" already exists`, { code: 'form_exists', status: 409 });
        }
        throw err;
      }
      await insertAudit(c, {
        actorUserId,
        action: 'form.copied_to_draft',
        entityType: 'form',
        entityId: cleanDraftId,
        details: {
          sourceFormId: cleanSourceId,
          sourceVersion: sourceVersion != null ? Number(sourceVersion) : null,
          templateSha256: String(templateSha256),
          ...auditDetails,
        },
      });
      const { rows } = await c.query(`${FORM_METADATA_SELECT} WHERE id = $1`, [cleanDraftId]);
      return mapVaultForm(rows[0]);
    });
  }

  async publishReplaceForm({
    draftFormId,
    targetFormId,
    nextVersion,
    targetPreviousSnapshot = null,
    nextTitle,
    nextCategory = '',
    nextTemplateSha256,
    nextDefinition,
    nextTemplatePdf,
    guestSigningEnabled = null,
    actorUserId = null,
    deleteDraft = true,
    auditDetails = {},
  }) {
    const cleanDraftId = draftFormId ? String(draftFormId).trim() : null;
    const cleanTargetId = String(targetFormId ?? '').trim();
    const ver = Number(nextVersion);
    const cleanCat = String(nextCategory ?? '').trim().slice(0, 40);
    const nextDefJson = typeof nextDefinition === 'string' ? nextDefinition : JSON.stringify(nextDefinition);
    const nextPdfBytes = Buffer.from(nextTemplatePdf);
    const guestBool = guestSigningEnabled === null || guestSigningEnabled === undefined ? null : Boolean(guestSigningEnabled);

    return this.tx(async (c) => {
      const targetRes = await c.query('SELECT * FROM forms WHERE id = $1 FOR UPDATE', [cleanTargetId]);
      if (!targetRes.rows.length) throw notFound('Form', cleanTargetId);
      const targetRow = targetRes.rows[0];

      if (targetPreviousSnapshot) {
        const prevVer = Number(targetPreviousSnapshot.version) || Number(targetRow.version) || 1;
        const prevDefJson =
          typeof targetPreviousSnapshot.definition === 'string'
            ? targetPreviousSnapshot.definition
            : JSON.stringify(targetPreviousSnapshot.definition);
        const prevPdf = Buffer.from(targetPreviousSnapshot.templatePdf);
        await c.query(
          `INSERT INTO form_versions
             (form_id, version, title, category, template_sha256, definition, template_pdf, status, published_by)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'active', $8::bigint)
           ON CONFLICT (form_id, version) DO NOTHING`,
          [
            cleanTargetId,
            prevVer,
            String(targetPreviousSnapshot.title || targetRow.title),
            String(targetPreviousSnapshot.category || targetRow.category || '').slice(0, 40),
            String(targetPreviousSnapshot.templateSha256 || targetRow.template_sha256),
            prevDefJson,
            prevPdf,
            targetPreviousSnapshot.publishedBy ?? targetRow.activated_by ?? null,
          ],
        );
      }

      await c.query(
        `UPDATE form_versions
         SET status = 'retired',
             retired_at = COALESCE(retired_at, now()),
             retired_by = COALESCE(retired_by, $1::bigint)
         WHERE form_id = $2 AND status = 'active'`,
        [actorUserId, cleanTargetId],
      );

      await c.query(
        `INSERT INTO form_versions
           (form_id, version, title, category, template_sha256, definition, template_pdf, status, published_by, source_draft_id)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'active', $8::bigint, $9)
         ON CONFLICT (form_id, version) DO UPDATE SET
           title = EXCLUDED.title,
           category = EXCLUDED.category,
           template_sha256 = EXCLUDED.template_sha256,
           definition = EXCLUDED.definition,
           template_pdf = EXCLUDED.template_pdf,
           status = 'active',
           retired_at = NULL,
           retired_by = NULL,
           published_at = now(),
           published_by = EXCLUDED.published_by,
           source_draft_id = EXCLUDED.source_draft_id`,
        [
          cleanTargetId,
          ver,
          String(nextTitle || targetRow.title),
          cleanCat || String(targetRow.category || ''),
          String(nextTemplateSha256),
          nextDefJson,
          nextPdfBytes,
          actorUserId,
          cleanDraftId,
        ],
      );

      await c.query(
        `UPDATE forms SET
           title = $1,
           version = $2,
           template_sha256 = $3,
           category = CASE WHEN $4 <> '' THEN $4 ELSE category END,
           definition = $5::jsonb,
           template_pdf = $6,
           status = 'configured',
           active = TRUE,
           guest_signing_enabled = COALESCE($7::boolean, guest_signing_enabled),
           activated_at = now(),
           activated_by = COALESCE($8::bigint, activated_by),
           updated_at = now()
         WHERE id = $9`,
        [
          String(nextTitle || targetRow.title),
          ver,
          String(nextTemplateSha256),
          cleanCat,
          nextDefJson,
          nextPdfBytes,
          guestBool,
          actorUserId,
          cleanTargetId,
        ],
      );

      let draftDeleted = false;
      if (deleteDraft && cleanDraftId && cleanDraftId !== cleanTargetId) {
        const refRes = await c.query(
          `SELECT
             (SELECT COUNT(*) FROM submissions WHERE form_id = $1) AS n_sub,
             (SELECT COUNT(*) FROM guest_invites WHERE form_id = $1) AS n_guest,
             (SELECT COUNT(*) FROM serial_scopes WHERE form_id = $1) AS n_scope,
             (SELECT COUNT(*) FROM delivery_destinations WHERE form_id = $1) AS n_dest,
             (SELECT COUNT(*) FROM form_versions WHERE form_id = $1) AS n_ver`,
          [cleanDraftId],
        );
        const refRow = refRes.rows[0];
        const totalRefs =
          Number(refRow?.n_sub || 0) +
          Number(refRow?.n_guest || 0) +
          Number(refRow?.n_scope || 0) +
          Number(refRow?.n_dest || 0) +
          Number(refRow?.n_ver || 0);
        if (totalRefs === 0) {
          const del = await c.query('DELETE FROM forms WHERE id = $1', [cleanDraftId]);
          draftDeleted = del.rowCount > 0;
        } else {
          await c.query(
            `UPDATE forms SET active = FALSE, copied_from_form_id = NULL, copied_from_version = NULL, updated_at = now() WHERE id = $1`,
            [cleanDraftId],
          );
        }
      }

      await insertAudit(c, {
        actorUserId,
        action: 'form.version_published',
        entityType: 'form',
        entityId: cleanTargetId,
        details: {
          version: ver,
          previousVersion: targetPreviousSnapshot ? Number(targetPreviousSnapshot.version) || Number(targetRow.version) || 1 : null,
          sourceDraftId: cleanDraftId,
          draftDeleted,
          templateSha256: String(nextTemplateSha256),
          ...auditDetails,
        },
      });

      const { rows } = await c.query(`${FORM_METADATA_SELECT} WHERE id = $1`, [cleanTargetId]);
      return {
        form: mapVaultForm(rows[0]),
        draftDeleted,
      };
    });
  }

  async createSubmission({
    formId,
    formVersion,
    templateSha256,
    userId = null,
    tail = null,
    status = 'submitted',
    data = {},
    pdfSha256 = null,
    signedPdf = null,
    signerName = null,
    signedAt = null,
    signatureIntent = null,
    signatureSha256 = null,
    stageCount = 1,
    currentStageIndex = 0,
    currentStageId = null,
    parentSubmissionId = null,
  }) {
    assertStatus(status);
    const pdfBytes = signedPdf ? Buffer.from(signedPdf) : null;
    const { rows } = await this.run(
      `INSERT INTO submissions (form_id, form_version, template_sha256, user_id, tail, status, data, pdf_sha256, signed_pdf, signer_name, signed_at, signature_intent, signature_sha256, stage_count, current_stage_index, current_stage_id, parent_submission_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING ${SUBMISSION_RETURNING}`,
      [formId, formVersion, templateSha256, userId, tail, status, JSON.stringify(data), pdfSha256, pdfBytes, signerName, signedAt, signatureIntent, signatureSha256, stageCount, currentStageIndex, currentStageId, parentSubmissionId],
    );
    return mapSubmission(rows[0]);
  }

  async getSubmission(id) {
    const { rows } = await this.run(`${SUBMISSION_SELECT} WHERE s.id = $1`, [id]);
    return mapSubmission(rows[0]) || null;
  }

  async getLatestSignedSubmission({ formId, tail } = {}) {
    const cleanForm = typeof formId === 'string' ? formId.trim() : '';
    const cleanTail = typeof tail === 'string' ? tail.trim() : '';
    if (!cleanForm || !cleanTail) return null;
    const { rows } = await this.run(
      `${SUBMISSION_SELECT}
       WHERE s.form_id = $1
         AND upper(s.tail) = upper($2)
         AND s.status IN ('submitted', 'emailed')
       ORDER BY COALESCE(s.signed_at, s.created_at) DESC, s.id DESC
       LIMIT 1`,
      [cleanForm, cleanTail],
    );
    return mapSubmission(rows[0]) || null;
  }

  async listSubmissions({ formId = null, tail = null, status = null, open = false, serial = null, signer = null, from = null, to = null, parentSubmissionId = null, excludeWithChildForm = null, limit = 100, offset = 0 } = {}) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 500);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const { rows } = await this.run(
      `${SUBMISSION_SELECT}
       WHERE ($1::text IS NULL OR s.form_id = $1)
         AND ($2::text IS NULL OR upper(s.tail) = upper($2))
         AND ($3::text IS NULL OR s.status = $3)
         AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id) AND upper(ser.formatted) LIKE '%' || upper($4) || '%'))
         AND ($5::timestamptz IS NULL OR s.created_at >= $5::timestamptz)
         AND ($6::timestamptz IS NULL OR s.created_at <= $6::timestamptz)
         AND ($9::boolean IS NOT TRUE OR s.status = ANY($10::text[]))
         AND ($11::bigint IS NULL OR s.parent_submission_id = $11)
         AND ($12::text IS NULL OR NOT EXISTS (SELECT 1 FROM submissions ch WHERE ch.parent_submission_id = s.id AND ch.form_id = $12 AND ch.status <> 'void'))
         AND ($13::text IS NULL OR lower(coalesce(s.signer_name, '')) LIKE '%' || lower($13) || '%')
       ORDER BY s.created_at DESC, s.id DESC LIMIT $7 OFFSET $8`,
      [
        formId || null,
        tail ? String(tail).trim() : null,
        status || null,
        serial ? String(serial).trim() : null,
        from || null,
        to || null,
        safeLimit,
        safeOffset,
        Boolean(open),
        OPEN_SUBMISSION_STATUSES,
        parentSubmissionId != null ? Number(parentSubmissionId) : null,
        excludeWithChildForm || null,
        signer ? String(signer).trim() : null,
      ],
    );
    return rows.map(mapSubmission);
  }

  async listLinkedSubmissions(parentSubmissionId) {
    const { rows } = await this.run(
      `${SUBMISSION_SELECT} WHERE s.parent_submission_id = $1 ORDER BY s.id ASC`,
      [Number(parentSubmissionId)],
    );
    return rows.map(mapSubmission);
  }

  async createLinkedSubmission({
    parentSubmissionId,
    expectedParentFormId = null,
    uniqueChildForm = false,
    formId,
    formVersion,
    templateSha256,
    userId = null,
    tail = null,
    status = 'draft',
    data = {},
    signerName = null,
    signedAt = null,
    signatureIntent = null,
    signatureSha256 = null,
    stageCount = 1,
    currentStageIndex = 0,
    currentStageId = null,
  }) {
    assertStatus(status);
    return this.tx(async (c) => {
      const parent = await lockSubmission(c, Number(parentSubmissionId));
      if (parent.parent_submission_id != null) {
        throw new StorageError('Cannot link a form to another linked child form', { code: 'nested_link', status: 400 });
      }
      if (expectedParentFormId && parent.form_id !== expectedParentFormId) {
        throw new StorageError(`Parent record must be ${expectedParentFormId}`, { code: 'wrong_parent_form', status: 400 });
      }
      if (parent.status === 'void') {
        throw new StorageError('Cannot link to a voided parent record', { code: 'parent_void', status: 409 });
      }
      const serialRows = await c.query('SELECT status FROM serials WHERE submission_id = $1 ORDER BY id DESC', [parent.id]);
      if (serialRows.rows.some((r) => r.status === 'void') && !serialRows.rows.some((r) => r.status === 'issued')) {
        throw new StorageError("This record's serial was voided; it cannot be linked", { code: 'serial_void', status: 409 });
      }
      if (uniqueChildForm) {
        const dup = await c.query(
          `SELECT id FROM submissions WHERE parent_submission_id = $1 AND form_id = $2 AND status <> 'void' LIMIT 1`,
          [parent.id, formId],
        );
        if (dup.rows.length) {
          throw new StorageError('This record already has an active linked form of this type', { code: 'already_linked', status: 409 });
        }
      }
      const cleanTail = tail != null && String(tail).trim() !== '' ? String(tail).trim() : null;
      const parentTail = parent.tail != null && String(parent.tail).trim() !== '' ? String(parent.tail).trim() : null;
      if (parentTail && cleanTail && parentTail.toUpperCase() !== cleanTail.toUpperCase()) {
        throw new StorageError(`Tail "${cleanTail}" does not match parent tail "${parentTail}"`, { code: 'tail_mismatch', status: 400 });
      }
      const effectiveTail = cleanTail || parentTail || null;
      if (parent.status === 'draft' && !parentTail && effectiveTail) {
        const pData = typeof parent.data === 'string' ? JSON.parse(parent.data) : { ...(parent.data || {}) };
        if (!pData.tail) pData.tail = effectiveTail;
        await c.query('UPDATE submissions SET tail = $2, data = $3, updated_at = now() WHERE id = $1', [parent.id, effectiveTail, JSON.stringify(pData)]);
      }
      const { rows } = await c.query(
        `INSERT INTO submissions (form_id, form_version, template_sha256, user_id, tail, status, data, signer_name, signed_at, signature_intent, signature_sha256, stage_count, current_stage_index, current_stage_id, parent_submission_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
        [formId, formVersion, templateSha256, userId, effectiveTail, status, JSON.stringify(data), signerName, signedAt, signatureIntent, signatureSha256, stageCount, currentStageIndex, currentStageId, parent.id],
      );
      return submissionIn(c, rows[0].id);
    });
  }

  async ensureSubmissionSerial({ submissionId, scope, prefix = '', padding = 5, startNumber = 1, issuedBy = null, syncTail = null, formId = null, lineKey = null, label = '' }) {
    const s = normalizeScope(scope);
    const settings = validateScopeSettings({ prefix, padding, startNumber });
    return this.tx(async (c) => {
      const { target, root } = await lockSubmissionWithRoot(c, Number(submissionId));
      if (root.status === 'void' || target.status === 'void') {
        throw new StorageError("This record's serial was voided; it cannot be signed further", { code: 'serial_void', status: 409 });
      }
      const existing = await c.query('SELECT * FROM serials WHERE submission_id = $1 ORDER BY id DESC', [root.id]);
      const issued = existing.rows.find((r) => r.status === 'issued');
      if (issued) {
        return { serial: mapSerial(issued), allocated: false, rootSubmissionId: Number(root.id) };
      }
      if (existing.rows.some((r) => r.status === 'void')) {
        throw new StorageError("This record's serial was voided; it cannot be signed further", { code: 'serial_void', status: 409 });
      }
      const cleanSyncTail = syncTail != null && String(syncTail).trim() !== '' ? String(syncTail).trim() : null;
      if (cleanSyncTail && root.status === 'draft' && !root.tail) {
        const rData = typeof root.data === 'string' ? JSON.parse(root.data) : { ...(root.data || {}) };
        if (!rData.tail) rData.tail = cleanSyncTail;
        await c.query('UPDATE submissions SET tail = $2, data = $3, updated_at = now() WHERE id = $1', [root.id, cleanSyncTail, JSON.stringify(rData)]);
      }
      await ensureScopeIn(c, s, settings, issuedBy, { formId, lineKey, label });
      const serial = await allocateIn(c, { scope: s, submissionId: Number(root.id), issuedBy });
      return { serial, allocated: true, rootSubmissionId: Number(root.id) };
    });
  }

  async setSubmissionStatus(id, status) {
    assertStatus(status);
    const { rows } = await this.run(
      'UPDATE submissions SET status = $2, updated_at = now() WHERE id = $1 RETURNING id',
      [id, status],
    );
    if (!rows.length) throw new StorageError(`Submission ${id} not found`, { code: 'not_found', status: 404 });
    return this.getSubmission(id);
  }

  async setSubmissionPdf(id, pdfSha256, signedPdf = null) {
    const pdfBytes = signedPdf ? Buffer.from(signedPdf) : null;
    const { rows } = await this.run(
      'UPDATE submissions SET pdf_sha256 = $2, signed_pdf = $3, updated_at = now() WHERE id = $1 RETURNING id',
      [id, pdfSha256, pdfBytes],
    );
    if (!rows.length) throw new StorageError(`Submission ${id} not found`, { code: 'not_found', status: 404 });
    return this.getSubmission(id);
  }

  async getSubmissionPdf(id) {
    const { rows } = await this.run('SELECT signed_pdf FROM submissions WHERE id = $1', [id]);
    return toBuffer(rows[0]?.signed_pdf);
  }

  async findSubmissionsByPdfSha256(pdfSha256) {
    const hash = String(pdfSha256 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return [];
    const { rows: finalRows } = await this.run(`${SUBMISSION_SELECT} WHERE s.pdf_sha256 = $1 ORDER BY s.id DESC LIMIT 10`, [hash]);
    const finals = finalRows.map(mapSubmission);
    const out = finals.map((submission) => ({ submission, matchScope: 'final', matchedStageIndex: null }));
    const seen = new Set(finals.map((s) => s.id));
    const { rows: stageHits } = await this.run(
      `SELECT submission_id, MAX(stage_index) AS matched_stage_index
         FROM submission_signatures
        WHERE pdf_sha256 = $1
        GROUP BY submission_id
        ORDER BY submission_id DESC
        LIMIT 10`,
      [hash],
    );
    for (const hit of stageHits) {
      const subId = Number(hit.submission_id);
      if (seen.has(subId)) continue;
      const submission = await this.getSubmission(subId);
      if (!submission) continue;
      seen.add(subId);
      out.push({ submission, matchScope: 'stage', matchedStageIndex: Number(hit.matched_stage_index) });
    }
    return out.sort((a, b) => b.submission.id - a.submission.id).slice(0, 10);
  }

  // Multi-stage instances and stage signatures

  async updateSubmissionDraft({ id, tail, data, actorUserId = null }) {
    return this.tx(async (c) => {
      const { target: locked, root } = await lockSubmissionWithRoot(c, id);
      if (!['draft', 'in_progress'].includes(locked.status)) {
        throw new StorageError(`Submission ${id} is ${locked.status} and can no longer be edited`, { code: 'not_editable', status: 409 });
      }
      const cleanTail = tail !== undefined && tail !== null && String(tail).trim() !== '' ? String(tail).trim() : null;
      if (tail !== undefined && locked.tail) {
        const serRes = await c.query("SELECT 1 FROM serials WHERE submission_id = $1 AND status = 'issued' LIMIT 1", [root.id]);
        if (serRes.rows.length && (!cleanTail || cleanTail.toUpperCase() !== String(locked.tail).trim().toUpperCase())) {
          throw new StorageError('Tail cannot be changed after a serial has been issued', { code: 'tail_locked', status: 409 });
        }
      }
      if (locked.parent_submission_id != null && cleanTail) {
        const parentTail = root.tail != null && String(root.tail).trim() !== '' ? String(root.tail).trim() : null;
        if (parentTail && parentTail.toUpperCase() !== cleanTail.toUpperCase()) {
          throw new StorageError(`Tail "${cleanTail}" does not match parent tail "${parentTail}"`, { code: 'tail_mismatch', status: 400 });
        }
        if (root.status === 'draft' && !parentTail) {
          const pData = typeof root.data === 'string' ? JSON.parse(root.data) : { ...(root.data || {}) };
          if (!pData.tail) pData.tail = cleanTail;
          await c.query('UPDATE submissions SET tail = $2, data = $3, updated_at = now() WHERE id = $1', [root.id, cleanTail, JSON.stringify(pData)]);
        }
      }
      const setTail = locked.status === 'draft' && tail !== undefined;
      await c.query(
        `UPDATE submissions SET data = $2, ${setTail ? 'tail = $3,' : ''} updated_at = now() WHERE id = $1`,
        setTail ? [id, JSON.stringify(data), tail] : [id, JSON.stringify(data)],
      );
      await insertAudit(c, {
        actorUserId,
        action: 'submission.draft_saved',
        entityType: 'submission',
        entityId: String(id),
        details: { formId: locked.form_id, stageId: locked.current_stage_id, status: locked.status },
      });
      return submissionIn(c, id);
    });
  }

  async recordStageSignature(p) {
    return this.tx(async (c) => {
      const locked = await lockSubmission(c, p.submissionId);
      if (!['draft', 'in_progress'].includes(locked.status)) {
        throw new StorageError(`Submission ${p.submissionId} is ${locked.status}`, { code: 'not_open', status: 409 });
      }
      if (Number(locked.current_stage_index) !== p.expectedStageIndex || locked.current_stage_id !== p.stageId) {
        throw new StorageError('This stage is not the active stage (it may already be signed)', { code: 'stage_out_of_order', status: 409 });
      }
      const last = await c.query(
        'SELECT stage_hash FROM submission_signatures WHERE submission_id = $1 ORDER BY stage_index DESC LIMIT 1',
        [p.submissionId],
      );
      if ((last.rows[0]?.stage_hash ?? null) !== (p.prevHash ?? null)) {
        throw new StorageError('Stage chain moved; reload and try again', { code: 'stage_out_of_order', status: 409 });
      }
      let serial = null;
      if (p.serialId != null) {
        const linked = await c.query(
          `UPDATE serials SET submission_id = $2 WHERE id = $1 AND status = 'issued' AND (submission_id IS NULL OR submission_id = $2) RETURNING *`,
          [p.serialId, p.submissionId],
        );
        if (!linked.rows.length) throw new StorageError('The issued serial is no longer available', { code: 'serial_unavailable', status: 409 });
        serial = mapSerial(linked.rows[0]);
      }
      const kind = p.kind ?? 'signed';
      const skipCondition = kind === 'skipped' && p.skipIf ? JSON.stringify(p.skipIf) : null;
      const sigSha = p.signatureSha256 ?? null;
      const sigPng = p.signaturePng ? Buffer.from(p.signaturePng) : null;
      const insertSigSql = `INSERT INTO submission_signatures (submission_id, stage_index, stage_id, kind, skip_condition, signer_user_id, signer_name, signed_at, signature_intent,
           signature_sha256, signature_png, stage_data, fields_hash, prev_hash, stage_hash, pdf_sha256, signed_pdf)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`;
      const sig = await c.query(insertSigSql, [
        p.submissionId, p.expectedStageIndex, p.stageId, kind, skipCondition, p.signerUserId ?? null, p.signerName, p.signedAt, p.signatureIntent ?? null,
        sigSha, sigPng, JSON.stringify(p.stageData ?? {}), p.fieldsHash, p.prevHash ?? null, p.stageHash,
        p.pdfSha256, p.signedPdf ? Buffer.from(p.signedPdf) : null,
      ]);
      await insertAudit(c, {
        actorUserId: p.signerUserId ?? null,
        action: p.auditAction ?? (kind === 'skipped' ? 'form.stage_skip' : 'submission.stage_signed'),
        entityType: 'submission',
        entityId: String(p.submissionId),
        details: {
          formId: locked.form_id,
          stageId: p.stageId,
          stageIndex: p.expectedStageIndex,
          ...(kind === 'skipped' ? { kind, skipIf: p.skipIf ?? null } : {}),
          signerName: p.signerName,
          signedAt: p.signedAt,
          signatureIntent: p.signatureIntent ?? null,
          signatureSha256: sigSha,
          pdfSha256: p.pdfSha256,
          stageHash: p.stageHash,
          ...(serial ? { serial: serial.formatted } : {}),
          ...(p.auditDetails || {}),
        },
      });
      const autoSkips = Array.isArray(p.autoSkips) ? p.autoSkips : [];
      const autoSkipped = [];
      for (const a of autoSkips) {
        const autoRow = await c.query(insertSigSql, [
          p.submissionId, a.stageIndex, a.stageId, 'skipped', a.skipIf ? JSON.stringify(a.skipIf) : null,
          null, a.signerName, a.signedAt, null, null, null,
          JSON.stringify(a.stageData ?? {}), a.fieldsHash, a.prevHash ?? null, a.stageHash,
          a.pdfSha256, a.signedPdf ? Buffer.from(a.signedPdf) : null,
        ]);
        await insertAudit(c, {
          actorUserId: null,
          action: 'form.stage_autoskip',
          entityType: 'submission',
          entityId: String(p.submissionId),
          details: {
            formId: locked.form_id,
            stageId: a.stageId,
            stageIndex: a.stageIndex,
            kind: 'skipped',
            skipIf: a.skipIf ?? null,
            signerName: a.signerName,
            signedAt: a.signedAt,
            pdfSha256: a.pdfSha256,
            stageHash: a.stageHash,
            ...(a.auditDetails || {}),
          },
        });
        const mappedAuto = await c.query(`${SUBMISSION_SIGNATURE_SELECT} WHERE id = $1`, [autoRow.rows[0].id]);
        autoSkipped.push(mapSubmissionSignature(mappedAuto.rows[0]));
      }
      const lastAuto = autoSkips.length ? autoSkips[autoSkips.length - 1] : null;
      const nextStageIndex = p.nextStageIndex ?? (lastAuto ? lastAuto.stageIndex + 1 : p.expectedStageIndex + 1);
      const finalPdfSha256 = lastAuto ? lastAuto.pdfSha256 : p.pdfSha256;
      const finalSignedPdf = lastAuto
        ? (lastAuto.signedPdf ? Buffer.from(lastAuto.signedPdf) : null)
        : (p.signedPdf ? Buffer.from(p.signedPdf) : null);
      const setTail = locked.status === 'draft' && p.tail !== undefined;
      if (kind === 'signed') {
        await c.query(
          `UPDATE submissions SET data = $2, status = $3, current_stage_index = $4, current_stage_id = $5, signer_name = $6, signed_at = $7,
             signature_intent = $8, signature_sha256 = $9, pdf_sha256 = $10, signed_pdf = $11, ${setTail ? 'tail = $12,' : ''} updated_at = now()
           WHERE id = $1`,
          [
            p.submissionId, JSON.stringify(p.data), p.nextStatus, nextStageIndex, p.nextStageId ?? null, p.signerName, p.signedAt,
            p.signatureIntent ?? null, sigSha, finalPdfSha256, finalSignedPdf,
            ...(setTail ? [p.tail] : []),
          ],
        );
      } else {
        await c.query(
          `UPDATE submissions SET data = $2, status = $3, current_stage_index = $4, current_stage_id = $5,
             pdf_sha256 = $6, signed_pdf = $7, ${setTail ? 'tail = $8,' : ''} updated_at = now()
           WHERE id = $1`,
          [
            p.submissionId, JSON.stringify(p.data), p.nextStatus, nextStageIndex, p.nextStageId ?? null,
            finalPdfSha256, finalSignedPdf,
            ...(setTail ? [p.tail] : []),
          ],
        );
      }
      const row = await c.query(`${SUBMISSION_SIGNATURE_SELECT} WHERE id = $1`, [sig.rows[0].id]);
      return { submission: await submissionIn(c, p.submissionId), signature: mapSubmissionSignature(row.rows[0]), autoSkipped };
    });
  }

  async listSubmissionSignatures(submissionId) {
    const { rows } = await this.run(`${SUBMISSION_SIGNATURE_SELECT} WHERE submission_id = $1 ORDER BY stage_index ASC`, [submissionId]);
    return rows.map(mapSubmissionSignature);
  }

  async getSubmissionStageSignaturePng(submissionId, stageIndex) {
    const { rows } = await this.run('SELECT signature_png FROM submission_signatures WHERE submission_id = $1 AND stage_index = $2', [submissionId, stageIndex]);
    return toBuffer(rows[0]?.signature_png);
  }

  async getSubmissionStagePdf(submissionId, stageIndex) {
    const { rows } = await this.run('SELECT signed_pdf FROM submission_signatures WHERE submission_id = $1 AND stage_index = $2', [submissionId, stageIndex]);
    return toBuffer(rows[0]?.signed_pdf);
  }

  async voidSubmission({ id, reason = null, voidedBy = null }) {
    return this.tx(async (c) => {
      const { target: locked, root } = await lockSubmissionWithRoot(c, id);
      if (locked.status === 'void') throw new StorageError(`Submission ${id} is already void`, { code: 'already_void', status: 409 });
      const draft = locked.status === 'draft';
      const trimmed = normalizeVoidReason(reason, { required: !draft });
      const serialRes = await c.query("SELECT formatted FROM serials WHERE submission_id = $1 AND status = 'issued' LIMIT 1", [root.id]);
      if (serialRes.rows.length) {
        throw new StorageError('This record has an issued serial; void the serial instead', { code: 'has_serial', status: 409 });
      }
      if (locked.parent_submission_id == null) {
        const children = await c.query(
          "SELECT id, status FROM submissions WHERE parent_submission_id = $1 AND status <> 'void' FOR UPDATE",
          [locked.id],
        );
        if (children.rows.some((ch) => ch.status !== 'draft')) {
          throw new StorageError('Cannot discard a draft that has signed linked forms', { code: 'has_signed_children', status: 409 });
        }
        if (children.rows.length) {
          await c.query(
            `UPDATE submissions SET status = 'void', void_reason = $2, voided_at = now(), voided_by = $3, updated_at = now()
             WHERE parent_submission_id = $1 AND status = 'draft'`,
            [locked.id, trimmed, voidedBy],
          );
        }
      }
      await c.query(
        `UPDATE submissions SET status = 'void', void_reason = $2, voided_at = now(), voided_by = $3, updated_at = now() WHERE id = $1`,
        [id, trimmed, voidedBy],
      );
      await insertAudit(c, {
        actorUserId: voidedBy,
        action: draft ? 'submission.draft_discarded' : 'submission.void',
        entityType: 'submission',
        entityId: String(id),
        details: { formId: locked.form_id, previousStatus: locked.status, reason: trimmed },
      });
      return submissionIn(c, id);
    });
  }

  async verifyStageChains() {
    const { rows } = await this.run(
      `SELECT sg.id, sg.submission_id, sg.stage_index, sg.stage_id, sg.kind, sg.skip_condition, sg.signer_user_id, sg.signer_name, sg.signed_at, sg.signature_intent,
         sg.signature_sha256, sg.stage_data, sg.fields_hash, sg.prev_hash, sg.stage_hash, sg.pdf_sha256, s.form_id, s.form_version
       FROM submission_signatures sg JOIN submissions s ON s.id = sg.submission_id
       ORDER BY sg.submission_id ASC, sg.stage_index ASC`,
    );
    const groups = [];
    for (const r of rows) {
      let g = groups[groups.length - 1];
      if (!g || g.submission.id !== Number(r.submission_id)) {
        g = { submission: { id: Number(r.submission_id), formId: r.form_id, formVersion: Number(r.form_version) }, stages: [] };
        groups.push(g);
      }
      g.stages.push(mapSubmissionSignature(r));
    }
    return verifyAllStageChains(groups);
  }

  // Serials

  async ensureSerialScope({ scope, prefix = '', padding = 5, startNumber = 1, actorUserId = null, formId = null, lineKey = null, label = '' }) {
    const s = normalizeScope(scope);
    const settings = validateScopeSettings({ prefix, padding, startNumber });
    return this.tx((c) => ensureScopeIn(c, s, settings, actorUserId, { formId, lineKey, label }));
  }

  async configureSerialScope({ scope, prefix = '', padding = 5, startNumber = 1, actorUserId = null }) {
    const s = normalizeScope(scope);
    const settings = validateScopeSettings({ prefix, padding, startNumber });
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `INSERT INTO serial_scopes (scope, prefix, padding, start_number, next_number)
         VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (scope) DO UPDATE SET
           prefix = EXCLUDED.prefix,
           padding = EXCLUDED.padding,
           start_number = EXCLUDED.start_number,
           next_number = GREATEST(serial_scopes.next_number, EXCLUDED.start_number),
           updated_at = now()
         RETURNING *`,
        [s, settings.prefix, settings.padding, settings.startNumber],
      );
      const result = mapScope(rows[0]);
      await insertAudit(c, { actorUserId, action: 'serial_scope.configure', entityType: 'serial_scope', entityId: s, details: result });
      return result;
    });
  }

  async getSerialScope(scope) {
    const { rows } = await this.run('SELECT * FROM serial_scopes WHERE scope = $1', [normalizeScope(scope)]);
    return mapScope(rows[0]) || null;
  }

  async listSerialScopes() {
    const { rows } = await this.run(SERIAL_SCOPE_SUMMARY_SELECT);
    return rows.map(mapScopeSummary);
  }

  async getFormSerialScope(formId, lineKey) {
    const cleanFormId = String(formId ?? '').trim().toLowerCase();
    if (!FORM_ID_SCOPE_RE.test(cleanFormId)) {
      throw new StorageError(`Invalid form ID "${formId}"`, { code: 'invalid_scope' });
    }
    const lk = normalizeLineKey(lineKey);
    const { rows } = await this.run(
      `SELECT sc.scope, sc.prefix, sc.padding, sc.start_number, sc.next_number,
          sc.form_id, sc.line_key, sc.label, sc.active, sc.created_at, sc.updated_at,
          (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'issued') AS issued_count,
          (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'void') AS void_count
       FROM serial_scopes sc WHERE sc.form_id = $1 AND sc.line_key = $2`,
      [cleanFormId, lk],
    );
    return mapScopeSummary(rows[0]) || null;
  }

  async listFormSerialScopes(formId, { includeLegacyScopes = [] } = {}) {
    const cleanFormId = String(formId ?? '').trim().toLowerCase();
    if (!FORM_ID_SCOPE_RE.test(cleanFormId)) {
      throw new StorageError(`Invalid form ID "${formId}"`, { code: 'invalid_scope' });
    }
    const legacyList = (includeLegacyScopes || [])
      .map((s) => String(s ?? '').trim())
      .filter(Boolean);
    const baseSelect = `SELECT sc.scope, sc.prefix, sc.padding, sc.start_number, sc.next_number,
        sc.form_id, sc.line_key, sc.label, sc.active, sc.created_at, sc.updated_at,
        (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'issued') AS issued_count,
        (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'void') AS void_count
      FROM serial_scopes sc`;
    const { rows } = legacyList.length
      ? await this.run(
          `${baseSelect}
           WHERE sc.form_id = $1 OR (sc.form_id IS NULL AND sc.scope = ANY($2::text[]))
           ORDER BY CASE WHEN sc.line_key = 'default' OR sc.scope = 'global' THEN 0 ELSE 1 END, COALESCE(sc.line_key, sc.scope) ASC`,
          [cleanFormId, legacyList],
        )
      : await this.run(
          `${baseSelect}
           WHERE sc.form_id = $1
           ORDER BY CASE WHEN sc.line_key = 'default' THEN 0 ELSE 1 END, sc.line_key ASC`,
          [cleanFormId],
        );
    return rows.map(mapScopeSummary);
  }

  async configureFormSerialScope({
    formId,
    lineKey,
    label = '',
    prefix = '',
    padding = 5,
    startNumber = 1,
    active = true,
    adoptLegacyScope = null,
    actorUserId = null,
  }) {
    const cleanFormId = String(formId ?? '').trim().toLowerCase();
    if (!FORM_ID_SCOPE_RE.test(cleanFormId)) {
      throw new StorageError(`Invalid form ID "${formId}"`, { code: 'invalid_scope' });
    }
    const lk = normalizeLineKey(lineKey);
    const settings = validateScopeSettings({ prefix, padding, startNumber });
    const cleanLabel = String(label ?? '').trim().slice(0, 80);
    const isActive = Boolean(active);
    const legacy = adoptLegacyScope != null && String(adoptLegacyScope).trim() !== '' ? normalizeScope(adoptLegacyScope) : null;

    return this.tx(async (c) => {
      const existingRes = await c.query(
        'SELECT * FROM serial_scopes WHERE form_id = $1 AND line_key = $2 FOR UPDATE',
        [cleanFormId, lk],
      );
      let row;
      if (existingRes.rows.length) {
        const res = await c.query(
          `UPDATE serial_scopes SET
             prefix = $1,
             padding = $2,
             start_number = $3,
             next_number = GREATEST(next_number, $3),
             label = $4,
             active = $5,
             updated_at = now()
           WHERE scope = $6 RETURNING *`,
          [settings.prefix, settings.padding, settings.startNumber, cleanLabel, isActive, existingRes.rows[0].scope],
        );
        row = res.rows[0];
      } else {
        const legacyRes = legacy
          ? await c.query('SELECT * FROM serial_scopes WHERE scope = $1 AND form_id IS NULL FOR UPDATE', [legacy])
          : { rows: [] };
        if (legacyRes.rows.length) {
          const res = await c.query(
            `UPDATE serial_scopes SET
               form_id = $1,
               line_key = $2,
               label = $3,
               prefix = $4,
               padding = $5,
               start_number = $6,
               next_number = GREATEST(next_number, $6),
               active = $7,
               updated_at = now()
             WHERE scope = $8 RETURNING *`,
            [cleanFormId, lk, cleanLabel, settings.prefix, settings.padding, settings.startNumber, isActive, legacyRes.rows[0].scope],
          );
          row = res.rows[0];
        } else {
          const composite = makeFormScopeKey(cleanFormId, lk);
          const res = await c.query(
            `INSERT INTO serial_scopes (scope, prefix, padding, start_number, next_number, form_id, line_key, label, active)
             VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8)
             ON CONFLICT (scope) DO UPDATE SET
               prefix = EXCLUDED.prefix,
               padding = EXCLUDED.padding,
               start_number = EXCLUDED.start_number,
               next_number = GREATEST(serial_scopes.next_number, EXCLUDED.start_number),
               form_id = EXCLUDED.form_id,
               line_key = EXCLUDED.line_key,
               label = EXCLUDED.label,
               active = EXCLUDED.active,
               updated_at = now()
             RETURNING *`,
            [composite, settings.prefix, settings.padding, settings.startNumber, cleanFormId, lk, cleanLabel, isActive],
          );
          row = res.rows[0];
        }
      }
      await insertAudit(c, {
        actorUserId,
        action: 'serial_scope.configure',
        entityType: 'serial_scope',
        entityId: row.scope,
        details: {
          ...mapScope(row),
          formId: cleanFormId,
          lineKey: lk,
          label: cleanLabel,
          active: isActive,
        },
      });
      const sumRes = await c.query(
        `SELECT sc.scope, sc.prefix, sc.padding, sc.start_number, sc.next_number,
            sc.form_id, sc.line_key, sc.label, sc.active, sc.created_at, sc.updated_at,
            (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'issued') AS issued_count,
            (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'void') AS void_count
         FROM serial_scopes sc WHERE sc.scope = $1`,
        [row.scope],
      );
      return mapScopeSummary(sumRes.rows[0]);
    });
  }

  async setSerialScopeActive({ scope, active, actorUserId = null }) {
    const s = normalizeScope(scope);
    const isActive = Boolean(active);
    return this.tx(async (c) => {
      const { rows } = await c.query(
        'UPDATE serial_scopes SET active = $1, updated_at = now() WHERE scope = $2 RETURNING *',
        [isActive, s],
      );
      if (!rows.length) throw scopeNotFound(s);
      const row = rows[0];
      await insertAudit(c, {
        actorUserId,
        action: isActive ? 'serial_scope.activate' : 'serial_scope.archive',
        entityType: 'serial_scope',
        entityId: s,
        details: {
          scope: s,
          formId: row.form_id ?? null,
          lineKey: row.line_key ?? null,
          active: isActive,
        },
      });
      const sumRes = await c.query(
        `SELECT sc.scope, sc.prefix, sc.padding, sc.start_number, sc.next_number,
            sc.form_id, sc.line_key, sc.label, sc.active, sc.created_at, sc.updated_at,
            (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'issued') AS issued_count,
            (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'void') AS void_count
         FROM serial_scopes sc WHERE sc.scope = $1`,
        [s],
      );
      return mapScopeSummary(sumRes.rows[0]);
    });
  }

  async allocateSerial({ scope, submissionId = null, issuedBy = null }) {
    const s = normalizeScope(scope);
    return this.tx((c) => allocateIn(c, { scope: s, submissionId, issuedBy }));
  }

  async voidSerial({ scope, number, reason, voidedBy = null }) {
    const s = normalizeScope(scope);
    if (!Number.isSafeInteger(number) || number < 0) {
      throw new StorageError('Serial number must be a non-negative integer', { code: 'invalid_number', status: 400 });
    }
    const trimmed = String(reason ?? '').trim();
    if (!trimmed) throw new StorageError('A void reason is required', { code: 'reason_required', status: 400 });
    if (trimmed.length > MAX_VOID_REASON_LENGTH) {
      throw new StorageError(`Void reason must be ${MAX_VOID_REASON_LENGTH} characters or fewer`, { code: 'reason_too_long', status: 400 });
    }
    return this.tx(async (c) => {
      const existingRes = await c.query('SELECT * FROM serials WHERE scope = $1 AND number = $2 FOR UPDATE', [s, number]);
      if (!existingRes.rows.length) {
        throw new StorageError(`Serial ${s}:${number} not found`, { code: 'not_found', status: 404 });
      }
      const existing = existingRes.rows[0];
      if (existing.status === 'void') {
        throw new StorageError(`Serial ${s}:${number} is already void`, { code: 'already_void', status: 409 });
      }
      if (existing.batch_document_id != null) {
        const docRes = await c.query('SELECT status FROM batch_documents WHERE id = $1 FOR UPDATE', [existing.batch_document_id]);
        if (docRes.rows[0]?.status === 'signing') {
          throw new StorageError('Cannot void a serial while its batch document is actively being signed', {
            code: 'document_signing',
            status: 409,
          });
        }
      }
      const { rows } = await c.query(
        `UPDATE serials SET status = 'void', voided_at = now(), voided_by = $2, void_reason = $3
         WHERE id = $1 AND status = 'issued' RETURNING *`,
        [existing.id, voidedBy, trimmed],
      );
      const serial = mapSerial(rows[0]);
      let linkedSubmissionIds = [];
      if (serial.submissionId != null) {
        const voidedSubs = await c.query(
          `UPDATE submissions SET status = 'void', void_reason = $2, voided_at = now(), voided_by = $3, updated_at = now()
           WHERE (id = $1 OR parent_submission_id = $1) AND status <> 'void'
           RETURNING id`,
          [serial.submissionId, serial.voidReason, voidedBy],
        );
        linkedSubmissionIds = voidedSubs.rows.map((r) => Number(r.id)).filter((rid) => rid !== serial.submissionId);
      }
      await insertAudit(c, {
        actorUserId: voidedBy,
        action: 'serial.void',
        entityType: 'serial',
        entityId: `${s}:${serial.number}`,
        details: {
          formatted: serial.formatted,
          reason: serial.voidReason,
          ...(serial.submissionId != null ? { submissionId: serial.submissionId } : {}),
          ...(linkedSubmissionIds.length ? { linkedSubmissionIds } : {}),
          ...(serial.batchDocumentId != null ? { batchDocumentId: serial.batchDocumentId } : {}),
        },
      });
      if (serial.submissionId != null) {
        await insertAudit(c, {
          actorUserId: voidedBy,
          action: 'submission.void',
          entityType: 'submission',
          entityId: String(serial.submissionId),
          details: {
            serial: serial.formatted,
            scope: serial.scope,
            number: serial.number,
            reason: serial.voidReason,
            ...(linkedSubmissionIds.length ? { linkedSubmissionIds } : {}),
          },
        });
      }
      if (serial.batchDocumentId != null) {
        await insertAudit(c, {
          actorUserId: voidedBy,
          action: 'batch.document.serial_void',
          entityType: 'batch_document',
          entityId: String(serial.batchDocumentId),
          details: { serial: serial.formatted, scope: serial.scope, number: serial.number, reason: serial.voidReason },
        });
      }
      return serial;
    });
  }

  async listSerials({ scope }) {
    const { rows } = await this.run('SELECT * FROM serials WHERE scope = $1 ORDER BY number', [normalizeScope(scope)]);
    return rows.map(mapSerial);
  }

  async listSerialLedger({ formId = null, lineKey = null, scope = null, status = null, query = null, limit = 100, offset = 0 } = {}) {
    const cleanFormId = formId != null && String(formId).trim() !== '' ? String(formId).trim().toLowerCase() : null;
    const cleanLineKey = lineKey != null && String(lineKey).trim() !== '' ? normalizeLineKey(lineKey) : null;
    const normScope = scope != null && String(scope).trim() !== '' ? normalizeScope(scope) : null;
    const normStatus = status != null && String(status).trim() !== '' ? String(status).trim() : null;
    if (normStatus && !SERIAL_STATUSES.includes(normStatus)) {
      throw new StorageError(`Invalid serial status "${normStatus}"`, { code: 'invalid_status', status: 400 });
    }
    const cleanQuery = query != null && String(query).trim() !== '' ? String(query).trim() : null;
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 200);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const { rows } = await this.run(
      `${SERIAL_LEDGER_SELECT}
       WHERE ($1::text IS NULL OR s.scope = $1)
         AND ($2::text IS NULL OR s.status = $2)
         AND ($3::text IS NULL OR upper(s.formatted) LIKE '%' || upper($3) || '%' OR upper(s.scope) LIKE '%' || upper($3) || '%' OR upper(coalesce(sc.line_key, '')) LIKE '%' || upper($3) || '%' OR upper(coalesce(sc.label, '')) LIKE '%' || upper($3) || '%')
         AND ($4::text IS NULL OR sc.form_id = $4 OR sub.form_id = $4 OR EXISTS (SELECT 1 FROM submissions ch WHERE ch.parent_submission_id = s.submission_id AND ch.form_id = $4))
         AND ($5::text IS NULL OR sc.line_key = $5 OR (sc.line_key IS NULL AND (s.scope = $5 OR ($5 = 'default' AND s.scope = 'global'))))
       ORDER BY s.issued_at DESC, s.id DESC LIMIT $6 OFFSET $7`,
      [normScope, normStatus, cleanQuery, cleanFormId, cleanLineKey, safeLimit, safeOffset],
    );
    return rows.map(mapSerialLedger);
  }

  // Audit

  async appendAudit(entry) {
    return this.tx((c) => insertAudit(c, entry));
  }

  async verifyAuditChain() {
    const verifier = createAuditChainVerifier();
    let afterId = null;
    const chunkSize = 2000;
    while (true) {
      const { rows } = await this.run(
        `SELECT * FROM audit_log
         WHERE ($1::bigint IS NULL OR id > $1)
         ORDER BY id ASC LIMIT $2`,
        [afterId, chunkSize],
      );
      if (!rows.length) break;
      for (const row of rows) {
        if (!verifier.push(mapAudit(row))) {
          const countRes = await this.run('SELECT count(*)::int AS n FROM audit_log');
          return verifier.result(Number(countRes.rows[0].n));
        }
        afterId = row.id;
      }
      if (rows.length < chunkSize) break;
    }
    return verifier.result();
  }

  async listAudit({ entityType = null, entityId = null, limit = 200 } = {}) {
    const { rows } = await this.run(
      `SELECT * FROM audit_log
       WHERE ($1::text IS NULL OR entity_type = $1) AND ($2::text IS NULL OR entity_id = $2)
       ORDER BY id LIMIT $3`,
      [entityType, entityId == null ? null : String(entityId), limit],
    );
    return rows.map(mapAudit);
  }

  // Batch signing: signer profiles

  async createSignerProfile({ name, signaturePng = null, userId = null }) {
    const png = signaturePng ? Buffer.from(signaturePng) : null;
    const { rows } = await this.run(
      `INSERT INTO signer_profiles (name, user_id, signature_png, signature_sha256) VALUES ($1, $2, $3, $4)
       RETURNING id, user_id, name, signature_sha256, is_default, created_at, updated_at`,
      [String(name ?? '').trim(), userId, png, png && sha256(png)],
    );
    return mapSignerProfile(rows[0]);
  }

  async getSignerProfile(id) {
    const { rows } = await this.run(`${SIGNER_SELECT} WHERE id = $1`, [id]);
    return mapSignerProfile(rows[0]) || null;
  }

  async listSignerProfiles({ userId = null } = {}) {
    if (userId != null) {
      const { rows } = await this.run(
        `${SIGNER_SELECT} WHERE user_id = $1 OR user_id IS NULL ORDER BY is_default DESC, updated_at DESC, id DESC`,
        [Number(userId)],
      );
      return rows.map(mapSignerProfile);
    }
    const { rows } = await this.run(`${SIGNER_SELECT} ORDER BY is_default DESC, updated_at DESC, id DESC`);
    return rows.map(mapSignerProfile);
  }

  async getSignerSignature(id) {
    const { rows } = await this.run('SELECT signature_png FROM signer_profiles WHERE id = $1', [id]);
    return toBuffer(rows[0]?.signature_png);
  }

  async setSignerSignature(id, signaturePng) {
    const png = Buffer.from(signaturePng);
    const { rows } = await this.run(
      `UPDATE signer_profiles SET signature_png = $2, signature_sha256 = $3, updated_at = now() WHERE id = $1
       RETURNING id, user_id, name, signature_sha256, is_default, created_at, updated_at`,
      [id, png, sha256(png)],
    );
    if (!rows.length) throw notFound('Signer profile', id);
    return mapSignerProfile(rows[0]);
  }

  async getUserDefaultSignerProfile(userId) {
    const uid = Number(userId);
    if (!Number.isInteger(uid) || uid <= 0) return null;
    const { rows } = await this.run(
      `${SIGNER_SELECT} WHERE user_id = $1 AND is_default = TRUE AND signature_png IS NOT NULL LIMIT 1`,
      [uid],
    );
    return mapSignerProfile(rows[0]) || null;
  }

  async setUserDefaultSignature({ userId, name, signaturePng }) {
    const uid = Number(userId);
    if (!Number.isInteger(uid) || uid <= 0) {
      throw new StorageError('Valid userId is required', { code: 'invalid_user' });
    }
    const cleanName = String(name ?? '').trim();
    if (!cleanName || cleanName.length > 80) {
      throw new StorageError('Signer name must be 1–80 characters', { code: 'invalid_name' });
    }
    const png = Buffer.from(signaturePng);
    const digest = sha256(png);
    return this.tx(async (c) => {
      const exRes = await c.query(
        'SELECT id FROM signer_profiles WHERE user_id = $1 AND is_default = TRUE LIMIT 1 FOR UPDATE',
        [uid],
      );
      if (exRes.rows.length) {
        const { rows } = await c.query(
          `UPDATE signer_profiles
           SET name = $2, signature_png = $3, signature_sha256 = $4, updated_at = now()
           WHERE id = $1
           RETURNING id, user_id, name, signature_sha256, is_default, created_at, updated_at`,
          [exRes.rows[0].id, cleanName, png, digest],
        );
        return { profile: mapSignerProfile(rows[0]), replaced: true };
      }
      const { rows } = await c.query(
        `INSERT INTO signer_profiles (user_id, name, signature_png, signature_sha256, is_default)
         VALUES ($1, $2, $3, $4, TRUE)
         RETURNING id, user_id, name, signature_sha256, is_default, created_at, updated_at`,
        [uid, cleanName, png, digest],
      );
      return { profile: mapSignerProfile(rows[0]), replaced: false };
    });
  }

  async clearUserDefaultSignature(userId) {
    const uid = Number(userId);
    if (!Number.isInteger(uid) || uid <= 0) return { cleared: false };
    return this.tx(async (c) => {
      const res = await c.query(
        `UPDATE signer_profiles
         SET is_default = FALSE, signature_png = NULL, signature_sha256 = NULL, updated_at = now()
         WHERE user_id = $1 AND is_default = TRUE`,
        [uid],
      );
      return { cleared: Number(res.rowCount ?? 0) > 0 };
    });
  }

  // Batch signing: batches

  async createBatch({ kind = 'generic', name = null, serialEnabled = true, serialScope = '', timezone = 'UTC', createdBy = null, via = null }) {
    const cleanKind = String(kind || 'generic').trim().toLowerCase();
    const useSerial = Boolean(serialEnabled);
    const scope = useSerial ? normalizeScope(serialScope) : '';
    const cleanName = name == null || String(name).trim() === '' ? null : String(name).trim();
    return this.tx(async (c) => {
      const { rows } = await c.query(
        'INSERT INTO batches (kind, name, serial_enabled, serial_scope, timezone, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
        [cleanKind, cleanName, useSerial, scope, timezone, createdBy],
      );
      const id = Number(rows[0].id);
      await insertAudit(c, {
        actorUserId: createdBy,
        action: 'batch.create',
        entityType: 'batch',
        entityId: id,
        details: { kind: cleanKind, name: cleanName, serialEnabled: useSerial, serialScope: useSerial ? scope : null, timezone, ...(via ? { via } : {}) },
      });
      return batchIn(c, id);
    });
  }

  async renameBatch(id, name, { actorUserId = null, via = null } = {}) {
    const cleanName = name == null || String(name).trim() === '' ? null : String(name).trim();
    return this.tx(async (c) => {
      const { rows } = await c.query('SELECT name FROM batches WHERE id = $1 FOR UPDATE', [id]);
      if (!rows.length) throw notFound('Batch', id);
      await c.query('UPDATE batches SET name = $2, updated_at = now() WHERE id = $1', [id, cleanName]);
      await insertAudit(c, {
        actorUserId,
        action: 'batch.rename',
        entityType: 'batch',
        entityId: id,
        details: { previousName: rows[0].name ?? null, name: cleanName, ...(via ? { via } : {}) },
      });
      return batchIn(c, id);
    });
  }

  async getBatch(id) {
    const { rows } = await this.run(`${BATCH_SELECT} WHERE b.id = $1`, [id]);
    return mapBatch(rows[0]) || null;
  }

  async listBatches({ limit = 50 } = {}) {
    const { rows } = await this.run(`${BATCH_SELECT} ORDER BY b.id DESC LIMIT $1`, [limit]);
    return rows.map(mapBatch);
  }

  async getBatchSignature(id) {
    const { rows } = await this.run('SELECT signature_png FROM batches WHERE id = $1', [id]);
    return toBuffer(rows[0]?.signature_png);
  }

  async setBatchSigner(id, { signerProfileId = null, signerName, signaturePng, actorUserId = null }) {
    const png = Buffer.from(signaturePng);
    return this.tx(async (c) => {
      const { rowCount } = await c.query(
        `UPDATE batches SET signer_profile_id = $2, signer_name = $3, signature_png = $4, signature_sha256 = $5, updated_at = now()
         WHERE id = $1`,
        [id, signerProfileId, String(signerName).trim(), png, sha256(png)],
      );
      if (!rowCount) throw notFound('Batch', id);
      await insertAudit(c, {
        actorUserId,
        action: 'batch.signature',
        entityType: 'batch',
        entityId: id,
        details: { signerProfileId, signatureSha256: sha256(png) },
      });
      return batchIn(c, id);
    });
  }

  async setBatchPlacement(id, placement, { actorUserId = null, via = null } = {}) {
    return this.tx(async (c) => {
      const { rowCount } = await c.query('UPDATE batches SET placement = $2, updated_at = now() WHERE id = $1', [id, JSON.stringify(placement)]);
      if (!rowCount) throw notFound('Batch', id);
      await insertAudit(c, { actorUserId, action: 'batch.placement', entityType: 'batch', entityId: id, details: { placement, ...(via ? { via } : {}) } });
      return batchIn(c, id);
    });
  }

  async completeBatch(id, { completedAt = new Date().toISOString(), completedBy = null } = {}) {
    return this.tx(async (c) => {
      const existing = await c.query('SELECT id, completed_at FROM batches WHERE id = $1 FOR UPDATE', [id]);
      if (!existing.rows.length) throw notFound('Batch', id);
      if (existing.rows[0].completed_at != null) {
        return { batch: await batchIn(c, id), alreadyCompleted: true };
      }
      const { rows: [counts] } = await c.query(
        `SELECT count(*)::int AS total,
           coalesce(sum(CASE WHEN status = 'signed' THEN 1 ELSE 0 END), 0)::int AS signed,
           coalesce(sum(CASE WHEN status = 'signing' THEN 1 ELSE 0 END), 0)::int AS signing,
           coalesce(sum(CASE WHEN routing_status IN ('held', 'in_progress') THEN 1 ELSE 0 END), 0)::int AS routing
         FROM batch_documents WHERE batch_id = $1`,
        [id],
      );
      if (Number(counts.signing) > 0) {
        throw new StorageError('Wait for in-progress document signing to finish before completing this batch', {
          code: 'signing_in_progress',
          status: 409,
        });
      }
      if (Number(counts.routing) > 0) {
        throw new StorageError('Finish or send documents that are waiting on co-signers before completing this batch', {
          code: 'routing_in_progress',
          status: 409,
        });
      }
      if (Number(counts.signed) < 1) {
        throw new StorageError('Sign at least one document before completing this batch', {
          code: 'no_signed_documents',
          status: 409,
        });
      }
      await c.query(
        'UPDATE batches SET completed_at = $2::timestamptz, completed_by = $3, updated_at = now() WHERE id = $1',
        [id, String(completedAt), completedBy],
      );
      await insertAudit(c, {
        actorUserId: completedBy,
        action: 'batch.complete',
        entityType: 'batch',
        entityId: id,
        details: { signed: Number(counts.signed), total: Number(counts.total) },
      });
      return { batch: await batchIn(c, id), alreadyCompleted: false };
    });
  }

  // Batch signing: documents

  async addBatchDocument({ batchId, filename, pdf, sha256: hash, pageCount, placement = null, maxDocuments, maxTotalBytes, actorUserId = null, via = null }) {
    const bytes = Buffer.from(pdf);
    return this.tx(async (c) => {
      // Locking the batch row serializes concurrent uploads, so the limits hold.
      const batch = await c.query('SELECT id FROM batches WHERE id = $1 FOR UPDATE', [batchId]);
      if (!batch.rows.length) throw notFound('Batch', batchId);
      const { rows: [agg] } = await c.query(
        `SELECT count(*)::int AS n, coalesce(sum(original_size), 0)::bigint AS bytes, coalesce(max(position), 0)::int AS last
         FROM batch_documents WHERE batch_id = $1`,
        [batchId],
      );
      checkBatchLimits(Number(agg.n), Number(agg.bytes), bytes.length, { maxDocuments, maxTotalBytes });
      const { rows } = await c.query(
        `INSERT INTO batch_documents (batch_id, position, filename, original_sha256, original_size, original_pdf, page_count, placement)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [batchId, agg.last + 1, filename, hash, bytes.length, bytes, pageCount, placement == null ? null : JSON.stringify(placement)],
      );
      const id = Number(rows[0].id);
      await insertAudit(c, {
        actorUserId,
        action: 'batch.document.upload',
        entityType: 'batch_document',
        entityId: id,
        details: { batchId, position: agg.last + 1, sha256: hash, size: bytes.length, pageCount, ...(via ? { via } : {}) },
      });
      return docIn(c, id);
    });
  }

  async listBatchDocuments(batchId) {
    const { rows } = await this.run(`${DOC_SELECT} WHERE d.batch_id = $1 ORDER BY d.position`, [batchId]);
    return rows.map(mapBatchDocument);
  }

  async getBatchDocument(id) {
    const { rows } = await this.run(`${DOC_SELECT} WHERE d.id = $1`, [id]);
    return mapBatchDocument(rows[0]) || null;
  }

  async getBatchDocumentPdf(id, kind = 'original') {
    const column = kind === 'signed' ? 'signed_pdf' : 'original_pdf';
    const { rows } = await this.run(`SELECT ${column} AS pdf FROM batch_documents WHERE id = $1`, [id]);
    return toBuffer(rows[0]?.pdf);
  }

  async findBatchDocumentsBySignedSha256(signedSha256) {
    const hash = String(signedSha256 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return [];
    const { rows } = await this.run(
      `SELECT d.id, d.batch_id, d.position, d.filename, d.original_sha256, d.original_size, d.page_count,
          d.status, d.placement, d.claimed_at, d.signed_at, d.signer_name, d.signature_sha256, d.signature_intent, d.signed_sha256, d.last_error,
          d.created_at, d.updated_at, s.id AS serial_id, s.formatted AS serial, s.number AS serial_number, s.scope AS serial_scope,
          b.name AS batch_name, b.kind AS batch_kind, b.serial_scope AS batch_serial_scope, b.completed_at AS batch_completed_at
        FROM batch_documents d
        JOIN batches b ON b.id = d.batch_id
        LEFT JOIN serials s ON s.batch_document_id = d.id AND s.status = 'issued'
        WHERE d.signed_sha256 = $1 AND d.status = 'signed'
        ORDER BY d.id DESC
        LIMIT 10`,
      [hash],
    );
    return rows.map((r) => ({
      ...mapBatchDocument(r),
      batchName: r.batch_name ?? null,
      batchKind: r.batch_kind ?? null,
      batchSerialScope: r.batch_serial_scope ?? null,
      batchCompletedAt:
        r.batch_completed_at == null ? null : r.batch_completed_at instanceof Date ? r.batch_completed_at.toISOString() : String(r.batch_completed_at),
    }));
  }

  async setDocumentPlacement(id, placement, { actorUserId = null, via = null } = {}) {
    return this.tx(async (c) => {
      const { rowCount } = await c.query(
        `UPDATE batch_documents SET placement = $2, updated_at = now() WHERE id = $1 AND status IN ('pending', 'skipped') AND (routing_status IS NULL OR routing_status = 'cancelled')`,
        [id, placement == null ? null : JSON.stringify(placement)],
      );
      if (!rowCount) throw await unchangeable(c, id);
      await insertAudit(c, { actorUserId, action: 'batch.document.placement', entityType: 'batch_document', entityId: id, details: { placement, ...(via ? { via } : {}) } });
      return docIn(c, id);
    });
  }

  async skipBatchDocument(id, { actorUserId = null } = {}) {
    return this.tx(async (c) => {
      const { rowCount } = await c.query(
        `UPDATE batch_documents SET status = 'skipped', updated_at = now() WHERE id = $1 AND status = 'pending' AND (routing_status IS NULL OR routing_status = 'cancelled')`,
        [id],
      );
      if (!rowCount) {
        const doc = await docIn(c, id);
        if (doc.status === 'skipped') return doc;
        throw await unchangeable(c, id);
      }
      await insertAudit(c, { actorUserId, action: 'batch.document.skip', entityType: 'batch_document', entityId: id, details: {} });
      return docIn(c, id);
    });
  }

  async claimDocumentSerial({ documentId, serialEnabled = true, scope, prefix = '', padding = 5, startNumber = 1, claimedAt, staleBefore, issuedBy = null }) {
    const useSerial = Boolean(serialEnabled);
    const s = useSerial ? normalizeScope(scope) : '';
    const settings = useSerial ? validateScopeSettings({ prefix, padding, startNumber }) : null;
    return this.tx(async (c) => {
      // The row lock makes a double tap wait here, then see 'signing' or 'signed'.
      const { rows } = await c.query('SELECT status, claimed_at, routing_status FROM batch_documents WHERE id = $1 FOR UPDATE', [documentId]);
      if (!rows.length) throw notFound('Batch document', documentId);
      const { status, claimed_at: claimed, routing_status: routingStatus } = rows[0];
      if (status === 'signed') return { state: 'signed', document: await docIn(c, documentId) };
      if (routingStatus === 'held' || routingStatus === 'in_progress') {
        throw new StorageError('This document is already signed and waiting on co-signers', { code: 'routing_locked', status: 409 });
      }
      if (status === 'signing') {
        if (new Date(claimed) > new Date(staleBefore)) return { state: 'busy', document: await docIn(c, documentId) };
        if (useSerial) await voidDocumentSerialsIn(c, documentId, 'Signing was interrupted before the signed PDF was saved', issuedBy);
      }
      let serial = null;
      if (useSerial) {
        await ensureScopeIn(c, s, settings, issuedBy);
        serial = await allocateIn(c, { scope: s, issuedBy, batchDocumentId: documentId });
      }
      await c.query(
        `UPDATE batch_documents SET status = 'signing', claimed_at = $2, last_error = NULL, updated_at = now() WHERE id = $1`,
        [documentId, claimedAt],
      );
      return { state: 'claimed', serial, document: await docIn(c, documentId) };
    });
  }

  async completeDocumentSigning({
    documentId,
    serialId = null,
    signedPdf,
    signedSha256,
    signedAt,
    signerName,
    signatureSha256,
    signatureIntent = null,
    placement,
    actorUserId = null,
  }) {
    return this.tx(async (c) => {
      // Bound to the serial when serials are enabled: if a stale claim was recovered meanwhile, this fails.
      const { rowCount } =
        serialId != null
          ? await c.query(
              `UPDATE batch_documents SET status = 'signed', signed_pdf = $3, signed_sha256 = $4, signed_at = $5, signer_name = $6,
                 signature_sha256 = $7, signature_intent = $8, placement = $9, claimed_at = NULL, last_error = NULL,
                 routing_status = CASE WHEN routing_status = 'in_progress' THEN 'completed' ELSE routing_status END, updated_at = now()
               WHERE id = $1 AND status = 'signing'
                 AND EXISTS (SELECT 1 FROM serials WHERE id = $2 AND batch_document_id = $1 AND status = 'issued')`,
              [
                documentId,
                serialId,
                Buffer.from(signedPdf),
                signedSha256,
                signedAt,
                signerName,
                signatureSha256,
                signatureIntent,
                JSON.stringify(placement),
              ],
            )
          : await c.query(
              `UPDATE batch_documents SET status = 'signed', signed_pdf = $2, signed_sha256 = $3, signed_at = $4, signer_name = $5,
                 signature_sha256 = $6, signature_intent = $7, placement = $8, claimed_at = NULL, last_error = NULL,
                 routing_status = CASE WHEN routing_status = 'in_progress' THEN 'completed' ELSE routing_status END, updated_at = now()
               WHERE id = $1 AND status = 'signing'`,
              [
                documentId,
                Buffer.from(signedPdf),
                signedSha256,
                signedAt,
                signerName,
                signatureSha256,
                signatureIntent,
                JSON.stringify(placement),
              ],
            );
      if (!rowCount) throw new StorageError(`Batch document ${documentId} is no longer being signed with that serial`, { code: 'claim_lost', status: 409 });
      const doc = await docIn(c, documentId);
      await insertAudit(c, {
        actorUserId,
        action: 'batch.document.sign',
        entityType: 'batch_document',
        entityId: documentId,
        details: {
          batchId: doc.batchId,
          serial: doc.serial ?? null,
          originalSha256: doc.originalSha256,
          signedSha256,
          signatureSha256,
          ...(signatureIntent ? { signatureIntent } : {}),
          placement,
        },
      });
      return doc;
    });
  }

  async abandonDocumentSigning({ documentId, serialId = null, reason, actorUserId = null }) {
    return this.tx(async (c) => {
      const voided = serialId != null ? await voidDocumentSerialsIn(c, documentId, reason, actorUserId, serialId) : [];
      await c.query(
        `UPDATE batch_documents SET status = 'pending', claimed_at = NULL, last_error = $2, updated_at = now()
         WHERE id = $1 AND status = 'signing'`,
        [documentId, reason],
      );
      await insertAudit(c, {
        actorUserId,
        action: 'batch.document.sign_failed',
        entityType: 'batch_document',
        entityId: documentId,
        details: { reason, voided: voided.map((s) => s.formatted) },
      });
      return docIn(c, documentId);
    });
  }

  // Delivery destinations, durable outbox & download tokens

  async createDeliveryDestination({
    name,
    adapter,
    scopeType,
    formId = null,
    events = ['form.signed'],
    enabled = true,
    config = {},
    secretEncrypted = null,
    secretHint = null,
    actorUserId = null,
  }) {
    const cleanName = String(name ?? '').trim();
    if (!cleanName) throw new StorageError('Destination name is required', { code: 'invalid_destination', status: 400 });
    if (!DELIVERY_ADAPTERS.includes(adapter)) throw new StorageError(`Invalid delivery adapter "${adapter}"`, { code: 'invalid_adapter', status: 400 });
    if (!DELIVERY_SCOPE_TYPES.includes(scopeType)) throw new StorageError(`Invalid scope type "${scopeType}"`, { code: 'invalid_scope_type', status: 400 });
    const cleanFormId = formId == null || formId === '' ? null : String(formId).trim().toLowerCase();
    if (scopeType === 'form' && !cleanFormId) throw new StorageError('formId is required when scopeType is form', { code: 'invalid_scope_type', status: 400 });
    if (scopeType !== 'form' && cleanFormId) throw new StorageError('formId must be null unless scopeType is form', { code: 'invalid_scope_type', status: 400 });
    const cleanEvents = [...new Set(Array.isArray(events) ? events : [])].filter((e) => DELIVERY_EVENT_TYPES.includes(e));
    if (!cleanEvents.length) throw new StorageError('At least one valid delivery event is required', { code: 'invalid_events', status: 400 });

    return this.tx(async (c) => {
      const { rows } = await c.query(
        `INSERT INTO delivery_destinations (name, adapter, scope_type, form_id, events, enabled, config, secret_encrypted, secret_hint, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8, $9, $10, $10) RETURNING *`,
        [
          cleanName,
          adapter,
          scopeType,
          cleanFormId,
          JSON.stringify(cleanEvents),
          Boolean(enabled),
          JSON.stringify(config ?? {}),
          secretEncrypted,
          secretHint,
          actorUserId,
        ],
      );
      const row = rows[0];
      await insertAudit(c, {
        actorUserId,
        action: 'delivery.destination.create',
        entityType: 'delivery_destination',
        entityId: row.id,
        details: { adapter, scopeType, formId: cleanFormId, events: cleanEvents, enabled: Boolean(enabled) },
      });
      return mapDeliveryDestination(row);
    });
  }

  async getDeliveryDestination(id, { includeSecret = false } = {}) {
    const { rows } = await this.run('SELECT * FROM delivery_destinations WHERE id = $1', [id]);
    if (!rows.length) return null;
    return includeSecret ? mapDeliveryDestinationWithSecret(rows[0]) : mapDeliveryDestination(rows[0]);
  }

  async listDeliveryDestinations({ scopeType = null, formId = null, enabledOnly = false, eventType = null } = {}) {
    if (scopeType != null && !DELIVERY_SCOPE_TYPES.includes(scopeType)) {
      throw new StorageError(`Invalid scope type "${scopeType}"`, { code: 'invalid_scope_type', status: 400 });
    }
    const cleanFormId = formId == null || formId === '' ? null : String(formId).trim().toLowerCase();
    const { rows } = await this.run(
      `SELECT * FROM delivery_destinations
       WHERE ($1::text IS NULL OR scope_type = $1)
         AND ($2::text IS NULL OR form_id = $2)
         AND ($3::boolean = FALSE OR enabled = TRUE)
       ORDER BY id ASC`,
      [scopeType, cleanFormId, Boolean(enabledOnly)],
    );
    const mapped = rows.map(mapDeliveryDestination);
    if (!eventType) return mapped;
    return mapped.filter((d) => Array.isArray(d.events) && d.events.includes(eventType));
  }

  async updateDeliveryDestination(id, { name, enabled, events, config, secretEncrypted, secretHint, actorUserId = null } = {}) {
    return this.tx(async (c) => {
      const existing = await c.query('SELECT * FROM delivery_destinations WHERE id = $1 FOR UPDATE', [id]);
      if (!existing.rows.length) throw notFound('Delivery destination', id);
      const cur = existing.rows[0];
      const nextName = name !== undefined ? String(name ?? '').trim() : cur.name;
      if (!nextName) throw new StorageError('Destination name is required', { code: 'invalid_destination', status: 400 });
      const curEvents = typeof cur.events === 'string' ? JSON.parse(cur.events) : cur.events;
      const nextEvents =
        events !== undefined
          ? [...new Set(Array.isArray(events) ? events : [])].filter((e) => DELIVERY_EVENT_TYPES.includes(e))
          : curEvents;
      if (!nextEvents.length) throw new StorageError('At least one valid delivery event is required', { code: 'invalid_events', status: 400 });
      const nextEnabled = enabled !== undefined ? Boolean(enabled) : Boolean(cur.enabled);
      const curConfig = typeof cur.config === 'string' ? cur.config : JSON.stringify(cur.config ?? {});
      const nextConfig = config !== undefined ? JSON.stringify(config ?? {}) : curConfig;
      const nextSecret = secretEncrypted !== undefined ? secretEncrypted : cur.secret_encrypted;
      const nextHint = secretHint !== undefined ? secretHint : cur.secret_hint;

      const { rows } = await c.query(
        `UPDATE delivery_destinations
         SET name = $2, events = $3::jsonb, enabled = $4, config = $5::jsonb, secret_encrypted = $6, secret_hint = $7, updated_by = $8, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [id, nextName, JSON.stringify(nextEvents), nextEnabled, nextConfig, nextSecret, nextHint, actorUserId],
      );
      const row = rows[0];
      await insertAudit(c, {
        actorUserId,
        action: 'delivery.destination.update',
        entityType: 'delivery_destination',
        entityId: id,
        details: {
          adapter: row.adapter,
          scopeType: row.scope_type,
          formId: row.form_id ?? null,
          events: nextEvents,
          enabled: nextEnabled,
          secretRotated: secretEncrypted !== undefined,
        },
      });
      return mapDeliveryDestination(row);
    });
  }

  async deleteDeliveryDestination(id, { actorUserId = null } = {}) {
    return this.tx(async (c) => {
      const existing = await c.query('SELECT * FROM delivery_destinations WHERE id = $1 FOR UPDATE', [id]);
      if (!existing.rows.length) return false;
      const cur = existing.rows[0];
      await c.query('DELETE FROM delivery_destinations WHERE id = $1', [id]);
      await insertAudit(c, {
        actorUserId,
        action: 'delivery.destination.delete',
        entityType: 'delivery_destination',
        entityId: id,
        details: { adapter: cur.adapter, scopeType: cur.scope_type, formId: cur.form_id ?? null },
      });
      return true;
    });
  }

  async enqueueDeliveryJob({
    destinationId = null,
    destinationName,
    adapter,
    eventType,
    entityType,
    entityId = null,
    formId = null,
    idempotencyKey,
    maxAttempts = 5,
    payloadMeta = {},
    createdBy = null,
    nextAttemptAt = null,
  }) {
    const cleanKey = String(idempotencyKey ?? '').trim();
    if (!cleanKey) throw new StorageError('idempotencyKey is required', { code: 'invalid_delivery_job', status: 400 });
    const { rows } = await this.run(
      `INSERT INTO delivery_jobs (destination_id, destination_name, adapter, event_type, entity_type, entity_id, form_id, idempotency_key, max_attempts, payload_meta, created_by, next_attempt_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, COALESCE($12::timestamptz, NOW()))
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [
        destinationId,
        String(destinationName),
        adapter,
        eventType,
        entityType,
        entityId,
        formId,
        cleanKey,
        Math.max(1, Number(maxAttempts) || 5),
        JSON.stringify(payloadMeta ?? {}),
        createdBy,
        nextAttemptAt,
      ],
    );
    if (rows.length) return { job: mapDeliveryJob(rows[0]), created: true };
    const existing = await this.run('SELECT * FROM delivery_jobs WHERE idempotency_key = $1', [cleanKey]);
    return { job: mapDeliveryJob(existing.rows[0]), created: false };
  }

  async getDeliveryJob(id) {
    const { rows } = await this.run('SELECT * FROM delivery_jobs WHERE id = $1', [id]);
    return mapDeliveryJob(rows[0]) || null;
  }

  async listDeliveryJobs({ status = null, destinationId = null, adapter = null, formId = null, entityType = null, entityId = null, limit = 100, offset = 0 } = {}) {
    if (status != null && !DELIVERY_JOB_STATUSES.includes(status)) {
      throw new StorageError(`Invalid delivery status "${status}"`, { code: 'invalid_status', status: 400 });
    }
    if (adapter != null && !DELIVERY_ADAPTERS.includes(adapter)) {
      throw new StorageError(`Invalid delivery adapter "${adapter}"`, { code: 'invalid_adapter', status: 400 });
    }
    const { rows } = await this.run(
      `SELECT * FROM delivery_jobs
       WHERE ($1::text IS NULL OR status = $1)
         AND ($2::bigint IS NULL OR destination_id = $2)
         AND ($3::text IS NULL OR adapter = $3)
         AND ($4::text IS NULL OR form_id = $4)
         AND ($5::text IS NULL OR entity_type = $5)
         AND ($6::bigint IS NULL OR entity_id = $6)
       ORDER BY id DESC LIMIT $7 OFFSET $8`,
      [status, destinationId, adapter, formId, entityType, entityId, limit, offset],
    );
    return rows.map(mapDeliveryJob);
  }

  async getDeliveryJobCounts({ formId = null } = {}) {
    const { rows } = await this.run(
      `SELECT status, count(*)::int AS n FROM delivery_jobs WHERE ($1::text IS NULL OR form_id = $1) GROUP BY status`,
      [formId],
    );
    const counts = { pending: 0, processing: 0, succeeded: 0, failed: 0, dead: 0, total: 0 };
    for (const r of rows) {
      if (r.status in counts) {
        counts[r.status] = Number(r.n);
        counts.total += Number(r.n);
      }
    }
    return counts;
  }

  async claimDueDeliveryJobs({ limit = 10, workerId = 'worker', now = new Date().toISOString(), staleBefore } = {}) {
    const cap = Math.max(1, Math.min(100, Number(limit) || 10));
    const stale = staleBefore || new Date(new Date(now).getTime() - 5 * 60_000).toISOString();
    const { rows } = await this.run(
      `WITH due AS (
         SELECT id FROM delivery_jobs
         WHERE (status IN ('pending', 'failed') AND next_attempt_at <= $2::timestamptz)
            OR (status = 'processing' AND locked_at <= $3::timestamptz)
         ORDER BY next_attempt_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $1
       )
       UPDATE delivery_jobs j
       SET status = 'processing', locked_at = $2::timestamptz, locked_by = $4, attempts = j.attempts + 1, updated_at = $2::timestamptz
       FROM due
       WHERE j.id = due.id
       RETURNING j.*`,
      [cap, String(now), String(stale), String(workerId)],
    );
    return rows.map(mapDeliveryJob).sort((a, b) => a.id - b.id);
  }

  async claimDeliveryJobById(id, { workerId = 'worker', now = new Date().toISOString() } = {}) {
    const { rows } = await this.run(
      `UPDATE delivery_jobs
       SET status = 'processing', locked_at = $2::timestamptz, locked_by = $3, attempts = attempts + 1, updated_at = $2::timestamptz
       WHERE id = $1 AND status IN ('pending', 'failed')
       RETURNING *`,
      [id, String(now), String(workerId)],
    );
    return mapDeliveryJob(rows[0]) || null;
  }

  async completeDeliveryJob(id, { status, completedAt = null, nextAttemptAt = null, lastError = null, responseStatus = null, externalId = null, payloadMeta = undefined }) {
    if (!['succeeded', 'failed', 'dead'].includes(status)) {
      throw new StorageError(`Invalid completed delivery status "${status}"`, { code: 'invalid_status', status: 400 });
    }
    const { rows } = await this.run(
      `UPDATE delivery_jobs
       SET status = $2,
           completed_at = $3::timestamptz,
           next_attempt_at = COALESCE($4::timestamptz, next_attempt_at),
           locked_at = NULL,
           locked_by = NULL,
           last_error = $5,
           response_status = $6,
           external_id = COALESCE($7, external_id),
           payload_meta = COALESCE($8::jsonb, payload_meta),
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        status,
        completedAt,
        nextAttemptAt,
        lastError,
        responseStatus,
        externalId,
        payloadMeta !== undefined ? JSON.stringify(payloadMeta ?? {}) : null,
      ],
    );
    if (!rows.length) throw notFound('Delivery job', id);
    return mapDeliveryJob(rows[0]);
  }

  async retryDeliveryJob(id, { now = new Date().toISOString(), actorUserId = null } = {}) {
    return this.tx(async (c) => {
      const existing = await c.query('SELECT * FROM delivery_jobs WHERE id = $1 FOR UPDATE', [id]);
      if (!existing.rows.length) throw notFound('Delivery job', id);
      const cur = existing.rows[0];
      if (cur.status !== 'failed' && cur.status !== 'dead') {
        throw new StorageError('Only failed or dead delivery jobs can be retried', { code: 'job_not_retryable', status: 409 });
      }
      const { rows } = await c.query(
        `UPDATE delivery_jobs
         SET status = 'pending',
             next_attempt_at = $2::timestamptz,
             locked_at = NULL,
             locked_by = NULL,
             completed_at = NULL,
             last_error = NULL,
             max_attempts = GREATEST(max_attempts, attempts + 1),
             updated_at = $2::timestamptz
         WHERE id = $1
         RETURNING *`,
        [id, String(now)],
      );
      await insertAudit(c, {
        actorUserId,
        action: 'delivery.job.retry',
        entityType: 'delivery_job',
        entityId: id,
        details: { adapter: cur.adapter, eventType: cur.event_type, attempts: Number(cur.attempts) },
      });
      return mapDeliveryJob(rows[0]);
    });
  }

  async createDeliveryDownloadToken({ tokenSha256, jobId = null, entityType, entityId, expiresAt }) {
    const { rows } = await this.run(
      `INSERT INTO delivery_download_tokens (token_sha256, job_id, entity_type, entity_id, expires_at)
       VALUES ($1, $2, $3, $4, $5::timestamptz) RETURNING *`,
      [tokenSha256, jobId, entityType, entityId, String(expiresAt)],
    );
    return mapDeliveryDownloadToken(rows[0]);
  }

  async consumeDeliveryDownloadToken(tokenSha256, { now = new Date().toISOString() } = {}) {
    const { rows } = await this.run(
      `UPDATE delivery_download_tokens
       SET download_count = download_count + 1, last_downloaded_at = $2::timestamptz
       WHERE token_sha256 = $1 AND expires_at > $2::timestamptz
       RETURNING *`,
      [tokenSha256, String(now)],
    );
    return mapDeliveryDownloadToken(rows[0]) || null;
  }

  async deleteExpiredDeliveryDownloadTokens({ now = new Date().toISOString() } = {}) {
    const { rowCount } = await this.run('DELETE FROM delivery_download_tokens WHERE expires_at <= $1::timestamptz', [String(now)]);
    return Number(rowCount || 0);
  }

  // Agent invites (single-use onboarding)

  async createAgentInvite({
    codeSha256,
    codePrefix,
    scopes,
    label,
    targetUserId,
    createdByUserId = null,
    expiresAt,
    tokenExpiresInDays = null,
  }) {
    const { rows } = await this.run(
      `INSERT INTO agent_invites
         (code_sha256, code_prefix, scopes_json, label, target_user_id, created_by_user_id, expires_at, token_expires_in_days)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7::timestamptz, $8)
       RETURNING id`,
      [
        codeSha256,
        codePrefix,
        JSON.stringify(scopes),
        label,
        Number(targetUserId),
        createdByUserId != null ? Number(createdByUserId) : null,
        String(expiresAt),
        tokenExpiresInDays != null ? Number(tokenExpiresInDays) : null,
      ],
    );
    return this.getAgentInvite(rows[0].id);
  }

  async getAgentInvite(id) {
    const { rows } = await this.run(`${AGENT_INVITE_SELECT} WHERE i.id = $1`, [Number(id)]);
    return mapAgentInvite(rows[0]) || null;
  }

  async listAgentInvites({ limit = 100 } = {}) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 200);
    const { rows } = await this.run(`${AGENT_INVITE_SELECT} ORDER BY i.created_at DESC, i.id DESC LIMIT $1`, [safeLimit]);
    return rows.map(mapAgentInvite);
  }

  async revokeAgentInvite(id, revokedAt = new Date().toISOString()) {
    const numId = Number(id);
    return this.tx(async (c) => {
      const { rows } = await c.query(
        'SELECT id, consumed_at, revoked_at FROM agent_invites WHERE id = $1 FOR UPDATE',
        [numId],
      );
      if (!rows.length) throw notFound('Agent invite', numId);
      const existing = rows[0];
      if (existing.consumed_at != null) {
        throw new StorageError('Invite was already redeemed; revoke its issued API token instead', {
          code: 'already_consumed',
          status: 409,
        });
      }
      if (existing.revoked_at != null) {
        throw new StorageError('Invite has already been revoked', { code: 'already_revoked', status: 409 });
      }
      await c.query(
        'UPDATE agent_invites SET revoked_at = $2::timestamptz WHERE id = $1 AND consumed_at IS NULL AND revoked_at IS NULL',
        [numId, String(revokedAt)],
      );
      const res = await c.query(`${AGENT_INVITE_SELECT} WHERE i.id = $1`, [numId]);
      return mapAgentInvite(res.rows[0]);
    });
  }

  async redeemAgentInvite({
    codeSha256,
    now = new Date().toISOString(),
    agentName = 'AI Agent',
    tokenName,
    tokenPrefix,
    tokenSha256,
    tokenExpiresAt = null,
  }) {
    const nowIso = String(now);
    return this.tx(async (c) => {
      const claimRes = await c.query(
        `UPDATE agent_invites
         SET consumed_at = $2::timestamptz, consumed_agent_name = $3
         WHERE code_sha256 = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $2::timestamptz
         RETURNING *`,
        [codeSha256, nowIso, String(agentName || 'AI Agent').slice(0, 64)],
      );
      const claimed = claimRes.rows[0];
      if (!claimed) {
        const { rows: existingRows } = await c.query(
          'SELECT id, consumed_at, revoked_at, expires_at FROM agent_invites WHERE code_sha256 = $1',
          [codeSha256],
        );
        if (!existingRows.length) throw new StorageError('Invalid invite code', { code: 'invalid_invite', status: 401 });
        const existing = existingRows[0];
        if (existing.revoked_at != null) {
          throw new StorageError('This invite code has been revoked', { code: 'invite_revoked', status: 410 });
        }
        if (existing.consumed_at != null) {
          throw new StorageError('This invite code has already been used', { code: 'invite_consumed', status: 409 });
        }
        throw new StorageError('This invite code has expired', { code: 'invite_expired', status: 410 });
      }

      const { rows: userRows } = await c.query('SELECT * FROM users WHERE id = $1', [claimed.target_user_id]);
      const targetUser = mapUser(userRows[0]);
      if (!targetUser || !targetUser.active) {
        throw new StorageError('Target user account is inactive', { code: 'inactive_user', status: 403 });
      }

      let effectiveTokenExpiresAt = tokenExpiresAt;
      if (effectiveTokenExpiresAt == null && claimed.token_expires_in_days != null) {
        effectiveTokenExpiresAt = new Date(
          Date.parse(nowIso) + Number(claimed.token_expires_in_days) * 86_400_000,
        ).toISOString();
      }

      const scopes = typeof claimed.scopes_json === 'string' ? JSON.parse(claimed.scopes_json) : claimed.scopes_json || [];
      const finalTokenName = String(tokenName || `${claimed.label} — ${claimed.consumed_agent_name || 'AI Agent'}`).slice(0, 80);
      const { rows: tokenRows } = await c.query(
        `INSERT INTO api_tokens (user_id, name, token_prefix, token_sha256, scopes, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, $7) RETURNING *`,
        [
          targetUser.id,
          finalTokenName,
          tokenPrefix,
          tokenSha256,
          JSON.stringify(scopes),
          effectiveTokenExpiresAt,
          claimed.created_by_user_id ?? targetUser.id,
        ],
      );
      const tokenRow = tokenRows[0];
      await c.query('UPDATE agent_invites SET issued_token_id = $2 WHERE id = $1', [claimed.id, tokenRow.id]);

      await insertAudit(c, {
        actorUserId: targetUser.id,
        action: 'agent_invite.redeem',
        entityType: 'agent_invite',
        entityId: String(claimed.id),
        details: {
          codePrefix: claimed.code_prefix,
          agentName: claimed.consumed_agent_name,
          issuedTokenId: Number(tokenRow.id),
          tokenPrefix,
          scopes,
        },
      });

      const { rows: inviteRows } = await c.query(`${AGENT_INVITE_SELECT} WHERE i.id = $1`, [claimed.id]);
      return {
        invite: mapAgentInvite(inviteRows[0]),
        tokenRecord: mapApiToken({ ...tokenRow, user_email: targetUser.email, user_display_name: targetUser.displayName }),
        user: targetUser,
      };
    });
  }

  // Guest / external signer invites (single-use)

  async createGuestInvite({
    tokenSha256,
    tokenPrefix,
    formId,
    formVersion = 1,
    prefill = {},
    lockedFields = [],
    serialLine = null,
    recipientName = null,
    recipientEmail = null,
    requireEmailCode = false,
    expiresAt,
    createdByUserId = null,
  }) {
    const { rows } = await this.run(
      `INSERT INTO guest_invites
         (token_sha256, token_prefix, form_id, form_version, prefill_json, locked_fields_json, serial_line,
          recipient_name, recipient_email, require_email_code, expires_at, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10::boolean, $11::timestamptz, $12)
       RETURNING id`,
      [
        tokenSha256,
        tokenPrefix,
        String(formId).trim(),
        Math.max(1, Number(formVersion) || 1),
        JSON.stringify(prefill || {}),
        JSON.stringify(Array.isArray(lockedFields) ? lockedFields : []),
        serialLine || null,
        recipientName || null,
        recipientEmail || null,
        Boolean(requireEmailCode),
        String(expiresAt),
        createdByUserId != null ? Number(createdByUserId) : null,
      ],
    );
    const { rows: full } = await this.run(`${GUEST_INVITE_SELECT} WHERE g.id = $1`, [rows[0].id]);
    return mapGuestInvite(full[0]);
  }

  async getGuestInvite(id) {
    const { rows } = await this.run(`${GUEST_INVITE_SELECT} WHERE g.id = $1`, [Number(id)]);
    return mapGuestInvite(rows[0]) || null;
  }

  async getGuestInviteByTokenHash(tokenSha256) {
    const { rows } = await this.run(`${GUEST_INVITE_AUTH_SELECT} WHERE g.token_sha256 = $1`, [String(tokenSha256)]);
    return mapGuestInviteAuth(rows[0]) || null;
  }

  async listGuestInvites({ formId = null, createdByUserId = null, limit = 100 } = {}) {
    const cleanFormId = formId != null && String(formId).trim() !== '' ? String(formId).trim().toLowerCase() : null;
    const cleanCreator = createdByUserId != null ? Number(createdByUserId) : null;
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 200);
    const { rows } = await this.run(
      `${GUEST_INVITE_SELECT}
       WHERE ($1::text IS NULL OR g.form_id = $1)
         AND ($2::bigint IS NULL OR g.created_by_user_id = $2)
       ORDER BY g.created_at DESC, g.id DESC LIMIT $3`,
      [cleanFormId, cleanCreator, safeLimit],
    );
    return rows.map(mapGuestInvite);
  }

  async revokeGuestInvite(id, revokedAt = new Date().toISOString()) {
    const numId = Number(id);
    return this.tx(async (c) => {
      const existingRes = await c.query(
        'SELECT id, consumed_at, revoked_at FROM guest_invites WHERE id = $1 FOR UPDATE',
        [numId],
      );
      if (!existingRes.rows.length) throw notFound('Guest invite', numId);
      const existing = existingRes.rows[0];
      if (existing.consumed_at != null) {
        throw new StorageError('This guest signing link has already been completed', {
          code: 'already_consumed',
          status: 409,
        });
      }
      if (existing.revoked_at != null) {
        throw new StorageError('This guest signing link has already been revoked', {
          code: 'already_revoked',
          status: 409,
        });
      }
      await c.query(
        'UPDATE guest_invites SET revoked_at = $2::timestamptz WHERE id = $1 AND consumed_at IS NULL AND revoked_at IS NULL',
        [numId, String(revokedAt)],
      );
      const { rows } = await c.query(`${GUEST_INVITE_SELECT} WHERE g.id = $1`, [numId]);
      return mapGuestInvite(rows[0]);
    });
  }

  async setGuestInviteEmailCode({ id, emailCodeSha256, emailCodeExpiresAt }) {
    const numId = Number(id);
    return this.tx(async (c) => {
      const { rows: updated } = await c.query(
        `UPDATE guest_invites
         SET email_code_sha256 = $2, email_code_expires_at = $3::timestamptz, email_code_attempts = 0
         WHERE id = $1 AND consumed_at IS NULL AND revoked_at IS NULL
         RETURNING id`,
        [numId, String(emailCodeSha256), String(emailCodeExpiresAt)],
      );
      if (!updated.length) throw notFound('Guest invite', numId);
      const { rows } = await c.query(`${GUEST_INVITE_SELECT} WHERE g.id = $1`, [numId]);
      return mapGuestInvite(rows[0]);
    });
  }

  async recordGuestInviteEmailCodeFailure(id) {
    const numId = Number(id);
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `UPDATE guest_invites
         SET email_code_attempts = email_code_attempts + 1
         WHERE id = $1 AND consumed_at IS NULL AND revoked_at IS NULL
         RETURNING email_code_attempts`,
        [numId],
      );
      return rows.length ? Number(rows[0].email_code_attempts) : null;
    });
  }

  async claimGuestInvite({ tokenSha256, now = new Date().toISOString(), signerName, emailVerifiedAt = null }) {
    const nowIso = String(now);
    const cleanSigner = String(signerName || '').trim().slice(0, 120);
    return this.tx(async (c) => {
      const claimRes = await c.query(
        `UPDATE guest_invites
         SET consumed_at = $2::timestamptz,
             signer_name = $3,
             email_verified_at = COALESCE(email_verified_at, $4::timestamptz)
         WHERE token_sha256 = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $2::timestamptz
         RETURNING id`,
        [String(tokenSha256), nowIso, cleanSigner, emailVerifiedAt ? String(emailVerifiedAt) : null],
      );
      const claimed = claimRes.rows[0];
      if (!claimed) {
        const { rows: existingRows } = await c.query(
          'SELECT id, consumed_at, revoked_at, expires_at FROM guest_invites WHERE token_sha256 = $1',
          [String(tokenSha256)],
        );
        if (!existingRows.length) throw new StorageError('Invalid guest signing link', { code: 'invalid_invite', status: 404 });
        const existing = existingRows[0];
        if (existing.revoked_at != null) {
          throw new StorageError('This guest signing link has been revoked', { code: 'invite_revoked', status: 410 });
        }
        if (existing.consumed_at != null) {
          throw new StorageError('This form has already been completed and signed', {
            code: 'invite_consumed',
            status: 409,
          });
        }
        throw new StorageError('This guest signing link has expired', { code: 'invite_expired', status: 410 });
      }
      const { rows } = await c.query(`${GUEST_INVITE_SELECT} WHERE g.id = $1`, [claimed.id]);
      return mapGuestInvite(rows[0]);
    });
  }

  async linkGuestInviteSubmission({ id, submissionId }) {
    const numId = Number(id);
    return this.tx(async (c) => {
      const { rows: updated } = await c.query(
        'UPDATE guest_invites SET submission_id = $2 WHERE id = $1 RETURNING id',
        [numId, Number(submissionId)],
      );
      if (!updated.length) throw notFound('Guest invite', numId);
      const { rows } = await c.query(`${GUEST_INVITE_SELECT} WHERE g.id = $1`, [numId]);
      return mapGuestInvite(rows[0]);
    });
  }

  async releaseGuestInviteClaim({ id, consumedAt }) {
    const numId = Number(id);
    return this.tx(async (c) => {
      await c.query(
        `UPDATE guest_invites
         SET consumed_at = NULL, signer_name = NULL
         WHERE id = $1 AND consumed_at = $2::timestamptz AND submission_id IS NULL`,
        [numId, String(consumedAt)],
      );
    });
  }

  // Password reset tokens (single-use, expiring)

  async createPasswordResetToken({
    userId,
    tokenSha256,
    expiresAt,
    requestedIp = null,
    nowIso = new Date().toISOString(),
  }) {
    const uid = Number(userId);
    const now = String(nowIso);
    return this.tx(async (c) => {
      await c.query(
        `UPDATE password_reset_tokens
         SET revoked_at = $2::timestamptz
         WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [uid, now],
      );
      const { rows } = await c.query(
        `INSERT INTO password_reset_tokens (user_id, token_sha256, expires_at, requested_ip, created_at)
         VALUES ($1, $2, $3::timestamptz, $4, $5::timestamptz)
         RETURNING *`,
        [uid, String(tokenSha256), String(expiresAt), requestedIp ? String(requestedIp).slice(0, 64) : null, now],
      );
      const inserted = rows[0];
      await insertAudit(c, {
        actorUserId: uid,
        action: 'auth.password_reset_requested',
        entityType: 'user',
        entityId: String(uid),
        details: { tokenId: Number(inserted.id), expiresAt: String(expiresAt) },
      });
      return mapPasswordResetToken(inserted);
    });
  }

  async getPasswordResetTokenByHash(tokenSha256) {
    const { rows } = await this.run(`${PASSWORD_RESET_JOIN_SELECT} WHERE p.token_sha256 = $1`, [String(tokenSha256)]);
    if (!rows.length) return null;
    return { token: mapPasswordResetToken(rows[0]), user: mapUser(mapJoinedUser(rows[0])) };
  }

  async consumePasswordResetToken({
    tokenSha256,
    newPasswordHash,
    nowIso = new Date().toISOString(),
  }) {
    const now = String(nowIso);
    const nowMs = new Date(now).getTime();
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `${PASSWORD_RESET_JOIN_SELECT} WHERE p.token_sha256 = $1 FOR UPDATE OF p`,
        [String(tokenSha256)],
      );
      const row = rows[0];
      if (
        !row ||
        row.used_at != null ||
        row.revoked_at != null ||
        !row.u_active ||
        new Date(row.expires_at).getTime() <= nowMs
      ) {
        throw new StorageError('Reset link is invalid or has expired', {
          code: 'invalid_reset_token',
          status: 400,
        });
      }
      await c.query(
        'UPDATE password_reset_tokens SET used_at = $2::timestamptz WHERE id = $1 AND used_at IS NULL',
        [row.id, now],
      );
      await c.query(
        `UPDATE password_reset_tokens
         SET revoked_at = $2::timestamptz
         WHERE user_id = $1 AND id <> $3 AND used_at IS NULL AND revoked_at IS NULL`,
        [row.user_id, now, row.id],
      );
      const { rows: userRows } = await c.query(
        'UPDATE users SET password_hash = $2, updated_at = $3::timestamptz WHERE id = $1 RETURNING *',
        [row.user_id, newPasswordHash, now],
      );
      await c.query('DELETE FROM sessions WHERE user_id = $1', [row.user_id]);
      await insertAudit(c, {
        actorUserId: Number(row.user_id),
        action: 'user.password_reset',
        entityType: 'user',
        entityId: String(row.user_id),
        details: { tokenId: Number(row.id) },
      });
      return mapUser(userRows[0]);
    });
  }

  // First-boot admin welcome claim tokens (single-use, expiring)

  async createAdminClaimToken({
    recipientEmail,
    recipientName = null,
    tokenSha256,
    expiresAt,
    reason = 'first_boot',
    nowIso = new Date().toISOString(),
  }) {
    const cleanEmail = String(recipientEmail ?? '').trim();
    const cleanName = recipientName ? String(recipientName).trim() : null;
    const now = String(nowIso || new Date().toISOString());
    return this.tx(async (c) => {
      const countRes = await c.query('SELECT count(*)::int AS n FROM users');
      if (Number(countRes.rows[0].n) > 0) {
        throw new StorageError('Administrator seat has already been claimed', { code: 'already_claimed', status: 409 });
      }
      await c.query(
        'UPDATE admin_claim_tokens SET revoked_at = $1::timestamptz WHERE used_at IS NULL AND revoked_at IS NULL',
        [now],
      );
      const { rows } = await c.query(
        `INSERT INTO admin_claim_tokens (recipient_email, recipient_name, token_sha256, expires_at, reason, created_at)
         VALUES ($1, $2, $3, $4::timestamptz, $5, $6::timestamptz)
         RETURNING *`,
        [cleanEmail, cleanName, String(tokenSha256), String(expiresAt), reason ? String(reason).slice(0, 200) : null, now],
      );
      return mapAdminClaimToken(rows[0]);
    });
  }

  async markAdminClaimTokenSent({
    id,
    sentAt = new Date().toISOString(),
    auditAction = 'admin.welcome_sent',
    recipientEmail,
    expiresAt,
    reason = null,
  }) {
    const tokenId = Number(id);
    const sentIso = String(sentAt || new Date().toISOString());
    return this.tx(async (c) => {
      const { rows } = await c.query(
        'UPDATE admin_claim_tokens SET sent_at = $2::timestamptz WHERE id = $1 RETURNING *',
        [tokenId, sentIso],
      );
      if (!rows.length) throw notFound('Admin claim token', tokenId);
      const updated = rows[0];
      await insertAudit(c, {
        actorUserId: null,
        action: auditAction,
        entityType: 'admin_claim',
        entityId: String(tokenId),
        details: {
          recipient: String(recipientEmail ?? updated.recipient_email),
          expiresAt: String(expiresAt ?? updated.expires_at),
          ...(reason ? { reason: String(reason).slice(0, 200) } : {}),
        },
      });
      return mapAdminClaimToken(updated);
    });
  }

  async revokeAdminClaimToken(id, nowIso = new Date().toISOString()) {
    const { rowCount } = await this.run(
      'UPDATE admin_claim_tokens SET revoked_at = $2::timestamptz WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL',
      [Number(id), String(nowIso || new Date().toISOString())],
    );
    return Number(rowCount || 0) > 0;
  }

  async hasAnyAdminClaimToken() {
    const { rows } = await this.run(
      'SELECT 1 AS ok FROM admin_claim_tokens WHERE sent_at IS NOT NULL OR (used_at IS NULL AND revoked_at IS NULL) LIMIT 1',
    );
    return rows.length > 0;
  }

  async hasSentAdminClaimToken() {
    const { rows } = await this.run('SELECT 1 AS ok FROM admin_claim_tokens WHERE sent_at IS NOT NULL LIMIT 1');
    return rows.length > 0;
  }

  async getActiveAdminClaimTokenByHash(tokenSha256, nowIso = new Date().toISOString()) {
    const { rows } = await this.run('SELECT * FROM admin_claim_tokens WHERE token_sha256 = $1', [String(tokenSha256)]);
    const row = rows[0];
    if (!row || row.used_at != null || row.revoked_at != null) return null;
    const nowMs = new Date(String(nowIso || new Date().toISOString())).getTime();
    if (new Date(row.expires_at).getTime() <= nowMs) return null;
    return mapAdminClaimToken(row);
  }

  // Uploaded PDF co-signer routing (#97)

  async replaceDocumentCosigners(documentId, cosigners, { actorUserId = null, via = null } = {}) {
    const id = Number(documentId);
    const list = Array.isArray(cosigners) ? cosigners : [];
    return this.tx(async (c) => {
      const { rows } = await c.query('SELECT id, status, routing_status FROM batch_documents WHERE id = $1 FOR UPDATE', [id]);
      if (!rows.length) throw notFound('Batch document', id);
      if (rows[0].status === 'signed') throw new StorageError(`Document ${id} is already signed`, { code: 'already_signed', status: 409 });
      if (rows[0].routing_status === 'in_progress') {
        throw new StorageError('Co-signers cannot be changed after the document has been sent', { code: 'routing_locked', status: 409 });
      }
      await c.query(`DELETE FROM batch_guest_invites WHERE document_id = $1 AND consumed_at IS NULL`, [id]);
      await c.query(`DELETE FROM batch_document_signers WHERE document_id = $1 AND kind = 'guest'`, [id]);
      let stage = 1;
      for (const item of list) {
        await c.query(
          `INSERT INTO batch_document_signers
             (document_id, stage_index, kind, status, recipient_name, recipient_email, require_email_code, placement)
           VALUES ($1, $2, 'guest', 'waiting', $3, $4, $5, $6::jsonb)`,
          [id, stage, item.recipientName || null, item.recipientEmail || null, Boolean(item.requireEmailCode), JSON.stringify(item.placement)],
        );
        stage += 1;
      }
      await c.query(
        `UPDATE batch_documents SET stage_count = $2, current_stage_index = 0, routing_status = CASE WHEN routing_status = 'held' THEN 'held' ELSE NULL END, updated_at = now() WHERE id = $1`,
        [id, 1 + list.length],
      );
      await insertAudit(c, {
        actorUserId,
        action: 'batch.document.cosigners',
        entityType: 'batch_document',
        entityId: id,
        details: { count: list.length, emails: list.map((item) => item.recipientEmail).filter(Boolean), ...(via ? { via } : {}) },
      });
      const listed = await c.query(`${BATCH_DOCUMENT_SIGNER_SELECT} WHERE document_id = $1 ORDER BY stage_index`, [id]);
      return listed.rows.map(mapBatchDocumentSigner);
    });
  }

  async listDocumentSigners(documentId) {
    const { rows } = await this.run(`${BATCH_DOCUMENT_SIGNER_SELECT} WHERE document_id = $1 ORDER BY stage_index`, [Number(documentId)]);
    return rows.map(mapBatchDocumentSigner);
  }

  async getDocumentSigner(id) {
    const { rows } = await this.run(`${BATCH_DOCUMENT_SIGNER_SELECT} WHERE id = $1`, [Number(id)]);
    return mapBatchDocumentSigner(rows[0]) || null;
  }

  async getDocumentSignerSignature(id) {
    const { rows } = await this.run('SELECT signature_png FROM batch_document_signers WHERE id = $1', [Number(id)]);
    return toBuffer(rows[0]?.signature_png);
  }

  async getDocumentRoutingPdf(documentId) {
    const { rows } = await this.run('SELECT routing_pdf FROM batch_documents WHERE id = $1', [Number(documentId)]);
    return toBuffer(rows[0]?.routing_pdf);
  }

  async beginDocumentRouting({
    documentId,
    serialId = null,
    routingPdf,
    routingSha256,
    signedAt,
    signerName,
    signerUserId = null,
    signatureSha256,
    signatureIntent = null,
    signaturePng,
    placement,
    dateText,
    stageHash,
    actorUserId = null,
    hold = false,
  }) {
    return this.tx(async (c) => {
      const guests = await c.query(`SELECT count(*)::int AS n FROM batch_document_signers WHERE document_id = $1 AND kind = 'guest' AND status = 'waiting'`, [documentId]);
      if (!hold && Number(guests.rows[0].n) < 1) throw new StorageError('Add at least one co-signer before routing', { code: 'no_cosigners', status: 409 });
      const routingStatus = hold && Number(guests.rows[0].n) < 1 ? 'held' : 'in_progress';
      const stageIndex = routingStatus === 'held' ? 0 : 1;
      const { rowCount } =
        serialId != null
          ? await c.query(
              `UPDATE batch_documents SET status = 'pending', claimed_at = NULL, last_error = NULL,
                 routing_status = $8, current_stage_index = $9, routing_pdf = $2, routing_sha256 = $3,
                 placement = $4::jsonb, signer_name = $5, signature_sha256 = $6, signature_intent = $7, updated_at = now()
               WHERE id = $1 AND status = 'signing'
                 AND EXISTS (SELECT 1 FROM serials WHERE id = $10 AND batch_document_id = $1 AND status = 'issued')`,
              [documentId, Buffer.from(routingPdf), routingSha256, JSON.stringify(placement), signerName, signatureSha256, signatureIntent, routingStatus, stageIndex, serialId],
            )
          : await c.query(
              `UPDATE batch_documents SET status = 'pending', claimed_at = NULL, last_error = NULL,
                 routing_status = $8, current_stage_index = $9, routing_pdf = $2, routing_sha256 = $3,
                 placement = $4::jsonb, signer_name = $5, signature_sha256 = $6, signature_intent = $7, updated_at = now()
               WHERE id = $1 AND status = 'signing'`,
              [documentId, Buffer.from(routingPdf), routingSha256, JSON.stringify(placement), signerName, signatureSha256, signatureIntent, routingStatus, stageIndex],
            );
      if (!rowCount) throw new StorageError(`Batch document ${documentId} is no longer being signed`, { code: 'claim_lost', status: 409 });
      await c.query(`DELETE FROM batch_document_signers WHERE document_id = $1 AND stage_index = 0`, [documentId]);
      await c.query(
        `INSERT INTO batch_document_signers
           (document_id, stage_index, kind, status, recipient_name, placement, signer_name, signer_user_id, signed_at,
            signature_intent, signature_sha256, signature_png, date_text, prev_hash, stage_hash, pdf_sha256, signed_pdf)
         VALUES ($1, 0, 'workspace', 'signed', $2, $3::jsonb, $2, $4, $5::timestamptz, $6, $7, $8, $9, NULL, $10, $11, $12)`,
        [
          documentId,
          signerName,
          JSON.stringify(placement),
          signerUserId,
          signedAt,
          signatureIntent,
          signatureSha256,
          Buffer.from(signaturePng),
          dateText,
          stageHash,
          routingSha256,
          Buffer.from(routingPdf),
        ],
      );
      if (routingStatus === 'in_progress') {
        await c.query(`UPDATE batch_document_signers SET status = 'pending', updated_at = now() WHERE document_id = $1 AND stage_index = 1`, [documentId]);
      }
      const doc = await docIn(c, documentId);
      await insertAudit(c, {
        actorUserId,
        action: 'batch.document.route',
        entityType: 'batch_document',
        entityId: documentId,
        details: {
          batchId: doc.batchId,
          serial: doc.serial ?? null,
          signerName,
          signatureSha256,
          routingSha256,
          stageCount: doc.stageCount,
          ...(signatureIntent ? { signatureIntent } : {}),
          placement,
        },
      });
      return doc;
    });
  }

  async recordDocumentSignerSignature({
    documentId,
    signerId,
    expectedStageIndex,
    signerName,
    signedAt,
    signatureIntent = null,
    signatureSha256,
    signaturePng,
    dateText,
    prevHash = null,
    stageHash,
    pdfSha256,
    signedPdf,
    nextStageIndex = null,
    actorUserId = null,
    auditDetails = {},
  }) {
    return this.tx(async (c) => {
      const { rows } = await c.query('SELECT id, routing_status, current_stage_index, status FROM batch_documents WHERE id = $1 FOR UPDATE', [documentId]);
      if (!rows.length) throw notFound('Batch document', documentId);
      if (rows[0].routing_status !== 'in_progress' || Number(rows[0].current_stage_index) !== Number(expectedStageIndex)) {
        throw new StorageError('This document is no longer waiting for that signer', { code: 'stale_stage', status: 409 });
      }
      const updated = await c.query(
        `UPDATE batch_document_signers SET status = 'signed', signer_name = $2, signed_at = $3::timestamptz, signature_intent = $4,
           signature_sha256 = $5, signature_png = $6, date_text = $7, prev_hash = $8, stage_hash = $9, pdf_sha256 = $10, signed_pdf = $11, updated_at = now()
         WHERE id = $1 AND document_id = $12 AND stage_index = $13 AND status = 'pending'`,
        [
          signerId,
          signerName,
          signedAt,
          signatureIntent,
          signatureSha256,
          Buffer.from(signaturePng),
          dateText,
          prevHash,
          stageHash,
          pdfSha256,
          Buffer.from(signedPdf),
          documentId,
          expectedStageIndex,
        ],
      );
      if (!updated.rowCount) throw new StorageError('This signer stage is no longer pending', { code: 'stale_stage', status: 409 });
      if (nextStageIndex != null) {
        await c.query(
          `UPDATE batch_documents SET current_stage_index = $2, routing_pdf = $3, routing_sha256 = $4, updated_at = now() WHERE id = $1`,
          [documentId, nextStageIndex, Buffer.from(signedPdf), pdfSha256],
        );
        await c.query(`UPDATE batch_document_signers SET status = 'pending', updated_at = now() WHERE document_id = $1 AND stage_index = $2`, [documentId, nextStageIndex]);
      } else {
        await c.query(`UPDATE batch_documents SET routing_pdf = $2, routing_sha256 = $3, updated_at = now() WHERE id = $1`, [
          documentId,
          Buffer.from(signedPdf),
          pdfSha256,
        ]);
      }
      await insertAudit(c, {
        actorUserId,
        action: 'batch.document.cosigner_sign',
        entityType: 'batch_document',
        entityId: documentId,
        details: { stageIndex: expectedStageIndex, signerName, signatureSha256, pdfSha256, stageHash, ...auditDetails },
      });
      const signer = await c.query(`${BATCH_DOCUMENT_SIGNER_SELECT} WHERE id = $1`, [signerId]);
      return { document: await docIn(c, documentId), signer: mapBatchDocumentSigner(signer.rows[0]) };
    });
  }

  async reopenDocumentSigner(signerId) {
    await this.run(
      `UPDATE batch_document_signers SET status = 'pending', updated_at = now() WHERE id = $1 AND status IN ('revoked', 'expired', 'waiting')`,
      [Number(signerId)],
    );
    return this.getDocumentSigner(signerId);
  }

  async startDocumentRouting(documentId) {
    return this.tx(async (c) => {
      const { rows } = await c.query('SELECT id, routing_status, status FROM batch_documents WHERE id = $1 FOR UPDATE', [Number(documentId)]);
      if (!rows.length) throw notFound('Batch document', documentId);
      if (rows[0].routing_status !== 'held' || rows[0].status !== 'pending') {
        throw new StorageError('Sign your part before sending this document on', { code: 'not_held', status: 409 });
      }
      const guests = await c.query(`SELECT count(*)::int AS n FROM batch_document_signers WHERE document_id = $1 AND kind = 'guest' AND status = 'waiting'`, [documentId]);
      if (Number(guests.rows[0].n) < 1) throw new StorageError('Add at least one co-signer before sending', { code: 'no_cosigners', status: 409 });
      await c.query(`UPDATE batch_documents SET routing_status = 'in_progress', current_stage_index = 1, updated_at = now() WHERE id = $1`, [documentId]);
      await c.query(`UPDATE batch_document_signers SET status = 'pending', updated_at = now() WHERE document_id = $1 AND stage_index = 1`, [documentId]);
      return docIn(c, documentId);
    });
  }

  async claimRoutedDocumentFinal(documentId) {
    return this.tx(async (c) => {
      const { rowCount } = await c.query(
        `UPDATE batch_documents SET status = 'signing', claimed_at = now(), updated_at = now()
         WHERE id = $1 AND routing_status IN ('held', 'in_progress') AND status = 'pending'`,
        [Number(documentId)],
      );
      if (!rowCount) {
        const doc = await docIn(c, documentId);
        if (doc.status === 'signed') return { state: 'signed', document: doc };
        throw new StorageError(`Document ${documentId} is not ready to finalize`, { code: 'busy', status: 409 });
      }
      return { state: 'claimed', document: await docIn(c, documentId) };
    });
  }

  async releaseRoutedDocumentFinalClaim(documentId) {
    await this.run(
      `UPDATE batch_documents SET status = 'pending', claimed_at = NULL, updated_at = now()
       WHERE id = $1 AND status = 'signing' AND routing_status IN ('held', 'in_progress')`,
      [Number(documentId)],
    );
  }

  async cancelDocumentRouting(documentId, { actorUserId = null, reason = 'cancelled' } = {}) {
    return this.tx(async (c) => {
      const { rows } = await c.query('SELECT id, routing_status, status FROM batch_documents WHERE id = $1 FOR UPDATE', [documentId]);
      if (!rows.length) throw notFound('Batch document', documentId);
      if (rows[0].status === 'signed') throw new StorageError(`Document ${documentId} is already signed`, { code: 'already_signed', status: 409 });
      if (rows[0].routing_status !== 'in_progress' && rows[0].routing_status !== 'held') {
        throw new StorageError('This document is not waiting on co-signers', { code: 'not_routing', status: 409 });
      }
      const guests = await c.query(
        `SELECT recipient_name, recipient_email, require_email_code, placement FROM batch_document_signers
         WHERE document_id = $1 AND kind = 'guest' ORDER BY stage_index`,
        [documentId],
      );
      await c.query(`DELETE FROM batch_guest_invites WHERE document_id = $1`, [documentId]);
      await c.query(`DELETE FROM batch_document_signers WHERE document_id = $1`, [documentId]);
      let stage = 1;
      for (const guest of guests.rows) {
        await c.query(
          `INSERT INTO batch_document_signers
             (document_id, stage_index, kind, status, recipient_name, recipient_email, require_email_code, placement)
           VALUES ($1, $2, 'guest', 'waiting', $3, $4, $5, $6::jsonb)`,
          [documentId, stage, guest.recipient_name, guest.recipient_email, Boolean(guest.require_email_code), JSON.stringify(guest.placement)],
        );
        stage += 1;
      }
      await c.query(
        `UPDATE batch_documents SET routing_status = 'cancelled', routing_pdf = NULL, routing_sha256 = NULL, current_stage_index = 0, status = 'pending', claimed_at = NULL, updated_at = now() WHERE id = $1`,
        [documentId],
      );
      await insertAudit(c, {
        actorUserId,
        action: 'batch.document.route_cancel',
        entityType: 'batch_document',
        entityId: documentId,
        details: { reason },
      });
      return docIn(c, documentId);
    });
  }

  async createBatchGuestInvite({
    tokenSha256,
    tokenPrefix,
    documentId,
    signerId,
    recipientName = null,
    recipientEmail = null,
    requireEmailCode = false,
    expiresAt,
    createdByUserId = null,
  }) {
    const { rows } = await this.run(
      `INSERT INTO batch_guest_invites
         (token_sha256, token_prefix, document_id, signer_id, recipient_name, recipient_email, require_email_code, expires_at, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9) RETURNING id`,
      [
        tokenSha256,
        tokenPrefix,
        Number(documentId),
        Number(signerId),
        recipientName || null,
        recipientEmail || null,
        Boolean(requireEmailCode),
        String(expiresAt),
        createdByUserId != null ? Number(createdByUserId) : null,
      ],
    );
    const { rows: full } = await this.run(`${BATCH_GUEST_INVITE_SELECT} WHERE g.id = $1`, [rows[0].id]);
    return mapBatchGuestInvite(full[0]);
  }

  async getBatchGuestInvite(id) {
    const { rows } = await this.run(`${BATCH_GUEST_INVITE_SELECT} WHERE g.id = $1`, [Number(id)]);
    return mapBatchGuestInvite(rows[0]) || null;
  }

  async getBatchGuestInviteByTokenHash(tokenSha256) {
    const { rows } = await this.run(`${BATCH_GUEST_INVITE_AUTH_SELECT} WHERE g.token_sha256 = $1`, [String(tokenSha256)]);
    return mapBatchGuestInviteAuth(rows[0]) || null;
  }

  async listBatchGuestInvites({ documentId = null, limit = 100 } = {}) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 200);
    const { rows } = await this.run(
      `${BATCH_GUEST_INVITE_SELECT}
       WHERE ($1::bigint IS NULL OR g.document_id = $1)
       ORDER BY g.created_at DESC, g.id DESC LIMIT $2`,
      [documentId != null ? Number(documentId) : null, safeLimit],
    );
    return rows.map(mapBatchGuestInvite);
  }

  async revokeBatchGuestInvite(id, revokedAt = new Date().toISOString()) {
    const numId = Number(id);
    return this.tx(async (c) => {
      const existingRes = await c.query('SELECT id, consumed_at, revoked_at, signer_id FROM batch_guest_invites WHERE id = $1 FOR UPDATE', [numId]);
      if (!existingRes.rows.length) throw notFound('Guest invite', numId);
      const existing = existingRes.rows[0];
      if (existing.consumed_at != null) throw new StorageError('This guest signing link has already been completed', { code: 'already_consumed', status: 409 });
      if (existing.revoked_at != null) throw new StorageError('This guest signing link has already been revoked', { code: 'already_revoked', status: 409 });
      await c.query('UPDATE batch_guest_invites SET revoked_at = $2::timestamptz WHERE id = $1 AND consumed_at IS NULL AND revoked_at IS NULL', [numId, String(revokedAt)]);
      await c.query(`UPDATE batch_document_signers SET status = 'revoked', updated_at = now() WHERE id = $1 AND status = 'pending'`, [existing.signer_id]);
      const { rows } = await c.query(`${BATCH_GUEST_INVITE_SELECT} WHERE g.id = $1`, [numId]);
      return mapBatchGuestInvite(rows[0]);
    });
  }

  async setBatchGuestInviteEmailCode({ id, emailCodeSha256, emailCodeExpiresAt }) {
    const numId = Number(id);
    return this.tx(async (c) => {
      const { rows: updated } = await c.query(
        `UPDATE batch_guest_invites SET email_code_sha256 = $2, email_code_expires_at = $3::timestamptz, email_code_attempts = 0
         WHERE id = $1 AND consumed_at IS NULL AND revoked_at IS NULL RETURNING id`,
        [numId, String(emailCodeSha256), String(emailCodeExpiresAt)],
      );
      if (!updated.length) throw notFound('Guest invite', numId);
      const { rows } = await c.query(`${BATCH_GUEST_INVITE_SELECT} WHERE g.id = $1`, [numId]);
      return mapBatchGuestInvite(rows[0]);
    });
  }

  async recordBatchGuestInviteEmailCodeFailure(id) {
    const { rows } = await this.run(
      `UPDATE batch_guest_invites SET email_code_attempts = email_code_attempts + 1
       WHERE id = $1 AND consumed_at IS NULL AND revoked_at IS NULL RETURNING email_code_attempts`,
      [Number(id)],
    );
    return rows.length ? Number(rows[0].email_code_attempts) : null;
  }

  async claimBatchGuestInvite({ tokenSha256, now = new Date().toISOString(), signerName, emailVerifiedAt = null }) {
    const nowIso = String(now);
    return this.tx(async (c) => {
      const claimRes = await c.query(
        `UPDATE batch_guest_invites
         SET consumed_at = $2::timestamptz, signer_name = $3, email_verified_at = COALESCE(email_verified_at, $4::timestamptz)
         WHERE token_sha256 = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $2::timestamptz
         RETURNING id`,
        [String(tokenSha256), nowIso, String(signerName || '').trim().slice(0, 120), emailVerifiedAt ? String(emailVerifiedAt) : null],
      );
      if (!claimRes.rows.length) {
        const { rows: existingRows } = await c.query('SELECT id, consumed_at, revoked_at, expires_at FROM batch_guest_invites WHERE token_sha256 = $1', [String(tokenSha256)]);
        if (!existingRows.length) throw new StorageError('Invalid guest signing link', { code: 'invalid_invite', status: 404 });
        const existing = existingRows[0];
        if (existing.revoked_at != null) throw new StorageError('This guest signing link has been revoked', { code: 'invite_revoked', status: 410 });
        if (existing.consumed_at != null) throw new StorageError('This document has already been signed with this link', { code: 'invite_consumed', status: 409 });
        throw new StorageError('This guest signing link has expired', { code: 'invite_expired', status: 410 });
      }
      const { rows } = await c.query(`${BATCH_GUEST_INVITE_SELECT} WHERE g.id = $1`, [claimRes.rows[0].id]);
      return mapBatchGuestInvite(rows[0]);
    });
  }

  async releaseBatchGuestInviteClaim({ id, consumedAt }) {
    await this.run(`UPDATE batch_guest_invites SET consumed_at = NULL, signer_name = NULL WHERE id = $1 AND consumed_at = $2::timestamptz`, [
      Number(id),
      String(consumedAt),
    ]);
  }

  async findBatchDocumentsByStagePdfSha256(pdfSha256) {
    const hash = String(pdfSha256 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return [];
    const { rows } = await this.run(
      `SELECT d.id FROM batch_document_signers s JOIN batch_documents d ON d.id = s.document_id
       WHERE s.pdf_sha256 = $1 OR d.routing_sha256 = $1 ORDER BY d.id DESC LIMIT 10`,
      [hash],
    );
    const out = [];
    for (const r of rows) {
      const doc = await this.getBatchDocument(r.id);
      if (doc) out.push(doc);
    }
    return out;
  }

  async verifyBatchDocumentStageChain(documentId) {
    const doc = await this.getBatchDocument(documentId);
    if (!doc) throw notFound('Batch document', documentId);
    return verifyBatchDocumentStageChain(doc, await this.listDocumentSigners(documentId));
  }

  async run(sql, params) {
    try {
      return await this.pool.query(sql, params);
    } catch (err) {
      throw translateError(err);
    }
  }
}

async function lockSubmission(c, id) {
  const { rows } = await c.query(
    'SELECT id, form_id, status, tail, data, stage_count, current_stage_index, current_stage_id, parent_submission_id FROM submissions WHERE id = $1 FOR UPDATE',
    [id],
  );
  if (!rows.length) throw notFound('Submission', id);
  return rows[0];
}

async function lockSubmissionWithRoot(c, id) {
  const { rows } = await c.query('SELECT parent_submission_id FROM submissions WHERE id = $1', [id]);
  if (!rows.length) throw notFound('Submission', id);
  const parentId = rows[0].parent_submission_id != null ? Number(rows[0].parent_submission_id) : null;
  if (parentId != null) {
    const root = await lockSubmission(c, parentId);
    const target = await lockSubmission(c, id);
    return { target, root };
  }
  const target = await lockSubmission(c, id);
  return { target, root: target };
}

async function submissionIn(c, id) {
  const { rows } = await c.query(`${SUBMISSION_SELECT} WHERE s.id = $1`, [id]);
  return mapSubmission(rows[0]);
}

async function ensureScopeIn(c, s, settings, actorUserId, { formId = null, lineKey = null, label = '' } = {}) {
  const cleanFormId = formId ? String(formId).trim().toLowerCase() : null;
  const cleanLineKey = lineKey != null ? normalizeLineKey(lineKey) : null;
  const cleanLabel = String(label ?? '').trim().slice(0, 80);
  const created = await c.query(
    `INSERT INTO serial_scopes (scope, prefix, padding, start_number, next_number, form_id, line_key, label, active)
     VALUES ($1, $2, $3, $4, $4, $5, $6, $7, TRUE) ON CONFLICT (scope) DO NOTHING RETURNING *`,
    [s, settings.prefix, settings.padding, settings.startNumber, cleanFormId, cleanLineKey, cleanLabel],
  );
  if (!created.rows.length) {
    const { rows } = await c.query('SELECT * FROM serial_scopes WHERE scope = $1', [s]);
    return mapScope(rows[0]);
  }
  const result = mapScope(created.rows[0]);
  await insertAudit(c, {
    actorUserId,
    action: 'serial_scope.create',
    entityType: 'serial_scope',
    entityId: s,
    details: {
      ...result,
      ...(cleanFormId ? { formId: cleanFormId } : {}),
      ...(cleanLineKey ? { lineKey: cleanLineKey } : {}),
      ...(cleanLabel ? { label: cleanLabel } : {}),
    },
  });
  return result;
}

async function allocateIn(c, { scope: s, submissionId = null, issuedBy = null, batchDocumentId = null }) {
  // Row lock on the counter serializes allocators; rollback leaves no gap.
  const counter = await c.query(
    `UPDATE serial_scopes SET next_number = next_number + 1, updated_at = now()
     WHERE scope = $1
     RETURNING next_number - 1 AS number, prefix, padding`,
    [s],
  );
  if (!counter.rows.length) throw scopeNotFound(s);
  const { number, prefix, padding } = counter.rows[0];
  const { rows } = await c.query(
    `INSERT INTO serials (scope, number, formatted, submission_id, issued_by, batch_document_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [s, number, formatSerial(prefix, Number(padding), Number(number)), submissionId, issuedBy, batchDocumentId],
  );
  const serial = mapSerial(rows[0]);
  await insertAudit(c, {
    actorUserId: issuedBy,
    action: 'serial.issue',
    entityType: 'serial',
    entityId: `${s}:${serial.number}`,
    details: { formatted: serial.formatted, submissionId, ...(batchDocumentId ? { batchDocumentId } : {}) },
  });
  return serial;
}

/** Void the document's issued serial (or only `serialId`, when given), with an audit row each. */
async function voidDocumentSerialsIn(c, documentId, reason, voidedBy, serialId = null) {
  const { rows } = await c.query(
    `UPDATE serials SET status = 'void', voided_at = now(), voided_by = $2, void_reason = $3
     WHERE batch_document_id = $1 AND status = 'issued' AND ($4::bigint IS NULL OR id = $4) RETURNING *`,
    [documentId, voidedBy, reason, serialId],
  );
  const voided = rows.map(mapSerial);
  for (const serial of voided) {
    await insertAudit(c, {
      actorUserId: voidedBy,
      action: 'serial.void',
      entityType: 'serial',
      entityId: `${serial.scope}:${serial.number}`,
      details: { formatted: serial.formatted, reason, batchDocumentId: documentId },
    });
  }
  return voided;
}

async function batchIn(db, id) {
  const { rows } = await db.query(`${BATCH_SELECT} WHERE b.id = $1`, [id]);
  if (!rows.length) throw notFound('Batch', id);
  return mapBatch(rows[0]);
}

async function docIn(db, id) {
  const { rows } = await db.query(`${DOC_SELECT} WHERE d.id = $1`, [id]);
  if (!rows.length) throw notFound('Batch document', id);
  return mapBatchDocument(rows[0]);
}

async function unchangeable(c, id) {
  const doc = await docIn(c, id);
  return doc.status === 'signed'
    ? new StorageError(`Document ${id} is already signed`, { code: 'already_signed', status: 409 })
    : new StorageError(`Document ${id} is being signed`, { code: 'busy', status: 409 });
}

async function insertAudit(db, { actorUserId = null, action, entityType, entityId = null, details = {} }) {
  if (!action || !entityType) throw new StorageError('audit entries need action and entityType', { code: 'invalid_audit' });
  const prev = await db.query('SELECT entry_hash FROM audit_log ORDER BY id DESC LIMIT 1');
  const prevHash = prev.rows[0]?.entry_hash ?? null;
  const rec = prepareAuditRecord({ prevHash, actorUserId, action, entityType, entityId, details });
  const { rows } = await db.query(
    `INSERT INTO audit_log (occurred_at, actor_user_id, action, entity_type, entity_id, details, prev_hash, entry_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [rec.occurredAt, rec.actorId, rec.action, rec.entityType, rec.entityIdStr, rec.detailsJson, rec.prevHash, rec.entryHash],
  );
  return mapAudit(rows[0]);
}

function assertStatus(status) {
  if (!SUBMISSION_STATUSES.includes(status)) throw new StorageError(`Invalid status "${status}"`, { code: 'invalid_status' });
}

function translateError(err) {
  if (err instanceof StorageError) return err;
  if (err.code === '23505') return Object.assign(new StorageError(err.detail || err.message, { code: 'unique_violation', status: 409 }), { cause: err });
  if (err.code === '23000') return Object.assign(new StorageError(err.message, { code: 'integrity_violation', status: 409 }), { cause: err });
  return err;
}

function quoteIdent(name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe schema name "${name}"`);
  return name;
}
