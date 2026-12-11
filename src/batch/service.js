import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PDFDocument } from 'pdf-lib';
import { decodePngDataUrl } from '../forms/values.js';
import { DOCUMENT_SCOPES } from '../storage/serials.js';
import { createZipWriter } from '../zip.js';
import { manifestCsv } from './manifest.js';
import { detectSignaturePlacement } from './detect.js';
import { cleanFilename, inspectUpload, signedDate, signedFilename, stampDocument, UploadError, validTimeZone } from './pdf.js';
import { normalizePlacement, samePlacement } from './placement.js';

export const BATCH_SCOPE = 'DA';
export const BATCH_SIGNING_INTENT =
  'I intend to sign these duty assignment letters and attest that my signature is authentic.';
const MAX_SIGNATURE_BYTES = 400_000;
const STAMP_FAILED = 'PDF stamp failed after issue';
const SAVE_FAILED = 'Saving the signed PDF failed after issue';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, expose: true, ...extra });

/**
 * Duty-assignment batch signing. Every PDF and signature lives in the repository (Postgres in
 * production), so a restart never loses a batch. Serials come from the DA document scope via the
 * same transactional allocator as the Tech Log, and are issued only by sign().
 *
 * `stamp` is injectable so tests can make stamping fail after a serial was issued.
 */
