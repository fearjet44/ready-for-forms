import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { formatSerial, isDocumentScope, StorageError } from './serials.js';

/**
 * Storage interface shared by every backend. All methods are async so the
 * Postgres (production) and SQLite (local dev/tests) implementations are
 * interchangeable. Rows are returned as plain camelCase objects with ISO-8601
 * timestamp strings and numeric ids.
 *
 * @typedef {{ id: number, email: string, displayName: string, role: string, active: boolean, createdAt: string, updatedAt: string }} User
 * @typedef {{ id: string, title: string, version: number, templateSha256: string }} FormRecord
 * @typedef {{ id: number, formId: string, formVersion: number, templateSha256: string, userId: number|null, tail: string|null, status: string, data: object, pdfSha256: string|null, hasPdf: boolean, serial: string|null, serialStatus: string|null, signerName: string|null, signedAt: string|null, signatureIntent: string|null, signatureSha256: string|null, createdAt: string, updatedAt: string }} Submission
 * @typedef {{ scope: string, prefix: string, padding: number, startNumber: number, nextNumber: number }} SerialScope
 * @typedef {{ id: number, scope: string, number: number, formatted: string, status: 'issued'|'void', submissionId: number|null, issuedBy: number|null, issuedAt: string, voidedAt: string|null, voidedBy: number|null, voidReason: string|null }} Serial
 * @typedef {Serial & { issuedByName: string|null, voidedByName: string|null, submissionFormId: string|null, submissionTail: string|null, submissionStatus: string|null, batchId: number|null, batchDocumentFilename: string|null, batchDocumentStatus: string|null }} SerialLedgerEntry
 * @typedef {{ id: number, occurredAt: string, actorUserId: number|null, action: string, entityType: string, entityId: string|null, details: object, prevHash: string|null, entryHash: string|null }} AuditEntry
 * @typedef {{ ok: boolean, total: number, checked: number, chained: number, legacy: number, headId: number|null, headHash: string|null, brokenAt: object|null }} AuditChainReport
 *
 * Methods:
 *   migrate(): Promise<string[]>                               applied migration versions
 *   close(): Promise<void>
 *   createUser({ email, displayName, role? }): Promise<User>
 *   getUser(id) / getUserByEmail(email): Promise<User|null>
 *   listUsers(): Promise<User[]>
 *   upsertForm({ id, title, version, templateSha256 }): Promise<FormRecord>
 *   getForm(id): Promise<FormRecord|null>
 *   createSubmission({ formId, formVersion, templateSha256, userId?, tail?, status?, data, pdfSha256?, signedPdf? }): Promise<Submission>
 *   getSubmission(id): Promise<Submission|null>
 *   getLatestSignedSubmission({ formId, tail }): Promise<Submission|null>
 *   listSubmissions({ formId?, tail?, status?, serial?, from?, to?, limit?, offset? }): Promise<Submission[]>
 *   setSubmissionStatus(id, status): Promise<Submission>
 *   setSubmissionPdf(id, pdfSha256, signedPdf?): Promise<Submission> records the final (stamped) PDF hash and optional retained PDF bytes
 *   getSubmissionPdf(id): Promise<Buffer|null>                  returns the retained signed PDF bytes, if stored
 *   findSubmissionsByPdfSha256(pdfSha256): Promise<Array<{ submission, matchScope, matchedStageIndex }>>
 *
 * Multi-stage forms (submissions double as form instances; each signed stage is an append-only row):
 *   updateSubmissionDraft({ id, tail?, data, actorUserId? }): Promise<Submission>          draft / in_progress only
 *   recordStageSignature({ submissionId, expectedStageIndex, stageId, nextStageId, nextStatus, data, tail, signerUserId,
 *     signerName, signedAt, signatureIntent, signatureSha256, signaturePng, stageData, fieldsHash, prevHash, stageHash,
 *     pdfSha256, signedPdf, serialId?, auditDetails? }): Promise<{ submission, signature }>   one transaction; 409 on a stale stage
 *   listSubmissionSignatures(submissionId): Promise<SubmissionSignature[]>                  metadata only, ordered by stage
 *   getSubmissionStageSignaturePng(submissionId, stageIndex) / getSubmissionStagePdf(...): Promise<Buffer|null>
 *   voidSubmission({ id, reason?, voidedBy }): Promise<Submission>                          draft discard, or signed + unserialized (reason required)
 *   listLinkedSubmissions(parentSubmissionId): Promise<Submission[]>
 *   createLinkedSubmission({ parentSubmissionId, expectedParentFormId?, uniqueChildForm?, formId, formVersion, templateSha256, userId?, tail?, status?, data?, stageCount?, currentStageIndex?, currentStageId? }): Promise<Submission>
 *   ensureSubmissionSerial({ submissionId, scope, prefix?, padding?, startNumber?, issuedBy?, syncTail? }): Promise<{ serial: Serial, allocated: boolean, rootSubmissionId: number }>
 *   verifyStageChains(): Promise<{ ok, totalSubmissions, totalStages, checkedStages, brokenAt }>
 *   configureSerialScope({ scope, prefix?, padding?, startNumber?, actorUserId? }): Promise<SerialScope>
 *   ensureSerialScope({ scope, prefix?, padding?, startNumber?, actorUserId? }): Promise<SerialScope>
 *                                                               creates the scope only if missing; never changes an existing one
 *   getSerialScope(scope): Promise<SerialScope|null>
 *   listSerialScopes(): Promise<SerialScopeSummary[]>
 *   allocateSerial({ scope, submissionId?, issuedBy? }): Promise<Serial>
 *   voidSerial({ scope, number, reason, voidedBy? }): Promise<Serial>
 *   listSerials({ scope }): Promise<Serial[]>
 *   listSerialLedger({ scope?, status?, query?, limit?, offset? }): Promise<SerialLedgerEntry[]>
 *   appendAudit({ actorUserId?, action, entityType, entityId?, details? }): Promise<AuditEntry>
 *   listAudit({ entityType?, entityId?, limit? }): Promise<AuditEntry[]>
 *   verifyAuditChain(): Promise<AuditChainReport>
 *
 * Batch signing (PDFs are stored in the database, never on disk):
 *   createSignerProfile({ name, signaturePng?, userId? }) / getSignerProfile(id) / listSignerProfiles(): Promise<SignerProfile>
 *   getSignerSignature(id): Promise<Buffer|null>
 *   setSignerSignature(id, signaturePng): Promise<SignerProfile>
 *   createBatch({ serialScope, timezone?, createdBy?, via? }): Promise<Batch>        `via` (e.g. 'bot-api') is recorded in the audit details
 *   getBatch(id) / listBatches({ limit? }): Promise<Batch>                  includes per-status counts
 *   getBatchSignature(id): Promise<Buffer|null>
 *   setBatchSigner(id, { signerProfileId?, signerName, signaturePng, actorUserId? }): Promise<Batch>
 *   setBatchPlacement(id, placement, { actorUserId? }): Promise<Batch>
 *   addBatchDocument({ batchId, filename, pdf, sha256, pageCount, maxDocuments, maxTotalBytes, actorUserId?, via? }): Promise<BatchDocument>
 *   listBatchDocuments(batchId) / getBatchDocument(id): Promise<BatchDocument>   metadata only, no PDF bytes
 *   getBatchDocumentPdf(id, 'original'|'signed'): Promise<Buffer|null>
 *   findBatchDocumentsBySignedSha256(signedSha256): Promise<BatchDocument[]>
 *   setDocumentPlacement(id, placement, { actorUserId? }) / skipBatchDocument(id, { actorUserId? }): Promise<BatchDocument>
 *   claimDocumentSerial({ documentId, scope, prefix?, padding?, startNumber?, claimedAt, staleBefore, issuedBy? })
 *     : Promise<{ state: 'claimed', serial, document } | { state: 'signed'|'busy', document }>
 *                                                               one transaction: lock the document, issue its serial
 *   completeDocumentSigning({ documentId, serialId, signedPdf, signedSha256, signedAt, signerName, signatureSha256, placement, actorUserId? })
 *   abandonDocumentSigning({ documentId, serialId, reason, actorUserId? }): Promise<BatchDocument>   voids the serial
 *
 * Serial invariants (enforced by schema, not just code):
 *   - UNIQUE (scope, number): a number is issued at most once per scope.
 *   - serials rows cannot be deleted or renumbered; void keeps the number.
 *   - configureSerialScope never moves next_number backwards.
 *   - a batch document holds at most one issued serial (partial unique index).
 *   - batch document originals never change, and a signed document is frozen.
 */
