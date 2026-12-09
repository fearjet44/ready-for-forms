import { createHash } from 'node:crypto';
import { canonicalJson } from './audit-chain.js';

const sha = (payload) => createHash('sha256').update(canonicalJson(payload)).digest('hex');
const numOrNull = (v) => (v == null ? null : Number(v));

/** Hash of one stage's locked field values, linked to the previous stage. */
export function computeStageFieldsHash({ stageId, stageIndex, prevHash = null, stageData, signatureSha256 = null, kind = 'signed', skipIf = null }) {
  return sha({
    v: 1,
    stageId,
    stageIndex: Number(stageIndex),
    prevHash: prevHash ?? null,
    fields: stageData ?? {},
    signatureSha256: signatureSha256 ?? null,
    ...(kind === 'skipped' ? { kind: 'skipped', skipIf: skipIf ?? null } : {}),
  });
}

/** Hash binding a stage's signer, time, intent, rendered PDF and fields hash to its predecessor. */
export function computeStageHash({
  submissionId,
  formId,
  formVersion,
  stageId,
  stageIndex,
  prevHash = null,
  fieldsHash,
  signerUserId = null,
  signerName,
  signedAt,
  signatureIntent = null,
  signatureSha256 = null,
  pdfSha256,
  kind = 'signed',
  skipIf = null,
}) {
  return sha({
    v: 1,
    submissionId: Number(submissionId),
    formId,
    formVersion: Number(formVersion),
    stageId,
    stageIndex: Number(stageIndex),
    prevHash: prevHash ?? null,
    fieldsHash,
    signerUserId: numOrNull(signerUserId),
    signerName,
    signedAt: String(signedAt),
    signatureIntent: signatureIntent ?? null,
    signatureSha256: signatureSha256 ?? null,
    pdfSha256,
    ...(kind === 'skipped' ? { kind: 'skipped', skipIf: skipIf ?? null } : {}),
  });
}

/**
 * Verify one submission's stage chain. `stages` are rows ordered by stage_index with the
 * mapped shape from mapSubmissionSignature plus `stageData` (see repository.verifyStageChains).
 * Returns { ok, stageCount, checked, headHash, brokenAt }.
 */
export function verifySubmissionStageChain(submission, stages) {
  let expectedPrev = null;
  let checked = 0;
  const fail = (i, reason, extra = {}) => ({
    ok: false,
    stageCount: stages.length,
    checked,
    headHash: expectedPrev,
    brokenAt: { submissionId: Number(submission.id), stageIndex: stages[i]?.stageIndex ?? i, reason, ...extra },
  });
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    const kind = s.kind ?? 'signed';
    if (kind !== 'signed' && kind !== 'skipped') return fail(i, 'invalid_stage_kind', { actual: kind });
    if (Number(s.stageIndex) !== i) return fail(i, 'stage_index_gap', { expected: i, actual: Number(s.stageIndex) });
    if ((s.prevHash ?? null) !== expectedPrev) return fail(i, 'prev_hash_mismatch', { expected: expectedPrev, actual: s.prevHash ?? null });
    const fieldsHash = computeStageFieldsHash({
      stageId: s.stageId,
      stageIndex: s.stageIndex,
      prevHash: s.prevHash,
      stageData: s.stageData,
      signatureSha256: s.signatureSha256 ?? null,
      kind,
      skipIf: s.skipIf ?? null,
    });
    if (fieldsHash !== s.fieldsHash) return fail(i, 'fields_hash_mismatch', { expected: fieldsHash, actual: s.fieldsHash });
    const stageHash = computeStageHash({
      submissionId: submission.id,
      formId: submission.formId,
      formVersion: submission.formVersion,
      stageId: s.stageId,
      stageIndex: s.stageIndex,
      prevHash: s.prevHash,
      fieldsHash: s.fieldsHash,
      signerUserId: s.signerUserId,
      signerName: s.signerName,
      signedAt: s.signedAt,
      signatureIntent: s.signatureIntent,
      signatureSha256: s.signatureSha256 ?? null,
      pdfSha256: s.pdfSha256,
      kind,
      skipIf: s.skipIf ?? null,
    });
    if (stageHash !== s.stageHash) return fail(i, 'stage_hash_mismatch', { expected: stageHash, actual: s.stageHash });
    checked += 1;
    expectedPrev = s.stageHash;
  }
  return { ok: true, stageCount: stages.length, checked, headHash: expectedPrev, brokenAt: null };
}

/**
 * Stateful verifier fed rows grouped by submission (ascending submission_id, stage_index).
 * Used by repositories for the global GET /api/audit/verify scan.
 */
export function verifyAllStageChains(groups) {
  let totalSubmissions = 0;
  let totalStages = 0;
  let checkedStages = 0;
  for (const { submission, stages } of groups) {
    totalSubmissions += 1;
    totalStages += stages.length;
    const r = verifySubmissionStageChain(submission, stages);
    checkedStages += r.checked;
    if (!r.ok) return { ok: false, totalSubmissions, totalStages, checkedStages, brokenAt: r.brokenAt };
  }
  return { ok: true, totalSubmissions, totalStages, checkedStages, brokenAt: null };
}
