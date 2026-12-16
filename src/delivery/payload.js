import { createHash } from 'node:crypto';
import { manifestCsv } from '../batch/manifest.js';
import { batchZipFilename, signedFilename, uniqueZipFilename } from '../batch/pdf.js';
import { createZipWriter } from '../zip.js';
import { generateDownloadToken } from './crypto.js';
import { DeliveryError } from './errors.js';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const joinBaseUrl = (baseUrl, path) => {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  return base ? `${base}${path}` : path;
};

async function mintDownloadLink({ repo, jobId, entityType, entityId, baseUrl, ttlMinutes, now }) {
  const { token, tokenSha256 } = generateDownloadToken();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000).toISOString();
  await repo.createDeliveryDownloadToken({ tokenSha256, jobId, entityType, entityId, expiresAt });
  return {
    downloadUrl: joinBaseUrl(baseUrl, `/api/delivery/download/${token}`),
    expiresAt,
  };
}

function safeFormMessage(registry, formId, submission) {
  try {
    const form = registry?.get(formId);
    if (!form) return null;
    const msg = form.handler.message(form, { ...(submission.data || {}), serial: submission.serial || '' });
    return { formTitle: form.def.title, ...msg };
  } catch {
    return null;
  }
}

/**
 * Load signed submission metadata, integrity-checked PDF bytes, structured webhook JSON,
 * and email summary for a `form.signed` delivery job.
 */
export async function buildFormSignedArtifacts({
  repo,
  registry = null,
  submissionId,
  jobId,
  baseUrl = '',
  downloadTtlMinutes = 15,
  includeValues = true,
  includeDownloadUrl = true,
  now = new Date(),
}) {
  const submission = await repo.getSubmission(Number(submissionId));
  if (!submission) {
    throw new DeliveryError(`Submission ${submissionId} no longer exists`, { retryable: false, code: 'submission_missing' });
  }
  if (submission.status === 'void') {
    throw new DeliveryError(`Submission ${submissionId} was voided before delivery`, { retryable: false, code: 'submission_void' });
  }

  const [stages, pdfBytes] = await Promise.all([
    repo.listSubmissionSignatures(submission.id),
    submission.hasPdf ? repo.getSubmissionPdf(submission.id) : Promise.resolve(null),
  ]);

  if (pdfBytes && submission.pdfSha256 && sha256(pdfBytes) !== submission.pdfSha256) {
    throw new DeliveryError('Retained PDF failed SHA-256 integrity verification', { retryable: false, code: 'pdf_integrity_failed' });
  }

  const msg = safeFormMessage(registry, submission.formId, submission);
  const formTitle = msg?.formTitle || submission.formId;
  const serialPart = submission.serial ? `-${submission.serial.replace(/[^A-Za-z0-9._-]+/g, '-')}` : '';
  const defaultFilename = `${submission.formId}${serialPart}-record-${submission.id}.pdf`;
  const filename = msg?.filename || defaultFilename;

  let link = null;
  if (pdfBytes && includeDownloadUrl) {
    link = await mintDownloadLink({
      repo,
      jobId,
      entityType: 'submission',
      entityId: submission.id,
      baseUrl,
      ttlMinutes: downloadTtlMinutes,
      now,
    });
  }

  const summaryLines = [
    `Form: ${formTitle} (${submission.formId} v${submission.formVersion})`,
    `Record ID: ${submission.id}`,
    ...(submission.serial ? [`Serial: ${submission.serial}`] : []),
    ...(submission.tail ? [`Line / Scope: ${submission.tail}`] : []),
    ...(submission.signerName ? [`Signer: ${submission.signerName}`] : []),
    ...(submission.signedAt ? [`Signed At: ${submission.signedAt}`] : []),
    ...(submission.pdfSha256 ? [`PDF SHA-256: ${submission.pdfSha256}`] : []),
  ];

  const payload = {
    event: 'form.signed',
    eventId: `dlv_${jobId}`,
    occurredAt: now.toISOString(),
    submission: {
      id: submission.id,
      formId: submission.formId,
      formTitle,
      formVersion: submission.formVersion,
      parentSubmissionId: submission.parentSubmissionId,
      tail: submission.tail,
      serial: submission.serial,
      status: submission.status,
      signerName: submission.signerName,
      signedAt: submission.signedAt,
      signatureSha256: submission.signatureSha256,
      pdfSha256: submission.pdfSha256,
      hasPdf: Boolean(pdfBytes),
      stageCount: submission.stageCount,
      stages: stages.map((st) => ({
        stageIndex: st.stageIndex,
        stageId: st.stageId,
        kind: st.kind,
        signerName: st.signerName,
        signedAt: st.signedAt,
        pdfSha256: st.pdfSha256,
      })),
      ...(includeValues ? { values: submission.data || {} } : {}),
    },
    pdf: {
      filename,
      sha256: submission.pdfSha256,
      bytes: pdfBytes ? pdfBytes.length : 0,
      ...(link || {}),
    },
  };

  return {
    eventType: 'form.signed',
    subject: `${formTitle}${submission.serial ? ` [${submission.serial}]` : ''} — Signed`,
    summaryText: `${msg?.text ? `${msg.text}\n\n` : ''}${summaryLines.join('\n')}`,
    payload,
    attachments: pdfBytes ? [{ filename, content: pdfBytes, contentType: 'application/pdf' }] : [],
    meta: {
      submissionId: submission.id,
      formId: submission.formId,
      serial: submission.serial,
      pdfSha256: submission.pdfSha256,
    },
  };
}