export const REPOSITORY_METHODS = [
  'migrate',
  'close',
  'createUser',
  'getUser',
  'getUserByEmail',
  'listUsers',
  'listWorkspaceRoles',
  'getWorkspaceRole',
  'createWorkspaceRole',
  'updateWorkspaceRole',
  'deleteWorkspaceRole',
  'upsertForm',
  'getForm',
  'listForms',
  'getVaultForm',
  'getFormBundle',
  'saveVaultForm',
  'setFormActive',
  'setFormSerialConfig',
  'setFormGuestSigning',
  'getFormSubmissionCounts',
  'upsertFormVersion',
  'listFormVersions',
  'getFormVersion',
  'copyFormToDraft',
  'publishReplaceForm',
  'createSubmission',
  'getSubmission',
  'getLatestSignedSubmission',
  'listSubmissions',
  'setSubmissionStatus',
  'setSubmissionPdf',
  'getSubmissionPdf',
  'findSubmissionsByPdfSha256',
  'updateSubmissionDraft',
  'recordStageSignature',
  'listSubmissionSignatures',
  'getSubmissionStageSignaturePng',
  'getSubmissionStagePdf',
  'voidSubmission',
  'listLinkedSubmissions',
  'createLinkedSubmission',
  'ensureSubmissionSerial',
  'verifyStageChains',
  'configureSerialScope',
  'ensureSerialScope',
  'getSerialScope',
  'listSerialScopes',
  'getFormSerialScope',
  'configureFormSerialScope',
  'setSerialScopeActive',
  'listFormSerialScopes',
  'allocateSerial',
  'voidSerial',
  'listSerials',
  'listSerialLedger',
  'appendAudit',
  'listAudit',
  'verifyAuditChain',
  'createSignerProfile',
  'getSignerProfile',
  'listSignerProfiles',
  'getSignerSignature',
  'setSignerSignature',
  'getUserDefaultSignerProfile',
  'setUserDefaultSignature',
  'clearUserDefaultSignature',
  'createBatch',
  'getBatch',
  'listBatches',
  'getBatchSignature',
  'setBatchSigner',
  'setBatchPlacement',
  'addBatchDocument',
  'listBatchDocuments',
  'getBatchDocument',
  'getBatchDocumentPdf',
  'findBatchDocumentsBySignedSha256',
  'setDocumentPlacement',
  'skipBatchDocument',
  'claimDocumentSerial',
  'completeDocumentSigning',
  'abandonDocumentSigning',
  'replaceDocumentCosigners',
  'listDocumentSigners',
  'getDocumentSigner',
  'getDocumentSignerSignature',
  'getDocumentRoutingPdf',
  'beginDocumentRouting',
  'startDocumentRouting',
  'recordDocumentSignerSignature',
  'cancelDocumentRouting',
  'claimRoutedDocumentFinal',
  'releaseRoutedDocumentFinalClaim',
  'reopenDocumentSigner',
  'createBatchGuestInvite',
  'getBatchGuestInvite',
  'getBatchGuestInviteByTokenHash',
  'listBatchGuestInvites',
  'revokeBatchGuestInvite',
  'setBatchGuestInviteEmailCode',
  'recordBatchGuestInviteEmailCodeFailure',
  'claimBatchGuestInvite',
  'releaseBatchGuestInviteClaim',
  'findBatchDocumentsByStagePdfSha256',
  'verifyBatchDocumentStageChain',
  'countUsers',
  'getUserAuth',
  'getUserAuthByEmail',
  'updateUser',
  'createSession',
  'getSessionByTokenHash',
  'touchSession',
  'setSessionBatchPinVerified',
  'clearUserBatchPinSessions',
  'deleteSession',
  'deleteSessionByTokenHash',
  'deleteUserSessions',
  'deleteExpiredSessions',
  'createApiToken',
  'getApiTokenByHash',
  'listApiTokens',
  'revokeApiToken',
  'touchApiToken',
  'claimInitialAdmin',
  'setSessionMfaPending',
  'getSessionMfaPending',
  'completeMfaEnrollment',
  'rotateSessionMfaVerified',
  'replaceRecoveryCodes',
  'countRemainingRecoveryCodes',
  'disableUserMfa',
  'revokeUserApiTokens',
  'operatorResetMfa',
  'operatorDemoteAdmin',
  'operatorPromoteAdmin',
  'createMfaEmailCode',
  'getLatestActiveMfaEmailCode',
  'incrementMfaEmailCodeAttempts',
  'consumeMfaEmailCode',
  'consumeClaimEmailProof',
  'enableEmailMfa',
  'removeMfaMethod',
  'createWebAuthnChallenge',
  'consumeWebAuthnChallenge',
  'createPasskey',
  'listUserPasskeys',
  'getPasskeyByCredentialId',
  'touchPasskeySignCount',
  'deletePasskey',
  'adminResetUserMfa',
  'getAppSetting',
  'setAppSetting',
  'completeBatch',
  'createDeliveryDestination',
  'getDeliveryDestination',
  'listDeliveryDestinations',
  'updateDeliveryDestination',
  'deleteDeliveryDestination',
  'enqueueDeliveryJob',
  'getDeliveryJob',
  'listDeliveryJobs',
  'getDeliveryJobCounts',
  'claimDueDeliveryJobs',
  'claimDeliveryJobById',
  'completeDeliveryJob',
  'retryDeliveryJob',
  'createDeliveryDownloadToken',
  'consumeDeliveryDownloadToken',
  'deleteExpiredDeliveryDownloadTokens',
  'createAgentInvite',
  'getAgentInvite',
  'listAgentInvites',
  'revokeAgentInvite',
  'redeemAgentInvite',
  'createGuestInvite',
  'getGuestInvite',
  'getGuestInviteByTokenHash',
  'listGuestInvites',
  'revokeGuestInvite',
  'setGuestInviteEmailCode',
  'recordGuestInviteEmailCodeFailure',
  'claimGuestInvite',
  'linkGuestInviteSubmission',
  'releaseGuestInviteClaim',
  'createPasswordResetToken',
  'getPasswordResetTokenByHash',
  'consumePasswordResetToken',
  'createAdminClaimToken',
  'markAdminClaimTokenSent',
  'revokeAdminClaimToken',
  'hasAnyAdminClaimToken',
  'hasSentAdminClaimToken',
  'getActiveAdminClaimTokenByHash',
];