export function createBatchService({ repo, limits, deliveryService = null, logger = console, stamp = stampDocument, clock = () => new Date(), staleMs = 120_000, waitMs = 15_000 }) {
  const scope = { scope: BATCH_SCOPE, ...DOCUMENT_SCOPES[BATCH_SCOPE] };

  async function batchOr404(batchId) {
    const batch = await repo.getBatch(batchId);
    if (!batch) throw httpError(404, 'Batch not found');
    return batch;
  }

  function requireMutable(batch) {
    if (batch.completedAt != null) {
      throw httpError(409, 'This batch has been completed and locked', { code: 'batch_completed' });
    }
  }

  async function documentOr404(batchId, documentId) {
    const doc = await repo.getBatchDocument(documentId);
    if (!doc || doc.batchId !== Number(batchId)) throw httpError(404, 'Document not found');
    return doc;
  }

  const effectivePlacement = (batch, doc) => doc.placement || batch.placement || null;

  async function validSignaturePng(dataUrl) {
    const png = decodePngDataUrl(dataUrl);
    if (!png) throw httpError(400, 'signature must be a PNG data URL');
    if (png.length > MAX_SIGNATURE_BYTES) throw httpError(413, 'signature image is too large');
    try {
      await (await PDFDocument.create()).embedPng(png);
    } catch {
      throw httpError(400, 'signature is not a readable PNG');
    }
    return png;
  }

  return {
    limits,

    async createBatch({ timezone, actorUserId = null, via = null } = {}) {
      return repo.createBatch({ serialScope: BATCH_SCOPE, timezone: validTimeZone(timezone) ? timezone : 'UTC', createdBy: actorUserId, via });
    },

    listBatches: () => repo.listBatches({ limit: 50 }),

    async getBatch(batchId) {
      const batch = await batchOr404(batchId);
      return { batch, documents: await repo.listBatchDocuments(batch.id) };
    },

    /** Validate and store one uploaded PDF. Rejections are audited (without the file name). */
    async upload(batchId, { filename, bytes, actorUserId = null, via = null }) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const name = cleanFilename(filename);
      const reject = async (err) => {
        await repo.appendAudit({
          actorUserId,
          action: 'batch.document.reject',
          entityType: 'batch',
          entityId: batch.id,
          details: { code: err.code, size: bytes?.length ?? 0, ...(via ? { via } : {}) },
        });
        throw Object.assign(err, { expose: true });
      };
      let pageCount;
      try {
        ({ pageCount } = await inspectUpload(bytes, name));
      } catch (err) {
        if (err instanceof UploadError) return reject(err);
        throw err;
      }
      const detected = await detectSignaturePlacement(bytes).catch(() => null);
      try {
        return await repo.addBatchDocument({
          batchId: batch.id,
          filename: name,
          pdf: bytes,
          sha256: sha256(bytes),
          pageCount,
          placement: detected,
          maxDocuments: limits.maxFiles,
          maxTotalBytes: limits.maxTotalBytes,
          actorUserId,
          via,
        });
      } catch (err) {
        if (err.code === 'batch_full' || err.code === 'batch_too_large') return reject(err);
        throw err;
      }
    },

    /** Audit an upload refused before its bytes were read (too large). */
    async rejectOversize(batchId, size, { actorUserId = null, via = null } = {}) {
      const batch = await batchOr404(batchId);
      await repo.appendAudit({ actorUserId, action: 'batch.document.reject', entityType: 'batch', entityId: batch.id, details: { code: 'too_large', size, ...(via ? { via } : {}) } });
    },

    listSigners: () => repo.listSignerProfiles(),

    async signerSignature(id) {
      const png = await repo.getSignerSignature(id);
      if (!png) throw httpError(404, 'No saved signature');
      return png;
    },

    async batchSignature(batchId) {
      await batchOr404(batchId);
      const png = await repo.getBatchSignature(batchId);
      if (!png) throw httpError(404, 'No signature yet');
      return png;
    },

    /**
     * Choose the batch's signer and signature: the profile's saved one (`useSaved`), or a newly
     * drawn one, optionally saved to the profile. A new name creates a profile.
     */
    async setSignature(batchId, { signerProfileId, signerName, signature, useSaved = false, saveToProfile = false, actorUserId = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      let profile = signerProfileId ? await repo.getSignerProfile(Number(signerProfileId)) : null;
      if (signerProfileId && !profile) throw httpError(404, 'Signer profile not found');
      if (!profile) {
        const name = String(signerName ?? '').trim();
        if (!name) throw httpError(400, 'Enter the signer name');
        if (name.length > 80) throw httpError(400, 'Signer name is too long');
        profile = await repo.createSignerProfile({ name, userId: actorUserId });
      }
      let png;
      if (useSaved) {
        png = await repo.getSignerSignature(profile.id);
        if (!png) throw httpError(400, 'This signer has no saved signature – draw one');
      } else {
        png = await validSignaturePng(signature);
        if (saveToProfile) profile = await repo.setSignerSignature(profile.id, png);
      }
      return repo.setBatchSigner(batch.id, { signerProfileId: profile.id, signerName: profile.name, signaturePng: png, actorUserId });
    },

    async setPlacement(batchId, placement, { actorUserId = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      return repo.setBatchPlacement(batch.id, normalizePlacement(placement), { actorUserId });
    },

    /** Per-document adjustment; `null` goes back to the batch placement. */
    async setDocumentPlacement(batchId, documentId, placement, { actorUserId = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const doc = await documentOr404(batchId, documentId);
      return repo.setDocumentPlacement(doc.id, placement == null ? null : normalizePlacement(placement), { actorUserId });
    },

    async skip(batchId, documentId, { actorUserId = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const doc = await documentOr404(batchId, documentId);
      return repo.skipBatchDocument(doc.id, { actorUserId });
    },

    async original(batchId, documentId) {
      const doc = await documentOr404(batchId, documentId);
      return { doc, pdf: await repo.getBatchDocumentPdf(doc.id, 'original') };
    },

    /** Signed copy for download (audited). */
    async signedCopy(batchId, documentId, { actorUserId = null, via = null } = {}) {
      const doc = await documentOr404(batchId, documentId);
      if (doc.status !== 'signed') throw httpError(409, 'This document is not signed yet');
      const pdf = await repo.getBatchDocumentPdf(doc.id, 'signed');
      await repo.appendAudit({
        actorUserId,
        action: 'batch.document.download',
        entityType: 'batch_document',
        entityId: doc.id,
        details: { batchId: doc.batchId, serial: doc.serial, signedSha256: doc.signedSha256, ...(via ? { via } : {}) },
      });
      return { doc, pdf, filename: signedFilename(doc.serial, doc.filename) };
    },

    /** What signing would produce, with a DRAFT serial. Never issues a number. */
    async preview(batchId, documentId) {
      const batch = await batchOr404(batchId);
      const doc = await documentOr404(batchId, documentId);
      if (doc.status === 'signed') return { doc, pdf: await repo.getBatchDocumentPdf(doc.id, 'signed') };
      const { pdf } = await stamp(await repo.getBatchDocumentPdf(doc.id, 'original'), {
        serial: '',
        placement: effectivePlacement(batch, doc),
        signaturePng: batch.hasSignature ? await repo.getBatchSignature(batch.id) : null,
        dateText: signedDate(clock(), batch.timezone),
      });
      return { doc, pdf };
    },

    /**
     * The sign action, idempotent per document. A repeat (double tap, retry) gets the first
     * result back; a concurrent one waits for it. The serial is issued inside the claim
     * transaction, and voided with a reason if stamping or saving fails afterwards.
     */
    async sign(batchId, documentId, { placement, actorUserId = null, signatureIntent = BATCH_SIGNING_INTENT } = {}) {
      const batch = await batchOr404(batchId);
      let doc = await documentOr404(batchId, documentId);
      if (doc.status === 'signed') return { document: doc, alreadySigned: true };
      requireMutable(batch);
      if (!batch.hasSignature) throw httpError(409, 'Add the signature before signing');

      let use = effectivePlacement(batch, doc);
      if (placement) {
        const wanted = normalizePlacement(placement);
        if (!samePlacement(wanted, use) && (doc.status === 'pending' || doc.status === 'skipped')) {
          doc = await repo
            .setDocumentPlacement(doc.id, wanted, { actorUserId })
            .catch((err) => (err.code === 'busy' || err.code === 'already_signed' ? doc : Promise.reject(err)));
        }
        use = wanted;
      }
      if (!use) throw httpError(409, 'Choose where the signature goes before signing');

      const [original, signaturePng] = await Promise.all([repo.getBatchDocumentPdf(doc.id, 'original'), repo.getBatchSignature(batch.id)]);
      try {
        // Pre-flight with a DRAFT stamp, so a PDF that can't be stamped never consumes a number.
        await stamp(original, { serial: '', placement: use, signaturePng, dateText: signedDate(clock(), batch.timezone) });
      } catch {
        throw httpError(422, 'This PDF could not be stamped. No serial was used. Export it to PDF again and re-upload it.');
      }

      const now = clock();
      const claim = await repo.claimDocumentSerial({
        documentId: doc.id,
        ...scope,
        claimedAt: now.toISOString(),
        staleBefore: new Date(now.getTime() - staleMs).toISOString(),
        issuedBy: actorUserId,
      });
      if (claim.state === 'signed') return { document: claim.document, alreadySigned: true };
      if (claim.state === 'busy') return waitForSigned(doc.id);

      const { serial } = claim;
      let stage = STAMP_FAILED;
      try {
        const signedAt = clock();
        const { pdf } = await stamp(original, { serial: serial.formatted, placement: use, signaturePng, dateText: signedDate(signedAt, batch.timezone) });
        stage = SAVE_FAILED;
        const document = await repo.completeDocumentSigning({
          documentId: doc.id,
          serialId: serial.id,
          signedPdf: pdf,
          signedSha256: sha256(pdf),
          signedAt: signedAt.toISOString(),
          signerName: batch.signerName,
          signatureSha256: batch.signatureSha256,
          signatureIntent,
          placement: use,
          actorUserId,
        });
        return { document, alreadySigned: false };
      } catch (err) {
        if (err.code === 'claim_lost') throw httpError(409, 'This document was re-claimed while signing; reload it');
        // The number stays on record (never reused); voiding explains why it has no PDF.
        await repo.abandonDocumentSigning({ documentId: doc.id, serialId: serial.id, reason: stage, actorUserId }).catch(() => {});
        throw httpError(500, `Signing failed and serial ${serial.formatted} was voided (it will not be reused). Tap Sign to try again.`, {
          voidedSerial: serial.formatted,
        });
      }
    },

    /**
     * The batch as a ZIP: every signed PDF as DA-0001_<name>.pdf, plus manifest.csv listing every
     * document. Yields one entry at a time; the download is audited when the stream ends.
     */
    async zip(batchId, { actorUserId = null } = {}) {
      const batch = await batchOr404(batchId);
      const documents = await repo.listBatchDocuments(batch.id);
      const ids = new Set(documents.map((d) => d.id));
      const voided = new Map();
      for (const s of await repo.listSerials({ scope: batch.serialScope })) {
        if (s.status === 'void' && ids.has(s.batchDocumentId)) voided.set(s.batchDocumentId, [...(voided.get(s.batchDocumentId) || []), s.formatted]);
      }
      const signed = documents.filter((d) => d.status === 'signed');
      const filename = `DA-batch-${batch.id}-${signedDate(clock(), batch.timezone)}.zip`;

      async function* chunks() {
        const zip = createZipWriter();
        const hash = createHash('sha256');
        let bytes = 0;
        let complete = false;
        const emit = (buf) => {
          hash.update(buf);
          bytes += buf.length;
          return buf;
        };
        try {
          for (const d of signed) {
            const pdf = await repo.getBatchDocumentPdf(d.id, 'signed');
            yield emit(zip.file(signedFilename(d.serial, d.filename), pdf, new Date(d.signedAt)));
          }
          yield emit(zip.file('manifest.csv', manifestCsv(documents, voided), clock()));
          yield emit(zip.end());
          complete = true;
        } finally {
          await repo.appendAudit({
            actorUserId,
            action: 'batch.download',
            entityType: 'batch',
            entityId: batch.id,
            details: {
              signed: signed.length,
              unsigned: documents.length - signed.length,
              serials: signed.map((d) => d.serial),
              complete,
              ...(complete ? { zipSha256: hash.digest('hex'), bytes } : {}),
            },
          });
        }
      }
      return { filename, chunks: chunks(), counts: { signed: signed.length, total: documents.length } };
    },

    /**
     * Lock a completed batch (at least one signed document, none currently signing) and enqueue
     * `batch.completed` deliveries to configured destinations. `redeliver: true` enqueues a fresh
     * delivery pass on an already-completed batch.
     */
    async complete(batchId, { actorUserId = null, baseUrl = '', redeliver = false } = {}) {
      let batch = await batchOr404(batchId);
      if (batch.completedAt && !redeliver) {
        return { batch, alreadyCompleted: true, deliveries: [] };
      }
      let triggerKey = 'complete';
      let alreadyCompleted = Boolean(batch.completedAt);
      if (!batch.completedAt) {
        const res = await repo.completeBatch(batch.id, { completedAt: clock().toISOString(), completedBy: actorUserId });
        batch = res.batch;
        alreadyCompleted = res.alreadyCompleted;
        if (alreadyCompleted && !redeliver) {
          return { batch, alreadyCompleted: true, deliveries: [] };
        }
      }
      if (alreadyCompleted && redeliver) {
        triggerKey = `redeliver:${clock().getTime()}:${Math.random().toString(36).slice(2, 8)}`;
      }
      let deliveries = [];
      if (deliveryService) {
        try {
          deliveries = await deliveryService.enqueueBatchCompleted({ batchId: batch.id, actorUserId, baseUrl, triggerKey });
        } catch (err) {
          logger?.warn?.(`[delivery] enqueue batch.completed failed for batch ${batch.id}: ${err.message}`);
        }
      }
      return { batch, alreadyCompleted, deliveries };
    },
  };

  async function waitForSigned(documentId) {
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      await sleep(150);
      const doc = await repo.getBatchDocument(documentId);
      if (doc.status === 'signed') return { document: doc, alreadySigned: true };
      if (doc.status !== 'signing') throw httpError(409, doc.lastError ? `Signing failed: ${doc.lastError}. Tap Sign to try again.` : 'Signing did not finish. Tap Sign to try again.');
    }
    throw httpError(409, 'This document is still being signed. Try again in a moment.');
  }
}
