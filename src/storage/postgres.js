import pg from 'pg';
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

const MIGRATION_LOCK_KEY = 726_100_401; // arbitrary constant for pg_advisory_lock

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

  // Users

  async createUser({ email, displayName, role = 'pilot' }) {
    if (!USER_ROLES.includes(role)) throw new StorageError(`Invalid role "${role}"`, { code: 'invalid_role' });
    const { rows } = await this.run(
      'INSERT INTO users (email, display_name, role) VALUES ($1, $2, $3) RETURNING *',
      [String(email).trim(), displayName, role],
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

  // Forms and submissions

  async upsertForm({ id, title, version, templateSha256 }) {
    const { rows } = await this.run(
      `INSERT INTO forms (id, title, version, template_sha256) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, version = EXCLUDED.version,
         template_sha256 = EXCLUDED.template_sha256, updated_at = now()
       RETURNING *`,
      [id, title, version, templateSha256],
    );
    return mapForm(rows[0]);
  }

  async getForm(id) {
    const { rows } = await this.run('SELECT * FROM forms WHERE id = $1', [id]);
    return mapForm(rows[0]) || null;
  }

  async createSubmission({ formId, formVersion, templateSha256, userId = null, tail = null, status = 'submitted', data = {}, pdfSha256 = null }) {
    assertStatus(status);
    const { rows } = await this.run(
      `INSERT INTO submissions (form_id, form_version, template_sha256, user_id, tail, status, data, pdf_sha256)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [formId, formVersion, templateSha256, userId, tail, status, JSON.stringify(data), pdfSha256],
    );
    return mapSubmission(rows[0]);
  }

  async getSubmission(id) {
    const { rows } = await this.run('SELECT * FROM submissions WHERE id = $1', [id]);
    return mapSubmission(rows[0]) || null;
  }

  async listSubmissions({ formId = null, tail = null, limit = 100 } = {}) {
    const { rows } = await this.run(
      `SELECT * FROM submissions
       WHERE ($1::text IS NULL OR form_id = $1) AND ($2::text IS NULL OR tail = $2)
       ORDER BY created_at DESC, id DESC LIMIT $3`,
      [formId, tail, limit],
    );
    return rows.map(mapSubmission);
  }

  async setSubmissionStatus(id, status) {
    assertStatus(status);
    const { rows } = await this.run(
      'UPDATE submissions SET status = $2, updated_at = now() WHERE id = $1 RETURNING *',
      [id, status],
    );
    if (!rows.length) throw new StorageError(`Submission ${id} not found`, { code: 'not_found', status: 404 });
    return mapSubmission(rows[0]);
  }

  async setSubmissionPdf(id, pdfSha256) {
    const { rows } = await this.run(
      'UPDATE submissions SET pdf_sha256 = $2, updated_at = now() WHERE id = $1 RETURNING *',
      [id, pdfSha256],
    );
    if (!rows.length) throw new StorageError(`Submission ${id} not found`, { code: 'not_found', status: 404 });
    return mapSubmission(rows[0]);
  }

  // Serials

  async ensureSerialScope({ scope, prefix = '', padding = 5, startNumber = 1, actorUserId = null }) {
    const s = normalizeScope(scope);
    const settings = validateScopeSettings({ prefix, padding, startNumber });
    return this.tx(async (c) => {
      const created = await c.query(
        `INSERT INTO serial_scopes (scope, prefix, padding, start_number, next_number)
         VALUES ($1, $2, $3, $4, $4) ON CONFLICT (scope) DO NOTHING RETURNING *`,
        [s, settings.prefix, settings.padding, settings.startNumber],
      );
      if (!created.rows.length) {
        const { rows } = await c.query('SELECT * FROM serial_scopes WHERE scope = $1', [s]);
        return mapScope(rows[0]);
      }
      const result = mapScope(created.rows[0]);
      await insertAudit(c, { actorUserId, action: 'serial_scope.create', entityType: 'serial_scope', entityId: s, details: result });
      return result;
    });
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

  async allocateSerial({ scope, submissionId = null, issuedBy = null }) {
    const s = normalizeScope(scope);
    return this.tx(async (c) => {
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
        `INSERT INTO serials (scope, number, formatted, submission_id, issued_by)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [s, number, formatSerial(prefix, Number(padding), Number(number)), submissionId, issuedBy],
      );
      const serial = mapSerial(rows[0]);
      await insertAudit(c, {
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
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `UPDATE serials SET status = 'void', voided_at = now(), voided_by = $3, void_reason = $4
         WHERE scope = $1 AND number = $2 AND status = 'issued' RETURNING *`,
        [s, number, voidedBy, String(reason).trim()],
      );
      if (!rows.length) {
        const existing = await c.query('SELECT status FROM serials WHERE scope = $1 AND number = $2', [s, number]);
        if (!existing.rows.length) throw new StorageError(`Serial ${s}:${number} not found`, { code: 'not_found', status: 404 });
        throw new StorageError(`Serial ${s}:${number} is already void`, { code: 'already_void', status: 409 });
      }
      const serial = mapSerial(rows[0]);
      await insertAudit(c, {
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
    const { rows } = await this.run('SELECT * FROM serials WHERE scope = $1 ORDER BY number', [normalizeScope(scope)]);
    return rows.map(mapSerial);
  }

  // Audit

  async appendAudit(entry) {
    return insertAudit(this.pool, entry).catch((err) => {
      throw translateError(err);
    });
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

  async run(sql, params) {
    try {
      return await this.pool.query(sql, params);
    } catch (err) {
      throw translateError(err);
    }
  }
}

async function insertAudit(db, { actorUserId = null, action, entityType, entityId = null, details = {} }) {
  if (!action || !entityType) throw new StorageError('audit entries need action and entityType', { code: 'invalid_audit' });
  const { rows } = await db.query(
    `INSERT INTO audit_log (actor_user_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [actorUserId, action, entityType, entityId == null ? null : String(entityId), JSON.stringify(details)],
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