export const USER_ROLES = ['admin', 'pilot', 'mechanic', 'viewer'];
export const SELF_REGISTRATION_ROLES = Object.freeze(['viewer', 'pilot', 'mechanic']);
export const SUBMISSION_STATUSES = ['draft', 'in_progress', 'submitted', 'emailed', 'void'];
/** Instances still being filled in (not yet fully signed, not voided). */
export const OPEN_SUBMISSION_STATUSES = ['draft', 'in_progress'];
export const SERIAL_STATUSES = ['issued', 'void'];
export const MAX_VOID_REASON_LENGTH = 500;
export const BATCH_DOCUMENT_STATUSES = ['pending', 'signing', 'signed', 'skipped'];
export const BATCH_KINDS = Object.freeze(['generic', 'duty-assignment']);
export const DELIVERY_ADAPTERS = Object.freeze(['email', 'webhook', 's3', 'dropbox']);
export const DELIVERY_SCOPE_TYPES = Object.freeze(['org', 'form', 'batch']);
export const DELIVERY_EVENT_TYPES = Object.freeze(['form.signed', 'batch.completed']);
export const DELIVERY_JOB_STATUSES = Object.freeze(['pending', 'processing', 'succeeded', 'failed', 'dead']);

/** Batch document columns without the PDF blobs, joined with the document's issued serial (if any). */
export const DOC_SELECT = `SELECT d.id, d.batch_id, d.position, d.filename, d.original_sha256, d.original_size, d.page_count,
    d.status, d.placement, d.claimed_at, d.signed_at, d.signer_name, d.signature_sha256, d.signature_intent, d.signed_sha256, d.last_error,
    d.routing_status, d.stage_count, d.current_stage_index, d.routing_sha256,
    d.created_at, d.updated_at, s.id AS serial_id, s.formatted AS serial, s.number AS serial_number, s.scope AS serial_scope,
    (SELECT cs.recipient_name FROM batch_document_signers cs
      WHERE cs.document_id = d.id AND cs.stage_index = d.current_stage_index AND cs.status IN ('pending', 'waiting')
      LIMIT 1) AS awaiting_signer
  FROM batch_documents d LEFT JOIN serials s ON s.batch_document_id = d.id AND s.status = 'issued'`;

/** Batch columns without the signature blob, plus per-status document counts. */
export const BATCH_SELECT = `SELECT b.id, b.kind, b.name, b.serial_enabled, b.serial_scope, b.timezone, b.signer_profile_id, b.signer_name, b.signature_sha256,
    b.placement, b.created_by, b.completed_at, b.completed_by, b.created_at, b.updated_at,
    (SELECT count(*) FROM batch_documents d WHERE d.batch_id = b.id) AS n_total,
    (SELECT count(*) FROM batch_documents d WHERE d.batch_id = b.id AND d.status = 'signed') AS n_signed,
    (SELECT count(*) FROM batch_documents d WHERE d.batch_id = b.id AND d.status = 'skipped') AS n_skipped,
    (SELECT count(*) FROM batch_documents d WHERE d.batch_id = b.id AND d.status = 'signing') AS n_signing,
    (SELECT coalesce(sum(d.original_size), 0) FROM batch_documents d WHERE d.batch_id = b.id) AS total_bytes
  FROM batches b`;

export const SIGNER_SELECT = `SELECT id, user_id, name, signature_sha256, is_default, created_at, updated_at FROM signer_profiles`;

/** Submission columns returned by INSERT ... RETURNING without the PDF blob. */
export const SUBMISSION_RETURNING = `id, form_id, form_version, template_sha256, user_id, tail, status, data, pdf_sha256,
  (signed_pdf IS NOT NULL) AS has_pdf, signer_name, signed_at, signature_intent, signature_sha256, created_at, updated_at,
  stage_count, current_stage_index, current_stage_id, void_reason, voided_at, voided_by, parent_submission_id`;

/** Submission metadata query (never selects signed_pdf bytes), joined with the latest serial (on self or parent). */
export const SUBMISSION_SELECT = `SELECT s.id, s.form_id, s.form_version, s.template_sha256, s.user_id, s.tail, s.status, s.data,
    s.pdf_sha256, (s.signed_pdf IS NOT NULL) AS has_pdf,
    s.signer_name, s.signed_at, s.signature_intent, s.signature_sha256, s.created_at, s.updated_at,
    s.stage_count, s.current_stage_index, s.current_stage_id, s.void_reason, s.voided_at, s.voided_by, s.parent_submission_id,
    (SELECT ser.formatted FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id) ORDER BY ser.id DESC LIMIT 1) AS serial,
    (SELECT ser.status FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id) ORDER BY ser.id DESC LIMIT 1) AS serial_status,
    (SELECT ser.scope FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id) ORDER BY ser.id DESC LIMIT 1) AS serial_scope,
    (SELECT ser.number FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id) ORDER BY ser.id DESC LIMIT 1) AS serial_number,
    (SELECT ser.void_reason FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id) ORDER BY ser.id DESC LIMIT 1) AS serial_void_reason,
    (SELECT ser.voided_at FROM serials ser WHERE ser.submission_id = COALESCE(s.parent_submission_id, s.id) ORDER BY ser.id DESC LIMIT 1) AS serial_voided_at
  FROM submissions s`;

/** Signed-stage metadata (never the signature_png / signed_pdf blobs). */
export const SUBMISSION_SIGNATURE_SELECT = `SELECT id, submission_id, stage_index, stage_id, kind, skip_condition, signer_user_id, signer_name, signed_at,
    signature_intent, signature_sha256, stage_data, fields_hash, prev_hash, stage_hash, pdf_sha256,
    (signed_pdf IS NOT NULL) AS has_pdf, created_at
  FROM submission_signatures`;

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
const toJsonOrNull = (v) => (v == null ? null : toJson(v));
const toNum = (v) => (v == null ? null : Number(v));

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Trim and validate a void reason (shared by serial and submission voiding). */
export function normalizeVoidReason(reason, { required = true } = {}) {
  const trimmed = String(reason ?? '').trim();
  if (!trimmed && required) throw new StorageError('A void reason is required', { code: 'reason_required', status: 400 });
  if (trimmed.length > MAX_VOID_REASON_LENGTH) {
    throw new StorageError(`Void reason must be ${MAX_VOID_REASON_LENGTH} characters or fewer`, { code: 'reason_too_long', status: 400 });
  }
  return trimmed || null;
}

