import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  loadMigrations,
  mapAudit,
  mapForm,
  mapScope,
  mapSerial,
  mapSubmission,
  mapUser,
  SUBMISSION_STATUSES,
  USER_ROLES,
} from './repository.js';
import {
  formatSerial,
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
      try {
        this.tx(() => {
          this.db.exec(m.sql);
          this.db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(m.version);
        });
      } catch (err) {
        throw new Error(`Migration ${m.version} failed: ${err.message}`);
      }
      applied.push(m.version);
    }
    return applied;
  }

  async close() {
    if (this.db.isOpen) this.db.close();
  }

  // Users

  async createUser({ email, displayName, role = 'pilot' }) {
    if (!USER_ROLES.includes(role)) throw new StorageError(`Invalid role "${role}"`, { code: 'invalid_role' });
    return this.wrap(() =>
      mapUser(
        this.get('INSERT INTO users (email, display_name, role) VALUES (?, ?, ?) RETURNING *', String(email).trim(), displayName, role),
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

  // Forms and submissions

  async upsertForm({ id, title, version, templateSha256 }) {
    return this.wrap(() =>
      mapForm(
        this.get(
          `INSERT INTO forms (id, title, version, template_sha256) VALUES (?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET title = excluded.title, version = excluded.version,
             template_sha256 = excluded.template_sha256, updated_at = ${NOW}
           RETURNING *`,
          id,
          title,
          version,
          templateSha256,
        ),
      ),
    );
  }

  async getForm(id) {
    return mapForm(this.get('SELECT * FROM forms WHERE id = ?', id)) || null;
  }

  async createSubmission({ formId, formVersion, templateSha256, userId = null, tail = null, status = 'submitted', data = {}, pdfSha256 = null }) {
    assertStatus(status);
    return this.wrap(() =>
      mapSubmission(
        this.get(
          `INSERT INTO submissions (form_id, form_version, template_sha256, user_id, tail, status, data, pdf_sha256)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          formId,
          formVersion,
          templateSha256,
          userId,
          tail,
          status,
          JSON.stringify(data),
          pdfSha256,
        ),
      ),
    );
  }

  async getSubmission(id) {
    return mapSubmission(this.get('SELECT * FROM submissions WHERE id = ?', id)) || null;
  }

  async listSubmissions({ formId = null, tail = null, limit = 100 } = {}) {
    return this.all(
      `SELECT * FROM submissions
       WHERE (?1 IS NULL OR form_id = ?1) AND (?2 IS NULL OR tail = ?2)
       ORDER BY created_at DESC, id DESC LIMIT ?3`,
      formId,
      tail,
      limit,
    ).map(mapSubmission);
  }

  async setSubmissionStatus(id, status) {
    assertStatus(status);
    const row = this.wrap(() => this.get(`UPDATE submissions SET status = ?, updated_at = ${NOW} WHERE id = ? RETURNING *`, status, id));
    if (!row) throw new StorageError(`Submission ${id} not found`, { code: 'not_found', status: 404 });
    return mapSubmission(row);
  }

  async setSubmissionPdf(id, pdfSha256) {
    const row = this.wrap(() => this.get(`UPDATE submissions SET pdf_sha256 = ?, updated_at = ${NOW} WHERE id = ? RETURNING *`, pdfSha256, id));
    if (!row) throw new StorageError(`Submission ${id} not found`, { code: 'not_found', status: 404 });
    return mapSubmission(row);
  }

  // Serials

  async ensureSerialScope({ scope, prefix = '', padding = 5, startNumber = 1, actorUserId = null }) {
    const s = normalizeScope(scope);
    const settings = validateScopeSettings({ prefix, padding, startNumber });
    return this.tx(() => {
      const created = this.get(
        `INSERT INTO serial_scopes (scope, prefix, padding, start_number, next_number)
         VALUES (?1, ?2, ?3, ?4, ?4) ON CONFLICT (scope) DO NOTHING RETURNING *`,
        s,
        settings.prefix,
        settings.padding,
        settings.startNumber,
      );
      if (!created) return mapScope(this.get('SELECT * FROM serial_scopes WHERE scope = ?', s));
      const result = mapScope(created);
      this.insertAudit({ actorUserId, action: 'serial_scope.create', entityType: 'serial_scope', entityId: s, details: result });
      return result;
    });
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

  async allocateSerial({ scope, submissionId = null, issuedBy = null }) {
    const s = normalizeScope(scope);
    return this.tx(() => {
      const counter = this.get(
        `UPDATE serial_scopes SET next_number = next_number + 1, updated_at = ${NOW}
         WHERE scope = ? RETURNING next_number - 1 AS number, prefix, padding`,
        s,
      );
      if (!counter) throw scopeNotFound(s);
      const serial = mapSerial(
        this.get(
          'INSERT INTO serials (scope, number, formatted, submission_id, issued_by) VALUES (?, ?, ?, ?, ?) RETURNING *',
          s,
          counter.number,
          formatSerial(counter.prefix, Number(counter.padding), Number(counter.number)),
          submissionId,
          issuedBy,
        ),
      );
      this.insertAudit({
        actorUserId: issuedBy,
        action: 'serial.issue',
        entityType: 'serial',
        entityId: `${s}:${serial.number}`,
        details: { formatted: serial.formatted, submissionId },
      });
      return serial;
    });
  }

  async voidSerial({ scope, number, reason, voidedBy = null }) {
    const s = normalizeScope(scope);
    if (!reason || !String(reason).trim()) throw new StorageError('A void reason is required', { code: 'reason_required' });
    return this.tx(() => {
      const row = this.get(
        `UPDATE serials SET status = 'void', voided_at = ${NOW}, voided_by = ?, void_reason = ?
         WHERE scope = ? AND number = ? AND status = 'issued' RETURNING *`,
        voidedBy,
        String(reason).trim(),
        s,
        number,
      );
      if (!row) {
        const existing = this.get('SELECT status FROM serials WHERE scope = ? AND number = ?', s, number);
        if (!existing) throw new StorageError(`Serial ${s}:${number} not found`, { code: 'not_found', status: 404 });
        throw new StorageError(`Serial ${s}:${number} is already void`, { code: 'already_void', status: 409 });
      }
      const serial = mapSerial(row);
      this.insertAudit({
        actorUserId: voidedBy,
        action: 'serial.void',
        entityType: 'serial',
        entityId: `${s}:${serial.number}`,
        details: { formatted: serial.formatted, reason: serial.voidReason },
      });
      return serial;
    });
  }

  async listSerials({ scope }) {
    return this.all('SELECT * FROM serials WHERE scope = ? ORDER BY number', normalizeScope(scope)).map(mapSerial);
  }

  // Audit

  async appendAudit(entry) {
    return this.wrap(() => this.insertAudit(entry));
  }

  insertAudit({ actorUserId = null, action, entityType, entityId = null, details = {} }) {
    if (!action || !entityType) throw new StorageError('audit entries need action and entityType', { code: 'invalid_audit' });
    return mapAudit(
      this.get(
        `INSERT INTO audit_log (actor_user_id, action, entity_type, entity_id, details)
         VALUES (?, ?, ?, ?, ?) RETURNING *`,
        actorUserId,
        action,
        entityType,
        entityId == null ? null : String(entityId),
        JSON.stringify(details),
      ),
    );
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
  if (/append-only|permanent|immutable|reinstated/i.test(msg)) {
    return Object.assign(new StorageError(msg, { code: 'integrity_violation', status: 409 }), { cause: err });
  }
  return err;
}
