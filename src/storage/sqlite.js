import { mkdirSync } from 'node:fs';
import path from 'node:path';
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

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/**
 * Local dev / test repository on node:sqlite. Same interface and invariants as
 * PostgresRepository; used only when DATABASE_URL is unset.
 */
export class SqliteRepository {
  /** @param {{ dbPath?: string, DatabaseSync: typeof import('node:sqlite').DatabaseSync }} opts */
  constructor({ dbPath = ':memory:', DatabaseSync }) {
    this.dialect = 'sqlite';
    if (dbPath !== ':memory:') mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
  }

  static async open(opts = {}) {
    const { DatabaseSync } = await import('node:sqlite');
    return new SqliteRepository({ ...opts, DatabaseSync });
  }

  /** Raw SQL escape hatch for tests and maintenance scripts; returns rows. */
  async _raw(sql, params = []) {
    return this.wrap(() => this.db.prepare(sql).all(...params));
  }

  /** BEGIN IMMEDIATE takes the write lock up front, so allocation can't interleave. */
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw translateError(err);
    }
  }

  wrap(fn) {
    try {
      return fn();
    } catch (err) {
      throw translateError(err);
    }
  }

  get(sql, ...params) {
    return this.db.prepare(sql).get(...params);
  }

  all(sql, ...params) {
    return this.db.prepare(sql).all(...params);
  }

  async migrate() {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version TEXT PRIMARY KEY,
         applied_at TEXT NOT NULL DEFAULT (${NOW})
       )`,
    );
    const done = new Set(this.all('SELECT version FROM schema_migrations').map((r) => r.version));
    const applied = [];
    for (const m of loadMigrations('sqlite')) {
      if (done.has(m.version)) continue;
      // Table rebuilds (SQLite cannot alter CHECK constraints) opt in with a marker
      // comment: foreign keys must be OFF, and PRAGMA foreign_keys is a no-op inside a
      // transaction, so toggle it around the transaction and re-verify before commit.
      const rebuild = m.sql.includes('sqlite:rebuild-foreign-keys');
      try {
        if (rebuild) this.db.exec('PRAGMA foreign_keys = OFF');
        this.tx(() => {
          this.db.exec(m.sql);
          this.db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(m.version);
          if (rebuild) {
            const violations = this.all('PRAGMA foreign_key_check');
            if (violations.length) throw new Error(`foreign key violations after rebuild: ${JSON.stringify(violations.slice(0, 3))}`);
          }
        });
      } catch (err) {
        throw new Error(`Migration ${m.version} failed: ${err.message}`);
      } finally {
        if (rebuild) this.db.exec('PRAGMA foreign_keys = ON');
      }
      applied.push(m.version);
    }
    return applied;
  }

  async close() {
    if (this.db.isOpen) this.db.close();
  }

  // Workspace roles & users, sessions & API tokens

  defaultUserRoleSync() {
    const pilot = this.get("SELECT slug FROM workspace_roles WHERE slug = 'pilot'");
    if (pilot) return pilot.slug;
    const signer = this.get("SELECT slug FROM workspace_roles WHERE slug <> 'admin' AND can_sign = 1 ORDER BY sort_order ASC, lower(label) ASC LIMIT 1");
    if (signer) return signer.slug;
    const fallback = this.get("SELECT slug FROM workspace_roles WHERE slug <> 'admin' ORDER BY sort_order ASC, lower(label) ASC LIMIT 1");
    return fallback ? fallback.slug : 'viewer';
  }

  roleExistsSync(slug) {
    return Boolean(this.get('SELECT 1 AS ok FROM workspace_roles WHERE slug = ?', slug));
  }

  async listWorkspaceRoles() {
    return this.all(
      `SELECT r.*, (SELECT count(*) FROM users u WHERE u.role = r.slug) AS user_count
       FROM workspace_roles r
       ORDER BY r.sort_order ASC, lower(r.label) ASC, r.slug ASC`,
    ).map(mapWorkspaceRole);
  }

  async getWorkspaceRole(slug) {
    const clean = normalizeRoleSlug(slug);
    if (!clean) return null;
    const row = this.get(
      `SELECT r.*, (SELECT count(*) FROM users u WHERE u.role = r.slug) AS user_count
       FROM workspace_roles r
       WHERE r.slug = ?`,
      clean,
    );
    return mapWorkspaceRole(row) || null;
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
    return this.tx(() => {
      const count = Number(this.get('SELECT count(*) AS n FROM workspace_roles').n);
      if (count >= MAX_WORKSPACE_ROLES) {
        throw new StorageError(`Workspace role limit of ${MAX_WORKSPACE_ROLES} reached`, { code: 'too_many_roles' });
      }
      const row = this.get(
        `INSERT INTO workspace_roles (slug, label, can_sign, is_system, sort_order)
         VALUES (?, ?, ?, 0, ?)
         RETURNING *, 0 AS user_count`,
        cleanSlug,
        labelCheck.value,
        canSign ? 1 : 0,
        cleanSort,
      );
      return mapWorkspaceRole(row);
    });
  }

  async updateWorkspaceRole(slug, { newSlug, label, canSign, sortOrder } = {}) {
    const currentSlug = normalizeRoleSlug(slug);
    return this.tx(() => {
      const existingRow = this.get(
        `SELECT r.*, (SELECT count(*) FROM users u WHERE u.role = r.slug) AS user_count
         FROM workspace_roles r WHERE r.slug = ?`,
        currentSlug,
      );
      if (!existingRow) throw notFound('Role', slug);
      const existing = mapWorkspaceRole(existingRow);
      if (existing.isSystem) {
        throw new StorageError(`System role "${existing.slug}" cannot be modified`, { code: 'system_role_immutable' });
      }

      const targetSlug = newSlug !== undefined && newSlug !== null ? normalizeRoleSlug(newSlug) : existing.slug;
      if (!isValidRoleSlug(targetSlug)) {
        throw new StorageError('Role slug must start with a lowercase letter and contain only a–z, 0–9, hyphens, or underscores (max 40 chars)', {
          code: 'invalid_role_slug',
        });
      }
      if (targetSlug !== existing.slug && this.roleExistsSync(targetSlug)) {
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

      this.db
        .prepare(
          `UPDATE workspace_roles
           SET slug = ?, label = ?, can_sign = ?, sort_order = ?, updated_at = ${NOW}
           WHERE slug = ?`,
        )
        .run(targetSlug, nextLabel, nextCanSign ? 1 : 0, nextSortOrder, existing.slug);

      let migratedUsers = 0;
      if (targetSlug !== existing.slug) {
        const info = this.db
          .prepare(`UPDATE users SET role = ?, updated_at = ${NOW} WHERE role = ?`)
          .run(targetSlug, existing.slug);
        migratedUsers = Number(info.changes ?? 0);

        const selfRegRow = this.get("SELECT value FROM app_settings WHERE key = 'auth.self_registration'");
        if (selfRegRow) {
          const updatedSelfReg = rewriteSelfRegSetting(JSON.parse(selfRegRow.value), {
            fromSlug: existing.slug,
            toSlug: targetSlug,
          });
          if (updatedSelfReg) {
            this.db
              .prepare(`UPDATE app_settings SET value = ?, updated_at = ${NOW} WHERE key = 'auth.self_registration'`)
              .run(JSON.stringify(updatedSelfReg));
          }
        }

        const stageRow = this.get("SELECT value FROM app_settings WHERE key = 'org.stage_roles'");
        if (stageRow) {
          const updatedStage = rewriteStageRoleOverridesSetting(JSON.parse(stageRow.value), {
            fromSlug: existing.slug,
            toSlug: targetSlug,
          });
          if (updatedStage) {
            this.db
              .prepare(`UPDATE app_settings SET value = ?, updated_at = ${NOW} WHERE key = 'org.stage_roles'`)
              .run(JSON.stringify(updatedStage));
          }
        }
      }

      if (!nextCanSign && existing.canSign) {
        const stageRow = this.get("SELECT value FROM app_settings WHERE key = 'org.stage_roles'");
        if (stageRow) {
          const updatedStage = rewriteStageRoleOverridesSetting(JSON.parse(stageRow.value), {
            fromSlug: targetSlug,
            remove: true,
          });
          if (updatedStage) {
            this.db
              .prepare(`UPDATE app_settings SET value = ?, updated_at = ${NOW} WHERE key = 'org.stage_roles'`)
              .run(JSON.stringify(updatedStage));
          }
        }
      }

      const updatedRow = this.get(
        `SELECT r.*, (SELECT count(*) FROM users u WHERE u.role = r.slug) AS user_count
         FROM workspace_roles r WHERE r.slug = ?`,
        targetSlug,
      );
      return {
        role: mapWorkspaceRole(updatedRow),
        previous: existing,
        migratedUsers,
      };
    });
  }

  async deleteWorkspaceRole(slug, { reassignTo = null } = {}) {
    const cleanSlug = normalizeRoleSlug(slug);
    return this.tx(() => {
      const existingRow = this.get(
        `SELECT r.*, (SELECT count(*) FROM users u WHERE u.role = r.slug) AS user_count
         FROM workspace_roles r WHERE r.slug = ?`,
        cleanSlug,
      );
      if (!existingRow) throw notFound('Role', slug);
      const existing = mapWorkspaceRole(existingRow);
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
        const targetRow = this.get('SELECT * FROM workspace_roles WHERE slug = ?', cleanReassign);
        if (!targetRow) {
          throw new StorageError(`Replacement role "${cleanReassign}" not found`, { code: 'invalid_role' });
        }
        targetRole = mapWorkspaceRole(targetRow);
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
        this.db
          .prepare(`UPDATE users SET role = ?, updated_at = ${NOW} WHERE role = ?`)
          .run(targetRole.slug, existing.slug);
      }

      const selfRegRow = this.get("SELECT value FROM app_settings WHERE key = 'auth.self_registration'");
      if (selfRegRow) {
        const updatedSelfReg = rewriteSelfRegSetting(JSON.parse(selfRegRow.value), {
          fromSlug: existing.slug,
          toSlug: targetRole ? targetRole.slug : 'viewer',
        });
        if (updatedSelfReg) {
          this.db
            .prepare(`UPDATE app_settings SET value = ?, updated_at = ${NOW} WHERE key = 'auth.self_registration'`)
            .run(JSON.stringify(updatedSelfReg));
        }
      }

      const stageRow = this.get("SELECT value FROM app_settings WHERE key = 'org.stage_roles'");
      if (stageRow) {
        const updatedStage = rewriteStageRoleOverridesSetting(JSON.parse(stageRow.value), {
          fromSlug: existing.slug,
          remove: true,
          replacementSlug: targetRole && targetRole.canSign ? targetRole.slug : null,
        });
        if (updatedStage) {
          this.db
            .prepare(`UPDATE app_settings SET value = ?, updated_at = ${NOW} WHERE key = 'org.stage_roles'`)
            .run(JSON.stringify(updatedStage));
        }
      }

      this.db.prepare('DELETE FROM workspace_roles WHERE slug = ?').run(existing.slug);
      return {
        deleted: existing,
        reassignedUsers: userCount,
        reassignTo: userCount > 0 && targetRole ? targetRole.slug : null,
      };
    });
  }

  async createUser({ email, displayName, role, passwordHash = null, pinHash = null, active = true }) {
    const cleanRole = role === undefined ? this.defaultUserRoleSync() : normalizeRoleSlug(role);
    if (!this.roleExistsSync(cleanRole)) throw new StorageError(`Invalid role "${role}"`, { code: 'invalid_role' });
    return this.wrap(() =>
      mapUser(
        this.get(
          'INSERT INTO users (email, display_name, role, password_hash, pin_hash, active) VALUES (?, ?, ?, ?, ?, ?) RETURNING *',
          String(email).trim(),
          displayName,
          cleanRole,
          passwordHash,
          pinHash,
          active ? 1 : 0,
        ),
      ),
    );
  }

  async getUser(id) {
    return mapUser(this.get('SELECT * FROM users WHERE id = ?', id)) || null;
  }

  async getUserByEmail(email) {
    return mapUser(this.get('SELECT * FROM users WHERE lower(email) = lower(?)', String(email).trim())) || null;
  }

  async listUsers() {
    return this.all('SELECT * FROM users ORDER BY id').map(mapUser);
  }

  async countUsers() {
    return Number(this.get('SELECT count(*) AS n FROM users').n);
  }

  async getUserAuth(id) {
    return mapUserAuth(this.get('SELECT * FROM users WHERE id = ?', id)) || null;
  }

  async getUserAuthByEmail(email) {
    return mapUserAuth(this.get('SELECT * FROM users WHERE lower(email) = lower(?)', String(email).trim())) || null;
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
    const params = [];
    for (const [k, col] of Object.entries(map)) {
      if (fields[k] === undefined) continue;
      let val = fields[k];
      if (k === 'role') {
        val = normalizeRoleSlug(val);
        if (!this.roleExistsSync(val)) {
          throw new StorageError(`Invalid role "${fields[k]}"`, { code: 'invalid_role' });
        }
      }
      sets.push(`${col} = ?`);
      params.push(k === 'active' ? (val ? 1 : 0) : val);
    }
    sets.push(`updated_at = ${NOW}`);
    params.push(id);
    const row = this.wrap(() => this.get(`UPDATE users SET ${sets.join(', ')} WHERE id = ? RETURNING *`, ...params));
    if (!row) throw notFound('User', id);
    return mapUser(row);
  }

  async createSession({ tokenSha256, userId, expiresAt, userAgent = null, ipAddress = null, mfaVerified = false }) {
    return this.wrap(() =>
      mapSession(
        this.get(
          `INSERT INTO sessions (token_sha256, user_id, expires_at, user_agent, ip_address, mfa_verified)
           VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
          tokenSha256,
          userId,
          expiresAt,
          userAgent,
          ipAddress,
          mfaVerified ? 1 : 0,
        ),
      ),
    );
  }

  async getSessionByTokenHash(tokenSha256) {
    const row = this.get(
      `SELECT ${SESSION_USER_JOIN_COLUMNS} FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_sha256 = ?`,
      tokenSha256,
    );
    if (!row) return null;
    return { session: mapSession(row), user: mapUser(mapJoinedUser(row)) };
  }

  async touchSession(id, lastSeenAt = new Date().toISOString()) {
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(lastSeenAt, id);
  }

  async setSessionBatchPinVerified(id, verifiedAt = new Date().toISOString()) {
    const row = this.wrap(() => this.get('UPDATE sessions SET batch_pin_verified_at = ? WHERE id = ? RETURNING *', verifiedAt, id));
    if (!row) throw notFound('Session', id);
    return mapSession(row);
  }

  async clearUserBatchPinSessions(userId) {
    this.db.prepare('UPDATE sessions SET batch_pin_verified_at = NULL WHERE user_id = ?').run(userId);
  }

  async deleteSession(id) {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  async deleteSessionByTokenHash(tokenSha256) {
    this.db.prepare('DELETE FROM sessions WHERE token_sha256 = ?').run(tokenSha256);
  }

  async deleteUserSessions(userId) {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  async deleteExpiredSessions(nowIso = new Date().toISOString()) {
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso);
  }

  async createApiToken({ userId, name, tokenPrefix, tokenSha256, scopes, expiresAt = null, createdBy = null }) {
    return this.wrap(() =>
      mapApiToken(
        this.get(
          `INSERT INTO api_tokens (user_id, name, token_prefix, token_sha256, scopes, expires_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          userId,
          name,
          tokenPrefix,
          tokenSha256,
          JSON.stringify(scopes),
          expiresAt,
          createdBy,
        ),
      ),
    );
  }

  async getApiTokenByHash(tokenSha256) {
    const row = this.get(
      `SELECT ${TOKEN_USER_JOIN_COLUMNS} FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_sha256 = ?`,
      tokenSha256,
    );
    if (!row) return null;
    return { token: mapApiToken(row), user: mapUser(mapJoinedUser(row)) };
  }

  async listApiTokens({ userId = null } = {}) {
    return this.all(
      `SELECT t.id, t.user_id, t.name, t.token_prefix, t.scopes, t.expires_at, t.revoked_at, t.last_used_at, t.created_by, t.created_at,
              u.email AS user_email, u.display_name AS user_display_name
       FROM api_tokens t JOIN users u ON u.id = t.user_id
       WHERE (?1 IS NULL OR t.user_id = ?1)
       ORDER BY t.id DESC`,
      userId,
    ).map(mapApiToken);
  }

  async revokeApiToken(id, revokedAt = new Date().toISOString()) {
    const row = this.wrap(() =>
      this.get('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? RETURNING *', revokedAt, id),
    );
    if (!row) throw notFound('API token', id);
    return mapApiToken(row);
  }

  async touchApiToken(id, lastUsedAt = new Date().toISOString()) {
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(lastUsedAt, id);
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
    return this.tx(() => {
      const existing = Number(this.get('SELECT count(*) AS n FROM users').n);
      if (existing > 0) {
        throw new StorageError('Administrator seat has already been claimed', { code: 'already_claimed', status: 409 });
      }
      if (enableEmailMfa || (verifyEmailProofOnly && claimEmailProofSha256)) {
        const proofRow = claimEmailProofSha256
          ? this.get(
              `SELECT * FROM mfa_email_codes WHERE proof_sha256 = ? AND purpose = 'claim_verify'`,
              String(claimEmailProofSha256),
            )
          : null;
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
        const updProof = this.db
          .prepare('UPDATE mfa_email_codes SET proof_used_at = ?2 WHERE id = ?1 AND proof_used_at IS NULL')
          .run(proofRow.id, now);
        if (!updProof.changes) {
          throw new StorageError('Email verification expired or has already been used', {
            code: 'invalid_email_proof',
            status: 400,
          });
        }
      }
      let consumedTokenId = null;
      if (claimTokenSha256) {
        const tokenRow = this.get('SELECT * FROM admin_claim_tokens WHERE token_sha256 = ?', String(claimTokenSha256));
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
        const upd = this.db
          .prepare('UPDATE admin_claim_tokens SET used_at = ?2 WHERE id = ?1 AND used_at IS NULL AND revoked_at IS NULL')
          .run(tokenRow.id, now);
        if (!upd.changes) {
          throw new StorageError('Setup link or code is invalid or has expired', {
            code: 'invalid_claim_token',
            status: 403,
          });
        }
        consumedTokenId = Number(tokenRow.id);
        this.db
          .prepare('UPDATE admin_claim_tokens SET revoked_at = ?2 WHERE id <> ?1 AND used_at IS NULL AND revoked_at IS NULL')
          .run(consumedTokenId, now);
      } else {
        this.db
          .prepare('UPDATE admin_claim_tokens SET revoked_at = ?1 WHERE used_at IS NULL AND revoked_at IS NULL')
          .run(now);
      }
      const user = mapUser(
        this.get(
          `INSERT INTO users (email, display_name, role, password_hash, pin_hash, active, mfa_email_enabled)
           VALUES (?, ?, 'admin', ?, ?, 1, ?) RETURNING *`,
          cleanEmail,
          displayName,
          passwordHash,
          pinHash,
          enableEmailMfa ? 1 : 0,
        ),
      );
      const resolvedRecoveryHashes =
        enableEmailMfa && typeof hashRecoveryCodes === 'function'
          ? hashRecoveryCodes(user.id)
          : recoveryCodeHashes;
      if (enableEmailMfa && Array.isArray(resolvedRecoveryHashes) && resolvedRecoveryHashes.length) {
        const insCode = this.db.prepare('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES (?, ?)');
        for (const h of resolvedRecoveryHashes) insCode.run(user.id, h);
      }
      this.insertAudit({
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
    const { changes } = this.db
      .prepare('UPDATE sessions SET mfa_pending = ?, mfa_pending_expires = ? WHERE id = ?')
      .run(encryptedSecret, expiresAt, sessionId);
    if (!changes) throw notFound('Session', sessionId);
  }

  async getSessionMfaPending(sessionId) {
    const row = this.get('SELECT mfa_pending, mfa_pending_expires FROM sessions WHERE id = ?', sessionId);
    if (!row) return null;
    return {
      mfaPending: row.mfa_pending ?? null,
      mfaPendingExpires: row.mfa_pending_expires ?? null,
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
    return this.tx(() => {
      const updated = this.get(
        `UPDATE users SET mfa_secret = ?, mfa_counter = ?, updated_at = ${NOW}
         WHERE id = ? AND mfa_secret IS NULL RETURNING *`,
        encryptedSecret,
        counter,
        userId,
      );
      if (!updated) {
        const exists = this.get('SELECT id, mfa_secret FROM users WHERE id = ?', userId);
        if (!exists) throw notFound('User', userId);
        throw new StorageError('TOTP authenticator is already enrolled for this user', { code: 'already_enrolled', status: 409 });
      }

      if (allowAdditional) {
        this.insertAudit({
          actorUserId: userId,
          action: 'mfa.method_add',
          entityType: 'user',
          entityId: String(userId),
          details: { method: 'totp' },
        });
        return { user: mapUser(updated), session: null };
      }

      this.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(userId);
      const insCode = this.db.prepare('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES (?, ?)');
      for (const h of recoveryCodeHashes) insCode.run(userId, h);

      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      const session = mapSession(
        this.get(
          `INSERT INTO sessions (token_sha256, user_id, mfa_verified, expires_at, user_agent, ip_address)
           VALUES (?, ?, 1, ?, ?, ?) RETURNING *`,
          newTokenSha256,
          userId,
          newExpiresAt,
          userAgent,
          ipAddress,
        ),
      );
      this.insertAudit({
        actorUserId: userId,
        action: 'mfa.enroll',
        entityType: 'user',
        entityId: String(userId),
        details: { method: 'totp', sessionId: session.id, previousSessionId: sessionId, recoveryCodesCount: recoveryCodeHashes.length },
      });
      return { user: mapUser(updated), session };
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
    return this.tx(() => {
      if (counter !== null) {
        const cRes = this.db
          .prepare(`UPDATE users SET mfa_counter = ?, updated_at = ${NOW} WHERE id = ? AND mfa_counter < ?`)
          .run(counter, userId, counter);
        if (!cRes.changes) {
          throw new StorageError('Verification code has already been used; wait for the next code', { code: 'totp_replay', status: 401 });
        }
      }
      if (passkeyId != null && passkeySignCount != null) {
        this.db
          .prepare('UPDATE mfa_passkeys SET sign_count = ?, last_used_at = ? WHERE id = ? AND user_id = ?')
          .run(Number(passkeySignCount), usedAt, passkeyId, userId);
      }
      if (recoveryCodeHash !== null) {
        const rRes = this.db
          .prepare('UPDATE mfa_recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL')
          .run(usedAt, userId, recoveryCodeHash);
        if (!rRes.changes) {
          throw new StorageError('Invalid or already-used recovery code', { code: 'invalid_recovery_code', status: 401 });
        }
      }

      const del = this.db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(sessionId, userId);
      if (!del.changes) {
        throw new StorageError('Session expired or invalidated', { code: 'session_invalid', status: 401 });
      }

      if (lastLoginAt !== null) {
        this.db.prepare(`UPDATE users SET last_login_at = ?, updated_at = ${NOW} WHERE id = ?`).run(lastLoginAt, userId);
      }

      const userRow = this.get('SELECT * FROM users WHERE id = ?', userId);
      if (!userRow) throw notFound('User', userId);

      const session = mapSession(
        this.get(
          `INSERT INTO sessions (token_sha256, user_id, mfa_verified, expires_at, user_agent, ip_address)
           VALUES (?, ?, 1, ?, ?, ?) RETURNING *`,
          newTokenSha256,
          userId,
          newExpiresAt,
          userAgent,
          ipAddress,
        ),
      );
      const remainingRecoveryCodes = Number(
        this.get('SELECT count(*) AS n FROM mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL', userId).n,
      );
      this.insertAudit({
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
      return { user: mapUser(userRow), session, remainingRecoveryCodes };
    });
  }

  async replaceRecoveryCodes({ userId, counter = null, recoveryCodeHashes, actorUserId = userId }) {
    return this.tx(() => {
      if (counter !== null) {
        const cRes = this.db
          .prepare(`UPDATE users SET mfa_counter = ?, updated_at = ${NOW} WHERE id = ? AND mfa_secret IS NOT NULL AND mfa_counter < ?`)
          .run(counter, userId, counter);
        if (!cRes.changes) {
          throw new StorageError('Verification code has already been used; wait for the next code', { code: 'totp_replay', status: 401 });
        }
      } else {
        const u = this.get(
          'SELECT id FROM users WHERE id = ? AND (mfa_secret IS NOT NULL OR mfa_email_enabled = 1 OR mfa_passkey_count > 0)',
          userId,
        );
        if (!u) throw new StorageError('MFA is not enabled on this account', { code: 'mfa_not_enabled', status: 400 });
      }
      this.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(userId);
      const ins = this.db.prepare('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES (?, ?)');
      for (const h of recoveryCodeHashes) ins.run(userId, h);
      this.insertAudit({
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
    return Number(this.get('SELECT count(*) AS n FROM mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL', userId).n);
  }

  async revokeUserApiTokens(userId, revokedAt = new Date().toISOString()) {
    const res = this.db
      .prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?')
      .run(revokedAt, userId);
    return Number(res.changes || 0);
  }

  async disableUserMfa({ userId, counter = null, actorUserId = userId, revokedAt = new Date().toISOString() }) {
    return this.tx(() => {
      if (counter !== null) {
        const cRes = this.db
          .prepare(
            `UPDATE users SET mfa_counter = ?, mfa_secret = NULL, updated_at = ${NOW}
             WHERE id = ? AND mfa_secret IS NOT NULL AND mfa_counter < ?`,
          )
          .run(counter, userId, counter);
        if (!cRes.changes) {
          throw new StorageError('Verification code has already been used; wait for the next code', { code: 'totp_replay', status: 401 });
        }
      }
      const row = this.get(
        `UPDATE users SET mfa_secret = NULL, mfa_counter = -1, mfa_email_enabled = 0, mfa_passkey_count = 0, updated_at = ${NOW}
         WHERE id = ? RETURNING *`,
        userId,
      );
      if (!row) throw notFound('User', userId);
      this.db.prepare('DELETE FROM mfa_passkeys WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM mfa_email_codes WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM mfa_webauthn_challenges WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      this.db.prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(revokedAt, userId);
      this.insertAudit({
        actorUserId,
        action: 'mfa.disable',
        entityType: 'user',
        entityId: String(userId),
        details: {},
      });
      return mapUser(row);
    });
  }

  async operatorResetMfa({ userId, reason, demoteRole = null, revokedAt = new Date().toISOString() }) {
    const cleanDemote = demoteRole == null ? this.defaultUserRoleSync() : normalizeRoleSlug(demoteRole);
    if (!this.roleExistsSync(cleanDemote) || cleanDemote === 'admin') {
      throw new StorageError(`Invalid demote role "${demoteRole}"`, { code: 'invalid_role' });
    }
    return this.tx(() => {
      const existing = this.get('SELECT * FROM users WHERE id = ?', userId);
      if (!existing) throw notFound('User', userId);
      const nextRole = existing.role === 'admin' ? cleanDemote : existing.role;
      const row = this.get(
        `UPDATE users SET mfa_secret = NULL, mfa_counter = -1, mfa_email_enabled = 0, mfa_passkey_count = 0, role = ?, updated_at = ${NOW}
         WHERE id = ? RETURNING *`,
        nextRole,
        userId,
      );
      this.db.prepare('DELETE FROM mfa_passkeys WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM mfa_email_codes WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM mfa_webauthn_challenges WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      this.db.prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(revokedAt, userId);
      this.insertAudit({
        actorUserId: null,
        action: 'operator.reset_mfa',
        entityType: 'user',
        entityId: String(userId),
        details: { via: 'operator_cli', reason, previousRole: existing.role, newRole: nextRole },
      });
      return mapUser(row);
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
    return this.tx(() => {
      if (userId != null) {
        this.db
          .prepare('UPDATE mfa_email_codes SET revoked_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL AND revoked_at IS NULL')
          .run(nowIso, userId, purpose);
      } else {
        this.db
          .prepare(
            'UPDATE mfa_email_codes SET revoked_at = ? WHERE lower(email) = lower(?) AND purpose = ? AND used_at IS NULL AND revoked_at IS NULL',
          )
          .run(nowIso, cleanEmail, purpose);
      }
      const row = this.get(
        `INSERT INTO mfa_email_codes (user_id, email, purpose, code_hash, salt, expires_at, max_attempts)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        userId,
        cleanEmail,
        purpose,
        codeHash,
        salt,
        expiresAt,
        maxAttempts,
      );
      return mapMfaEmailCode(row);
    });
  }

  async getLatestActiveMfaEmailCode({ userId = null, email = null, purpose, nowIso = new Date().toISOString() }) {
    const row =
      userId != null
        ? this.get(
            `SELECT * FROM mfa_email_codes
             WHERE user_id = ? AND purpose = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
             ORDER BY id DESC LIMIT 1`,
            userId,
            purpose,
            nowIso,
          )
        : this.get(
            `SELECT * FROM mfa_email_codes
             WHERE lower(email) = lower(?) AND purpose = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
             ORDER BY id DESC LIMIT 1`,
            String(email ?? '').trim(),
            purpose,
            nowIso,
          );
    return mapMfaEmailCode(row) || null;
  }

  async incrementMfaEmailCodeAttempts(id, nowIso = new Date().toISOString()) {
    const row = this.get(
      `UPDATE mfa_email_codes
       SET attempts = attempts + 1,
           revoked_at = CASE WHEN attempts + 1 >= max_attempts THEN ?2 ELSE revoked_at END
       WHERE id = ?1 AND used_at IS NULL AND revoked_at IS NULL
       RETURNING *`,
      id,
      nowIso,
    );
    return mapMfaEmailCode(row) || null;
  }

  async consumeMfaEmailCode({ id, nowIso = new Date().toISOString(), proofSha256 = null, proofExpiresAt = null }) {
    const row = this.get(
      `UPDATE mfa_email_codes
       SET used_at = ?2, proof_sha256 = ?3, proof_expires_at = ?4
       WHERE id = ?1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
       RETURNING *`,
      id,
      nowIso,
      proofSha256,
      proofExpiresAt,
    );
    return mapMfaEmailCode(row) || null;
  }

  async consumeClaimEmailProof({ email, proofSha256, nowIso = new Date().toISOString() }) {
    const row = this.get(
      `UPDATE mfa_email_codes
       SET proof_used_at = ?3
       WHERE proof_sha256 = ?1 AND purpose = 'claim_verify' AND lower(email) = lower(?2)
         AND proof_used_at IS NULL AND revoked_at IS NULL AND proof_expires_at > ?3
       RETURNING *`,
      String(proofSha256),
      String(email ?? '').trim(),
      nowIso,
    );
    return mapMfaEmailCode(row) || null;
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
    return this.tx(() => {
      const existing = this.get('SELECT * FROM users WHERE id = ?', userId);
      if (!existing) throw notFound('User', userId);
      if (existing.mfa_email_enabled) {
        throw new StorageError('Email 2FA is already enabled on this account', { code: 'already_enrolled', status: 409 });
      }
      const isFirstMfa = !(existing.mfa_secret || existing.mfa_email_enabled || Number(existing.mfa_passkey_count || 0) > 0);
      const updated = this.get(
        `UPDATE users SET mfa_email_enabled = 1, updated_at = ${NOW} WHERE id = ? RETURNING *`,
        userId,
      );
      if (isFirstMfa) {
        this.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(userId);
        const insCode = this.db.prepare('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES (?, ?)');
        for (const h of recoveryCodeHashes || []) insCode.run(userId, h);
        this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
        const session = mapSession(
          this.get(
            `INSERT INTO sessions (token_sha256, user_id, mfa_verified, expires_at, user_agent, ip_address)
             VALUES (?, ?, 1, ?, ?, ?) RETURNING *`,
            newTokenSha256,
            userId,
            newExpiresAt,
            userAgent,
            ipAddress,
          ),
        );
        this.insertAudit({
          actorUserId: userId,
          action: 'mfa.enroll',
          entityType: 'user',
          entityId: String(userId),
          details: { method: 'email', sessionId: session.id, previousSessionId: sessionId, recoveryCodesCount: (recoveryCodeHashes || []).length },
        });
        return { user: mapUser(updated), session };
      }
      this.insertAudit({
        actorUserId: userId,
        action: 'mfa.method_add',
        entityType: 'user',
        entityId: String(userId),
        details: { method: 'email' },
      });
      return { user: mapUser(updated), session: null };
    });
  }

  async removeMfaMethod({ userId, method, actorUserId = userId }) {
    return this.tx(() => {
      const existing = this.get('SELECT * FROM users WHERE id = ?', userId);
      if (!existing) throw notFound('User', userId);
      const hasTotp = Boolean(existing.mfa_secret);
      const hasEmail = Boolean(existing.mfa_email_enabled);
      const passkeyCount = Number(existing.mfa_passkey_count || 0);

      let updated;
      if (method === 'email') {
        if (!hasEmail) throw new StorageError('Email 2FA is not enabled on this account', { code: 'mfa_method_not_enabled', status: 400 });
        if (!hasTotp && passkeyCount <= 0) {
          throw new StorageError('Add another 2FA method before removing Email 2FA', { code: 'last_mfa_method', status: 400 });
        }
        updated = this.get(`UPDATE users SET mfa_email_enabled = 0, updated_at = ${NOW} WHERE id = ? RETURNING *`, userId);
        this.db.prepare('DELETE FROM mfa_email_codes WHERE user_id = ?').run(userId);
      } else if (method === 'totp') {
        if (!hasTotp) throw new StorageError('Authenticator TOTP is not enabled on this account', { code: 'mfa_method_not_enabled', status: 400 });
        if (!hasEmail && passkeyCount <= 0) {
          throw new StorageError('Add another 2FA method before removing Authenticator TOTP', { code: 'last_mfa_method', status: 400 });
        }
        updated = this.get(`UPDATE users SET mfa_secret = NULL, mfa_counter = -1, updated_at = ${NOW} WHERE id = ? RETURNING *`, userId);
      } else {
        throw new StorageError(`Unsupported MFA method "${method}"`, { code: 'invalid_mfa_method', status: 400 });
      }
      this.insertAudit({
        actorUserId,
        action: 'mfa.method_remove',
        entityType: 'user',
        entityId: String(userId),
        details: { method },
      });
      return mapUser(updated);
    });
  }

  async createWebAuthnChallenge({ userId, sessionId = null, purpose, challenge, expiresAt, nowIso = new Date().toISOString() }) {
    return this.tx(() => {
      this.db
        .prepare('UPDATE mfa_webauthn_challenges SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL')
        .run(nowIso, userId, purpose);
      const row = this.get(
        `INSERT INTO mfa_webauthn_challenges (user_id, session_id, purpose, challenge, expires_at)
         VALUES (?, ?, ?, ?, ?) RETURNING *`,
        userId,
        sessionId,
        purpose,
        challenge,
        expiresAt,
      );
      return mapWebAuthnChallenge(row);
    });
  }

  async consumeWebAuthnChallenge({ userId, purpose, challenge, nowIso = new Date().toISOString() }) {
    const row = this.get(
      `UPDATE mfa_webauthn_challenges
       SET used_at = ?4
       WHERE user_id = ?1 AND purpose = ?2 AND challenge = ?3 AND used_at IS NULL AND expires_at > ?4
       RETURNING *`,
      userId,
      purpose,
      challenge,
      nowIso,
    );
    return mapWebAuthnChallenge(row) || null;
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
    return this.tx(() => {
      const existing = this.get('SELECT * FROM users WHERE id = ?', userId);
      if (!existing) throw notFound('User', userId);
      const isFirstMfa = !(existing.mfa_secret || existing.mfa_email_enabled || Number(existing.mfa_passkey_count || 0) > 0);
      const passkeyRow = this.get(
        `INSERT INTO mfa_passkeys (user_id, credential_id, public_key_spki, algorithm, sign_count, transports, label)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        userId,
        credentialId,
        publicKeySpki,
        Number(algorithm),
        Number(signCount || 0),
        transportsJson,
        cleanLabel,
      );
      const updated = this.get(
        `UPDATE users
         SET mfa_passkey_count = (SELECT count(*) FROM mfa_passkeys WHERE user_id = ?), updated_at = ${NOW}
         WHERE id = ? RETURNING *`,
        userId,
        userId,
      );
      const passkey = mapPasskey(passkeyRow);
      if (isFirstMfa) {
        this.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(userId);
        const insCode = this.db.prepare('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES (?, ?)');
        for (const h of recoveryCodeHashes || []) insCode.run(userId, h);
        this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
        const session = mapSession(
          this.get(
            `INSERT INTO sessions (token_sha256, user_id, mfa_verified, expires_at, user_agent, ip_address)
             VALUES (?, ?, 1, ?, ?, ?) RETURNING *`,
            newTokenSha256,
            userId,
            newExpiresAt,
            userAgent,
            ipAddress,
          ),
        );
        this.insertAudit({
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
        return { user: mapUser(updated), passkey, session };
      }
      this.insertAudit({
        actorUserId: userId,
        action: 'mfa.method_add',
        entityType: 'user',
        entityId: String(userId),
        details: { method: 'passkey', passkeyId: passkey.id, label: cleanLabel },
      });
      return { user: mapUser(updated), passkey, session: null };
    });
  }

  async listUserPasskeys(userId) {
    return this.all('SELECT * FROM mfa_passkeys WHERE user_id = ? ORDER BY id ASC', userId).map(mapPasskey);
  }

  async getPasskeyByCredentialId(credentialId, userId = null) {
    const row =
      userId != null
        ? this.get('SELECT * FROM mfa_passkeys WHERE credential_id = ? AND user_id = ?', credentialId, userId)
        : this.get('SELECT * FROM mfa_passkeys WHERE credential_id = ?', credentialId);
    return mapPasskeyAuth(row) || null;
  }

  async touchPasskeySignCount(passkeyId, signCount, lastUsedAt = new Date().toISOString()) {
    this.db.prepare('UPDATE mfa_passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?').run(Number(signCount), lastUsedAt, passkeyId);
  }

  async deletePasskey({ userId, passkeyId, actorUserId = userId }) {
    return this.tx(() => {
      const existing = this.get('SELECT * FROM users WHERE id = ?', userId);
      if (!existing) throw notFound('User', userId);
      const pk = this.get('SELECT * FROM mfa_passkeys WHERE id = ? AND user_id = ?', passkeyId, userId);
      if (!pk) throw notFound('Passkey', passkeyId);
      const totalPasskeys = Number(this.get('SELECT count(*) AS n FROM mfa_passkeys WHERE user_id = ?', userId).n);
      const hasOther = Boolean(existing.mfa_secret) || Boolean(existing.mfa_email_enabled) || totalPasskeys - 1 > 0;
      if (!hasOther) {
        throw new StorageError('Add another 2FA method before removing your last passkey', {
          code: 'last_mfa_method',
          status: 400,
        });
      }
      this.db.prepare('DELETE FROM mfa_passkeys WHERE id = ? AND user_id = ?').run(passkeyId, userId);
      const updated = this.get(
        `UPDATE users SET mfa_passkey_count = ?, updated_at = ${NOW} WHERE id = ? RETURNING *`,
        totalPasskeys - 1,
        userId,
      );
      this.insertAudit({
        actorUserId,
        action: 'mfa.method_remove',
        entityType: 'user',
        entityId: String(userId),
        details: { method: 'passkey', passkeyId: Number(passkeyId), label: pk.label },
      });
      return { user: mapUser(updated), passkey: mapPasskey(pk) };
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
    return this.tx(() => {
      const existing = this.get('SELECT * FROM users WHERE id = ?', targetUserId);
      if (!existing) throw notFound('User', targetUserId);
      const clearedMethods = [];
      if (existing.mfa_email_enabled) clearedMethods.push('email');
      if (existing.mfa_secret) clearedMethods.push('totp');
      if (Number(existing.mfa_passkey_count || 0) > 0) clearedMethods.push('passkey');
      if (!clearedMethods.length) {
        throw new StorageError('User does not have two-factor authentication enabled', { code: 'mfa_not_enabled', status: 400 });
      }
      const row = this.get(
        `UPDATE users SET mfa_secret = NULL, mfa_counter = -1, mfa_email_enabled = 0, mfa_passkey_count = 0, updated_at = ${NOW}
         WHERE id = ? RETURNING *`,
        targetUserId,
      );
      this.db.prepare('DELETE FROM mfa_passkeys WHERE user_id = ?').run(targetUserId);
      this.db.prepare('DELETE FROM mfa_email_codes WHERE user_id = ?').run(targetUserId);
      this.db.prepare('DELETE FROM mfa_webauthn_challenges WHERE user_id = ?').run(targetUserId);
      this.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(targetUserId);
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetUserId);
      this.db.prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(revokedAt, targetUserId);
      this.insertAudit({
        actorUserId,
        action: 'user.mfa_reset',
        entityType: 'user',
        entityId: String(targetUserId),
        details: { via: 'admin_web', reason: cleanReason, targetRole: existing.role, clearedMethods, actorMfaMethod },
      });
      return mapUser(row);
    });
  }

  async operatorDemoteAdmin({ userId, reason, demoteRole = null, revokedAt = new Date().toISOString() }) {
    const cleanDemote = demoteRole == null ? this.defaultUserRoleSync() : normalizeRoleSlug(demoteRole);
    if (!this.roleExistsSync(cleanDemote) || cleanDemote === 'admin') {
      throw new StorageError(`Invalid demote role "${demoteRole}"`, { code: 'invalid_role' });
    }
    return this.tx(() => {
      const existing = this.get('SELECT * FROM users WHERE id = ?', userId);
      if (!existing) throw notFound('User', userId);
      if (existing.role !== 'admin') {
        throw new StorageError(`User ${existing.email} is not an admin`, { code: 'not_admin', status: 409 });
      }
      const row = this.get(
        `UPDATE users SET role = ?, updated_at = ${NOW} WHERE id = ? RETURNING *`,
        cleanDemote,
        userId,
      );
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      this.db.prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(revokedAt, userId);
      this.insertAudit({
        actorUserId: null,
        action: 'operator.demote',
        entityType: 'user',
        entityId: String(userId),
        details: { via: 'operator_cli', reason, previousRole: existing.role, newRole: cleanDemote },
      });
      return mapUser(row);
    });
  }

  async operatorPromoteAdmin({ userId, reason }) {
    return this.tx(() => {
      const existing = this.get('SELECT * FROM users WHERE id = ?', userId);
      if (!existing) throw notFound('User', userId);
      const row = this.get(
        `UPDATE users SET role = 'admin', active = 1, updated_at = ${NOW} WHERE id = ? RETURNING *`,
        userId,
      );
      this.insertAudit({
        actorUserId: null,
        action: 'operator.promote',
        entityType: 'user',
        entityId: String(userId),
        details: { via: 'operator_cli', reason, previousRole: existing.role, newRole: 'admin' },
      });
      return mapUser(row);
    });
  }

  async getAppSetting(key) {
    return mapAppSetting(this.get('SELECT key, value, updated_by, updated_at FROM app_settings WHERE key = ?', String(key))) || null;
  }

  async setAppSetting(key, value, { updatedBy = null } = {}) {
    const cleanKey = String(key ?? '').trim();
    if (!cleanKey || !value || typeof value !== 'object' || Array.isArray(value)) {
      throw new StorageError('Invalid app setting', { code: 'invalid_setting', status: 400 });
    }
    return this.wrap(() =>
      mapAppSetting(
        this.get(
          `INSERT INTO app_settings (key, value, updated_by)
           VALUES (?1, ?2, ?3)
           ON CONFLICT (key) DO UPDATE SET
             value = excluded.value,
             updated_by = excluded.updated_by,
             updated_at = ${NOW}
           RETURNING key, value, updated_by, updated_at`,
          cleanKey,
          JSON.stringify(value),
          updatedBy,
        ),
      ),
    );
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
    return this.wrap(() =>
      mapForm(
        this.get(
          `INSERT INTO forms (id, title, version, template_sha256, origin, category, active, status, guest_signing_enabled)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
           ON CONFLICT (id) DO UPDATE SET
             title = excluded.title,
             version = excluded.version,
             template_sha256 = excluded.template_sha256,
             category = CASE WHEN forms.category = '' THEN excluded.category ELSE forms.category END,
             updated_at = ${NOW}
           RETURNING *`,
          id,
          title,
          version,
          templateSha256,
          origin,
          cleanCat,
          active ? 1 : 0,
          status,
          guestSigningEnabled ? 1 : 0,
        ),
      ),
    );
  }

  async getForm(id) {
    return mapForm(this.get('SELECT * FROM forms WHERE id = ?', id)) || null;
  }

  async listForms() {
    return this.all(`${FORM_METADATA_SELECT} ORDER BY id ASC`).map(mapVaultForm);
  }

  async getVaultForm(id) {
    return mapVaultForm(this.get(`${FORM_METADATA_SELECT} WHERE id = ?`, id)) || null;
  }

  async getFormBundle(id) {
    const row = this.get('SELECT * FROM forms WHERE id = ?', id);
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
    const activeInt = active ? 1 : 0;
    const setActiveInt = setActive === null || setActive === undefined ? null : setActive ? 1 : 0;
    const guestInt = guestSigningEnabled ? 1 : 0;
    return this.wrap(() => {
      const row = this.get(
        `INSERT INTO forms (id, title, version, template_sha256, origin, category, active, status, definition, template_pdf, guest_signing_enabled, activated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?12, CASE WHEN ?7 = 1 THEN ${NOW} ELSE NULL END)
         ON CONFLICT (id) DO UPDATE SET
           title = excluded.title,
           version = excluded.version,
           template_sha256 = excluded.template_sha256,
           category = CASE WHEN excluded.category <> '' THEN excluded.category ELSE forms.category END,
           status = excluded.status,
           definition = COALESCE(excluded.definition, forms.definition),
           template_pdf = COALESCE(excluded.template_pdf, forms.template_pdf),
           active = COALESCE(?11, forms.active),
           activated_at = CASE WHEN ?11 = 1 AND forms.active = 0 THEN ${NOW} ELSE forms.activated_at END,
           updated_at = ${NOW}
         RETURNING id`,
        id,
        title,
        Number(version) || 1,
        templateSha256,
        origin,
        cleanCat,
        activeInt,
        status,
        defJson,
        pdfBytes,
        setActiveInt,
        guestInt,
      );
      return this.getVaultForm(row.id);
    });
  }

  async setFormActive({ id, active, actorUserId = null }) {
    const cleanId = String(id ?? '').trim();
    const isActive = Boolean(active);
    return this.tx(() => {
      const existing = this.get('SELECT id, title, active, status FROM forms WHERE id = ?', cleanId);
      if (!existing) throw notFound('Form', cleanId);
      this.db
        .prepare(
          `UPDATE forms SET
             active = ?1,
             activated_at = CASE WHEN ?1 = 1 THEN ${NOW} ELSE activated_at END,
             activated_by = CASE WHEN ?1 = 1 THEN ?2 ELSE activated_by END,
             updated_at = ${NOW}
           WHERE id = ?3`,
        )
        .run(isActive ? 1 : 0, actorUserId, cleanId);
      this.insertAudit({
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
      return this.getVaultForm(cleanId);
    });
  }

  async setFormSerialConfig({ id, serialConfig, actorUserId = null }) {
    const cleanId = String(id ?? '').trim();
    const jsonVal = serialConfig == null ? null : JSON.stringify(serialConfig);
    return this.tx(() => {
      const existing = this.get('SELECT id, title FROM forms WHERE id = ?', cleanId);
      if (!existing) throw notFound('Form', cleanId);
      this.db
        .prepare(`UPDATE forms SET serial_config = ?1, updated_at = ${NOW} WHERE id = ?2`)
        .run(jsonVal, cleanId);
      this.insertAudit({
        actorUserId,
        action: 'form.serial_config_updated',
        entityType: 'form',
        entityId: cleanId,
        details: { serialConfig: serialConfig ?? null },
      });
      return this.getVaultForm(cleanId);
    });
  }

  async setFormGuestSigning({ id, enabled, actorUserId = null }) {
    const cleanId = String(id ?? '').trim();
    const isEnabled = Boolean(enabled);
    return this.tx(() => {
      const existing = this.get('SELECT id, title, guest_signing_enabled FROM forms WHERE id = ?', cleanId);
      if (!existing) throw notFound('Form', cleanId);
      this.db
        .prepare(`UPDATE forms SET guest_signing_enabled = ?1, updated_at = ${NOW} WHERE id = ?2`)
        .run(isEnabled ? 1 : 0, cleanId);
      this.insertAudit({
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
      return this.getVaultForm(cleanId);
    });
  }

  async getFormSubmissionCounts() {
    const rows = this.all(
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
    return this.wrap(() => {
      const row = this.get(
        `INSERT INTO form_versions
           (form_id, version, title, category, template_sha256, definition, template_pdf, status, published_by, retired_at, retired_by, source_draft_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT (form_id, version) DO UPDATE SET
           title = excluded.title,
           category = excluded.category,
           template_sha256 = excluded.template_sha256,
           definition = excluded.definition,
           template_pdf = excluded.template_pdf,
           status = excluded.status,
           retired_at = COALESCE(excluded.retired_at, form_versions.retired_at),
           retired_by = COALESCE(excluded.retired_by, form_versions.retired_by),
           source_draft_id = COALESCE(excluded.source_draft_id, form_versions.source_draft_id)
         RETURNING id`,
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
      );
      return mapFormVersion(
        this.get(
          `SELECT fv.id, fv.form_id, fv.version, fv.title, fv.category, fv.template_sha256,
                  fv.definition, fv.status, fv.published_at, fv.published_by, fv.retired_at, fv.retired_by, fv.source_draft_id,
                  (SELECT COUNT(*) FROM submissions s
                   WHERE s.form_id = fv.form_id AND s.form_version = fv.version
                     AND NOT (s.status = 'void' AND s.signed_at IS NULL
                              AND NOT EXISTS (SELECT 1 FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id)))
                  ) AS submission_count
           FROM form_versions fv WHERE fv.id = ?`,
          row.id,
        ),
      );
    });
  }

  async listFormVersions(formId) {
    const cleanFormId = String(formId ?? '').trim();
    return this.all(
      `SELECT fv.id, fv.form_id, fv.version, fv.title, fv.category, fv.template_sha256,
              fv.definition, fv.status, fv.published_at, fv.published_by, fv.retired_at, fv.retired_by, fv.source_draft_id,
              (SELECT COUNT(*) FROM submissions s
               WHERE s.form_id = fv.form_id AND s.form_version = fv.version
                 AND NOT (s.status = 'void' AND s.signed_at IS NULL
                          AND NOT EXISTS (SELECT 1 FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id)))
              ) AS submission_count
       FROM form_versions fv
       WHERE fv.form_id = ?
       ORDER BY fv.version DESC`,
      cleanFormId,
    ).map(mapFormVersion);
  }

  async getFormVersion(formId, version) {
    const cleanFormId = String(formId ?? '').trim();
    const ver = Number(version);
    if (!Number.isInteger(ver) || ver < 1) return null;
    const row = this.get(
      `SELECT fv.*,
              (SELECT COUNT(*) FROM submissions s
               WHERE s.form_id = fv.form_id AND s.form_version = fv.version
                 AND NOT (s.status = 'void' AND s.signed_at IS NULL
                          AND NOT EXISTS (SELECT 1 FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id)))
              ) AS submission_count
       FROM form_versions fv
       WHERE fv.form_id = ? AND fv.version = ?`,
      cleanFormId,
      ver,
    );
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
    return this.tx(() => {
      const existing = this.get('SELECT id FROM forms WHERE id = ?', cleanDraftId);
      if (existing) {
        throw new StorageError(`Form "${cleanDraftId}" already exists`, { code: 'form_exists', status: 409 });
      }
      this.db
        .prepare(
          `INSERT INTO forms
             (id, title, version, template_sha256, origin, category, active, status, definition, template_pdf, guest_signing_enabled, copied_from_form_id, copied_from_version)
           VALUES (?, ?, 1, ?, 'custom', ?, 0, 'configured', ?, ?, 0, ?, ?)`,
        )
        .run(
          cleanDraftId,
          String(draftTitle || cleanDraftId),
          String(templateSha256),
          cleanCat,
          defJson,
          pdfBytes,
          cleanSourceId,
          sourceVersion != null ? Number(sourceVersion) : null,
        );
      this.insertAudit({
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
      return this.getVaultForm(cleanDraftId);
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
    const guestInt = guestSigningEnabled === null || guestSigningEnabled === undefined ? null : guestSigningEnabled ? 1 : 0;

    return this.tx(() => {
      const targetRow = this.get('SELECT * FROM forms WHERE id = ?', cleanTargetId);
      if (!targetRow) throw notFound('Form', cleanTargetId);

      if (targetPreviousSnapshot) {
        const prevVer = Number(targetPreviousSnapshot.version) || Number(targetRow.version) || 1;
        const prevDefJson =
          typeof targetPreviousSnapshot.definition === 'string'
            ? targetPreviousSnapshot.definition
            : JSON.stringify(targetPreviousSnapshot.definition);
        const prevPdf = Buffer.from(targetPreviousSnapshot.templatePdf);
        this.db
          .prepare(
            `INSERT INTO form_versions
               (form_id, version, title, category, template_sha256, definition, template_pdf, status, published_by)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', ?8)
             ON CONFLICT (form_id, version) DO NOTHING`,
          )
          .run(
            cleanTargetId,
            prevVer,
            String(targetPreviousSnapshot.title || targetRow.title),
            String(targetPreviousSnapshot.category || targetRow.category || '').slice(0, 40),
            String(targetPreviousSnapshot.templateSha256 || targetRow.template_sha256),
            prevDefJson,
            prevPdf,
            targetPreviousSnapshot.publishedBy ?? targetRow.activated_by ?? null,
          );
      }

      this.db
        .prepare(
          `UPDATE form_versions
           SET status = 'retired',
               retired_at = COALESCE(retired_at, ${NOW}),
               retired_by = COALESCE(retired_by, ?1)
           WHERE form_id = ?2 AND status = 'active'`,
        )
        .run(actorUserId, cleanTargetId);

      this.db
        .prepare(
          `INSERT INTO form_versions
             (form_id, version, title, category, template_sha256, definition, template_pdf, status, published_by, source_draft_id)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', ?8, ?9)
           ON CONFLICT (form_id, version) DO UPDATE SET
             title = excluded.title,
             category = excluded.category,
             template_sha256 = excluded.template_sha256,
             definition = excluded.definition,
             template_pdf = excluded.template_pdf,
             status = 'active',
             retired_at = NULL,
             retired_by = NULL,
             published_at = ${NOW},
             published_by = excluded.published_by,
             source_draft_id = excluded.source_draft_id`,
        )
        .run(
          cleanTargetId,
          ver,
          String(nextTitle || targetRow.title),
          cleanCat || String(targetRow.category || ''),
          String(nextTemplateSha256),
          nextDefJson,
          nextPdfBytes,
          actorUserId,
          cleanDraftId,
        );

      this.db
        .prepare(
          `UPDATE forms SET
             title = ?1,
             version = ?2,
             template_sha256 = ?3,
             category = CASE WHEN ?4 <> '' THEN ?4 ELSE category END,
             definition = ?5,
             template_pdf = ?6,
             status = 'configured',
             active = 1,
             guest_signing_enabled = COALESCE(?7, guest_signing_enabled),
             activated_at = ${NOW},
             activated_by = COALESCE(?8, activated_by),
             updated_at = ${NOW}
           WHERE id = ?9`,
        )
        .run(
          String(nextTitle || targetRow.title),
          ver,
          String(nextTemplateSha256),
          cleanCat,
          nextDefJson,
          nextPdfBytes,
          guestInt,
          actorUserId,
          cleanTargetId,
        );

      let draftDeleted = false;
      if (deleteDraft && cleanDraftId && cleanDraftId !== cleanTargetId) {
        const refRow = this.get(
          `SELECT
             (SELECT COUNT(*) FROM submissions WHERE form_id = ?1) AS n_sub,
             (SELECT COUNT(*) FROM guest_invites WHERE form_id = ?1) AS n_guest,
             (SELECT COUNT(*) FROM serial_scopes WHERE form_id = ?1) AS n_scope,
             (SELECT COUNT(*) FROM delivery_destinations WHERE form_id = ?1) AS n_dest,
             (SELECT COUNT(*) FROM form_versions WHERE form_id = ?1) AS n_ver`,
          cleanDraftId,
        );
        const totalRefs =
          Number(refRow?.n_sub || 0) +
          Number(refRow?.n_guest || 0) +
          Number(refRow?.n_scope || 0) +
          Number(refRow?.n_dest || 0) +
          Number(refRow?.n_ver || 0);
        if (totalRefs === 0) {
          const del = this.db.prepare('DELETE FROM forms WHERE id = ?').run(cleanDraftId);
          draftDeleted = del.changes > 0;
        } else {
          this.db
            .prepare(
              `UPDATE forms SET active = 0, copied_from_form_id = NULL, copied_from_version = NULL, updated_at = ${NOW} WHERE id = ?`,
            )
            .run(cleanDraftId);
        }
      }

      this.insertAudit({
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

      return {
        form: mapVaultForm(this.get(`${FORM_METADATA_SELECT} WHERE id = ?`, cleanTargetId)),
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
    return this.wrap(() =>
      mapSubmission(
        this.get(
          `INSERT INTO submissions (form_id, form_version, template_sha256, user_id, tail, status, data, pdf_sha256, signed_pdf, signer_name, signed_at, signature_intent, signature_sha256, stage_count, current_stage_index, current_stage_id, parent_submission_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${SUBMISSION_RETURNING}`,
          formId,
          formVersion,
          templateSha256,
          userId,
          tail,
          status,
          JSON.stringify(data),
          pdfSha256,
          pdfBytes,
          signerName,
          signedAt,
          signatureIntent,
          signatureSha256,
          stageCount,
          currentStageIndex,
          currentStageId,
          parentSubmissionId,
        ),
      ),
    );
  }

  async getSubmission(id) {
    return mapSubmission(this.get(`${SUBMISSION_SELECT} WHERE s.id = ?`, id)) || null;
  }

  async getLatestSignedSubmission({ formId, tail } = {}) {
    const cleanForm = typeof formId === 'string' ? formId.trim() : '';
    const cleanTail = typeof tail === 'string' ? tail.trim() : '';
    if (!cleanForm || !cleanTail) return null;
    return (
      mapSubmission(
        this.get(
          `${SUBMISSION_SELECT}
           WHERE s.form_id = ?1
             AND upper(s.tail) = upper(?2)
             AND s.status IN ('submitted', 'emailed')
           ORDER BY COALESCE(s.signed_at, s.created_at) DESC, s.id DESC
           LIMIT 1`,
          cleanForm,
          cleanTail,
        ),
      ) || null
    );
  }

  async listSubmissions({ formId = null, tail = null, status = null, open = false, serial = null, signer = null, from = null, to = null, parentSubmissionId = null, excludeWithChildForm = null, limit = 100, offset = 0 } = {}) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 500);
    const safeOffset = Math.max(0, Number(offset) || 0);
    return this.all(
      `${SUBMISSION_SELECT}
       WHERE (?1 IS NULL OR s.form_id = ?1)
         AND (?2 IS NULL OR upper(s.tail) = upper(?2))
         AND (?3 IS NULL OR s.status = ?3)
         AND (?4 IS NULL OR EXISTS (SELECT 1 FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id) AND upper(ser.formatted) LIKE '%' || upper(?4) || '%'))
         AND (?5 IS NULL OR s.created_at >= ?5)
         AND (?6 IS NULL OR s.created_at <= ?6)
         AND (?9 = 0 OR s.status IN (${OPEN_SUBMISSION_STATUSES.map((x) => `'${x}'`).join(', ')}))
         AND (?10 IS NULL OR s.parent_submission_id = ?10)
         AND (?11 IS NULL OR NOT EXISTS (SELECT 1 FROM submissions ch WHERE ch.parent_submission_id = s.id AND ch.form_id = ?11 AND ch.status <> 'void'))
         AND (?12 IS NULL OR lower(coalesce(s.signer_name, '')) LIKE '%' || lower(?12) || '%')
       ORDER BY s.created_at DESC, s.id DESC LIMIT ?7 OFFSET ?8`,
      formId || null,
      tail ? String(tail).trim() : null,
      status || null,
      serial ? String(serial).trim() : null,
      from || null,
      to || null,
      safeLimit,
      safeOffset,
      open ? 1 : 0,
      parentSubmissionId != null ? Number(parentSubmissionId) : null,
      excludeWithChildForm || null,
      signer ? String(signer).trim() : null,
    ).map(mapSubmission);
  }

  async listLinkedSubmissions(parentSubmissionId) {
    return this.all(`${SUBMISSION_SELECT} WHERE s.parent_submission_id = ? ORDER BY s.id ASC`, Number(parentSubmissionId)).map(mapSubmission);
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
    return this.tx(() => {
      const parent = this.lockSubmission(Number(parentSubmissionId));
      if (parent.parent_submission_id != null) {
        throw new StorageError('Cannot link a form to another linked child form', { code: 'nested_link', status: 400 });
      }
      if (expectedParentFormId && parent.form_id !== expectedParentFormId) {
        throw new StorageError(`Parent record must be ${expectedParentFormId}`, { code: 'wrong_parent_form', status: 400 });
      }
      if (parent.status === 'void') {
        throw new StorageError('Cannot link to a voided parent record', { code: 'parent_void', status: 409 });
      }
      const serialRows = this.all('SELECT status FROM serials WHERE submission_id = ? ORDER BY id DESC', parent.id);
      if (serialRows.some((r) => r.status === 'void') && !serialRows.some((r) => r.status === 'issued')) {
        throw new StorageError("This record's serial was voided; it cannot be linked", { code: 'serial_void', status: 409 });
      }
      if (uniqueChildForm) {
        const dup = this.get(
          `SELECT id FROM submissions WHERE parent_submission_id = ? AND form_id = ? AND status <> 'void' LIMIT 1`,
          parent.id,
          formId,
        );
        if (dup) {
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
        this.db.prepare(`UPDATE submissions SET tail = ?, data = ?, updated_at = ${NOW} WHERE id = ?`).run(effectiveTail, JSON.stringify(pData), parent.id);
      }
      const inserted = this.get(
        `INSERT INTO submissions (form_id, form_version, template_sha256, user_id, tail, status, data, signer_name, signed_at, signature_intent, signature_sha256, stage_count, current_stage_index, current_stage_id, parent_submission_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        formId,
        formVersion,
        templateSha256,
        userId,
        effectiveTail,
        status,
        JSON.stringify(data),
        signerName,
        signedAt,
        signatureIntent,
        signatureSha256,
        stageCount,
        currentStageIndex,
        currentStageId,
        parent.id,
      );
      return mapSubmission(this.get(`${SUBMISSION_SELECT} WHERE s.id = ?`, inserted.id));
    });
  }

  async ensureSubmissionSerial({ submissionId, scope, prefix = '', padding = 5, startNumber = 1, issuedBy = null, syncTail = null, formId = null, lineKey = null, label = '' }) {
    const s = normalizeScope(scope);
    const settings = validateScopeSettings({ prefix, padding, startNumber });
    return this.tx(() => {
      const { target, root } = this.lockSubmissionWithRoot(Number(submissionId));
      if (root.status === 'void' || target.status === 'void') {
        throw new StorageError("This record's serial was voided; it cannot be signed further", { code: 'serial_void', status: 409 });
      }
      const existing = this.all('SELECT * FROM serials WHERE submission_id = ? ORDER BY id DESC', root.id);
      const issued = existing.find((r) => r.status === 'issued');
      if (issued) {
        return { serial: mapSerial(issued), allocated: false, rootSubmissionId: Number(root.id) };
      }
      if (existing.some((r) => r.status === 'void')) {
        throw new StorageError("This record's serial was voided; it cannot be signed further", { code: 'serial_void', status: 409 });
      }
      const cleanSyncTail = syncTail != null && String(syncTail).trim() !== '' ? String(syncTail).trim() : null;
      if (cleanSyncTail && root.status === 'draft' && !root.tail) {
        const rData = typeof root.data === 'string' ? JSON.parse(root.data) : { ...(root.data || {}) };
        if (!rData.tail) rData.tail = cleanSyncTail;
        this.db.prepare(`UPDATE submissions SET tail = ?, data = ?, updated_at = ${NOW} WHERE id = ?`).run(cleanSyncTail, JSON.stringify(rData), root.id);
      }
      this.ensureScopeIn(s, settings, issuedBy, { formId, lineKey, label });
      const serial = this.allocateIn({ scope: s, submissionId: Number(root.id), issuedBy });
      return { serial, allocated: true, rootSubmissionId: Number(root.id) };
    });
  }

  async setSubmissionStatus(id, status) {
    assertStatus(status);
    const row = this.wrap(() => this.get(`UPDATE submissions SET status = ?, updated_at = ${NOW} WHERE id = ? RETURNING id`, status, id));
    if (!row) throw new StorageError(`Submission ${id} not found`, { code: 'not_found', status: 404 });
    return this.getSubmission(id);
  }

  async setSubmissionPdf(id, pdfSha256, signedPdf = null) {
    const pdfBytes = signedPdf ? Buffer.from(signedPdf) : null;
    const row = this.wrap(() =>
      this.get(
        `UPDATE submissions SET pdf_sha256 = ?, signed_pdf = ?, updated_at = ${NOW} WHERE id = ? RETURNING id`,
        pdfSha256,
        pdfBytes,
        id,
      ),
    );
    if (!row) throw new StorageError(`Submission ${id} not found`, { code: 'not_found', status: 404 });
    return this.getSubmission(id);
  }

  async getSubmissionPdf(id) {
    return toBuffer(this.get('SELECT signed_pdf FROM submissions WHERE id = ?', id)?.signed_pdf);
  }

  async findSubmissionsByPdfSha256(pdfSha256) {
    const hash = String(pdfSha256 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return [];
    const finals = this.all(`${SUBMISSION_SELECT} WHERE s.pdf_sha256 = ? ORDER BY s.id DESC LIMIT 10`, hash).map(mapSubmission);
    const out = finals.map((submission) => ({ submission, matchScope: 'final', matchedStageIndex: null }));
    const seen = new Set(finals.map((s) => s.id));
    const stageHits = this.all(
      `SELECT submission_id, MAX(stage_index) AS matched_stage_index
         FROM submission_signatures
        WHERE pdf_sha256 = ?
        GROUP BY submission_id
        ORDER BY submission_id DESC
        LIMIT 10`,
      hash,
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

  lockSubmission(id) {
    // BEGIN IMMEDIATE already holds the write lock for the whole transaction.
    const row = this.get('SELECT id, form_id, status, tail, data, stage_count, current_stage_index, current_stage_id, parent_submission_id FROM submissions WHERE id = ?', id);
    if (!row) throw notFound('Submission', id);
    return row;
  }

  lockSubmissionWithRoot(id) {
    const target = this.lockSubmission(id);
    if (target.parent_submission_id != null) {
      return { target, root: this.lockSubmission(Number(target.parent_submission_id)) };
    }
    return { target, root: target };
  }

  async updateSubmissionDraft({ id, tail, data, actorUserId = null }) {
    return this.tx(() => {
      const { target: locked, root } = this.lockSubmissionWithRoot(id);
      if (!['draft', 'in_progress'].includes(locked.status)) {
        throw new StorageError(`Submission ${id} is ${locked.status} and can no longer be edited`, { code: 'not_editable', status: 409 });
      }
      const cleanTail = tail !== undefined && tail !== null && String(tail).trim() !== '' ? String(tail).trim() : null;
      if (tail !== undefined && locked.tail) {
        if (this.get("SELECT 1 AS x FROM serials WHERE submission_id = ? AND status = 'issued' LIMIT 1", root.id)) {
          if (!cleanTail || cleanTail.toUpperCase() !== String(locked.tail).trim().toUpperCase()) {
            throw new StorageError('Tail cannot be changed after a serial has been issued', { code: 'tail_locked', status: 409 });
          }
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
          this.db.prepare(`UPDATE submissions SET tail = ?, data = ?, updated_at = ${NOW} WHERE id = ?`).run(cleanTail, JSON.stringify(pData), root.id);
        }
      }
      const setTail = locked.status === 'draft' && tail !== undefined;
      this.db
        .prepare(`UPDATE submissions SET data = ?, ${setTail ? 'tail = ?,' : ''} updated_at = ${NOW} WHERE id = ?`)
        .run(...(setTail ? [JSON.stringify(data), tail, id] : [JSON.stringify(data), id]));
      this.insertAudit({
        actorUserId,
        action: 'submission.draft_saved',
        entityType: 'submission',
        entityId: String(id),
        details: { formId: locked.form_id, stageId: locked.current_stage_id ?? null, status: locked.status },
      });
      return mapSubmission(this.get(`${SUBMISSION_SELECT} WHERE s.id = ?`, id));
    });
  }

  async recordStageSignature(p) {
    return this.tx(() => {
      const locked = this.lockSubmission(p.submissionId);
      if (!['draft', 'in_progress'].includes(locked.status)) {
        throw new StorageError(`Submission ${p.submissionId} is ${locked.status}`, { code: 'not_open', status: 409 });
      }
      if (Number(locked.current_stage_index) !== p.expectedStageIndex || locked.current_stage_id !== p.stageId) {
        throw new StorageError('This stage is not the active stage (it may already be signed)', { code: 'stage_out_of_order', status: 409 });
      }
      const last = this.get('SELECT stage_hash FROM submission_signatures WHERE submission_id = ? ORDER BY stage_index DESC LIMIT 1', p.submissionId);
      if ((last?.stage_hash ?? null) !== (p.prevHash ?? null)) {
        throw new StorageError('Stage chain moved; reload and try again', { code: 'stage_out_of_order', status: 409 });
      }
      let serial = null;
      if (p.serialId != null) {
        const linked = this.get(
          `UPDATE serials SET submission_id = ?2 WHERE id = ?1 AND status = 'issued' AND (submission_id IS NULL OR submission_id = ?2) RETURNING *`,
          p.serialId,
          p.submissionId,
        );
        if (!linked) throw new StorageError('The issued serial is no longer available', { code: 'serial_unavailable', status: 409 });
        serial = mapSerial(linked);
      }
      const kind = p.kind ?? 'signed';
      const skipCondition = kind === 'skipped' && p.skipIf ? JSON.stringify(p.skipIf) : null;
      const sigSha = p.signatureSha256 ?? null;
      const sigPng = p.signaturePng ? Buffer.from(p.signaturePng) : null;
      const insertSigSql = `INSERT INTO submission_signatures (submission_id, stage_index, stage_id, kind, skip_condition, signer_user_id, signer_name, signed_at, signature_intent,
           signature_sha256, signature_png, stage_data, fields_hash, prev_hash, stage_hash, pdf_sha256, signed_pdf)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`;
      const sig = this.get(
        insertSigSql,
        p.submissionId,
        p.expectedStageIndex,
        p.stageId,
        kind,
        skipCondition,
        p.signerUserId ?? null,
        p.signerName,
        p.signedAt,
        p.signatureIntent ?? null,
        sigSha,
        sigPng,
        JSON.stringify(p.stageData ?? {}),
        p.fieldsHash,
        p.prevHash ?? null,
        p.stageHash,
        p.pdfSha256,
        p.signedPdf ? Buffer.from(p.signedPdf) : null,
      );
      this.insertAudit({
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
        const autoRow = this.get(
          insertSigSql,
          p.submissionId,
          a.stageIndex,
          a.stageId,
          'skipped',
          a.skipIf ? JSON.stringify(a.skipIf) : null,
          null,
          a.signerName,
          a.signedAt,
          null,
          null,
          null,
          JSON.stringify(a.stageData ?? {}),
          a.fieldsHash,
          a.prevHash ?? null,
          a.stageHash,
          a.pdfSha256,
          a.signedPdf ? Buffer.from(a.signedPdf) : null,
        );
        this.insertAudit({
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
        autoSkipped.push(mapSubmissionSignature(this.get(`${SUBMISSION_SIGNATURE_SELECT} WHERE id = ?`, autoRow.id)));
      }
      const lastAuto = autoSkips.length ? autoSkips[autoSkips.length - 1] : null;
      const nextStageIndex = p.nextStageIndex ?? (lastAuto ? lastAuto.stageIndex + 1 : p.expectedStageIndex + 1);
      const finalPdfSha256 = lastAuto ? lastAuto.pdfSha256 : p.pdfSha256;
      const finalSignedPdf = lastAuto
        ? (lastAuto.signedPdf ? Buffer.from(lastAuto.signedPdf) : null)
        : (p.signedPdf ? Buffer.from(p.signedPdf) : null);
      const setTail = locked.status === 'draft' && p.tail !== undefined;
      if (kind === 'signed') {
        this.db
          .prepare(
            `UPDATE submissions SET data = ?, status = ?, current_stage_index = ?, current_stage_id = ?, signer_name = ?, signed_at = ?,
               signature_intent = ?, signature_sha256 = ?, pdf_sha256 = ?, signed_pdf = ?, ${setTail ? 'tail = ?,' : ''} updated_at = ${NOW}
             WHERE id = ?`,
          )
          .run(
            JSON.stringify(p.data),
            p.nextStatus,
            nextStageIndex,
            p.nextStageId ?? null,
            p.signerName,
            p.signedAt,
            p.signatureIntent ?? null,
            sigSha,
            finalPdfSha256,
            finalSignedPdf,
            ...(setTail ? [p.tail] : []),
            p.submissionId,
          );
      } else {
        this.db
          .prepare(
            `UPDATE submissions SET data = ?, status = ?, current_stage_index = ?, current_stage_id = ?,
               pdf_sha256 = ?, signed_pdf = ?, ${setTail ? 'tail = ?,' : ''} updated_at = ${NOW}
             WHERE id = ?`,
          )
          .run(
            JSON.stringify(p.data),
            p.nextStatus,
            nextStageIndex,
            p.nextStageId ?? null,
            finalPdfSha256,
            finalSignedPdf,
            ...(setTail ? [p.tail] : []),
            p.submissionId,
          );
      }
      return {
        submission: mapSubmission(this.get(`${SUBMISSION_SELECT} WHERE s.id = ?`, p.submissionId)),
        signature: mapSubmissionSignature(this.get(`${SUBMISSION_SIGNATURE_SELECT} WHERE id = ?`, sig.id)),
        autoSkipped,
      };
    });
  }

  async listSubmissionSignatures(submissionId) {
    return this.all(`${SUBMISSION_SIGNATURE_SELECT} WHERE submission_id = ? ORDER BY stage_index ASC`, submissionId).map(mapSubmissionSignature);
  }

  async getSubmissionStageSignaturePng(submissionId, stageIndex) {
    return toBuffer(this.get('SELECT signature_png FROM submission_signatures WHERE submission_id = ? AND stage_index = ?', submissionId, stageIndex)?.signature_png);
  }

  async getSubmissionStagePdf(submissionId, stageIndex) {
    return toBuffer(this.get('SELECT signed_pdf FROM submission_signatures WHERE submission_id = ? AND stage_index = ?', submissionId, stageIndex)?.signed_pdf);
  }

  async voidSubmission({ id, reason = null, voidedBy = null }) {
    return this.tx(() => {
      const { target: locked, root } = this.lockSubmissionWithRoot(id);
      if (locked.status === 'void') throw new StorageError(`Submission ${id} is already void`, { code: 'already_void', status: 409 });
      const draft = locked.status === 'draft';
      const trimmed = normalizeVoidReason(reason, { required: !draft });
      if (this.get("SELECT 1 AS x FROM serials WHERE submission_id = ? AND status = 'issued' LIMIT 1", root.id)) {
        throw new StorageError('This record has an issued serial; void the serial instead', { code: 'has_serial', status: 409 });
      }
      if (locked.parent_submission_id == null) {
        const children = this.all("SELECT id, status FROM submissions WHERE parent_submission_id = ? AND status <> 'void'", locked.id);
        if (children.some((ch) => ch.status !== 'draft')) {
          throw new StorageError('Cannot discard a draft that has signed linked forms', { code: 'has_signed_children', status: 409 });
        }
        if (children.length) {
          this.db
            .prepare(`UPDATE submissions SET status = 'void', void_reason = ?, voided_at = ${NOW}, voided_by = ?, updated_at = ${NOW} WHERE parent_submission_id = ? AND status = 'draft'`)
            .run(trimmed, voidedBy, locked.id);
        }
      }
      this.db
        .prepare(`UPDATE submissions SET status = 'void', void_reason = ?, voided_at = ${NOW}, voided_by = ?, updated_at = ${NOW} WHERE id = ?`)
        .run(trimmed, voidedBy, id);
      this.insertAudit({
        actorUserId: voidedBy,
        action: draft ? 'submission.draft_discarded' : 'submission.void',
        entityType: 'submission',
        entityId: String(id),
        details: { formId: locked.form_id, previousStatus: locked.status, reason: trimmed },
      });
      return mapSubmission(this.get(`${SUBMISSION_SELECT} WHERE s.id = ?`, id));
    });
  }

  async verifyStageChains() {
    const rows = this.all(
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
    return this.tx(() => this.ensureScopeIn(s, settings, actorUserId, { formId, lineKey, label }));
  }

  ensureScopeIn(s, settings, actorUserId, { formId = null, lineKey = null, label = '' } = {}) {
    const cleanFormId = formId ? String(formId).trim().toLowerCase() : null;
    const cleanLineKey = lineKey != null ? normalizeLineKey(lineKey) : null;
    const cleanLabel = String(label ?? '').trim().slice(0, 80);
    const created = this.get(
      `INSERT INTO serial_scopes (scope, prefix, padding, start_number, next_number, form_id, line_key, label, active)
       VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, 1) ON CONFLICT (scope) DO NOTHING RETURNING *`,
      s,
      settings.prefix,
      settings.padding,
      settings.startNumber,
      cleanFormId,
      cleanLineKey,
      cleanLabel,
    );
    if (!created) return mapScope(this.get('SELECT * FROM serial_scopes WHERE scope = ?', s));
    const result = mapScope(created);
    this.insertAudit({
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

  async configureSerialScope({ scope, prefix = '', padding = 5, startNumber = 1, actorUserId = null }) {
    const s = normalizeScope(scope);
    const settings = validateScopeSettings({ prefix, padding, startNumber });
    return this.tx(() => {
      const result = mapScope(
        this.get(
          `INSERT INTO serial_scopes (scope, prefix, padding, start_number, next_number)
           VALUES (?1, ?2, ?3, ?4, ?4)
           ON CONFLICT (scope) DO UPDATE SET
             prefix = excluded.prefix,
             padding = excluded.padding,
             start_number = excluded.start_number,
             next_number = MAX(serial_scopes.next_number, excluded.start_number),
             updated_at = ${NOW}
           RETURNING *`,
          s,
          settings.prefix,
          settings.padding,
          settings.startNumber,
        ),
      );
      this.insertAudit({ actorUserId, action: 'serial_scope.configure', entityType: 'serial_scope', entityId: s, details: result });
      return result;
    });
  }

  async getSerialScope(scope) {
    return mapScope(this.get('SELECT * FROM serial_scopes WHERE scope = ?', normalizeScope(scope))) || null;
  }

  async listSerialScopes() {
    return this.all(SERIAL_SCOPE_SUMMARY_SELECT).map(mapScopeSummary);
  }

  scopeSummaryByScope(scope) {
    return mapScopeSummary(
      this.get(
        `SELECT sc.scope, sc.prefix, sc.padding, sc.start_number, sc.next_number,
            sc.form_id, sc.line_key, sc.label, sc.active, sc.created_at, sc.updated_at,
            (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'issued') AS issued_count,
            (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'void') AS void_count
         FROM serial_scopes sc WHERE sc.scope = ?`,
        scope,
      ),
    );
  }

  async getFormSerialScope(formId, lineKey) {
    const cleanFormId = String(formId ?? '').trim().toLowerCase();
    if (!FORM_ID_SCOPE_RE.test(cleanFormId)) {
      throw new StorageError(`Invalid form ID "${formId}"`, { code: 'invalid_scope' });
    }
    const lk = normalizeLineKey(lineKey);
    return (
      mapScopeSummary(
        this.get(
          `SELECT sc.scope, sc.prefix, sc.padding, sc.start_number, sc.next_number,
              sc.form_id, sc.line_key, sc.label, sc.active, sc.created_at, sc.updated_at,
              (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'issued') AS issued_count,
              (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'void') AS void_count
           FROM serial_scopes sc WHERE sc.form_id = ? AND sc.line_key = ?`,
          cleanFormId,
          lk,
        ),
      ) || null
    );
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
    const rows = legacyList.length
      ? this.all(
          `${baseSelect}
           WHERE sc.form_id = ?1 OR (sc.form_id IS NULL AND sc.scope IN (${legacyList.map((_, i) => `?${i + 2}`).join(', ')}))
           ORDER BY CASE WHEN sc.line_key = 'default' OR sc.scope = 'global' THEN 0 ELSE 1 END, COALESCE(sc.line_key, sc.scope) ASC`,
          cleanFormId,
          ...legacyList,
        )
      : this.all(
          `${baseSelect}
           WHERE sc.form_id = ?1
           ORDER BY CASE WHEN sc.line_key = 'default' THEN 0 ELSE 1 END, sc.line_key ASC`,
          cleanFormId,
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
    const activeInt = active ? 1 : 0;
    const legacy = adoptLegacyScope != null && String(adoptLegacyScope).trim() !== '' ? normalizeScope(adoptLegacyScope) : null;

    return this.tx(() => {
      const existingFormScope = this.get('SELECT * FROM serial_scopes WHERE form_id = ? AND line_key = ?', cleanFormId, lk);
      let row;
      if (existingFormScope) {
        row = this.get(
          `UPDATE serial_scopes SET
             prefix = ?1,
             padding = ?2,
             start_number = ?3,
             next_number = MAX(next_number, ?3),
             label = ?4,
             active = ?5,
             updated_at = ${NOW}
           WHERE scope = ?6 RETURNING *`,
          settings.prefix,
          settings.padding,
          settings.startNumber,
          cleanLabel,
          activeInt,
          existingFormScope.scope,
        );
      } else {
        const legacyRow = legacy ? this.get('SELECT * FROM serial_scopes WHERE scope = ? AND form_id IS NULL', legacy) : null;
        if (legacyRow) {
          row = this.get(
            `UPDATE serial_scopes SET
               form_id = ?1,
               line_key = ?2,
               label = ?3,
               prefix = ?4,
               padding = ?5,
               start_number = ?6,
               next_number = MAX(next_number, ?6),
               active = ?7,
               updated_at = ${NOW}
             WHERE scope = ?8 RETURNING *`,
            cleanFormId,
            lk,
            cleanLabel,
            settings.prefix,
            settings.padding,
            settings.startNumber,
            activeInt,
            legacyRow.scope,
          );
        } else {
          const composite = makeFormScopeKey(cleanFormId, lk);
          row = this.get(
            `INSERT INTO serial_scopes (scope, prefix, padding, start_number, next_number, form_id, line_key, label, active)
             VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT (scope) DO UPDATE SET
               prefix = excluded.prefix,
               padding = excluded.padding,
               start_number = excluded.start_number,
               next_number = MAX(serial_scopes.next_number, excluded.start_number),
               form_id = excluded.form_id,
               line_key = excluded.line_key,
               label = excluded.label,
               active = excluded.active,
               updated_at = ${NOW}
             RETURNING *`,
            composite,
            settings.prefix,
            settings.padding,
            settings.startNumber,
            cleanFormId,
            lk,
            cleanLabel,
            activeInt,
          );
        }
      }
      this.insertAudit({
        actorUserId,
        action: 'serial_scope.configure',
        entityType: 'serial_scope',
        entityId: row.scope,
        details: {
          ...mapScope(row),
          formId: cleanFormId,
          lineKey: lk,
          label: cleanLabel,
          active: Boolean(activeInt),
        },
      });
      return this.scopeSummaryByScope(row.scope);
    });
  }

  async setSerialScopeActive({ scope, active, actorUserId = null }) {
    const s = normalizeScope(scope);
    const activeInt = active ? 1 : 0;
    return this.tx(() => {
      const row = this.get(
        `UPDATE serial_scopes SET active = ?1, updated_at = ${NOW} WHERE scope = ?2 RETURNING *`,
        activeInt,
        s,
      );
      if (!row) throw scopeNotFound(s);
      this.insertAudit({
        actorUserId,
        action: active ? 'serial_scope.activate' : 'serial_scope.archive',
        entityType: 'serial_scope',
        entityId: s,
        details: {
          scope: s,
          formId: row.form_id ?? null,
          lineKey: row.line_key ?? null,
          active: Boolean(active),
        },
      });
      return this.scopeSummaryByScope(s);
    });
  }

  async allocateSerial({ scope, submissionId = null, issuedBy = null }) {
    const s = normalizeScope(scope);
    return this.tx(() => this.allocateIn({ scope: s, submissionId, issuedBy }));
  }

  allocateIn({ scope: s, submissionId = null, issuedBy = null, batchDocumentId = null }) {
    const counter = this.get(
      `UPDATE serial_scopes SET next_number = next_number + 1, updated_at = ${NOW}
       WHERE scope = ? RETURNING next_number - 1 AS number, prefix, padding`,
      s,
    );
    if (!counter) throw scopeNotFound(s);
    const serial = mapSerial(
      this.get(
        'INSERT INTO serials (scope, number, formatted, submission_id, issued_by, batch_document_id) VALUES (?, ?, ?, ?, ?, ?) RETURNING *',
        s,
        counter.number,
        formatSerial(counter.prefix, Number(counter.padding), Number(counter.number)),
        submissionId,
        issuedBy,
        batchDocumentId,
      ),
    );
    this.insertAudit({
      actorUserId: issuedBy,
      action: 'serial.issue',
      entityType: 'serial',
      entityId: `${s}:${serial.number}`,
      details: { formatted: serial.formatted, submissionId, ...(batchDocumentId ? { batchDocumentId } : {}) },
    });
    return serial;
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
    return this.tx(() => {
      const existing = this.get('SELECT * FROM serials WHERE scope = ? AND number = ?', s, number);
      if (!existing) throw new StorageError(`Serial ${s}:${number} not found`, { code: 'not_found', status: 404 });
      if (existing.status === 'void') throw new StorageError(`Serial ${s}:${number} is already void`, { code: 'already_void', status: 409 });
      if (existing.batch_document_id != null) {
        const doc = this.get('SELECT status FROM batch_documents WHERE id = ?', existing.batch_document_id);
        if (doc?.status === 'signing') {
          throw new StorageError('Cannot void a serial while its batch document is actively being signed', {
            code: 'document_signing',
            status: 409,
          });
        }
      }
      const row = this.get(
        `UPDATE serials SET status = 'void', voided_at = ${NOW}, voided_by = ?, void_reason = ?
         WHERE id = ? AND status = 'issued' RETURNING *`,
        voidedBy,
        trimmed,
        existing.id,
      );
      const serial = mapSerial(row);
      let linkedSubmissionIds = [];
      if (serial.submissionId != null) {
        const voidedSubs = this.all(
          `UPDATE submissions SET status = 'void', void_reason = ?, voided_at = ${NOW}, voided_by = ?, updated_at = ${NOW}
           WHERE (id = ? OR parent_submission_id = ?) AND status <> 'void'
           RETURNING id`,
          serial.voidReason,
          voidedBy,
          serial.submissionId,
          serial.submissionId,
        );
        linkedSubmissionIds = voidedSubs.map((r) => Number(r.id)).filter((rid) => rid !== serial.submissionId);
      }
      this.insertAudit({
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
        this.insertAudit({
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
        this.insertAudit({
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
    return this.all('SELECT * FROM serials WHERE scope = ? ORDER BY number', normalizeScope(scope)).map(mapSerial);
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
    return this.all(
      `${SERIAL_LEDGER_SELECT}
       WHERE (?1 IS NULL OR s.scope = ?1)
         AND (?2 IS NULL OR s.status = ?2)
         AND (?3 IS NULL OR upper(s.formatted) LIKE '%' || upper(?3) || '%' OR upper(s.scope) LIKE '%' || upper(?3) || '%' OR upper(coalesce(sc.line_key, '')) LIKE '%' || upper(?3) || '%' OR upper(coalesce(sc.label, '')) LIKE '%' || upper(?3) || '%')
         AND (?4 IS NULL OR sc.form_id = ?4 OR sub.form_id = ?4 OR EXISTS (SELECT 1 FROM submissions ch WHERE ch.parent_submission_id = s.submission_id AND ch.form_id = ?4))
         AND (?5 IS NULL OR sc.line_key = ?5 OR (sc.line_key IS NULL AND (s.scope = ?5 OR (?5 = 'default' AND s.scope = 'global'))))
       ORDER BY s.issued_at DESC, s.id DESC LIMIT ?6 OFFSET ?7`,
      normScope,
      normStatus,
      cleanQuery,
      cleanFormId,
      cleanLineKey,
      safeLimit,
      safeOffset,
    ).map(mapSerialLedger);
  }

  // Batch signing: signer profiles

  async createSignerProfile({ name, signaturePng = null, userId = null }) {
    const png = signaturePng ? Buffer.from(signaturePng) : null;
    return this.wrap(() =>
      mapSignerProfile(
        this.get(
          `INSERT INTO signer_profiles (name, user_id, signature_png, signature_sha256) VALUES (?, ?, ?, ?)
           RETURNING id, user_id, name, signature_sha256, is_default, created_at, updated_at`,
          String(name ?? '').trim(),
          userId,
          png,
          png && sha256(png),
        ),
      ),
    );
  }

  async getSignerProfile(id) {
    return mapSignerProfile(this.get(`${SIGNER_SELECT} WHERE id = ?`, id)) || null;
  }

  async listSignerProfiles({ userId = null } = {}) {
    if (userId != null) {
      return this.all(
        `${SIGNER_SELECT} WHERE user_id = ? OR user_id IS NULL ORDER BY is_default DESC, updated_at DESC, id DESC`,
        Number(userId),
      ).map(mapSignerProfile);
    }
    return this.all(`${SIGNER_SELECT} ORDER BY is_default DESC, updated_at DESC, id DESC`).map(mapSignerProfile);
  }

  async getSignerSignature(id) {
    return toBuffer(this.get('SELECT signature_png FROM signer_profiles WHERE id = ?', id)?.signature_png);
  }

  async setSignerSignature(id, signaturePng) {
    const png = Buffer.from(signaturePng);
    const row = this.wrap(() =>
      this.get(
        `UPDATE signer_profiles SET signature_png = ?, signature_sha256 = ?, updated_at = ${NOW} WHERE id = ?
         RETURNING id, user_id, name, signature_sha256, is_default, created_at, updated_at`,
        png,
        sha256(png),
        id,
      ),
    );
    if (!row) throw notFound('Signer profile', id);
    return mapSignerProfile(row);
  }

  async getUserDefaultSignerProfile(userId) {
    const uid = Number(userId);
    if (!Number.isInteger(uid) || uid <= 0) return null;
    const row = this.get(
      `${SIGNER_SELECT} WHERE user_id = ? AND is_default = 1 AND signature_png IS NOT NULL LIMIT 1`,
      uid,
    );
    return mapSignerProfile(row) || null;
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
    return this.tx(() => {
      const existing = this.get('SELECT id FROM signer_profiles WHERE user_id = ? AND is_default = 1 LIMIT 1', uid);
      if (existing) {
        const row = this.get(
          `UPDATE signer_profiles
           SET name = ?, signature_png = ?, signature_sha256 = ?, updated_at = ${NOW}
           WHERE id = ?
           RETURNING id, user_id, name, signature_sha256, is_default, created_at, updated_at`,
          cleanName,
          png,
          digest,
          existing.id,
        );
        return { profile: mapSignerProfile(row), replaced: true };
      }
      const row = this.get(
        `INSERT INTO signer_profiles (user_id, name, signature_png, signature_sha256, is_default)
         VALUES (?, ?, ?, ?, 1)
         RETURNING id, user_id, name, signature_sha256, is_default, created_at, updated_at`,
        uid,
        cleanName,
        png,
        digest,
      );
      return { profile: mapSignerProfile(row), replaced: false };
    });
  }

  async clearUserDefaultSignature(userId) {
    const uid = Number(userId);
    if (!Number.isInteger(uid) || uid <= 0) return { cleared: false };
    return this.tx(() => {
      const info = this.db
        .prepare(
          `UPDATE signer_profiles
           SET is_default = 0, signature_png = NULL, signature_sha256 = NULL, updated_at = ${NOW}
           WHERE user_id = ? AND is_default = 1`,
        )
        .run(uid);
      return { cleared: Number(info.changes ?? 0) > 0 };
    });
  }

  // Batch signing: batches

  async createBatch({ kind = 'generic', name = null, serialEnabled = true, serialScope = '', timezone = 'UTC', createdBy = null, via = null }) {
    const cleanKind = String(kind || 'generic').trim().toLowerCase();
    const useSerial = Boolean(serialEnabled);
    const scope = useSerial ? normalizeScope(serialScope) : '';
    const cleanName = name == null || String(name).trim() === '' ? null : String(name).trim();
    return this.tx(() => {
      const { id } = this.get(
        'INSERT INTO batches (kind, name, serial_enabled, serial_scope, timezone, created_by) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
        cleanKind,
        cleanName,
        useSerial ? 1 : 0,
        scope,
        timezone,
        createdBy,
      );
      this.insertAudit({
        actorUserId: createdBy,
        action: 'batch.create',
        entityType: 'batch',
        entityId: id,
        details: { kind: cleanKind, name: cleanName, serialEnabled: useSerial, serialScope: useSerial ? scope : null, timezone, ...(via ? { via } : {}) },
      });
      return this.batchIn(id);
    });
  }

  async renameBatch(id, name, { actorUserId = null, via = null } = {}) {
    const cleanName = name == null || String(name).trim() === '' ? null : String(name).trim();
    return this.tx(() => {
      const prev = this.get('SELECT name FROM batches WHERE id = ?', id);
      if (!prev) throw notFound('Batch', id);
      this.db.prepare(`UPDATE batches SET name = ?, updated_at = ${NOW} WHERE id = ?`).run(cleanName, id);
      this.insertAudit({
        actorUserId,
        action: 'batch.rename',
        entityType: 'batch',
        entityId: id,
        details: { previousName: prev.name ?? null, name: cleanName, ...(via ? { via } : {}) },
      });
      return this.batchIn(id);
    });
  }

  async getBatch(id) {
    return mapBatch(this.get(`${BATCH_SELECT} WHERE b.id = ?`, id)) || null;
  }

  async listBatches({ limit = 50 } = {}) {
    return this.all(`${BATCH_SELECT} ORDER BY b.id DESC LIMIT ?`, limit).map(mapBatch);
  }

  async getBatchSignature(id) {
    return toBuffer(this.get('SELECT signature_png FROM batches WHERE id = ?', id)?.signature_png);
  }

  async setBatchSigner(id, { signerProfileId = null, signerName, signaturePng, actorUserId = null }) {
    const png = Buffer.from(signaturePng);
    return this.tx(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE batches SET signer_profile_id = ?, signer_name = ?, signature_png = ?, signature_sha256 = ?, updated_at = ${NOW}
           WHERE id = ?`,
        )
        .run(signerProfileId, String(signerName).trim(), png, sha256(png), id);
      if (!changes) throw notFound('Batch', id);
      this.insertAudit({
        actorUserId,
        action: 'batch.signature',
        entityType: 'batch',
        entityId: id,
        details: { signerProfileId, signatureSha256: sha256(png) },
      });
      return this.batchIn(id);
    });
  }

  async setBatchPlacement(id, placement, { actorUserId = null, via = null } = {}) {
    return this.tx(() => {
      const { changes } = this.db.prepare(`UPDATE batches SET placement = ?, updated_at = ${NOW} WHERE id = ?`).run(JSON.stringify(placement), id);
      if (!changes) throw notFound('Batch', id);
      this.insertAudit({ actorUserId, action: 'batch.placement', entityType: 'batch', entityId: id, details: { placement, ...(via ? { via } : {}) } });
      return this.batchIn(id);
    });
  }

  async completeBatch(id, { completedAt = new Date().toISOString(), completedBy = null } = {}) {
    return this.tx(() => {
      const existing = this.get('SELECT id, completed_at FROM batches WHERE id = ?', id);
      if (!existing) throw notFound('Batch', id);
      if (existing.completed_at != null) {
        return { batch: this.batchIn(id), alreadyCompleted: true };
      }
      const counts = this.get(
        `SELECT count(*) AS total,
           coalesce(sum(CASE WHEN status = 'signed' THEN 1 ELSE 0 END), 0) AS signed,
           coalesce(sum(CASE WHEN status = 'signing' THEN 1 ELSE 0 END), 0) AS signing,
           coalesce(sum(CASE WHEN routing_status IN ('held', 'in_progress') THEN 1 ELSE 0 END), 0) AS routing
         FROM batch_documents WHERE batch_id = ?`,
        id,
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
      this.db
        .prepare(`UPDATE batches SET completed_at = ?, completed_by = ?, updated_at = ${NOW} WHERE id = ?`)
        .run(String(completedAt), completedBy, id);
      this.insertAudit({
        actorUserId: completedBy,
        action: 'batch.complete',
        entityType: 'batch',
        entityId: id,
        details: { signed: Number(counts.signed), total: Number(counts.total) },
      });
      return { batch: this.batchIn(id), alreadyCompleted: false };
    });
  }

  // Batch signing: documents

  async addBatchDocument({ batchId, filename, pdf, sha256: hash, pageCount, placement = null, maxDocuments, maxTotalBytes, actorUserId = null, via = null }) {
    const bytes = Buffer.from(pdf);
    return this.tx(() => {
      if (!this.get('SELECT id FROM batches WHERE id = ?', batchId)) throw notFound('Batch', batchId);
      const agg = this.get(
        `SELECT count(*) AS n, coalesce(sum(original_size), 0) AS bytes, coalesce(max(position), 0) AS last
         FROM batch_documents WHERE batch_id = ?`,
        batchId,
      );
      checkBatchLimits(Number(agg.n), Number(agg.bytes), bytes.length, { maxDocuments, maxTotalBytes });
      const position = Number(agg.last) + 1;
      const { id } = this.get(
        `INSERT INTO batch_documents (batch_id, position, filename, original_sha256, original_size, original_pdf, page_count, placement)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        batchId,
        position,
        filename,
        hash,
        bytes.length,
        bytes,
        pageCount,
        placement == null ? null : JSON.stringify(placement),
      );
      this.insertAudit({
        actorUserId,
        action: 'batch.document.upload',
        entityType: 'batch_document',
        entityId: id,
        details: { batchId, position, sha256: hash, size: bytes.length, pageCount, ...(via ? { via } : {}) },
      });
      return this.docIn(id);
    });
  }

  async listBatchDocuments(batchId) {
    return this.all(`${DOC_SELECT} WHERE d.batch_id = ? ORDER BY d.position`, batchId).map(mapBatchDocument);
  }

  async getBatchDocument(id) {
    return mapBatchDocument(this.get(`${DOC_SELECT} WHERE d.id = ?`, id)) || null;
  }

  async getBatchDocumentPdf(id, kind = 'original') {
    const column = kind === 'signed' ? 'signed_pdf' : 'original_pdf';
    return toBuffer(this.get(`SELECT ${column} AS pdf FROM batch_documents WHERE id = ?`, id)?.pdf);
  }

  async findBatchDocumentsBySignedSha256(signedSha256) {
    const hash = String(signedSha256 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return [];
    return this.all(
      `SELECT d.id, d.batch_id, d.position, d.filename, d.original_sha256, d.original_size, d.page_count,
          d.status, d.placement, d.claimed_at, d.signed_at, d.signer_name, d.signature_sha256, d.signature_intent, d.signed_sha256, d.last_error,
          d.created_at, d.updated_at, s.id AS serial_id, s.formatted AS serial, s.number AS serial_number, s.scope AS serial_scope,
          b.name AS batch_name, b.kind AS batch_kind, b.serial_scope AS batch_serial_scope, b.completed_at AS batch_completed_at
        FROM batch_documents d
        JOIN batches b ON b.id = d.batch_id
        LEFT JOIN serials s ON s.batch_document_id = d.id AND s.status = 'issued'
        WHERE d.signed_sha256 = ? AND d.status = 'signed'
        ORDER BY d.id DESC
        LIMIT 10`,
      hash,
    ).map((r) => ({
      ...mapBatchDocument(r),
      batchName: r.batch_name ?? null,
      batchKind: r.batch_kind ?? null,
      batchSerialScope: r.batch_serial_scope ?? null,
      batchCompletedAt: r.batch_completed_at == null ? null : String(r.batch_completed_at),
    }));
  }

  async setDocumentPlacement(id, placement, { actorUserId = null, via = null } = {}) {
    return this.tx(() => {
      const { changes } = this.db
        .prepare(`UPDATE batch_documents SET placement = ?, updated_at = ${NOW} WHERE id = ? AND status IN ('pending', 'skipped') AND (routing_status IS NULL OR routing_status = 'cancelled')`)
        .run(placement == null ? null : JSON.stringify(placement), id);
      if (!changes) throw this.unchangeable(id);
      this.insertAudit({ actorUserId, action: 'batch.document.placement', entityType: 'batch_document', entityId: id, details: { placement, ...(via ? { via } : {}) } });
      return this.docIn(id);
    });
  }

  async skipBatchDocument(id, { actorUserId = null } = {}) {
    return this.tx(() => {
      const { changes } = this.db.prepare(`UPDATE batch_documents SET status = 'skipped', updated_at = ${NOW} WHERE id = ? AND status = 'pending' AND (routing_status IS NULL OR routing_status = 'cancelled')`).run(id);
      if (!changes) {
        const doc = this.docIn(id);
        if (doc.status === 'skipped') return doc;
        throw this.unchangeable(id);
      }
      this.insertAudit({ actorUserId, action: 'batch.document.skip', entityType: 'batch_document', entityId: id, details: {} });
      return this.docIn(id);
    });
  }

  async claimDocumentSerial({ documentId, serialEnabled = true, scope, prefix = '', padding = 5, startNumber = 1, claimedAt, staleBefore, issuedBy = null }) {
    const useSerial = Boolean(serialEnabled);
    const s = useSerial ? normalizeScope(scope) : '';
    const settings = useSerial ? validateScopeSettings({ prefix, padding, startNumber }) : null;
    return this.tx(() => {
      const row = this.get('SELECT status, claimed_at, routing_status FROM batch_documents WHERE id = ?', documentId);
      if (!row) throw notFound('Batch document', documentId);
      if (row.status === 'signed') return { state: 'signed', document: this.docIn(documentId) };
      if (row.routing_status === 'held' || row.routing_status === 'in_progress') {
        throw new StorageError('This document is already signed and waiting on co-signers', { code: 'routing_locked', status: 409 });
      }
      if (row.status === 'signing') {
        if (new Date(row.claimed_at) > new Date(staleBefore)) return { state: 'busy', document: this.docIn(documentId) };
        if (useSerial) this.voidDocumentSerialsIn(documentId, 'Signing was interrupted before the signed PDF was saved', issuedBy);
      }
      let serial = null;
      if (useSerial) {
        this.ensureScopeIn(s, settings, issuedBy);
        serial = this.allocateIn({ scope: s, issuedBy, batchDocumentId: documentId });
      }
      this.db
        .prepare(`UPDATE batch_documents SET status = 'signing', claimed_at = ?, last_error = NULL, updated_at = ${NOW} WHERE id = ?`)
        .run(claimedAt, documentId);
      return { state: 'claimed', serial, document: this.docIn(documentId) };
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
    return this.tx(() => {
      const res =
        serialId != null
          ? this.db
              .prepare(
                `UPDATE batch_documents SET status = 'signed', signed_pdf = ?3, signed_sha256 = ?4, signed_at = ?5, signer_name = ?6,
                   signature_sha256 = ?7, signature_intent = ?8, placement = ?9, claimed_at = NULL, last_error = NULL,
                   routing_status = CASE WHEN routing_status = 'in_progress' THEN 'completed' ELSE routing_status END, updated_at = ${NOW}
                 WHERE id = ?1 AND status = 'signing'
                   AND EXISTS (SELECT 1 FROM serials WHERE id = ?2 AND batch_document_id = ?1 AND status = 'issued')`,
              )
              .run(
                documentId,
                serialId,
                Buffer.from(signedPdf),
                signedSha256,
                signedAt,
                signerName,
                signatureSha256,
                signatureIntent,
                JSON.stringify(placement),
              )
          : this.db
              .prepare(
                `UPDATE batch_documents SET status = 'signed', signed_pdf = ?2, signed_sha256 = ?3, signed_at = ?4, signer_name = ?5,
                   signature_sha256 = ?6, signature_intent = ?7, placement = ?8, claimed_at = NULL, last_error = NULL,
                   routing_status = CASE WHEN routing_status = 'in_progress' THEN 'completed' ELSE routing_status END, updated_at = ${NOW}
                 WHERE id = ?1 AND status = 'signing'`,
              )
              .run(
                documentId,
                Buffer.from(signedPdf),
                signedSha256,
                signedAt,
                signerName,
                signatureSha256,
                signatureIntent,
                JSON.stringify(placement),
              );
      if (!res.changes) throw new StorageError(`Batch document ${documentId} is no longer being signed with that serial`, { code: 'claim_lost', status: 409 });
      const doc = this.docIn(documentId);
      this.insertAudit({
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
    return this.tx(() => {
      const voided = serialId != null ? this.voidDocumentSerialsIn(documentId, reason, actorUserId, serialId) : [];
      this.db
        .prepare(`UPDATE batch_documents SET status = 'pending', claimed_at = NULL, last_error = ?, updated_at = ${NOW} WHERE id = ? AND status = 'signing'`)
        .run(reason, documentId);
      this.insertAudit({
        actorUserId,
        action: 'batch.document.sign_failed',
        entityType: 'batch_document',
        entityId: documentId,
        details: { reason, voided: voided.map((s) => s.formatted) },
      });
      return this.docIn(documentId);
    });
  }

  voidDocumentSerialsIn(documentId, reason, voidedBy, serialId = null) {
    const voided = this.all(
      `UPDATE serials SET status = 'void', voided_at = ${NOW}, voided_by = ?1, void_reason = ?2
       WHERE batch_document_id = ?3 AND status = 'issued' AND (?4 IS NULL OR id = ?4) RETURNING *`,
      voidedBy,
      reason,
      documentId,
      serialId,
    ).map(mapSerial);
    for (const serial of voided) {
      this.insertAudit({
        actorUserId: voidedBy,
        action: 'serial.void',
        entityType: 'serial',
        entityId: `${serial.scope}:${serial.number}`,
        details: { formatted: serial.formatted, reason, batchDocumentId: documentId },
      });
    }
    return voided;
  }

  batchIn(id) {
    const row = this.get(`${BATCH_SELECT} WHERE b.id = ?`, id);
    if (!row) throw notFound('Batch', id);
    return mapBatch(row);
  }

  docIn(id) {
    const row = this.get(`${DOC_SELECT} WHERE d.id = ?`, id);
    if (!row) throw notFound('Batch document', id);
    return mapBatchDocument(row);
  }

  unchangeable(id) {
    return this.docIn(id).status === 'signed'
      ? new StorageError(`Document ${id} is already signed`, { code: 'already_signed', status: 409 })
      : new StorageError(`Document ${id} is being signed`, { code: 'busy', status: 409 });
  }

  // Uploaded PDF co-signer routing (#97)

  async replaceDocumentCosigners(documentId, cosigners, { actorUserId = null, via = null } = {}) {
    const id = Number(documentId);
    const list = Array.isArray(cosigners) ? cosigners : [];
    return this.tx(() => {
      const doc = this.get('SELECT id, status, routing_status FROM batch_documents WHERE id = ?', id);
      if (!doc) throw notFound('Batch document', id);
      if (doc.status === 'signed') throw new StorageError(`Document ${id} is already signed`, { code: 'already_signed', status: 409 });
      if (doc.routing_status === 'in_progress') {
        throw new StorageError('Co-signers cannot be changed after the document has been sent', { code: 'routing_locked', status: 409 });
      }
      this.db.prepare(`DELETE FROM batch_guest_invites WHERE document_id = ? AND consumed_at IS NULL`).run(id);
      this.db.prepare(`DELETE FROM batch_document_signers WHERE document_id = ? AND kind = 'guest'`).run(id);
      let stage = 1;
      for (const c of list) {
        this.db
          .prepare(
            `INSERT INTO batch_document_signers
               (document_id, stage_index, kind, status, recipient_name, recipient_email, require_email_code, placement)
             VALUES (?, ?, 'guest', 'waiting', ?, ?, ?, ?)`,
          )
          .run(id, stage, c.recipientName || null, c.recipientEmail || null, c.requireEmailCode ? 1 : 0, JSON.stringify(c.placement));
        stage += 1;
      }
      this.db
        .prepare(`UPDATE batch_documents SET stage_count = ?, current_stage_index = 0, routing_status = CASE WHEN routing_status = 'held' THEN 'held' ELSE NULL END, updated_at = ${NOW} WHERE id = ?`)
        .run(1 + list.length, id);
      this.insertAudit({
        actorUserId,
        action: 'batch.document.cosigners',
        entityType: 'batch_document',
        entityId: id,
        details: { count: list.length, emails: list.map((c) => c.recipientEmail).filter(Boolean), ...(via ? { via } : {}) },
      });
      return this.listDocumentSignersSync(id);
    });
  }

  listDocumentSignersSync(documentId) {
    return this.all(`${BATCH_DOCUMENT_SIGNER_SELECT} WHERE document_id = ? ORDER BY stage_index`, Number(documentId)).map(mapBatchDocumentSigner);
  }

  async listDocumentSigners(documentId) {
    return this.listDocumentSignersSync(documentId);
  }

  async getDocumentSigner(id) {
    return mapBatchDocumentSigner(this.get(`${BATCH_DOCUMENT_SIGNER_SELECT} WHERE id = ?`, Number(id))) || null;
  }

  async getDocumentSignerSignature(id) {
    return toBuffer(this.get('SELECT signature_png FROM batch_document_signers WHERE id = ?', Number(id))?.signature_png);
  }

  async getDocumentRoutingPdf(documentId) {
    return toBuffer(this.get('SELECT routing_pdf FROM batch_documents WHERE id = ?', Number(documentId))?.routing_pdf);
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
    return this.tx(() => {
      const guests = this.get(`SELECT count(*) AS n FROM batch_document_signers WHERE document_id = ? AND kind = 'guest' AND status = 'waiting'`, documentId);
      if (!hold && Number(guests.n) < 1) throw new StorageError('Add at least one co-signer before routing', { code: 'no_cosigners', status: 409 });
      const routingStatus = hold && Number(guests.n) < 1 ? 'held' : 'in_progress';
      const stageIndex = routingStatus === 'held' ? 0 : 1;
      const res =
        serialId != null
          ? this.db
              .prepare(
                `UPDATE batch_documents SET status = 'pending', claimed_at = NULL, last_error = NULL,
                   routing_status = ?, current_stage_index = ?, routing_pdf = ?, routing_sha256 = ?,
                   placement = ?, signer_name = ?, signature_sha256 = ?, signature_intent = ?, updated_at = ${NOW}
                 WHERE id = ? AND status = 'signing'
                   AND EXISTS (SELECT 1 FROM serials WHERE id = ? AND batch_document_id = ? AND status = 'issued')`,
              )
              .run(routingStatus, stageIndex, Buffer.from(routingPdf), routingSha256, JSON.stringify(placement), signerName, signatureSha256, signatureIntent, documentId, serialId, documentId)
          : this.db
              .prepare(
                `UPDATE batch_documents SET status = 'pending', claimed_at = NULL, last_error = NULL,
                   routing_status = ?, current_stage_index = ?, routing_pdf = ?, routing_sha256 = ?,
                   placement = ?, signer_name = ?, signature_sha256 = ?, signature_intent = ?, updated_at = ${NOW}
                 WHERE id = ? AND status = 'signing'`,
              )
              .run(routingStatus, stageIndex, Buffer.from(routingPdf), routingSha256, JSON.stringify(placement), signerName, signatureSha256, signatureIntent, documentId);
      if (!res.changes) throw new StorageError(`Batch document ${documentId} is no longer being signed`, { code: 'claim_lost', status: 409 });
      this.db.prepare(`DELETE FROM batch_document_signers WHERE document_id = ? AND stage_index = 0`).run(documentId);
      this.db
        .prepare(
          `INSERT INTO batch_document_signers
             (document_id, stage_index, kind, status, recipient_name, placement, signer_name, signer_user_id, signed_at,
              signature_intent, signature_sha256, signature_png, date_text, prev_hash, stage_hash, pdf_sha256, signed_pdf)
           VALUES (?, 0, 'workspace', 'signed', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        )
        .run(
          documentId,
          signerName,
          JSON.stringify(placement),
          signerName,
          signerUserId,
          signedAt,
          signatureIntent,
          signatureSha256,
          Buffer.from(signaturePng),
          dateText,
          stageHash,
          routingSha256,
          Buffer.from(routingPdf),
        );
      if (routingStatus === 'in_progress') {
        this.db.prepare(`UPDATE batch_document_signers SET status = 'pending', updated_at = ${NOW} WHERE document_id = ? AND stage_index = 1`).run(documentId);
      }
      const doc = this.docIn(documentId);
      this.insertAudit({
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
    return this.tx(() => {
      const doc = this.get('SELECT id, routing_status, current_stage_index, status FROM batch_documents WHERE id = ?', documentId);
      if (!doc) throw notFound('Batch document', documentId);
      if (doc.routing_status !== 'in_progress' || Number(doc.current_stage_index) !== Number(expectedStageIndex)) {
        throw new StorageError('This document is no longer waiting for that signer', { code: 'stale_stage', status: 409 });
      }
      const updated = this.db
        .prepare(
          `UPDATE batch_document_signers SET status = 'signed', signer_name = ?, signed_at = ?, signature_intent = ?,
             signature_sha256 = ?, signature_png = ?, date_text = ?, prev_hash = ?, stage_hash = ?, pdf_sha256 = ?, signed_pdf = ?, updated_at = ${NOW}
           WHERE id = ? AND document_id = ? AND stage_index = ? AND status = 'pending'`,
        )
        .run(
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
          signerId,
          documentId,
          expectedStageIndex,
        );
      if (!updated.changes) throw new StorageError('This signer stage is no longer pending', { code: 'stale_stage', status: 409 });
      if (nextStageIndex != null) {
        this.db
          .prepare(`UPDATE batch_documents SET current_stage_index = ?, routing_pdf = ?, routing_sha256 = ?, updated_at = ${NOW} WHERE id = ?`)
          .run(nextStageIndex, Buffer.from(signedPdf), pdfSha256, documentId);
        this.db.prepare(`UPDATE batch_document_signers SET status = 'pending', updated_at = ${NOW} WHERE document_id = ? AND stage_index = ?`).run(documentId, nextStageIndex);
      } else {
        this.db
          .prepare(`UPDATE batch_documents SET routing_pdf = ?, routing_sha256 = ?, updated_at = ${NOW} WHERE id = ?`)
          .run(Buffer.from(signedPdf), pdfSha256, documentId);
      }
      this.insertAudit({
        actorUserId,
        action: 'batch.document.cosigner_sign',
        entityType: 'batch_document',
        entityId: documentId,
        details: { stageIndex: expectedStageIndex, signerName, signatureSha256, pdfSha256, stageHash, ...auditDetails },
      });
      return { document: this.docIn(documentId), signer: mapBatchDocumentSigner(this.get(`${BATCH_DOCUMENT_SIGNER_SELECT} WHERE id = ?`, signerId)) };
    });
  }

  async reopenDocumentSigner(signerId) {
    this.db
      .prepare(`UPDATE batch_document_signers SET status = 'pending', updated_at = ${NOW} WHERE id = ? AND status IN ('revoked', 'expired', 'waiting')`)
      .run(Number(signerId));
    return this.getDocumentSigner(signerId);
  }

  async startDocumentRouting(documentId) {
    return this.tx(() => {
      const doc = this.get('SELECT id, routing_status, status FROM batch_documents WHERE id = ?', Number(documentId));
      if (!doc) throw notFound('Batch document', documentId);
      if (doc.routing_status !== 'held' || doc.status !== 'pending') {
        throw new StorageError('Sign your part before sending this document on', { code: 'not_held', status: 409 });
      }
      const guests = this.get(`SELECT count(*) AS n FROM batch_document_signers WHERE document_id = ? AND kind = 'guest' AND status = 'waiting'`, documentId);
      if (Number(guests.n) < 1) throw new StorageError('Add at least one co-signer before sending', { code: 'no_cosigners', status: 409 });
      this.db
        .prepare(`UPDATE batch_documents SET routing_status = 'in_progress', current_stage_index = 1, updated_at = ${NOW} WHERE id = ?`)
        .run(documentId);
      this.db.prepare(`UPDATE batch_document_signers SET status = 'pending', updated_at = ${NOW} WHERE document_id = ? AND stage_index = 1`).run(documentId);
      return this.docIn(documentId);
    });
  }

  async claimRoutedDocumentFinal(documentId) {
    return this.tx(() => {
      const { changes } = this.db
        .prepare(`UPDATE batch_documents SET status = 'signing', claimed_at = ${NOW}, updated_at = ${NOW} WHERE id = ? AND routing_status IN ('held', 'in_progress') AND status = 'pending'`)
        .run(Number(documentId));
      if (!changes) {
        const doc = this.docIn(documentId);
        if (doc.status === 'signed') return { state: 'signed', document: doc };
        throw new StorageError(`Document ${documentId} is not ready to finalize`, { code: 'busy', status: 409 });
      }
      return { state: 'claimed', document: this.docIn(documentId) };
    });
  }

  async releaseRoutedDocumentFinalClaim(documentId) {
    this.db
      .prepare(`UPDATE batch_documents SET status = 'pending', claimed_at = NULL, updated_at = ${NOW} WHERE id = ? AND status = 'signing' AND routing_status IN ('held', 'in_progress')`)
      .run(Number(documentId));
  }

  async cancelDocumentRouting(documentId, { actorUserId = null, reason = 'cancelled' } = {}) {
    return this.tx(() => {
      const doc = this.get('SELECT id, routing_status, status FROM batch_documents WHERE id = ?', documentId);
      if (!doc) throw notFound('Batch document', documentId);
      if (doc.status === 'signed') throw new StorageError(`Document ${documentId} is already signed`, { code: 'already_signed', status: 409 });
      if (doc.routing_status !== 'in_progress' && doc.routing_status !== 'held') {
        throw new StorageError('This document is not waiting on co-signers', { code: 'not_routing', status: 409 });
      }
      const guests = this.all(
        `SELECT recipient_name, recipient_email, require_email_code, placement FROM batch_document_signers
         WHERE document_id = ? AND kind = 'guest' ORDER BY stage_index`,
        documentId,
      );
      this.db.prepare(`DELETE FROM batch_guest_invites WHERE document_id = ?`).run(documentId);
      this.db.prepare(`DELETE FROM batch_document_signers WHERE document_id = ?`).run(documentId);
      let stage = 1;
      for (const guest of guests) {
        this.db
          .prepare(
            `INSERT INTO batch_document_signers
               (document_id, stage_index, kind, status, recipient_name, recipient_email, require_email_code, placement)
             VALUES (?, ?, 'guest', 'waiting', ?, ?, ?, ?)`,
          )
          .run(documentId, stage, guest.recipient_name, guest.recipient_email, guest.require_email_code, guest.placement);
        stage += 1;
      }
      this.db
        .prepare(`UPDATE batch_documents SET routing_status = 'cancelled', routing_pdf = NULL, routing_sha256 = NULL, current_stage_index = 0, status = 'pending', claimed_at = NULL, updated_at = ${NOW} WHERE id = ?`)
        .run(documentId);
      this.insertAudit({
        actorUserId,
        action: 'batch.document.route_cancel',
        entityType: 'batch_document',
        entityId: documentId,
        details: { reason },
      });
      return this.docIn(documentId);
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
    return this.wrap(() => {
      const inserted = this.get(
        `INSERT INTO batch_guest_invites
           (token_sha256, token_prefix, document_id, signer_id, recipient_name, recipient_email, require_email_code, expires_at, created_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        tokenSha256,
        tokenPrefix,
        Number(documentId),
        Number(signerId),
        recipientName || null,
        recipientEmail || null,
        requireEmailCode ? 1 : 0,
        String(expiresAt),
        createdByUserId != null ? Number(createdByUserId) : null,
      );
      return mapBatchGuestInvite(this.get(`${BATCH_GUEST_INVITE_SELECT} WHERE g.id = ?`, inserted.id));
    });
  }

  async getBatchGuestInvite(id) {
    return mapBatchGuestInvite(this.get(`${BATCH_GUEST_INVITE_SELECT} WHERE g.id = ?`, Number(id))) || null;
  }

  async getBatchGuestInviteByTokenHash(tokenSha256) {
    return mapBatchGuestInviteAuth(this.get(`${BATCH_GUEST_INVITE_AUTH_SELECT} WHERE g.token_sha256 = ?`, String(tokenSha256))) || null;
  }

  async listBatchGuestInvites({ documentId = null, limit = 100 } = {}) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 200);
    return this.all(
      `${BATCH_GUEST_INVITE_SELECT}
       WHERE (?1 IS NULL OR g.document_id = ?1)
       ORDER BY g.created_at DESC, g.id DESC LIMIT ?2`,
      documentId != null ? Number(documentId) : null,
      safeLimit,
    ).map(mapBatchGuestInvite);
  }

  async revokeBatchGuestInvite(id, revokedAt = new Date().toISOString()) {
    const numId = Number(id);
    return this.tx(() => {
      const existing = this.get('SELECT id, consumed_at, revoked_at, signer_id FROM batch_guest_invites WHERE id = ?', numId);
      if (!existing) throw notFound('Guest invite', numId);
      if (existing.consumed_at != null) throw new StorageError('This guest signing link has already been completed', { code: 'already_consumed', status: 409 });
      if (existing.revoked_at != null) throw new StorageError('This guest signing link has already been revoked', { code: 'already_revoked', status: 409 });
      this.db.prepare('UPDATE batch_guest_invites SET revoked_at = ? WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL').run(String(revokedAt), numId);
      this.db.prepare(`UPDATE batch_document_signers SET status = 'revoked', updated_at = ${NOW} WHERE id = ? AND status = 'pending'`).run(existing.signer_id);
      return mapBatchGuestInvite(this.get(`${BATCH_GUEST_INVITE_SELECT} WHERE g.id = ?`, numId));
    });
  }

  async setBatchGuestInviteEmailCode({ id, emailCodeSha256, emailCodeExpiresAt }) {
    const numId = Number(id);
    return this.tx(() => {
      const updated = this.get(
        `UPDATE batch_guest_invites SET email_code_sha256 = ?, email_code_expires_at = ?, email_code_attempts = 0
         WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL RETURNING id`,
        String(emailCodeSha256),
        String(emailCodeExpiresAt),
        numId,
      );
      if (!updated) throw notFound('Guest invite', numId);
      return mapBatchGuestInvite(this.get(`${BATCH_GUEST_INVITE_SELECT} WHERE g.id = ?`, numId));
    });
  }

  async recordBatchGuestInviteEmailCodeFailure(id) {
    const row = this.get(
      `UPDATE batch_guest_invites SET email_code_attempts = email_code_attempts + 1
       WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL RETURNING email_code_attempts`,
      Number(id),
    );
    return row ? Number(row.email_code_attempts) : null;
  }

  async claimBatchGuestInvite({ tokenSha256, now = new Date().toISOString(), signerName, emailVerifiedAt = null }) {
    const nowIso = String(now);
    return this.tx(() => {
      const claimed = this.get(
        `UPDATE batch_guest_invites
         SET consumed_at = ?, signer_name = ?, email_verified_at = COALESCE(email_verified_at, ?)
         WHERE token_sha256 = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
         RETURNING id`,
        nowIso,
        String(signerName || '').trim().slice(0, 120),
        emailVerifiedAt ? String(emailVerifiedAt) : null,
        String(tokenSha256),
        nowIso,
      );
      if (!claimed) {
        const existing = this.get('SELECT id, consumed_at, revoked_at, expires_at FROM batch_guest_invites WHERE token_sha256 = ?', String(tokenSha256));
        if (!existing) throw new StorageError('Invalid guest signing link', { code: 'invalid_invite', status: 404 });
        if (existing.revoked_at != null) throw new StorageError('This guest signing link has been revoked', { code: 'invite_revoked', status: 410 });
        if (existing.consumed_at != null) throw new StorageError('This document has already been signed with this link', { code: 'invite_consumed', status: 409 });
        throw new StorageError('This guest signing link has expired', { code: 'invite_expired', status: 410 });
      }
      return mapBatchGuestInvite(this.get(`${BATCH_GUEST_INVITE_SELECT} WHERE g.id = ?`, claimed.id));
    });
  }

  async releaseBatchGuestInviteClaim({ id, consumedAt }) {
    this.db
      .prepare(`UPDATE batch_guest_invites SET consumed_at = NULL, signer_name = NULL WHERE id = ? AND consumed_at = ?`)
      .run(Number(id), String(consumedAt));
  }

  async findBatchDocumentsByStagePdfSha256(pdfSha256) {
    const hash = String(pdfSha256 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return [];
    return this.all(
      `SELECT d.id FROM batch_document_signers s JOIN batch_documents d ON d.id = s.document_id
       WHERE s.pdf_sha256 = ? OR d.routing_sha256 = ? ORDER BY d.id DESC LIMIT 10`,
      hash,
      hash,
    ).map((r) => this.docIn(r.id));
  }

  async verifyBatchDocumentStageChain(documentId) {
    const doc = await this.getBatchDocument(documentId);
    if (!doc) throw notFound('Batch document', documentId);
    return verifyBatchDocumentStageChain(doc, await this.listDocumentSigners(documentId));
  }

  // Audit

  async appendAudit(entry) {
    return this.tx(() => this.insertAudit(entry));
  }

  insertAudit({ actorUserId = null, action, entityType, entityId = null, details = {} }) {
    if (!action || !entityType) throw new StorageError('audit entries need action and entityType', { code: 'invalid_audit' });
    const last = this.get('SELECT entry_hash FROM audit_log ORDER BY id DESC LIMIT 1');
    const prevHash = last?.entry_hash ?? null;
    const rec = prepareAuditRecord({ prevHash, actorUserId, action, entityType, entityId, details });
    return mapAudit(
      this.get(
        `INSERT INTO audit_log (occurred_at, actor_user_id, action, entity_type, entity_id, details, prev_hash, entry_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        rec.occurredAt,
        rec.actorId,
        rec.action,
        rec.entityType,
        rec.entityIdStr,
        rec.detailsJson,
        rec.prevHash,
        rec.entryHash,
      ),
    );
  }

  async verifyAuditChain() {
    const verifier = createAuditChainVerifier();
    let afterId = null;
    const chunkSize = 2000;
    while (true) {
      const rows = this.all(
        `SELECT * FROM audit_log
         WHERE (?1 IS NULL OR id > ?1)
         ORDER BY id ASC LIMIT ?2`,
        afterId,
        chunkSize,
      );
      if (!rows.length) break;
      for (const row of rows) {
        if (!verifier.push(mapAudit(row))) {
          const { n } = this.get('SELECT count(*) AS n FROM audit_log');
          return verifier.result(Number(n));
        }
        afterId = row.id;
      }
      if (rows.length < chunkSize) break;
    }
    return verifier.result();
  }

  async listAudit({ entityType = null, entityId = null, limit = 200 } = {}) {
    return this.all(
      `SELECT * FROM audit_log
       WHERE (?1 IS NULL OR entity_type = ?1) AND (?2 IS NULL OR entity_id = ?2)
       ORDER BY id LIMIT ?3`,
      entityType,
      entityId == null ? null : String(entityId),
      limit,
    ).map(mapAudit);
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

    return this.tx(() => {
      const row = this.get(
        `INSERT INTO delivery_destinations (name, adapter, scope_type, form_id, events, enabled, config, secret_encrypted, secret_hint, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        cleanName,
        adapter,
        scopeType,
        cleanFormId,
        JSON.stringify(cleanEvents),
        enabled ? 1 : 0,
        JSON.stringify(config ?? {}),
        secretEncrypted,
        secretHint,
        actorUserId,
        actorUserId,
      );
      this.insertAudit({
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
    const row = this.get('SELECT * FROM delivery_destinations WHERE id = ?', id);
    if (!row) return null;
    return includeSecret ? mapDeliveryDestinationWithSecret(row) : mapDeliveryDestination(row);
  }

  async listDeliveryDestinations({ scopeType = null, formId = null, enabledOnly = false, eventType = null } = {}) {
    if (scopeType != null && !DELIVERY_SCOPE_TYPES.includes(scopeType)) {
      throw new StorageError(`Invalid scope type "${scopeType}"`, { code: 'invalid_scope_type', status: 400 });
    }
    const cleanFormId = formId == null || formId === '' ? null : String(formId).trim().toLowerCase();
    const rows = this.all(
      `SELECT * FROM delivery_destinations
       WHERE (?1 IS NULL OR scope_type = ?1)
         AND (?2 IS NULL OR form_id = ?2)
         AND (?3 = 0 OR enabled = 1)
       ORDER BY id ASC`,
      scopeType,
      cleanFormId,
      enabledOnly ? 1 : 0,
    ).map(mapDeliveryDestination);
    if (!eventType) return rows;
    return rows.filter((d) => Array.isArray(d.events) && d.events.includes(eventType));
  }

  async updateDeliveryDestination(id, { name, enabled, events, config, secretEncrypted, secretHint, actorUserId = null } = {}) {
    return this.tx(() => {
      const cur = this.get('SELECT * FROM delivery_destinations WHERE id = ?', id);
      if (!cur) throw notFound('Delivery destination', id);
      const nextName = name !== undefined ? String(name ?? '').trim() : cur.name;
      if (!nextName) throw new StorageError('Destination name is required', { code: 'invalid_destination', status: 400 });
      const nextEvents =
        events !== undefined
          ? [...new Set(Array.isArray(events) ? events : [])].filter((e) => DELIVERY_EVENT_TYPES.includes(e))
          : JSON.parse(cur.events);
      if (!nextEvents.length) throw new StorageError('At least one valid delivery event is required', { code: 'invalid_events', status: 400 });
      const nextEnabled = enabled !== undefined ? (enabled ? 1 : 0) : cur.enabled;
      const nextConfig = config !== undefined ? JSON.stringify(config ?? {}) : cur.config;
      const nextSecret = secretEncrypted !== undefined ? secretEncrypted : cur.secret_encrypted;
      const nextHint = secretHint !== undefined ? secretHint : cur.secret_hint;

      const row = this.get(
        `UPDATE delivery_destinations
         SET name = ?2, events = ?3, enabled = ?4, config = ?5, secret_encrypted = ?6, secret_hint = ?7, updated_by = ?8, updated_at = ${NOW}
         WHERE id = ?1 RETURNING *`,
        id,
        nextName,
        JSON.stringify(nextEvents),
        nextEnabled,
        nextConfig,
        nextSecret,
        nextHint,
        actorUserId,
      );
      this.insertAudit({
        actorUserId,
        action: 'delivery.destination.update',
        entityType: 'delivery_destination',
        entityId: id,
        details: {
          adapter: row.adapter,
          scopeType: row.scope_type,
          formId: row.form_id ?? null,
          events: nextEvents,
          enabled: Boolean(nextEnabled),
          secretRotated: secretEncrypted !== undefined,
        },
      });
      return mapDeliveryDestination(row);
    });
  }

  async deleteDeliveryDestination(id, { actorUserId = null } = {}) {
    return this.tx(() => {
      const cur = this.get('SELECT * FROM delivery_destinations WHERE id = ?', id);
      if (!cur) return false;
      this.db.prepare('DELETE FROM delivery_destinations WHERE id = ?').run(id);
      this.insertAudit({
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
    return this.tx(() => {
      const inserted = this.get(
        `INSERT INTO delivery_jobs (destination_id, destination_name, adapter, event_type, entity_type, entity_id, form_id, idempotency_key, max_attempts, payload_meta, created_by, next_attempt_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING *`,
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
      );
      if (inserted) return { job: mapDeliveryJob(inserted), created: true };
      const existing = this.get('SELECT * FROM delivery_jobs WHERE idempotency_key = ?', cleanKey);
      return { job: mapDeliveryJob(existing), created: false };
    });
  }

  async getDeliveryJob(id) {
    return mapDeliveryJob(this.get('SELECT * FROM delivery_jobs WHERE id = ?', id)) || null;
  }

  async listDeliveryJobs({ status = null, destinationId = null, adapter = null, formId = null, entityType = null, entityId = null, limit = 100, offset = 0 } = {}) {
    if (status != null && !DELIVERY_JOB_STATUSES.includes(status)) {
      throw new StorageError(`Invalid delivery status "${status}"`, { code: 'invalid_status', status: 400 });
    }
    if (adapter != null && !DELIVERY_ADAPTERS.includes(adapter)) {
      throw new StorageError(`Invalid delivery adapter "${adapter}"`, { code: 'invalid_adapter', status: 400 });
    }
    return this.all(
      `SELECT * FROM delivery_jobs
       WHERE (?1 IS NULL OR status = ?1)
         AND (?2 IS NULL OR destination_id = ?2)
         AND (?3 IS NULL OR adapter = ?3)
         AND (?4 IS NULL OR form_id = ?4)
         AND (?5 IS NULL OR entity_type = ?5)
         AND (?6 IS NULL OR entity_id = ?6)
       ORDER BY id DESC LIMIT ?7 OFFSET ?8`,
      status,
      destinationId,
      adapter,
      formId,
      entityType,
      entityId,
      limit,
      offset,
    ).map(mapDeliveryJob);
  }

  async getDeliveryJobCounts({ formId = null } = {}) {
    const rows = this.all(
      `SELECT status, count(*) AS n FROM delivery_jobs WHERE (?1 IS NULL OR form_id = ?1) GROUP BY status`,
      formId,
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
    return this.tx(() => {
      const due = this.all(
        `SELECT id FROM delivery_jobs
         WHERE (status IN ('pending', 'failed') AND next_attempt_at <= ?1)
            OR (status = 'processing' AND locked_at <= ?2)
         ORDER BY next_attempt_at ASC, id ASC
         LIMIT ?3`,
        String(now),
        String(stale),
        cap,
      );
      if (!due.length) return [];
      const claimed = [];
      const stmt = this.db.prepare(
        `UPDATE delivery_jobs
         SET status = 'processing', locked_at = ?2, locked_by = ?3, attempts = attempts + 1, updated_at = ?2
         WHERE id = ?1
         RETURNING *`,
      );
      for (const { id } of due) {
        const row = stmt.get(id, String(now), String(workerId));
        if (row) claimed.push(mapDeliveryJob(row));
      }
      return claimed;
    });
  }

  async claimDeliveryJobById(id, { workerId = 'worker', now = new Date().toISOString() } = {}) {
    return this.tx(() => {
      const row = this.get(
        `UPDATE delivery_jobs
         SET status = 'processing', locked_at = ?2, locked_by = ?3, attempts = attempts + 1, updated_at = ?2
         WHERE id = ?1 AND status IN ('pending', 'failed')
         RETURNING *`,
        id,
        String(now),
        String(workerId),
      );
      return mapDeliveryJob(row) || null;
    });
  }

  async completeDeliveryJob(id, { status, completedAt = null, nextAttemptAt = null, lastError = null, responseStatus = null, externalId = null, payloadMeta = undefined }) {
    if (!['succeeded', 'failed', 'dead'].includes(status)) {
      throw new StorageError(`Invalid completed delivery status "${status}"`, { code: 'invalid_status', status: 400 });
    }
    return this.tx(() => {
      const cur = this.get('SELECT payload_meta FROM delivery_jobs WHERE id = ?', id);
      if (!cur) throw notFound('Delivery job', id);
      const nextMeta = payloadMeta !== undefined ? JSON.stringify(payloadMeta ?? {}) : cur.payload_meta;
      const row = this.get(
        `UPDATE delivery_jobs
         SET status = ?2,
             completed_at = ?3,
             next_attempt_at = COALESCE(?4, next_attempt_at),
             locked_at = NULL,
             locked_by = NULL,
             last_error = ?5,
             response_status = ?6,
             external_id = COALESCE(?7, external_id),
             payload_meta = ?8,
             updated_at = ${NOW}
         WHERE id = ?1
         RETURNING *`,
        id,
        status,
        completedAt,
        nextAttemptAt,
        lastError,
        responseStatus,
        externalId,
        nextMeta,
      );
      return mapDeliveryJob(row);
    });
  }

  async retryDeliveryJob(id, { now = new Date().toISOString(), actorUserId = null } = {}) {
    return this.tx(() => {
      const cur = this.get('SELECT * FROM delivery_jobs WHERE id = ?', id);
      if (!cur) throw notFound('Delivery job', id);
      if (cur.status !== 'failed' && cur.status !== 'dead') {
        throw new StorageError('Only failed or dead delivery jobs can be retried', { code: 'job_not_retryable', status: 409 });
      }
      const row = this.get(
        `UPDATE delivery_jobs
         SET status = 'pending',
             next_attempt_at = ?2,
             locked_at = NULL,
             locked_by = NULL,
             completed_at = NULL,
             last_error = NULL,
             max_attempts = max(max_attempts, attempts + 1),
             updated_at = ?2
         WHERE id = ?1
         RETURNING *`,
        id,
        String(now),
      );
      this.insertAudit({
        actorUserId,
        action: 'delivery.job.retry',
        entityType: 'delivery_job',
        entityId: id,
        details: { adapter: cur.adapter, eventType: cur.event_type, attempts: Number(cur.attempts) },
      });
      return mapDeliveryJob(row);
    });
  }

  async createDeliveryDownloadToken({ tokenSha256, jobId = null, entityType, entityId, expiresAt }) {
    return this.wrap(() =>
      mapDeliveryDownloadToken(
        this.get(
          `INSERT INTO delivery_download_tokens (token_sha256, job_id, entity_type, entity_id, expires_at)
           VALUES (?, ?, ?, ?, ?) RETURNING *`,
          tokenSha256,
          jobId,
          entityType,
          entityId,
          String(expiresAt),
        ),
      ),
    );
  }

  async consumeDeliveryDownloadToken(tokenSha256, { now = new Date().toISOString() } = {}) {
    return this.tx(() =>
      mapDeliveryDownloadToken(
        this.get(
          `UPDATE delivery_download_tokens
           SET download_count = download_count + 1, last_downloaded_at = ?2
           WHERE token_sha256 = ?1 AND expires_at > ?2
           RETURNING *`,
          tokenSha256,
          String(now),
        ),
      ) || null,
    );
  }

  async deleteExpiredDeliveryDownloadTokens({ now = new Date().toISOString() } = {}) {
    return this.wrap(() => {
      const { changes } = this.db.prepare('DELETE FROM delivery_download_tokens WHERE expires_at <= ?').run(String(now));
      return Number(changes || 0);
    });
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
    return this.wrap(() => {
      const inserted = this.get(
        `INSERT INTO agent_invites
           (code_sha256, code_prefix, scopes_json, label, target_user_id, created_by_user_id, expires_at, token_expires_in_days)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`,
        codeSha256,
        codePrefix,
        JSON.stringify(scopes),
        label,
        Number(targetUserId),
        createdByUserId != null ? Number(createdByUserId) : null,
        String(expiresAt),
        tokenExpiresInDays != null ? Number(tokenExpiresInDays) : null,
      );
      return mapAgentInvite(this.get(`${AGENT_INVITE_SELECT} WHERE i.id = ?`, inserted.id));
    });
  }

  async getAgentInvite(id) {
    return mapAgentInvite(this.get(`${AGENT_INVITE_SELECT} WHERE i.id = ?`, Number(id))) || null;
  }

  async listAgentInvites({ limit = 100 } = {}) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 200);
    return this.all(`${AGENT_INVITE_SELECT} ORDER BY i.created_at DESC, i.id DESC LIMIT ?`, safeLimit).map(mapAgentInvite);
  }

  async revokeAgentInvite(id, revokedAt = new Date().toISOString()) {
    const numId = Number(id);
    return this.tx(() => {
      const existing = this.get('SELECT id, consumed_at, revoked_at FROM agent_invites WHERE id = ?', numId);
      if (!existing) throw notFound('Agent invite', numId);
      if (existing.consumed_at != null) {
        throw new StorageError('Invite was already redeemed; revoke its issued API token instead', {
          code: 'already_consumed',
          status: 409,
        });
      }
      if (existing.revoked_at != null) {
        throw new StorageError('Invite has already been revoked', { code: 'already_revoked', status: 409 });
      }
      this.get(
        'UPDATE agent_invites SET revoked_at = ? WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL RETURNING id',
        String(revokedAt),
        numId,
      );
      return mapAgentInvite(this.get(`${AGENT_INVITE_SELECT} WHERE i.id = ?`, numId));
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
    return this.tx(() => {
      const claimed = this.get(
        `UPDATE agent_invites
         SET consumed_at = ?2, consumed_agent_name = ?3
         WHERE code_sha256 = ?1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
         RETURNING *`,
        codeSha256,
        nowIso,
        String(agentName || 'AI Agent').slice(0, 64),
      );
      if (!claimed) {
        const existing = this.get(
          'SELECT id, consumed_at, revoked_at, expires_at FROM agent_invites WHERE code_sha256 = ?',
          codeSha256,
        );
        if (!existing) throw new StorageError('Invalid invite code', { code: 'invalid_invite', status: 401 });
        if (existing.revoked_at != null) {
          throw new StorageError('This invite code has been revoked', { code: 'invite_revoked', status: 410 });
        }
        if (existing.consumed_at != null) {
          throw new StorageError('This invite code has already been used', { code: 'invite_consumed', status: 409 });
        }
        throw new StorageError('This invite code has expired', { code: 'invite_expired', status: 410 });
      }

      const targetUser = mapUser(this.get('SELECT * FROM users WHERE id = ?', claimed.target_user_id));
      if (!targetUser || !targetUser.active) {
        throw new StorageError('Target user account is inactive', { code: 'inactive_user', status: 403 });
      }

      let effectiveTokenExpiresAt = tokenExpiresAt;
      if (effectiveTokenExpiresAt == null && claimed.token_expires_in_days != null) {
        effectiveTokenExpiresAt = new Date(
          Date.parse(nowIso) + Number(claimed.token_expires_in_days) * 86_400_000,
        ).toISOString();
      }

      const scopes = JSON.parse(claimed.scopes_json || '[]');
      const finalTokenName = String(tokenName || `${claimed.label} — ${claimed.consumed_agent_name || 'AI Agent'}`).slice(0, 80);
      const tokenRow = this.get(
        `INSERT INTO api_tokens (user_id, name, token_prefix, token_sha256, scopes, expires_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        targetUser.id,
        finalTokenName,
        tokenPrefix,
        tokenSha256,
        JSON.stringify(scopes),
        effectiveTokenExpiresAt,
        claimed.created_by_user_id ?? targetUser.id,
      );
      this.db.prepare('UPDATE agent_invites SET issued_token_id = ? WHERE id = ?').run(tokenRow.id, claimed.id);

      this.insertAudit({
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

      const invite = mapAgentInvite(this.get(`${AGENT_INVITE_SELECT} WHERE i.id = ?`, claimed.id));
      return {
        invite,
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
    return this.wrap(() => {
      const inserted = this.get(
        `INSERT INTO guest_invites
           (token_sha256, token_prefix, form_id, form_version, prefill_json, locked_fields_json, serial_line,
            recipient_name, recipient_email, require_email_code, expires_at, created_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`,
        tokenSha256,
        tokenPrefix,
        String(formId).trim(),
        Math.max(1, Number(formVersion) || 1),
        JSON.stringify(prefill || {}),
        JSON.stringify(Array.isArray(lockedFields) ? lockedFields : []),
        serialLine || null,
        recipientName || null,
        recipientEmail || null,
        requireEmailCode ? 1 : 0,
        String(expiresAt),
        createdByUserId != null ? Number(createdByUserId) : null,
      );
      return mapGuestInvite(this.get(`${GUEST_INVITE_SELECT} WHERE g.id = ?`, inserted.id));
    });
  }

  async getGuestInvite(id) {
    return mapGuestInvite(this.get(`${GUEST_INVITE_SELECT} WHERE g.id = ?`, Number(id))) || null;
  }

  async getGuestInviteByTokenHash(tokenSha256) {
    return mapGuestInviteAuth(this.get(`${GUEST_INVITE_AUTH_SELECT} WHERE g.token_sha256 = ?`, String(tokenSha256))) || null;
  }

  async listGuestInvites({ formId = null, createdByUserId = null, limit = 100 } = {}) {
    const cleanFormId = formId != null && String(formId).trim() !== '' ? String(formId).trim().toLowerCase() : null;
    const cleanCreator = createdByUserId != null ? Number(createdByUserId) : null;
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 200);
    return this.all(
      `${GUEST_INVITE_SELECT}
       WHERE (?1 IS NULL OR g.form_id = ?1)
         AND (?2 IS NULL OR g.created_by_user_id = ?2)
       ORDER BY g.created_at DESC, g.id DESC LIMIT ?3`,
      cleanFormId,
      cleanCreator,
      safeLimit,
    ).map(mapGuestInvite);
  }

  async revokeGuestInvite(id, revokedAt = new Date().toISOString()) {
    const numId = Number(id);
    return this.tx(() => {
      const existing = this.get('SELECT id, consumed_at, revoked_at FROM guest_invites WHERE id = ?', numId);
      if (!existing) throw notFound('Guest invite', numId);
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
      this.get(
        'UPDATE guest_invites SET revoked_at = ? WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL RETURNING id',
        String(revokedAt),
        numId,
      );
      return mapGuestInvite(this.get(`${GUEST_INVITE_SELECT} WHERE g.id = ?`, numId));
    });
  }

  async setGuestInviteEmailCode({ id, emailCodeSha256, emailCodeExpiresAt }) {
    const numId = Number(id);
    return this.tx(() => {
      const updated = this.get(
        `UPDATE guest_invites
         SET email_code_sha256 = ?2, email_code_expires_at = ?3, email_code_attempts = 0
         WHERE id = ?1 AND consumed_at IS NULL AND revoked_at IS NULL
         RETURNING id`,
        numId,
        String(emailCodeSha256),
        String(emailCodeExpiresAt),
      );
      if (!updated) throw notFound('Guest invite', numId);
      return mapGuestInvite(this.get(`${GUEST_INVITE_SELECT} WHERE g.id = ?`, numId));
    });
  }

  async recordGuestInviteEmailCodeFailure(id) {
    const numId = Number(id);
    return this.tx(() => {
      const row = this.get(
        `UPDATE guest_invites
         SET email_code_attempts = email_code_attempts + 1
         WHERE id = ?1 AND consumed_at IS NULL AND revoked_at IS NULL
         RETURNING email_code_attempts`,
        numId,
      );
      return row ? Number(row.email_code_attempts) : null;
    });
  }

  async claimGuestInvite({ tokenSha256, now = new Date().toISOString(), signerName, emailVerifiedAt = null }) {
    const nowIso = String(now);
    const cleanSigner = String(signerName || '').trim().slice(0, 120);
    return this.tx(() => {
      const claimed = this.get(
        `UPDATE guest_invites
         SET consumed_at = ?2,
             signer_name = ?3,
             email_verified_at = COALESCE(email_verified_at, ?4)
         WHERE token_sha256 = ?1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
         RETURNING id`,
        String(tokenSha256),
        nowIso,
        cleanSigner,
        emailVerifiedAt ? String(emailVerifiedAt) : null,
      );
      if (!claimed) {
        const existing = this.get(
          'SELECT id, consumed_at, revoked_at, expires_at FROM guest_invites WHERE token_sha256 = ?',
          String(tokenSha256),
        );
        if (!existing) throw new StorageError('Invalid guest signing link', { code: 'invalid_invite', status: 404 });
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
      return mapGuestInvite(this.get(`${GUEST_INVITE_SELECT} WHERE g.id = ?`, claimed.id));
    });
  }

  async linkGuestInviteSubmission({ id, submissionId }) {
    const numId = Number(id);
    return this.tx(() => {
      const updated = this.get(
        'UPDATE guest_invites SET submission_id = ?2 WHERE id = ?1 RETURNING id',
        numId,
        Number(submissionId),
      );
      if (!updated) throw notFound('Guest invite', numId);
      return mapGuestInvite(this.get(`${GUEST_INVITE_SELECT} WHERE g.id = ?`, numId));
    });
  }

  async releaseGuestInviteClaim({ id, consumedAt }) {
    const numId = Number(id);
    return this.tx(() => {
      this.db
        .prepare(
          `UPDATE guest_invites
           SET consumed_at = NULL, signer_name = NULL
           WHERE id = ?1 AND consumed_at = ?2 AND submission_id IS NULL`,
        )
        .run(numId, String(consumedAt));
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
    return this.tx(() => {
      this.db
        .prepare(
          `UPDATE password_reset_tokens
           SET revoked_at = ?1
           WHERE user_id = ?2 AND used_at IS NULL AND revoked_at IS NULL`,
        )
        .run(now, uid);
      const inserted = this.get(
        `INSERT INTO password_reset_tokens (user_id, token_sha256, expires_at, requested_ip, created_at)
         VALUES (?, ?, ?, ?, ?)
         RETURNING *`,
        uid,
        String(tokenSha256),
        String(expiresAt),
        requestedIp ? String(requestedIp).slice(0, 64) : null,
        now,
      );
      this.insertAudit({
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
    const row = this.get(`${PASSWORD_RESET_JOIN_SELECT} WHERE p.token_sha256 = ?`, String(tokenSha256));
    if (!row) return null;
    return { token: mapPasswordResetToken(row), user: mapUser(mapJoinedUser(row)) };
  }

  async consumePasswordResetToken({
    tokenSha256,
    newPasswordHash,
    nowIso = new Date().toISOString(),
  }) {
    const now = String(nowIso);
    const nowMs = new Date(now).getTime();
    return this.tx(() => {
      const row = this.get(`${PASSWORD_RESET_JOIN_SELECT} WHERE p.token_sha256 = ?`, String(tokenSha256));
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
      this.db
        .prepare('UPDATE password_reset_tokens SET used_at = ?2 WHERE id = ?1 AND used_at IS NULL')
        .run(row.id, now);
      this.db
        .prepare(
          `UPDATE password_reset_tokens
           SET revoked_at = ?2
           WHERE user_id = ?1 AND id <> ?3 AND used_at IS NULL AND revoked_at IS NULL`,
        )
        .run(row.user_id, now, row.id);
      const updatedUser = this.get(
        'UPDATE users SET password_hash = ?2, updated_at = ?3 WHERE id = ?1 RETURNING *',
        row.user_id,
        newPasswordHash,
        now,
      );
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id);
      this.insertAudit({
        actorUserId: Number(row.user_id),
        action: 'user.password_reset',
        entityType: 'user',
        entityId: String(row.user_id),
        details: { tokenId: Number(row.id) },
      });
      return mapUser(updatedUser);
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
    return this.tx(() => {
      const existing = Number(this.get('SELECT count(*) AS n FROM users').n);
      if (existing > 0) {
        throw new StorageError('Administrator seat has already been claimed', { code: 'already_claimed', status: 409 });
      }
      this.db
        .prepare('UPDATE admin_claim_tokens SET revoked_at = ?1 WHERE used_at IS NULL AND revoked_at IS NULL')
        .run(now);
      const inserted = this.get(
        `INSERT INTO admin_claim_tokens (recipient_email, recipient_name, token_sha256, expires_at, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING *`,
        cleanEmail,
        cleanName,
        String(tokenSha256),
        String(expiresAt),
        reason ? String(reason).slice(0, 200) : null,
        now,
      );
      return mapAdminClaimToken(inserted);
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
    return this.tx(() => {
      const updated = this.get(
        'UPDATE admin_claim_tokens SET sent_at = ?2 WHERE id = ?1 RETURNING *',
        tokenId,
        sentIso,
      );
      if (!updated) throw notFound('Admin claim token', tokenId);
      this.insertAudit({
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
    const res = this.db
      .prepare('UPDATE admin_claim_tokens SET revoked_at = ?2 WHERE id = ?1 AND used_at IS NULL AND revoked_at IS NULL')
      .run(Number(id), String(nowIso || new Date().toISOString()));
    return Number(res.changes || 0) > 0;
  }

  async hasAnyAdminClaimToken() {
    const row = this.get(
      'SELECT 1 AS ok FROM admin_claim_tokens WHERE sent_at IS NOT NULL OR (used_at IS NULL AND revoked_at IS NULL) LIMIT 1',
    );
    return Boolean(row);
  }

  async hasSentAdminClaimToken() {
    const row = this.get('SELECT 1 AS ok FROM admin_claim_tokens WHERE sent_at IS NOT NULL LIMIT 1');
    return Boolean(row);
  }

  async getActiveAdminClaimTokenByHash(tokenSha256, nowIso = new Date().toISOString()) {
    const row = this.get('SELECT * FROM admin_claim_tokens WHERE token_sha256 = ?', String(tokenSha256));
    if (!row || row.used_at != null || row.revoked_at != null) return null;
    const nowMs = new Date(String(nowIso || new Date().toISOString())).getTime();
    if (new Date(row.expires_at).getTime() <= nowMs) return null;
    return mapAdminClaimToken(row);
  }
}

function assertStatus(status) {
  if (!SUBMISSION_STATUSES.includes(status)) throw new StorageError(`Invalid status "${status}"`, { code: 'invalid_status' });
}

function translateError(err) {
  if (err instanceof StorageError) return err;
  const msg = String(err.message || '');
  if (/UNIQUE constraint failed/i.test(msg)) {
    return Object.assign(new StorageError(msg, { code: 'unique_violation', status: 409 }), { cause: err });
  }
  if (/append-only|permanent|immutable|reinstated|revert/i.test(msg)) {
    return Object.assign(new StorageError(msg, { code: 'integrity_violation', status: 409 }), { cause: err });
  }
  return err;
}