export const notFound = (what, id) => new StorageError(`${what} ${id} not found`, { code: 'not_found', status: 404 });

export const megabytes = (bytes) => Number((bytes / 1_048_576).toFixed(2));

/** Upload limits, checked inside the insert transaction (with the batch row locked). */
export function checkBatchLimits(count, bytes, addBytes, { maxDocuments, maxTotalBytes }) {
  if (maxDocuments && count >= maxDocuments) {
    throw new StorageError(`A batch holds at most ${maxDocuments} documents`, { code: 'batch_full', status: 409 });
  }
  if (maxTotalBytes && bytes + addBytes > maxTotalBytes) {
    throw new StorageError(`A batch holds at most ${megabytes(maxTotalBytes)} MB of PDFs`, { code: 'batch_too_large', status: 413 });
  }
}

/** pg returns Buffer for bytea; node:sqlite returns Uint8Array for BLOB. */
export const toBuffer = (v) => (v == null ? null : Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength));

export const mapSignerProfile = (r) =>
  r && {
    id: Number(r.id),
    userId: toNum(r.user_id),
    name: r.name,
    hasSignature: r.signature_sha256 != null,
    signatureSha256: r.signature_sha256 ?? null,
    isDefault: Boolean(r.is_default),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };

export const mapBatch = (r) => {
  if (!r) return r;
  const serialEnabled = r.serial_enabled == null ? true : Boolean(r.serial_enabled);
  return {
    id: Number(r.id),
    kind: r.kind,
    name: r.name ?? null,
    serialEnabled,
    serialScope: serialEnabled ? r.serial_scope || null : null,
    timezone: r.timezone,
    signerProfileId: toNum(r.signer_profile_id),
    signerName: r.signer_name ?? null,
    hasSignature: r.signature_sha256 != null,
    signatureSha256: r.signature_sha256 ?? null,
    placement: toJsonOrNull(r.placement),
    createdBy: toNum(r.created_by),
    completedAt: toIso(r.completed_at),
    completedBy: toNum(r.completed_by),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
    counts: {
      total: Number(r.n_total ?? 0),
      signed: Number(r.n_signed ?? 0),
      skipped: Number(r.n_skipped ?? 0),
      signing: Number(r.n_signing ?? 0),
      pending: Number(r.n_total ?? 0) - Number(r.n_signed ?? 0) - Number(r.n_skipped ?? 0) - Number(r.n_signing ?? 0),
    },
    totalBytes: Number(r.total_bytes ?? 0),
  };
};

export const mapBatchDocument = (r) =>
  r && {
    id: Number(r.id),
    batchId: Number(r.batch_id),
    position: Number(r.position),
    filename: r.filename,
    originalSha256: r.original_sha256,
    originalSize: Number(r.original_size),
    pageCount: Number(r.page_count),
    status: r.status,
    placement: toJsonOrNull(r.placement),
    claimedAt: toIso(r.claimed_at),
    signedAt: toIso(r.signed_at),
    signerName: r.signer_name ?? null,
    signatureSha256: r.signature_sha256 ?? null,
    signatureIntent: r.signature_intent ?? null,
    signedSha256: r.signed_sha256 ?? null,
    lastError: r.last_error ?? null,
    routingStatus: r.routing_status ?? null,
    stageCount: Number(r.stage_count ?? 1),
    currentStageIndex: Number(r.current_stage_index ?? 0),
    routingSha256: r.routing_sha256 ?? null,
    awaitingSigner: r.awaiting_signer ?? null,
    serialId: toNum(r.serial_id),
    serial: r.serial ?? null,
    serialNumber: toNum(r.serial_number),
    serialScope: r.serial_scope ?? null,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };

export const BATCH_DOCUMENT_SIGNER_SELECT = `SELECT id, document_id, stage_index, kind, status, recipient_name, recipient_email,
    require_email_code, placement, signer_name, signer_user_id, signed_at, signature_intent, signature_sha256,
    date_text, prev_hash, stage_hash, pdf_sha256, created_at, updated_at
  FROM batch_document_signers`;

export const mapBatchDocumentSigner = (r) =>
  r && {
    id: Number(r.id),
    documentId: Number(r.document_id),
    stageIndex: Number(r.stage_index),
    kind: r.kind,
    status: r.status,
    recipientName: r.recipient_name ?? null,
    recipientEmail: r.recipient_email ?? null,
    requireEmailCode: Boolean(r.require_email_code),
    placement: toJson(r.placement),
    signerName: r.signer_name ?? null,
    signerUserId: toNum(r.signer_user_id),
    signedAt: toIso(r.signed_at),
    signatureIntent: r.signature_intent ?? null,
    signatureSha256: r.signature_sha256 ?? null,
    dateText: r.date_text ?? null,
    prevHash: r.prev_hash ?? null,
    stageHash: r.stage_hash ?? null,
    pdfSha256: r.pdf_sha256 ?? null,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };

export const BATCH_GUEST_INVITE_SELECT = `SELECT g.id, g.token_prefix, g.document_id, g.signer_id, g.recipient_name, g.recipient_email,
    g.require_email_code, g.email_code_expires_at, g.email_code_attempts, g.email_verified_at, g.signer_name,
    g.expires_at, g.consumed_at, g.revoked_at, g.created_by_user_id, g.created_at,
    (g.email_code_sha256 IS NOT NULL) AS has_email_code,
    d.batch_id, d.filename, d.page_count, d.routing_status, d.status AS document_status, d.routing_sha256,
    s.stage_index, s.placement, s.status AS signer_status, s.kind AS signer_kind
  FROM batch_guest_invites g
  JOIN batch_documents d ON d.id = g.document_id
  JOIN batch_document_signers s ON s.id = g.signer_id`;

export const BATCH_GUEST_INVITE_AUTH_SELECT = `SELECT g.id, g.token_sha256, g.token_prefix, g.document_id, g.signer_id, g.recipient_name, g.recipient_email,
    g.require_email_code, g.email_code_sha256, g.email_code_expires_at, g.email_code_attempts, g.email_verified_at, g.signer_name,
    g.expires_at, g.consumed_at, g.revoked_at, g.created_by_user_id, g.created_at,
    (g.email_code_sha256 IS NOT NULL) AS has_email_code,
    d.batch_id, d.filename, d.page_count, d.routing_status, d.status AS document_status, d.routing_sha256,
    s.stage_index, s.placement, s.status AS signer_status, s.kind AS signer_kind
  FROM batch_guest_invites g
  JOIN batch_documents d ON d.id = g.document_id
  JOIN batch_document_signers s ON s.id = g.signer_id`;