/**
 * Assemble a completed batch's signed ZIP (`DA-0001_...pdf` + `manifest.csv`),
 * structured webhook JSON envelope, and email summary.
 */
export async function buildBatchZipPackage({ repo, batchId, now = new Date() }) {
  const batch = await repo.getBatch(Number(batchId));
  if (!batch) {
    throw new DeliveryError(`Batch ${batchId} no longer exists`, { retryable: false, code: 'batch_missing' });
  }
  const documents = await repo.listBatchDocuments(batch.id);
  const signedDocs = documents.filter((d) => d.status === 'signed');
  if (!signedDocs.length) {
    throw new DeliveryError(`Batch ${batchId} has no signed documents`, { retryable: false, code: 'no_signed_documents' });
  }

  const includeSerial = batch.serialEnabled !== false;
  const ids = new Set(documents.map((d) => d.id));
  const voided = new Map();
  if (includeSerial && batch.serialScope) {
    for (const s of await repo.listSerials({ scope: batch.serialScope })) {
      if (s.status === 'void' && ids.has(s.batchDocumentId)) {
        voided.set(s.batchDocumentId, [...(voided.get(s.batchDocumentId) || []), s.formatted]);
      }
    }
  }

  const csv = manifestCsv(documents, voided, { serialEnabled: includeSerial });
  const zip = createZipWriter();
  const chunks = [];
  const batchFiles = [];
  const usedNames = new Set();
  for (const d of signedDocs) {
    const docPdf = await repo.getBatchDocumentPdf(d.id, 'signed');
    if (!docPdf) {
      throw new DeliveryError(`Signed PDF missing for batch document ${d.id}`, { retryable: false, code: 'pdf_missing' });
    }
    const digest = sha256(docPdf);
    if (d.signedSha256 && digest !== d.signedSha256) {
      throw new DeliveryError(`Signed PDF for batch document ${d.id} failed SHA-256 check`, {
        retryable: false,
        code: 'pdf_integrity_failed',
      });
    }
    const fname = uniqueZipFilename(usedNames, signedFilename(d.serial, d.filename, { serialEnabled: includeSerial }));
    batchFiles.push({
      filename: fname,
      content: docPdf,
      contentType: 'application/pdf',
      sha256: digest,
    });
    chunks.push(zip.file(fname, docPdf, new Date(d.signedAt)));
  }
  chunks.push(zip.file('manifest.csv', csv, now));
  chunks.push(zip.end());
  const zipBytes = Buffer.concat(chunks);
  const zipSha256 = sha256(zipBytes);
  const datePart = new Intl.DateTimeFormat('en-CA', { timeZone: batch.timezone || 'UTC' }).format(
    batch.completedAt ? new Date(batch.completedAt) : now,
  );
  const zipFilename = batchZipFilename(batch, datePart, 'DA');

  return { batch, documents, signedDocs, batchFiles, csv, zipBytes, zipSha256, zipFilename };
}

