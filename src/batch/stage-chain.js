import { createHash } from 'node:crypto';
import { canonicalJson } from '../storage/audit-chain.js';

const sha = (payload) => createHash('sha256').update(canonicalJson(payload)).digest('hex');
const numOrNull = (v) => (v == null ? null : Number(v));

/** Hash binding one uploaded-PDF signing stage to its predecessor. */
export function computeBatchStageHash({
  documentId,
  stageIndex,
  prevHash = null,
  placement,
  signerUserId = null,
  signerName,
  signerEmail = null,
  signedAt,
  signatureIntent = null,
  signatureSha256 = null,
  dateText = null,
  pdfSha256,
}) {
  return sha({
    v: 1,
    documentId: Number(documentId),
    stageIndex: Number(stageIndex),
    prevHash: prevHash ?? null,
    placement: placement ?? null,
    signerUserId: numOrNull(signerUserId),
    signerName,
    signerEmail: signerEmail ?? null,
    signedAt: String(signedAt),
    signatureIntent: signatureIntent ?? null,
    signatureSha256: signatureSha256 ?? null,
    dateText: dateText ?? null,
    pdfSha256,
  });
}

/** Verify one uploaded PDF's co-signer stage chain. */
export function verifyBatchDocumentStageChain(document, stages) {
  let expectedPrev = null;
  let checked = 0;
  const fail = (i, reason, extra = {}) => ({
    ok: false,
    stageCount: stages.length,
    checked,
    headHash: expectedPrev,
    brokenAt: { documentId: Number(document.id), stageIndex: stages[i]?.stageIndex ?? i, reason, ...extra },
  });
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    if (s.status !== 'signed') continue;
    if (Number(s.stageIndex) !== i) return fail(i, 'stage_index_gap', { expected: i, actual: Number(s.stageIndex) });
    if ((s.prevHash ?? null) !== expectedPrev) return fail(i, 'prev_hash_mismatch', { expected: expectedPrev, actual: s.prevHash ?? null });
    const expected = computeBatchStageHash({
      documentId: document.id,
      stageIndex: s.stageIndex,
      prevHash: s.prevHash,
      placement: s.placement,
      signerUserId: s.signerUserId,
      signerName: s.signerName,
      signerEmail: s.recipientEmail,
      signedAt: s.signedAt,
      signatureIntent: s.signatureIntent,
      signatureSha256: s.signatureSha256,
      dateText: s.dateText,
      pdfSha256: s.pdfSha256,
    });
    if (s.stageHash !== expected) return fail(i, 'stage_hash_mismatch', { expected, actual: s.stageHash ?? null });
    expectedPrev = s.stageHash;
    checked += 1;
  }
  return { ok: true, stageCount: stages.length, checked, headHash: expectedPrev, brokenAt: null };
}