export const mapBatchGuestInvite = (r) =>
  r && {
    id: Number(r.id),
    tokenPrefix: r.token_prefix,
    documentId: Number(r.document_id),
    signerId: Number(r.signer_id),
    batchId: Number(r.batch_id),
    filename: r.filename ?? null,
    pageCount: Number(r.page_count ?? 1),
    routingStatus: r.routing_status ?? null,
    documentStatus: r.document_status ?? null,
    routingSha256: r.routing_sha256 ?? null,
    stageIndex: Number(r.stage_index ?? 0),
    placement: toJson(r.placement),
    signerStatus: r.signer_status ?? null,
    signerKind: r.signer_kind ?? null,
    recipientName: r.recipient_name ?? null,
    recipientEmail: r.recipient_email ?? null,
    requireEmailCode: Boolean(r.require_email_code),
    hasEmailCode: Boolean(r.has_email_code ?? r.email_code_sha256 != null),
    emailCodeExpiresAt: toIso(r.email_code_expires_at),
    emailCodeAttempts: Number(r.email_code_attempts ?? 0),
    emailVerifiedAt: toIso(r.email_verified_at),
    signerName: r.signer_name ?? null,
    expiresAt: toIso(r.expires_at),
    consumedAt: toIso(r.consumed_at),
    revokedAt: toIso(r.revoked_at),
    createdByUserId: toNum(r.created_by_user_id),
    createdAt: toIso(r.created_at),
  };

export const mapBatchGuestInviteAuth = (r) =>
  r && {
    ...mapBatchGuestInvite(r),
    tokenSha256: r.token_sha256,
    emailCodeSha256: r.email_code_sha256 ?? null,
  };

