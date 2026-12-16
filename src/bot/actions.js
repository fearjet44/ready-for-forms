import { UploadError } from '../batch/pdf.js';

/** Audit label (`details.via`) on everything done through the bot listener; the actor is the token's user. */
export const BOT_VIA = 'bot-api';

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, expose: true, ...extra });
const PDF_MAGIC = Buffer.from('%PDF-');

/**
 * The only write/download capabilities the bot listener has: create an empty batch, add a PDF to a
 * batch that has not started signing, and fetch a signed copy. Nothing here signs, skips, voids,
 * re-places, edits or deletes. Every call goes through the same batch service (validation, limits
 * and audit records) as the signed-in upload path, attributed to the token's user and labelled
 * `via: 'bot-api'`.
 */
export function createBotActions({ repo, service }) {
  return Object.freeze({
    createBatch: ({ name, kind, serialEnabled, serialScope, serialPrefix, timezone, actorUserId }) =>
      service.createBatch({ name, kind, serialEnabled, serialScope, serialPrefix, timezone, actorUserId, via: BOT_VIA }),

    /** Upload into a "pending" batch: nothing in it is signing or signed yet. */
    async uploadDocument(batchId, { filename, bytes, actorUserId }) {
      const batch = await repo.getBatch(batchId);
      if (!batch) throw httpError(404, 'Batch not found');
      if (batch.counts.signed > 0 || batch.counts.signing > 0) {
        throw httpError(409, 'This batch has already started signing; upload into a new batch.', { code: 'batch_not_pending' });
      }
      // Stricter than the signed-in path: an automated sender must send a PDF that starts with the PDF magic bytes.
      if (!Buffer.from(bytes.subarray(0, PDF_MAGIC.length)).equals(PDF_MAGIC)) {
        await repo.appendAudit({ actorUserId, action: 'batch.document.reject', entityType: 'batch', entityId: batch.id, details: { code: 'not_pdf', size: bytes.length, via: BOT_VIA } });
        throw new UploadError('The file is not a PDF (it must start with %PDF-).', { code: 'not_pdf', status: 415 });
      }
      return service.upload(batch.id, { filename, bytes, actorUserId, via: BOT_VIA });
    },

    rejectOversize: (batchId, size, { actorUserId }) => service.rejectOversize(batchId, size, { actorUserId, via: BOT_VIA }),

    /** A signed copy by document id. Unsigned documents are a 409; the download is audited. */
    async signedDocument(documentId, { actorUserId }) {
      const doc = await repo.getBatchDocument(documentId);
      if (!doc) throw httpError(404, 'Document not found');
      return service.signedCopy(doc.batchId, doc.id, { actorUserId, via: BOT_VIA });
    },
  });
}
