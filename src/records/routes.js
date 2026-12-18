import { file, json, readRaw } from '../http.js';
import { sha256 } from '../storage/repository.js';
import { verifySubmissionStageChain } from '../storage/stage-chain.js';
import { resolveFormTitle, searchRecords, verifyRecordIntegrity, verifyUploadedPdf } from './query.js';

const ID = '(\\d{1,12})';
const MAX_VERIFY_PDF_BYTES = 25 * 1024 * 1024;

/**
 * Signed form submission records routes: metadata search, single-record detail
 * with audit trail, cryptographic verification, and integrity-checked PDF download.
 */
export function recordsRoutes({ repo, registry, requireAuth, pdfSigner = null }) {
  const recordsRead = (fn) => requireAuth({ allowToken: true, tokenScopes: ['records:read'] })(fn);
  const isPdfSigningEnabled = () => Boolean(pdfSigner?.isEnabled?.());

  const formTitle = (formId) => resolveFormTitle(registry, formId);

  return [
    [
      'GET',
      /^\/api\/records$/,
      recordsRead(async ({ url }) => {
        if (!repo) return json(503, { error: 'Records require a database' });
        const q = url.searchParams;
        const incRaw = (q.get('includeData') || '').trim().toLowerCase();
        const includeData = incRaw === '1' || incRaw === 'true';
        const { records } = await searchRecords({
          repo,
          registry,
          includeData,
          filters: {
            formId: q.get('formId'),
            tail: q.get('tail'),
            status: q.get('status'),
            serial: q.get('serial'),
            signer: q.get('signer'),
            from: q.get('from'),
            to: q.get('to'),
            field: q.get('field'),
            fieldValue: q.get('fieldValue'),
            q: q.get('q'),
            limit: q.get('limit'),
            offset: q.get('offset'),
          },
        });
        return json(200, { records });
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
      new RegExp(`^/api/records/${ID}/verify$`),
      recordsRead(async ({ auth }, [id]) => {
        if (!repo) return json(503, { error: 'Records require a database' });
        const report = await verifyRecordIntegrity({ repo, recordId: Number(id) });
        if (!report) return json(404, { error: 'Record not found' });
        await repo.appendAudit({
          actorUserId: auth.user.id,
          action: 'record.verify',
          entityType: 'submission',
          entityId: String(report.recordId),
          details: {
            formId: report.formId,
            ok: report.ok,
            pdfIntegrityOk: report.pdfIntegrityOk,
            ...(report.pdfCertification?.certified
              ? { certified: true, certificationValid: report.pdfCertification.valid }
              : {}),
            ...(auth.type === 'token' ? { via: 'api-token' } : {}),
          },
        });
        return json(200, { ...report, pdfSigningEnabled: isPdfSigningEnabled() });
      }),
    ],
    [
      'POST',
      /^\/api\/records\/verify-file$/,
      recordsRead(async ({ req, url, auth }) => {
        if (!repo) return json(503, { error: 'Records require a database' });
        const rawRecId = (url.searchParams.get('recordId') || '').trim();
        let recordId = null;
        if (rawRecId) {
          if (!/^\d{1,12}$/.test(rawRecId) || Number(rawRecId) < 1) {
            return json(400, { error: 'Invalid recordId parameter', code: 'invalid_record_id' });
          }
          recordId = Number(rawRecId);
        }
        const pdfBytes = await readRaw(req, MAX_VERIFY_PDF_BYTES);
        if (!pdfBytes.length || !pdfBytes.subarray(0, 1024).includes('%PDF-')) {
          return json(400, { error: 'Upload a valid PDF file to verify', code: 'invalid_pdf' });
        }
        const report = await verifyUploadedPdf({ repo, registry, pdfBytes, recordId });
        if (!report) return json(404, { error: 'Record not found' });
        await repo.appendAudit({
          actorUserId: auth.user.id,
          action: 'record.verify_file',
          entityType: report.record
            ? 'submission'
            : report.batchDocument
              ? 'batch_document'
              : recordId != null
                ? 'submission'
                : 'records',
          entityId: report.record
            ? String(report.record.id)
            : report.batchDocument
              ? String(report.batchDocument.id)
              : recordId != null
                ? String(recordId)
                : null,
          details: {
            matched: report.matched,
            matchKind: report.matchKind,
            matchScope: report.matchScope,
            uploadedSha256: report.uploadedSha256,
            certified: Boolean(report.pdfCertification?.certified),
            certificationValid: report.pdfCertification?.valid ?? null,
            ...(auth.type === 'token' ? { via: 'api-token' } : {}),
          },
        });
        return json(200, { ...report, pdfSigningEnabled: isPdfSigningEnabled() });
      }),
      { raw: true },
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