export const mapUser = (r) => {
  if (!r) return r;
  const mfaTotpEnabled = Boolean(r.mfa_secret);
  const mfaEmailEnabled = Boolean(r.mfa_email_enabled);
  const mfaPasskeyCount = Number(r.mfa_passkey_count ?? 0);
  const mfaPasskeyEnabled = mfaPasskeyCount > 0;
  const mfaMethods = [];
  if (mfaEmailEnabled) mfaMethods.push('email');
  if (mfaTotpEnabled) mfaMethods.push('totp');
  if (mfaPasskeyEnabled) mfaMethods.push('passkey');
  return {
    id: Number(r.id),
    email: r.email,
    displayName: r.display_name,
    role: r.role,
    active: Boolean(r.active),
    hasPassword: Boolean(r.password_hash),
    hasPin: Boolean(r.pin_hash),
    mfaEnabled: mfaMethods.length > 0,
    mfaTotpEnabled,
    mfaEmailEnabled,
    mfaPasskeyEnabled,
    mfaPasskeyCount,
    mfaMethods,
    pinLockedUntil: toIso(r.pin_locked_until),
    lastLoginAt: toIso(r.last_login_at),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
};

export const mapUserAuth = (r) =>
  r && {
    ...mapUser(r),
    passwordHash: r.password_hash ?? null,
    pinHash: r.pin_hash ?? null,
    pinFailedAttempts: Number(r.pin_failed_attempts ?? 0),
    mfaSecret: r.mfa_secret ?? null,
    mfaCounter: Number(r.mfa_counter ?? -1),
  };

export const mapSession = (r) =>
  r && {
    id: Number(r.id),
    userId: Number(r.user_id),
    batchPinVerifiedAt: toIso(r.batch_pin_verified_at),
    mfaVerified: Boolean(r.mfa_verified),
    mfaPendingExpires: toIso(r.mfa_pending_expires),
    expiresAt: toIso(r.expires_at),
    createdAt: toIso(r.created_at),
    lastSeenAt: toIso(r.last_seen_at),
    userAgent: r.user_agent ?? null,
    ipAddress: r.ip_address ?? null,
  };

export const mapApiToken = (r) =>
  r && {
    id: Number(r.id),
    userId: Number(r.user_id),
    name: r.name,
    tokenPrefix: r.token_prefix,
    scopes: toJson(r.scopes),
    expiresAt: toIso(r.expires_at),
    revokedAt: toIso(r.revoked_at),
    lastUsedAt: toIso(r.last_used_at),
    createdBy: toNum(r.created_by),
    createdAt: toIso(r.created_at),
    ...(r.user_email !== undefined ? { userEmail: r.user_email, userDisplayName: r.user_display_name } : {}),
  };

export const SESSION_USER_JOIN_COLUMNS = `s.id, s.user_id, s.batch_pin_verified_at, s.mfa_verified, s.mfa_pending_expires,
  s.expires_at, s.created_at, s.last_seen_at, s.user_agent, s.ip_address,
  u.email AS u_email, u.display_name AS u_display_name, u.role AS u_role, u.active AS u_active,
  u.password_hash AS u_password_hash, u.pin_hash AS u_pin_hash, u.pin_locked_until AS u_pin_locked_until,
  u.mfa_secret AS u_mfa_secret, u.mfa_email_enabled AS u_mfa_email_enabled, u.mfa_passkey_count AS u_mfa_passkey_count,
  u.last_login_at AS u_last_login_at, u.created_at AS u_created_at, u.updated_at AS u_updated_at`;

export const TOKEN_USER_JOIN_COLUMNS = `t.id, t.user_id, t.name, t.token_prefix, t.scopes, t.expires_at, t.revoked_at, t.last_used_at, t.created_by, t.created_at,
  u.email AS user_email, u.display_name AS user_display_name,
  u.role AS u_role, u.active AS u_active, u.password_hash AS u_password_hash, u.pin_hash AS u_pin_hash,
  u.pin_locked_until AS u_pin_locked_until, u.mfa_secret AS u_mfa_secret, u.mfa_email_enabled AS u_mfa_email_enabled,
  u.mfa_passkey_count AS u_mfa_passkey_count, u.last_login_at AS u_last_login_at, u.created_at AS u_created_at, u.updated_at AS u_updated_at`;

export const AGENT_INVITE_SELECT = `SELECT i.id, i.code_prefix, i.scopes_json, i.label, i.target_user_id, i.created_by_user_id,
    i.expires_at, i.consumed_at, i.consumed_agent_name, i.revoked_at, i.issued_token_id, i.token_expires_in_days, i.created_at,
    tu.email AS target_user_email, tu.display_name AS target_user_display_name,
    cu.display_name AS created_by_display_name,
    tok.token_prefix AS issued_token_prefix, tok.revoked_at AS issued_token_revoked_at
  FROM agent_invites i
  JOIN users tu ON tu.id = i.target_user_id
  LEFT JOIN users cu ON cu.id = i.created_by_user_id
  LEFT JOIN api_tokens tok ON tok.id = i.issued_token_id`;

export const mapAgentInvite = (r) =>
  r && {
    id: Number(r.id),
    codePrefix: r.code_prefix,
    scopes: toJson(r.scopes_json),
    label: r.label,
    targetUserId: Number(r.target_user_id),
    targetUserEmail: r.target_user_email ?? null,
    targetUserDisplayName: r.target_user_display_name ?? null,
    createdByUserId: toNum(r.created_by_user_id),
    createdByDisplayName: r.created_by_display_name ?? null,
    expiresAt: toIso(r.expires_at),
    consumedAt: toIso(r.consumed_at),
    consumedAgentName: r.consumed_agent_name ?? null,
    revokedAt: toIso(r.revoked_at),
    issuedTokenId: toNum(r.issued_token_id),
    issuedTokenPrefix: r.issued_token_prefix ?? null,
    issuedTokenRevokedAt: toIso(r.issued_token_revoked_at),
    tokenExpiresInDays: toNum(r.token_expires_in_days),
    createdAt: toIso(r.created_at),
  };

export const mapJoinedUser = (r) => ({
  id: Number(r.user_id),
  email: r.u_email ?? r.user_email,
  display_name: r.u_display_name ?? r.user_display_name,
  role: r.u_role,
  active: r.u_active,
  password_hash: r.u_password_hash,
  pin_hash: r.u_pin_hash,
  pin_locked_until: r.u_pin_locked_until,
  mfa_secret: r.u_mfa_secret,
  mfa_email_enabled: r.u_mfa_email_enabled,
  mfa_passkey_count: r.u_mfa_passkey_count,
  last_login_at: r.u_last_login_at,
  created_at: r.u_created_at,
  updated_at: r.u_updated_at,
});

export const PASSWORD_RESET_JOIN_SELECT = `SELECT p.id, p.user_id, p.expires_at, p.used_at, p.revoked_at, p.requested_ip, p.created_at,
    u.email AS u_email, u.display_name AS u_display_name, u.role AS u_role, u.active AS u_active,
    u.password_hash AS u_password_hash, u.pin_hash AS u_pin_hash, u.pin_locked_until AS u_pin_locked_until,
    u.mfa_secret AS u_mfa_secret, u.mfa_email_enabled AS u_mfa_email_enabled, u.mfa_passkey_count AS u_mfa_passkey_count,
    u.last_login_at AS u_last_login_at, u.created_at AS u_created_at, u.updated_at AS u_updated_at
  FROM password_reset_tokens p
  JOIN users u ON u.id = p.user_id`;

export const mapMfaEmailCode = (r) =>
  r && {
    id: Number(r.id),
    userId: toNum(r.user_id),
    email: r.email,
    purpose: r.purpose,
    codeHash: r.code_hash,
    salt: r.salt,
    attempts: Number(r.attempts ?? 0),
    maxAttempts: Number(r.max_attempts ?? 5),
    expiresAt: toIso(r.expires_at),
    usedAt: toIso(r.used_at),
    revokedAt: toIso(r.revoked_at),
    proofSha256: r.proof_sha256 ?? null,
    proofExpiresAt: toIso(r.proof_expires_at),
    proofUsedAt: toIso(r.proof_used_at),
    createdAt: toIso(r.created_at),
  };

export const mapPasskey = (r) =>
  r && {
    id: Number(r.id),
    userId: Number(r.user_id),
    credentialId: r.credential_id,
    algorithm: Number(r.algorithm),
    signCount: Number(r.sign_count ?? 0),
    transports: Array.isArray(toJson(r.transports)) ? toJson(r.transports) : [],
    label: r.label || 'Passkey',
    lastUsedAt: toIso(r.last_used_at),
    createdAt: toIso(r.created_at),
  };

export const mapPasskeyAuth = (r) =>
  r && {
    ...mapPasskey(r),
    publicKeySpki: r.public_key_spki,
  };

export const mapWebAuthnChallenge = (r) =>
  r && {
    id: Number(r.id),
    userId: Number(r.user_id),
    sessionId: toNum(r.session_id),
    purpose: r.purpose,
    challenge: r.challenge,
    expiresAt: toIso(r.expires_at),
    usedAt: toIso(r.used_at),
    createdAt: toIso(r.created_at),
  };

export const mapPasswordResetToken = (r) =>
  r && {
    id: Number(r.id),
    userId: Number(r.user_id),
    expiresAt: toIso(r.expires_at),
    usedAt: toIso(r.used_at),
    revokedAt: toIso(r.revoked_at),
    requestedIp: r.requested_ip ?? null,
    createdAt: toIso(r.created_at),
  };

export const mapAdminClaimToken = (r) =>
  r && {
    id: Number(r.id),
    recipientEmail: r.recipient_email,
    recipientName: r.recipient_name ?? null,
    expiresAt: toIso(r.expires_at),
    usedAt: toIso(r.used_at),
    revokedAt: toIso(r.revoked_at),
    sentAt: toIso(r.sent_at),
    reason: r.reason ?? null,
    createdAt: toIso(r.created_at),
  };

export const GUEST_INVITE_SELECT = `SELECT g.id, g.token_prefix, g.form_id, g.form_version, g.prefill_json, g.locked_fields_json, g.serial_line,
    g.recipient_name, g.recipient_email, g.require_email_code, g.email_code_expires_at, g.email_code_attempts,
    g.email_verified_at, g.signer_name, g.expires_at, g.consumed_at, g.revoked_at, g.created_by_user_id,
    g.submission_id, g.created_at,
    (g.email_code_sha256 IS NOT NULL) AS has_email_code,
    f.title AS form_title,
    cu.display_name AS created_by_display_name,
    sub.status AS submission_status,
    sub.signer_name AS submission_signer_name,
    (SELECT ser.formatted FROM serials ser WHERE ser.submission_id = COALESCE(sub.parent_submission_id, sub.id) AND ser.status = 'issued' LIMIT 1) AS submission_serial
  FROM guest_invites g
  LEFT JOIN forms f ON f.id = g.form_id
  LEFT JOIN users cu ON cu.id = g.created_by_user_id
  LEFT JOIN submissions sub ON sub.id = g.submission_id`;

export const GUEST_INVITE_AUTH_SELECT = `SELECT g.id, g.token_sha256, g.token_prefix, g.form_id, g.form_version, g.prefill_json, g.locked_fields_json, g.serial_line,
    g.recipient_name, g.recipient_email, g.require_email_code, g.email_code_sha256, g.email_code_expires_at, g.email_code_attempts,
    g.email_verified_at, g.signer_name, g.expires_at, g.consumed_at, g.revoked_at, g.created_by_user_id,
    g.submission_id, g.created_at,
    (g.email_code_sha256 IS NOT NULL) AS has_email_code,
    f.title AS form_title,
    cu.display_name AS created_by_display_name,
    sub.status AS submission_status,
    sub.signer_name AS submission_signer_name,
    (SELECT ser.formatted FROM serials ser WHERE ser.submission_id = COALESCE(sub.parent_submission_id, sub.id) AND ser.status = 'issued' LIMIT 1) AS submission_serial
  FROM guest_invites g
  LEFT JOIN forms f ON f.id = g.form_id
  LEFT JOIN users cu ON cu.id = g.created_by_user_id
  LEFT JOIN submissions sub ON sub.id = g.submission_id`;

export const mapGuestInvite = (r) =>
  r && {
    id: Number(r.id),
    tokenPrefix: r.token_prefix,
    formId: r.form_id,
    formVersion: Number(r.form_version || 1),
    formTitle: r.form_title ?? null,
    prefill: toJson(r.prefill_json),
    lockedFields: Array.isArray(toJson(r.locked_fields_json)) ? toJson(r.locked_fields_json) : [],
    serialLine: r.serial_line ?? null,
    recipientName: r.recipient_name ?? null,
    recipientEmail: r.recipient_email ?? null,
    requireEmailCode: Boolean(r.require_email_code),
    hasEmailCode: Boolean(r.has_email_code ?? r.email_code_sha256 != null),
    emailCodeExpiresAt: toIso(r.email_code_expires_at),
    emailCodeAttempts: Number(r.email_code_attempts ?? 0),
    emailVerifiedAt: toIso(r.email_verified_at),
    signerName: r.signer_name ?? null,
    expiresAt: toIso(r.expires_at),
    consumedAt: toIso(r.consumed_at),
    revokedAt: toIso(r.revoked_at),
    createdByUserId: toNum(r.created_by_user_id),
    createdByDisplayName: r.created_by_display_name ?? null,
    submissionId: toNum(r.submission_id),
    submissionStatus: r.submission_status ?? null,
    submissionSerial: r.submission_serial ?? null,
    submissionSignerName: r.submission_signer_name ?? null,
    createdAt: toIso(r.created_at),
  };

export const mapGuestInviteAuth = (r) =>
  r && {
    ...mapGuestInvite(r),
    tokenSha256: r.token_sha256,
    emailCodeSha256: r.email_code_sha256 ?? null,
  };

export const FORM_ORIGINS = ['bundled', 'custom'];
export const FORM_STATUSES = ['staged', 'configured'];
export const FORM_VERSION_STATUSES = ['active', 'retired'];

export const FORM_METADATA_SELECT = `SELECT id, title, version, template_sha256, origin, category, active, status,
    (definition IS NOT NULL) AS has_definition, (template_pdf IS NOT NULL) AS has_template_pdf,
    serial_config, guest_signing_enabled, copied_from_form_id, copied_from_version,
    activated_at, activated_by, created_at, updated_at
  FROM forms`;

export const mapForm = (r) =>
  r && { id: r.id, title: r.title, version: Number(r.version), templateSha256: r.template_sha256 };

export const mapVaultForm = (r) =>
  r && {
    id: r.id,
    title: r.title,
    version: Number(r.version),
    templateSha256: r.template_sha256,
    origin: r.origin || 'bundled',
    category: r.category || '',
    active: r.active == null ? true : Boolean(r.active),
    status: r.status || 'configured',
    hasDefinition: Boolean(r.has_definition ?? r.definition != null),
    hasTemplatePdf: Boolean(r.has_template_pdf ?? r.template_pdf != null),
    serialConfig: toJsonOrNull(r.serial_config),
    guestSigningEnabled: Boolean(r.guest_signing_enabled),
    copiedFromFormId: r.copied_from_form_id ?? null,
    copiedFromVersion: toNum(r.copied_from_version),
    activatedAt: toIso(r.activated_at),
    activatedBy: toNum(r.activated_by),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };

export const FORM_VERSION_METADATA_SELECT = `SELECT fv.id, fv.form_id, fv.version, fv.title, fv.category, fv.template_sha256,
    fv.definition, fv.status, fv.published_at, fv.published_by, fv.retired_at, fv.retired_by, fv.source_draft_id
  FROM form_versions fv`;

export const mapFormVersion = (r) => {
  if (!r) return null;
  const def = toJsonOrNull(r.definition);
  const fieldCount = Array.isArray(def?.fields) ? def.fields.length : Number(r.field_count ?? 0);
  return {
    id: Number(r.id),
    formId: r.form_id,
    version: Number(r.version),
    title: r.title,
    category: r.category || '',
    templateSha256: r.template_sha256,
    fieldCount,
    status: r.status || 'active',
    publishedAt: toIso(r.published_at),
    publishedBy: toNum(r.published_by),
    retiredAt: toIso(r.retired_at),
    retiredBy: toNum(r.retired_by),
    sourceDraftId: r.source_draft_id ?? null,
    submissionCount: Number(r.submission_count ?? 0),
  };
};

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
    hasPdf: Boolean(r.has_pdf),
    serial: r.serial ?? null,
    serialStatus: r.serial_status ?? null,
    serialScope: r.serial_scope ?? null,
    serialNumber: toNum(r.serial_number),
    serialVoidReason: r.serial_void_reason ?? null,
    serialVoidedAt: toIso(r.serial_voided_at),
    signerName: r.signer_name ?? null,
    signedAt: toIso(r.signed_at),
    signatureIntent: r.signature_intent ?? null,
    signatureSha256: r.signature_sha256 ?? null,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
    stageCount: Number(r.stage_count ?? 1),
    currentStageIndex: Number(r.current_stage_index ?? 0),
    currentStageId: r.current_stage_id ?? null,
    voidReason: r.void_reason ?? null,
    voidedAt: toIso(r.voided_at),
    voidedBy: toNum(r.voided_by),
    parentSubmissionId: toNum(r.parent_submission_id),
  };

