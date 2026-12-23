import { inspectPdfCertification } from '../pdf/pades.js';
import { sha256, SUBMISSION_STATUSES } from '../storage/repository.js';
import { verifySubmissionStageChain } from '../storage/stage-chain.js';

export function parseDateParam(raw, boundary) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dateOnly) {
    const [, yStr, mStr, dStr] = dateOnly;
    const y = Number(yStr);
    const m = Number(mStr);
    const d = Number(dStr);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
      throw Object.assign(new Error(`Invalid date parameter "${s}"`), { status: 400, expose: true });
    }
    return boundary === 'end' ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`;
  }
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) {
    throw Object.assign(new Error(`Invalid date parameter "${s}"`), { status: 400, expose: true });
  }
  return parsed.toISOString();
}

export function clampInt(raw, fallback, min, max) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

export function resolveFormTitle(registry, formId) {
  try {
    return registry.get(formId).def.title;
  } catch {
    return formId;
  }
}

export function toRecordSummary(s, { formTitle, includeData = false } = {}) {
  return {
    id: s.id,
    formId: s.formId,
    formTitle: formTitle ?? s.formId,
    formVersion: s.formVersion,
    parentSubmissionId: s.parentSubmissionId,
    userId: s.userId,
    tail: s.tail,
    status: s.status,
    serial: s.serial,
    serialStatus: s.serialStatus,
    serialScope: s.serialScope,
    serialNumber: s.serialNumber,
    serialVoidReason: s.serialVoidReason,
    serialVoidedAt: s.serialVoidedAt,
    pdfSha256: s.pdfSha256,
    hasPdf: s.hasPdf,
    signerName: s.signerName,
    signedAt: s.signedAt,
    signatureIntent: s.signatureIntent,
    signatureSha256: s.signatureSha256,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    stageCount: s.stageCount,
    currentStageIndex: s.currentStageIndex,
    currentStageId: s.currentStageId,
    voidReason: s.voidReason,
    voidedAt: s.voidedAt,
    ...(includeData ? { data: s.data || {} } : {}),
  };
}

function collectPrimitiveStrings(val, out = []) {
  if (val == null) return out;
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    out.push(String(val));
    return out;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectPrimitiveStrings(item, out);
    return out;
  }
  if (typeof val === 'object') {
    for (const v of Object.values(val)) collectPrimitiveStrings(v, out);
  }
  return out;
}

export function matchesFieldFilters(submission, { field = null, fieldValue = null, q = null } = {}) {
  const cleanField = String(field ?? '').trim();
  const cleanFieldVal = fieldValue != null ? String(fieldValue).trim() : '';
  const cleanQ = String(q ?? '').trim().toLowerCase();

  if (cleanField) {
    const raw = submission.data ? submission.data[cleanField] : undefined;
    if (cleanFieldVal) {
      if (raw == null) return false;
      if (String(raw).trim().toLowerCase() !== cleanFieldVal.toLowerCase()) return false;
    } else if (raw === undefined || raw === null || String(raw).trim() === '') {
      return false;
    }
  }

  if (cleanQ) {
    const haystack = [
      submission.tail,
      submission.serial,
      submission.signerName,
      submission.formId,
      ...collectPrimitiveStrings(submission.data),
    ]
      .filter((x) => x != null && x !== '')
      .map((x) => String(x).toLowerCase());
    if (!haystack.some((s) => s.includes(cleanQ))) return false;
  }

  return true;
}

export async function searchRecords({ repo, registry, filters = {}, includeData = false, maxLimit = 200, defaultLimit = 50 } = {}) {
  const status = String(filters.status ?? '').trim() || null;
  if (status && !SUBMISSION_STATUSES.includes(status)) {
    throw Object.assign(new Error(`Invalid status "${status}"`), { status: 400, expose: true });
  }
  const formId = String(filters.formId ?? '').trim() || null;
  const tail = String(filters.tail ?? '').trim() || null;
  const serial = String(filters.serial ?? '').trim() || null;
  const signer = String(filters.signer ?? '').trim() || null;
  const from = parseDateParam(filters.from, 'start');
  const to = parseDateParam(filters.to, 'end');
  const field = String(filters.field ?? '').trim() || null;
  const fieldValue = filters.fieldValue != null ? String(filters.fieldValue).trim() : null;
  const q = String(filters.q ?? '').trim() || null;
  const limit = clampInt(filters.limit, defaultLimit, 1, maxLimit);
  const offset = clampInt(filters.offset, 0, 0, 1_000_000);
  const hasFieldFilter = Boolean(field || q);

  const sqlRows = await repo.listSubmissions({
    formId,
    tail,
    status,
    serial,
    signer,
    from,
    to,
    limit: hasFieldFilter ? 500 : limit,
    offset: hasFieldFilter ? 0 : offset,
  });

  const matched = hasFieldFilter
    ? sqlRows.filter((row) => matchesFieldFilters(row, { field, fieldValue, q })).slice(offset, offset + limit)
    : sqlRows;

  return {
    records: matched.map((r) => toRecordSummary(r, { formTitle: resolveFormTitle(registry, r.formId), includeData })),
    hasFieldFilter,
  };
}

export async function verifyRecordIntegrity({ repo, recordId }) {
  const record = await repo.getSubmission(Number(recordId));
  if (!record) return null;

  const stages = await repo.listSubmissionSignatures(record.id);
  const stageChain = verifySubmissionStageChain(record, stages);

  let pdfIntegrityOk = null;
  let computedPdfSha256 = null;
  let pdfByteLength = 0;
  let pdfCertification = null;
  if (record.hasPdf) {
    const bytes = await repo.getSubmissionPdf(record.id);
    pdfByteLength = bytes ? bytes.length : 0;
    computedPdfSha256 = bytes ? sha256(bytes) : null;
    pdfIntegrityOk = Boolean(bytes && (!record.pdfSha256 || computedPdfSha256 === record.pdfSha256));
    if (bytes) {
      pdfCertification = inspectPdfCertification(bytes);
    }
  }

  const stagePdfChecks = [];
  for (const st of stages) {
    if (!st.hasPdf) {
      stagePdfChecks.push({
        stageIndex: st.stageIndex,
        stageId: st.stageId,
        hasPdf: false,
        recordedPdfSha256: st.pdfSha256 || null,
        computedPdfSha256: null,
        pdfIntegrityOk: null,
      });
      continue;
    }
    const stBytes = await repo.getSubmissionStagePdf(record.id, st.stageIndex);
    const stComputed = stBytes ? sha256(stBytes) : null;
    const stOk = Boolean(stBytes && (!st.pdfSha256 || stComputed === st.pdfSha256));
    stagePdfChecks.push({
      stageIndex: st.stageIndex,
      stageId: st.stageId,
      hasPdf: true,
      recordedPdfSha256: st.pdfSha256 || null,
      computedPdfSha256: stComputed,
      pdfIntegrityOk: stOk,
    });
  }

  const certOk = !pdfCertification?.certified || pdfCertification.valid === true;
  const ok =
    pdfIntegrityOk !== false &&
    certOk &&
    stageChain.ok &&
    stagePdfChecks.every((item) => item.pdfIntegrityOk !== false);

  return {
    ok,
    recordId: record.id,
    formId: record.formId,
    status: record.status,
    serial: record.serial,
    tail: record.tail,
    hasPdf: record.hasPdf,
    pdfByteLength,
    recordedPdfSha256: record.pdfSha256,
    computedPdfSha256,
    pdfIntegrityOk,
    pdfCertification,
    stageChain,
    stagePdfChecks,
  };
}

export async function verifyUploadedPdf({ repo, registry, pdfBytes, recordId = null }) {
  const uploadedSha256 = sha256(pdfBytes);
  const pdfCertification = inspectPdfCertification(pdfBytes);

  if (recordId != null) {
    const record = await repo.getSubmission(Number(recordId));
    if (!record) return null;
    const [stages, audit] = await Promise.all([
      repo.listSubmissionSignatures(record.id),
      repo.listAudit({ entityType: 'submission', entityId: record.id, limit: 100 }),
    ]);
    const stageVerification = verifySubmissionStageChain(record, stages);
    let matched = false;
    let matchScope = 'none';
    let matchedStageIndex = null;
    if (record.pdfSha256 && record.pdfSha256 === uploadedSha256) {
      matched = true;
      matchScope = 'final';
    } else {
      const stageHit = stages.find((st) => st.pdfSha256 && st.pdfSha256 === uploadedSha256);
      if (stageHit) {
        matched = true;
        matchScope = 'stage';
        matchedStageIndex = stageHit.stageIndex;
      }
    }
    return {
      matched,
      matchKind: matched ? 'submission' : 'none',
      matchScope,
      matchedStageIndex,
      uploadedSha256,
      record: { ...record, formTitle: resolveFormTitle(registry, record.formId) },
      batchDocument: null,
      audit,
      stages,
      stageVerification,
      pdfCertification,
    };
  }

  const subHits = await repo.findSubmissionsByPdfSha256(uploadedSha256);
  if (subHits.length > 0) {
    const hit = subHits[0];
    const [stages, audit] = await Promise.all([
      repo.listSubmissionSignatures(hit.submission.id),
      repo.listAudit({ entityType: 'submission', entityId: hit.submission.id, limit: 100 }),
    ]);
    const stageVerification = verifySubmissionStageChain(hit.submission, stages);
    return {
      matched: true,
      matchKind: 'submission',
      matchScope: hit.matchScope,
      matchedStageIndex: hit.matchedStageIndex,
      uploadedSha256,
      record: { ...hit.submission, formTitle: resolveFormTitle(registry, hit.submission.formId) },
      batchDocument: null,
      audit,
      stages,
      stageVerification,
      pdfCertification,
    };
  }

  const batchHits = await repo.findBatchDocumentsBySignedSha256(uploadedSha256);
  if (batchHits.length > 0) {
    const docHit = batchHits[0];
    const [audit, stages, stageVerification] = await Promise.all([
      repo.listAudit({ entityType: 'batch_document', entityId: docHit.id, limit: 100 }),
      repo.listDocumentSigners ? repo.listDocumentSigners(docHit.id) : [],
      repo.verifyBatchDocumentStageChain ? repo.verifyBatchDocumentStageChain(docHit.id) : null,
    ]);
    return {
      matched: true,
      matchKind: 'batch_document',
      matchScope: 'batch',
      matchedStageIndex: null,
      uploadedSha256,
      record: null,
      batchDocument: docHit,
      audit,
      stages,
      stageVerification,
      pdfCertification,
    };
  }

  if (repo.findBatchDocumentsByStagePdfSha256) {
    const stageHits = await repo.findBatchDocumentsByStagePdfSha256(uploadedSha256);
    if (stageHits.length > 0) {
      const docHit = stageHits[0];
      const stages = await repo.listDocumentSigners(docHit.id);
      const matchedStage = stages.find((s) => s.pdfSha256 === uploadedSha256);
      const [audit, stageVerification] = await Promise.all([
        repo.listAudit({ entityType: 'batch_document', entityId: docHit.id, limit: 100 }),
        repo.verifyBatchDocumentStageChain(docHit.id),
      ]);
      return {
        matched: true,
        matchKind: 'batch_document',
        matchScope: 'stage',
        matchedStageIndex: matchedStage?.stageIndex ?? null,
        uploadedSha256,
        record: null,
        batchDocument: docHit,
        audit,
        stages,
        stageVerification,
        pdfCertification,
      };
    }
  }

  return {
    matched: false,
    matchKind: 'none',
    matchScope: 'none',
    matchedStageIndex: null,
    uploadedSha256,
    record: null,
    batchDocument: null,
    audit: [],
    stages: [],
    stageVerification: null,
    pdfCertification,
  };
}
