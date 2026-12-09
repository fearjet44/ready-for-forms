import { file, json } from '../http.js';
import { sha256, SUBMISSION_STATUSES } from '../storage/repository.js';
import { verifySubmissionStageChain } from '../storage/stage-chain.js';

const ID = '(\\d{1,12})';

function parseDateParam(raw, boundary) {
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
      throw Object.assign(new Error(`Invalid date parameter "${s}"`), { status: 400 });
    }
    return boundary === 'end' ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`;
  }
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) {
    throw Object.assign(new Error(`Invalid date parameter "${s}"`), { status: 400 });
  }
  return parsed.toISOString();
}

function clampInt(raw, fallback, min, max) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/**
 * Signed form submission records routes: metadata search, single-record detail
 * with audit trail, and integrity-checked PDF download.
 */
export function recordsRoutes({ repo, registry, requireAuth }) {
  const recordsRead = (fn) => requireAuth({ allowToken: true, tokenScopes: ['records:read'] })(fn);

  const formTitle = (formId) => {
    try {
      return registry.get(formId).def.title;
    } catch {
      return formId;
    }
  };

  const toSummary = (s) => ({
    id: s.id,
    formId: s.formId,
    formTitle: formTitle(s.formId),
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
  });

  return [
    [
      'GET',
      /^\/api\/records$/,
      recordsRead(async ({ url }) => {
        if (!repo) return json(503, { error: 'Records require a database' });
        const q = url.searchParams;
        const status = (q.get('status') || '').trim() || null;
        if (status && !SUBMISSION_STATUSES.includes(status)) {
          return json(400, { error: `Invalid status "${status}"` });
        }
        const from = parseDateParam(q.get('from'), 'start');
        const to = parseDateParam(q.get('to'), 'end');
        const rows = await repo.listSubmissions({
          formId: (q.get('formId') || '').trim() || null,
          tail: (q.get('tail') || '').trim() || null,
          status,
          serial: (q.get('serial') || '').trim() || null,
          from,
          to,
          limit: clampInt(q.get('limit'), 50, 1, 200),
          offset: clampInt(q.get('offset'), 0, 0, 1_000_000),
        });
        return json(200, { records: rows.map(toSummary) });
      }),
    ],
    [
      'GET',
      new RegExp(`^/api/records/${ID}$`),
      recordsRead(async (_ctx, [id]) => {
        if (!repo) return json(503, { error: 'Records require a database' });
        const record = await repo.getSubmission(Number(id));
        if (!record) return json(404, { error: 'Record not found' });
        const [audit, stages, parentRaw, linkedRaw] = await Promise.all([
          repo.listAudit({ entityType: 'submission', entityId: record.id, limit: 100 }),
          repo.listSubmissionSignatures(record.id),
          record.parentSubmissionId != null ? repo.getSubmission(record.parentSubmissionId) : null,
          repo.listLinkedSubmissions(record.id),
        ]);
        const toLinked = (s) =>
          s && {
            id: s.id,
            formId: s.formId,
            formTitle: formTitle(s.formId),
            tail: s.tail,
            status: s.status,
            serial: s.serial,
            serialStatus: s.serialStatus,
            signerName: s.signerName,
            signedAt: s.signedAt,
            hasPdf: s.hasPdf,
          };
        return json(200, {
          record: { ...record, formTitle: formTitle(record.formId) },
          audit,
          stages,
          stageVerification: verifySubmissionStageChain(record, stages),
          parent: toLinked(parentRaw),
          linked: linkedRaw.map(toLinked),
        });
      }),
    ],
    [
      'GET',
      new RegExp(`^/api/records/${ID}/stages/(\\d{1,3})/pdf$`),
      recordsRead(async ({ auth }, [id, stageIndex]) => {
        if (!repo) return json(503, { error: 'Records require a database' });
        const record = await repo.getSubmission(Number(id));
        if (!record) return json(404, { error: 'Record not found' });
        const stages = await repo.listSubmissionSignatures(record.id);
        const stage = stages.find((x) => x.stageIndex === Number(stageIndex));
        if (!stage) return json(404, { error: 'Stage not found' });
        const bytes = await repo.getSubmissionStagePdf(record.id, stage.stageIndex);
        if (!bytes) return json(404, { error: 'No retained PDF for this stage' });
        if (sha256(bytes) !== stage.pdfSha256) {
          throw Object.assign(new Error('Stored PDF failed SHA-256 integrity check'), { status: 500, expose: true });
        }
        await repo.appendAudit({
          actorUserId: auth.user.id,
          action: 'record.stage_pdf.download',
          entityType: 'submission',
          entityId: record.id,
          details: {
            formId: record.formId,
            stageId: stage.stageId,
            stageIndex: stage.stageIndex,
            pdfSha256: stage.pdfSha256,
            ...(record.serial ? { serial: record.serial } : {}),
            ...(auth.type === 'token' ? { via: 'api-token' } : {}),
          },
        });
        const safeSerial = record.serial ? `-${record.serial.replace(/[^A-Za-z0-9._-]+/g, '-')}` : '';
        const out = file(bytes, `${record.formId}${safeSerial}-record-${record.id}-${stage.stageId}.pdf`, { disposition: 'attachment' });
        out.headers['X-PDF-SHA256'] = stage.pdfSha256;
        return out;
      }),
    ],
    [
      'GET',
      new RegExp(`^/api/records/${ID}/pdf$`),
      recordsRead(async ({ auth }, [id]) => {
        if (!repo) return json(503, { error: 'Records require a database' });
        const record = await repo.getSubmission(Number(id));
        if (!record) return json(404, { error: 'Record not found' });
        const bytes = await repo.getSubmissionPdf(record.id);
        if (!bytes) return json(404, { error: 'No retained PDF for this record' });
        if (record.pdfSha256 && sha256(bytes) !== record.pdfSha256) {
          throw Object.assign(new Error('Stored PDF failed SHA-256 integrity check'), { status: 500, expose: true });
        }
        await repo.appendAudit({
          actorUserId: auth.user.id,
          action: 'record.pdf.download',
          entityType: 'submission',
          entityId: record.id,
          details: {
            formId: record.formId,
            pdfSha256: record.pdfSha256,
            ...(record.serial ? { serial: record.serial } : {}),
            ...(auth.type === 'token' ? { via: 'api-token' } : {}),
          },
        });
        const safeSerial = record.serial ? `-${record.serial.replace(/[^A-Za-z0-9._-]+/g, '-')}` : '';
        const safeTail = record.tail ? `-${record.tail.replace(/[^A-Za-z0-9._-]+/g, '-')}` : '';
        const filename = `${record.formId}${safeTail}${safeSerial}-record-${record.id}.pdf`;
        const out = file(bytes, filename, { disposition: 'attachment' });
        if (record.pdfSha256) out.headers['X-PDF-SHA256'] = record.pdfSha256;
        return out;
      }),
    ],
  ];
}