export const mapSubmissionSignature = (r) =>
  r && {
    id: Number(r.id),
    submissionId: Number(r.submission_id),
    stageIndex: Number(r.stage_index),
    stageId: r.stage_id,
    kind: r.kind ?? 'signed',
    skipIf: toJsonOrNull(r.skip_condition),
    signerUserId: toNum(r.signer_user_id),
    signerName: r.signer_name,
    signedAt: toIso(r.signed_at),
    signatureIntent: r.signature_intent ?? null,
    signatureSha256: r.signature_sha256 ?? null,
    stageData: toJson(r.stage_data),
    fieldsHash: r.fields_hash,
    prevHash: r.prev_hash ?? null,
    stageHash: r.stage_hash,
    pdfSha256: r.pdf_sha256,
    hasPdf: Boolean(r.has_pdf),
    createdAt: toIso(r.created_at),
  };

export const mapScope = (r) =>
  r && {
    scope: r.scope,
    prefix: r.prefix,
    padding: Number(r.padding),
    startNumber: Number(r.start_number),
    nextNumber: Number(r.next_number),
  };

export const SERIAL_SCOPE_SUMMARY_SELECT = `SELECT sc.scope, sc.prefix, sc.padding, sc.start_number, sc.next_number,
    sc.form_id, sc.line_key, sc.label, sc.active, sc.created_at, sc.updated_at,
    (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'issued') AS issued_count,
    (SELECT count(*) FROM serials s WHERE s.scope = sc.scope AND s.status = 'void') AS void_count
  FROM serial_scopes sc
  ORDER BY CASE WHEN sc.scope = 'global' THEN 0 ELSE 1 END, sc.scope ASC`;