export async function buildBatchCompletedArtifacts({
  repo,
  batchId,
  jobId,
  baseUrl = '',
  downloadTtlMinutes = 15,
  includeDownloadUrl = true,
  now = new Date(),
}) {
  const pkg = await buildBatchZipPackage({ repo, batchId, now });
  const { batch, documents, batchFiles, csv, zipBytes, zipSha256, zipFilename } = pkg;

  let link = null;
  if (includeDownloadUrl) {
    link = await mintDownloadLink({
      repo,
      jobId,
      entityType: 'batch',
      entityId: batch.id,
      baseUrl,
      ttlMinutes: downloadTtlMinutes,
      now,
    });
  }

  const summaryLines = [
    `Batch ID: ${batch.id}`,
    ...(batch.name ? [`Batch Name: ${batch.name}`] : []),
    ...(batch.serialEnabled !== false && batch.serialScope ? [`Serial Scope: ${batch.serialScope}`] : ['Serials: Off']),
    ...(batch.signerName ? [`Signer: ${batch.signerName}`] : []),
    `Counts: ${batch.counts.signed} signed, ${batch.counts.skipped} skipped, ${batch.counts.total} total`,
    ...(batch.completedAt ? [`Completed At: ${batch.completedAt}`] : []),
    `ZIP SHA-256: ${zipSha256}`,
  ];

  const payload = {
    event: 'batch.completed',
    eventId: `dlv_${jobId}`,
    occurredAt: now.toISOString(),
    batch: {
      id: batch.id,
      kind: batch.kind,
      name: batch.name ?? null,
      serialEnabled: batch.serialEnabled !== false,
      serialScope: batch.serialScope,
      timezone: batch.timezone,
      signerName: batch.signerName,
      completedAt: batch.completedAt,
      counts: batch.counts,
      documents: documents.map((d) => ({
        id: d.id,
        position: d.position,
        filename: d.filename,
        status: d.status,
        serial: d.serial,
        signedAt: d.signedAt,
        signedSha256: d.signedSha256,
        originalSha256: d.originalSha256,
      })),
    },
    manifestCsv: csv,
    zip: {
      filename: zipFilename,
      sha256: zipSha256,
      bytes: zipBytes.length,
      ...(link || {}),
    },
  };

  return {
    eventType: 'batch.completed',
    subject: `Batch #${batch.id} (${batch.counts.signed} signed) — Completed`,
    summaryText: `Batch signing completed. Attached are the signed documents ZIP and manifest.csv.\n\n${summaryLines.join('\n')}`,
    payload,
    attachments: [
      { filename: zipFilename, content: zipBytes, contentType: 'application/zip' },
      { filename: `batch-${batch.id}-manifest.csv`, content: Buffer.from(csv, 'utf8'), contentType: 'text/csv; charset=utf-8' },
    ],
    batchFiles,
    meta: {
      batchId: batch.id,
      signedCount: batch.counts.signed,
      totalCount: batch.counts.total,
      zipSha256,
    },
  };
}

export function buildTestArtifacts({ destination, jobId, now = new Date() }) {
  const payload = {
    event: 'delivery.test',
    eventId: `dlv_${jobId}`,
    occurredAt: now.toISOString(),
    destination: {
      id: destination.id,
      name: destination.name,
      adapter: destination.adapter,
      scopeType: destination.scopeType,
      formId: destination.formId,
      events: destination.events,
    },
    message: 'Synthetic verification delivery from Ready 4 Forms.',
  };

  const summaryText = [
    'This is a test delivery from Ready 4 Forms.',
    `Destination: ${destination.name} (#${destination.id})`,
    `Scope: ${destination.scopeType}${destination.formId ? ` (${destination.formId})` : ''}`,
    `Events: ${(destination.events || []).join(', ')}`,
    `Sent At: ${now.toISOString()}`,
  ].join('\n');

  return {
    eventType: 'delivery.test',
    subject: `Delivery test: ${destination.name}`,
    summaryText,
    payload,
    attachments: [],
    meta: { test: true, destinationId: destination.id },
  };
}
