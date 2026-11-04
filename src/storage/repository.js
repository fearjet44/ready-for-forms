import { readdirSync, readFileSync } from 'node:fs';

/**
 * Storage interface shared by every backend. All methods are async so the
 * Postgres (production) and SQLite (local dev/tests) implementations are
 * interchangeable. Rows are returned as plain camelCase objects with ISO-8601
 * timestamp strings and numeric ids.
 *
 * @typedef {{ id: number, email: string, displayName: string, role: string, active: boolean, createdAt: string, updatedAt: string }} User
 * @typedef {{ id: string, title: string, version: number, templateSha256: string }} FormRecord
 * @typedef {{ id: number, formId: string, formVersion: number, templateSha256: string, userId: number|null, tail: string|null, status: string, data: object, pdfSha256: string|null, createdAt: string, updatedAt: string }} Submission
 * @typedef {{ scope: string, prefix: string, padding: number, startNumber: number, nextNumber: number }} SerialScope
 * @typedef {{ id: number, scope: string, number: number, formatted: string, status: 'issued'|'void', submissionId: number|null, issuedBy: number|null, issuedAt: string, voidedAt: string|null, voidedBy: number|null, voidReason: string|null }} Serial
 * @typedef {{ id: number, occurredAt: string, actorUserId: number|null, action: string, entityType: string, entityId: string|null, details: object }} AuditEntry
 *
 * Methods:
 *   migrate(): Promise<string[]>                               applied migration versions
 *   close(): Promise<void>
 *   createUser({ email, displayName, role? }): Promise<User>
 *   getUser(id) / getUserByEmail(email): Promise<User|null>
 *   listUsers(): Promise<User[]>
 *   upsertForm({ id, title, version, templateSha256 }): Promise<FormRecord>
 *   getForm(id): Promise<FormRecord|null>
 *   createSubmission({ formId, formVersion, templateSha256, userId?, tail?, status?, data, pdfSha256? }): Promise<Submission>
 *   getSubmission(id): Promise<Submission|null>
 *   listSubmissions({ formId?, tail?, limit? }): Promise<Submission[]>
 *   setSubmissionStatus(id, status): Promise<Submission>
 *   setSubmissionPdf(id, pdfSha256): Promise<Submission>         records the final (stamped) PDF hash
 *   configureSerialScope({ scope, prefix?, padding?, startNumber?, actorUserId? }): Promise<SerialScope>
 *   ensureSerialScope({ scope, prefix?, padding?, startNumber?, actorUserId? }): Promise<SerialScope>
 *                                                               creates the scope only if missing; never changes an existing one
 *   getSerialScope(scope): Promise<SerialScope|null>
 *   allocateSerial({ scope, submissionId?, issuedBy? }): Promise<Serial>
 *   voidSerial({ scope, number, reason, voidedBy? }): Promise<Serial>
 *   listSerials({ scope }): Promise<Serial[]>
 *   appendAudit({ actorUserId?, action, entityType, entityId?, details? }): Promise<AuditEntry>
 *   listAudit({ entityType?, entityId?, limit? }): Promise<AuditEntry[]>
 *
 * Serial invariants (enforced by schema, not just code):
 *   - UNIQUE (scope, number): a number is issued at most once per scope.
 *   - serials rows cannot be deleted or renumbered; void keeps the number.
 *   - configureSerialScope never moves next_number backwards.
 */
export const REPOSITORY_METHODS = [
  'migrate',
  'close',
  'createUser',
  'getUser',
  'getUserByEmail',
  'listUsers',
  'upsertForm',
  'getForm',
  'createSubmission',
  'getSubmission',
  'listSubmissions',
  'setSubmissionStatus',
  'setSubmissionPdf',
  'configureSerialScope',
  'ensureSerialScope',
  'getSerialScope',
  'allocateSerial',
  'voidSerial',
  'listSerials',
  'appendAudit',
  'listAudit',
];

export const USER_ROLES = ['admin', 'pilot', 'mechanic', 'viewer'];
export const SUBMISSION_STATUSES = ['draft', 'submitted', 'emailed', 'void'];

/** Read migrations/<dialect>/NNN_name.sql in order. */
export function loadMigrations(dialect) {
  const dir = new URL(`../../migrations/${dialect}/`, import.meta.url);
  return readdirSync(dir)
    .filter((f) => /^\d{3,}_[\w-]+\.sql$/.test(f))
    .sort()
    .map((file) => ({ version: file.replace(/\.sql$/, ''), sql: readFileSync(new URL(file, dir), 'utf8') }));
}

const toIso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const toJson = (v) => (v == null ? {} : typeof v === 'string' ? JSON.parse(v) : v);
const toNum = (v) => (v == null ? null : Number(v));

export const mapUser = (r) =>
  r && {
    id: Number(r.id),
    email: r.email,
    displayName: r.display_name,
    role: r.role,
    active: Boolean(r.active),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };

export const mapForm = (r) =>
  r && { id: r.id, title: r.title, version: Number(r.version), templateSha256: r.template_sha256 };

export const mapSubmission = (r) =>
  r && {
    id: Number(r.id),
    formId: r.form_id,
    formVersion: Number(r.form_version),
    templateSha256: r.template_sha256,
    userId: toNum(r.user_id),
    tail: r.tail ?? null,
    status: r.status,
    data: toJson(r.data),
    pdfSha256: r.pdf_sha256 ?? null,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };

export const mapScope = (r) =>
  r && {
    scope: r.scope,
    prefix: r.prefix,
    padding: Number(r.padding),
    startNumber: Number(r.start_number),
    nextNumber: Number(r.next_number),
  };

export const mapSerial = (r) =>
  r && {
    id: Number(r.id),
    scope: r.scope,
    number: Number(r.number),
    formatted: r.formatted,
    status: r.status,
    submissionId: toNum(r.submission_id),
    issuedBy: toNum(r.issued_by),
    issuedAt: toIso(r.issued_at),
    voidedAt: toIso(r.voided_at),
    voidedBy: toNum(r.voided_by),
    voidReason: r.void_reason ?? null,
  };

export const mapAudit = (r) =>
  r && {
    id: Number(r.id),
    occurredAt: toIso(r.occurred_at),
    actorUserId: toNum(r.actor_user_id),
    action: r.action,
    entityType: r.entity_type,
    entityId: r.entity_id ?? null,
    details: toJson(r.details),
  };