export const mapScopeSummary = (r) =>
  r && {
    ...mapScope(r),
    formId: r.form_id ?? null,
    lineKey: r.line_key ?? null,
    label: r.label ?? '',
    active: r.active == null ? true : Boolean(r.active),
    nextFormatted: formatSerial(r.prefix, Number(r.padding), Number(r.next_number)),
    issuedCount: Number(r.issued_count ?? 0),
    voidCount: Number(r.void_count ?? 0),
    isDocumentScope: isDocumentScope(r.scope),
    updatedAt: toIso(r.updated_at),
  };

export const mapSerial = (r) =>
  r && {
    id: Number(r.id),
    scope: r.scope,
    number: Number(r.number),
    formatted: r.formatted,
    status: r.status,
    submissionId: toNum(r.submission_id),
    batchDocumentId: toNum(r.batch_document_id),
    issuedBy: toNum(r.issued_by),
    issuedAt: toIso(r.issued_at),
    voidedAt: toIso(r.voided_at),
    voidedBy: toNum(r.voided_by),
    voidReason: r.void_reason ?? null,
  };

export const SERIAL_LEDGER_SELECT = `SELECT s.*, ui.display_name AS issued_by_name, uv.display_name AS voided_by_name,
    sub.form_id AS submission_form_id, sub.tail AS submission_tail, sub.status AS submission_status,
    (SELECT count(*) FROM submissions ch WHERE ch.parent_submission_id = s.submission_id) AS linked_count,
    bd.batch_id AS batch_id, bd.filename AS batch_document_filename, bd.status AS batch_document_status,
    sc.form_id AS scope_form_id, sc.line_key AS scope_line_key, sc.label AS scope_label
  FROM serials s
  LEFT JOIN users ui ON ui.id = s.issued_by
  LEFT JOIN users uv ON uv.id = s.voided_by
  LEFT JOIN submissions sub ON sub.id = s.submission_id
  LEFT JOIN batch_documents bd ON bd.id = s.batch_document_id
  LEFT JOIN serial_scopes sc ON sc.scope = s.scope`;

export const mapSerialLedger = (r) =>
  r && {
    ...mapSerial(r),
    issuedByName: r.issued_by_name ?? null,
    voidedByName: r.voided_by_name ?? null,
    submissionFormId: r.submission_form_id ?? null,
    submissionTail: r.submission_tail ?? null,
    submissionStatus: r.submission_status ?? null,
    linkedCount: Number(r.linked_count ?? 0),
    batchId: toNum(r.batch_id),
    batchDocumentFilename: r.batch_document_filename ?? null,
    batchDocumentStatus: r.batch_document_status ?? null,
    scopeFormId: r.scope_form_id ?? null,
    scopeLineKey: r.scope_line_key ?? null,
    scopeLabel: r.scope_label ?? '',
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
    prevHash: r.prev_hash ?? null,
    entryHash: r.entry_hash ?? null,
  };

export const mapAppSetting = (r) =>
  r && {
    key: r.key,
    value: toJson(r.value),
    updatedBy: toNum(r.updated_by),
    updatedAt: toIso(r.updated_at),
  };

export const mapDeliveryDestination = (r) =>
  r && {
    id: Number(r.id),
    name: r.name,
    adapter: r.adapter,
    scopeType: r.scope_type,
    formId: r.form_id ?? null,
    events: toJson(r.events),
    enabled: Boolean(r.enabled),
    config: toJson(r.config),
    hasSecret: Boolean(r.secret_encrypted),
    secretHint: r.secret_hint ?? null,
    createdBy: toNum(r.created_by),
    updatedBy: toNum(r.updated_by),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };

export const mapDeliveryDestinationWithSecret = (r) =>
  r && {
    ...mapDeliveryDestination(r),
    secretEncrypted: r.secret_encrypted ?? null,
  };

export const mapDeliveryJob = (r) =>
  r && {
    id: Number(r.id),
    destinationId: toNum(r.destination_id),
    destinationName: r.destination_name,
    adapter: r.adapter,
    eventType: r.event_type,
    entityType: r.entity_type,
    entityId: toNum(r.entity_id),
    formId: r.form_id ?? null,
    idempotencyKey: r.idempotency_key,
    status: r.status,
    attempts: Number(r.attempts ?? 0),
    maxAttempts: Number(r.max_attempts ?? 5),
    nextAttemptAt: toIso(r.next_attempt_at),
    lockedAt: toIso(r.locked_at),
    lockedBy: r.locked_by ?? null,
    completedAt: toIso(r.completed_at),
    lastError: r.last_error ?? null,
    responseStatus: toNum(r.response_status),
    externalId: r.external_id ?? null,
    payloadMeta: toJson(r.payload_meta),
    createdBy: toNum(r.created_by),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };

export const mapDeliveryDownloadToken = (r) =>
  r && {
    id: Number(r.id),
    tokenSha256: r.token_sha256,
    jobId: toNum(r.job_id),
    entityType: r.entity_type,
    entityId: Number(r.entity_id),
    expiresAt: toIso(r.expires_at),
    downloadCount: Number(r.download_count ?? 0),
    lastDownloadedAt: toIso(r.last_downloaded_at),
    createdAt: toIso(r.created_at),
  };

export const mapWorkspaceRole = (r) =>
  r && {
    slug: r.slug,
    label: r.label,
    canSign: Boolean(r.can_sign),
    isSystem: Boolean(r.is_system),
    sortOrder: Number(r.sort_order ?? 100),
    userCount: Number(r.user_count ?? 0),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };

/** Rewrite stored `org.stage_roles` app setting value when a workspace role slug changes, loses canSign, or is deleted. */
export function rewriteStageRoleOverridesSetting(value, { fromSlug, toSlug = null, remove = false, replacementSlug = null } = {}) {
  const overrides = value?.overrides;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return null;
  let changed = false;
  const nextOverrides = {};
  for (const [formId, stageMap] of Object.entries(overrides)) {
    if (!stageMap || typeof stageMap !== 'object' || Array.isArray(stageMap)) continue;
    const nextStageMap = {};
    for (const [stageId, roles] of Object.entries(stageMap)) {
      if (!Array.isArray(roles)) continue;
      if (!roles.includes(fromSlug)) {
        nextStageMap[stageId] = [...roles];
        continue;
      }
      changed = true;
      const seen = new Set();
      const updated = [];
      for (const r of roles) {
        const mapped = r === fromSlug ? (remove ? replacementSlug : toSlug || fromSlug) : r;
        if (!mapped || seen.has(mapped)) continue;
        seen.add(mapped);
        updated.push(mapped);
      }
      nextStageMap[stageId] = updated.length ? updated : ['admin'];
    }
    nextOverrides[formId] = nextStageMap;
  }
  return changed ? { ...value, overrides: nextOverrides } : null;
}

/** Rewrite stored `auth.self_registration` app setting value when a workspace role slug changes or is deleted. */
export function rewriteSelfRegSetting(value, { fromSlug, toSlug } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.defaultRole !== fromSlug || !toSlug || toSlug === fromSlug) return null;
  return { ...value, defaultRole: toSlug };
}
