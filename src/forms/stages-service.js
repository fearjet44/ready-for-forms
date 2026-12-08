import { createHash } from 'node:crypto';
import { deliver, validateRecipients } from '../mail/deliver.js';
import { stampSerial } from '../pdf/stamp.js';
import { computeStageFieldsHash, computeStageHash, verifySubmissionStageChain } from '../storage/stage-chain.js';
import { DRAFT_SERIAL, issueSerial, serialDataErrors } from './serial.js';
import { getOrgSerialSettings } from './serial-settings.js';
import { hasStages, resolveStages } from './stages.js';
import { decodePngDataUrl, normalizeValues } from './values.js';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const OPEN = ['draft', 'in_progress'];

const fail = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, expose: true, ...extra });

const isMarker = (v) => v !== null && typeof v === 'object' && v.signed === true;

/** Stored (database) shape of normalized values: signature images become { signed: true }. */
function toStored(def, values) {
  const out = { ...values };
  for (const f of def.fields) if (f.widget === 'signature' && out[f.name]) out[f.name] = { signed: true };
  return out;
}

/** Drop signature markers/images: drafts never persist a signature image. */
function withoutSignatures(def, values) {
  const out = { ...values };
  for (const f of def.fields) if (f.widget === 'signature') delete out[f.name];
  return out;
}

const plainOf = (stored) => Object.fromEntries(Object.entries(stored || {}).filter(([, v]) => !isMarker(v)));

function requireStaged(form) {
  if (!hasStages(form.def)) throw fail(400, `${form.def.id} is not a multi-stage form`, 'not_staged');
  return resolveStages(form.def);
}

async function loadInstance(repo, form, instanceId) {
  if (!repo) throw fail(503, 'Multi-stage forms need a database', 'no_database');
  const instance = await repo.getSubmission(Number(instanceId));
  if (!instance || instance.formId !== form.def.id) throw fail(404, 'Instance not found', 'not_found');
  const signatures = await repo.listSubmissionSignatures(instance.id);
  return { instance, signatures };
}

const requireOpen = (instance) => {
  if (!OPEN.includes(instance.status)) throw fail(409, `This form is ${instance.status} and can no longer be changed`, 'not_open');
};

/** Plain field values of every signed stage, including each stage's stored signature image. */
async function lockedValues({ repo, instance, signatures, stages }) {
  const out = {};
  for (const sig of signatures) {
    Object.assign(out, plainOf(sig.stageData));
    const png = await repo.getSubmissionStageSignaturePng(instance.id, sig.stageIndex);
    if (png) out[stages[sig.stageIndex].signature] = `data:image/png;base64,${png.toString('base64')}`;
  }
  return out;
}

/** Reject keys owned by signed (409) or upcoming (400) stages before value normalization. */
function assertEditableKeys({ raw, stages, fieldToStage, activeIndex }) {
  for (const name of Object.keys(raw || {})) {
    const idx = fieldToStage.get(name);
    if (idx === undefined || idx === activeIndex) continue;
    if (idx < activeIndex) throw fail(409, `Field "${name}" belongs to ${stages[idx].title}, which is already signed`, 'field_locked');
    throw fail(400, `Field "${name}" belongs to ${stages[idx].title}, which is not active yet`, 'stage_not_active');
  }
}

const tailOf = (form, values) => form.handler.record(form, values).tail;

/** Create an unsigned draft holding the first stage's values. No serial is issued. */
export async function createDraft({ form, body, repo, actorUserId = null }) {
  const { stages } = requireStaged(form);
  if (!repo) throw fail(503, 'Multi-stage forms need a database', 'no_database');
  const first = stages[0];
  const values = normalizeValues(form.def, body?.values ?? {}, { allowedFields: new Set(first.fieldNames), enforceRequired: false });
  const stored = toStored(form.def, withoutSignatures(form.def, values));
  const instance = await repo.createSubmission({
    formId: form.def.id,
    formVersion: form.def.version || 1,
    templateSha256: form.templateSha256,
    userId: actorUserId,
    tail: tailOf(form, stored),
    status: 'draft',
    data: stored,
    stageCount: stages.length,
    currentStageIndex: 0,
    currentStageId: first.id,
  });
  await repo.appendAudit({
    actorUserId,
    action: 'submission.draft_created',
    entityType: 'submission',
    entityId: instance.id,
    details: { formId: form.def.id, stageId: first.id },
  });
  return { instance };
}

/** Save the active stage's values (drafts and in-progress instances). */
export async function updateDraft({ form, instanceId, body, repo, actorUserId = null }) {
  const { stages, fieldToStage } = requireStaged(form);
  const { instance } = await loadInstance(repo, form, instanceId);
  requireOpen(instance);
  const active = stages[instance.currentStageIndex];
  assertEditableKeys({ raw: body?.values, stages, fieldToStage, activeIndex: active.index });
  const values = normalizeValues(form.def, body?.values ?? {}, { allowedFields: new Set(active.fieldNames), enforceRequired: false });
  const activeStored = toStored(form.def, withoutSignatures(form.def, values));
  const base = Object.fromEntries(Object.entries(instance.data).filter(([name]) => fieldToStage.get(name) !== active.index));
  const merged = { ...base, ...activeStored };
  const updated = await repo.updateSubmissionDraft({
    id: instance.id,
    tail: tailOf(form, merged),
    data: merged,
    actorUserId,
  });
  return { instance: updated };
}

/** Render the PDF preview: locked stages + stored signatures + the active stage's current values. */
export async function renderInstancePreview({ form, instanceId, body, repo, now = new Date() }) {
  const { stages, fieldToStage } = requireStaged(form);
  const { instance, signatures } = await loadInstance(repo, form, instanceId);
  requireOpen(instance);
  const active = stages[instance.currentStageIndex];
  assertEditableKeys({ raw: body?.values, stages, fieldToStage, activeIndex: active.index });
  const supplied = normalizeValues(form.def, body?.values ?? {}, { allowedFields: new Set(active.fieldNames), enforceRequired: false });
  const saved = plainOf(Object.fromEntries(Object.entries(instance.data).filter(([name]) => fieldToStage.get(name) === active.index)));
  const locked = await lockedValues({ repo, instance, signatures, stages });
  const values = { ...locked, ...(body?.values ? supplied : saved) };
  let pdf = await form.handler.buildPdf(form, values, now);
  const serial = instance.serialStatus === 'issued' ? instance.serial : null;
  if (form.def.serial) pdf = await stampSerial(pdf, form.def.serial.stamp, serial || '');
  return { pdf, filename: form.handler.message(form, { ...values, serial: serial || DRAFT_SERIAL }).filename };
}

/**
 * Sign the active stage. Validation -> role / signer rules -> PIN -> render -> (issue serial on the
 * first stage) -> atomic stage record -> optional delivery. The serial is issued only after everything
 * that can be rejected has passed, and is voided again if recording the stage fails.
 */
export async function signStage({
  form,
  instanceId,
  stageId,
  body,
  config,
  repo,
  send,
  actorUserId = null,
  actorRole = null,
  signerName = null,
  authService = null,
  now = new Date(),
}) {
  const { stages, fieldToStage } = requireStaged(form);
  const { def } = form;
  const { instance, signatures } = await loadInstance(repo, form, instanceId);
  requireOpen(instance);
  const idx = instance.currentStageIndex;
  const stage = stages[idx];
  if (!stage || stage.id !== stageId) throw fail(409, 'That stage is not the active stage', 'stage_out_of_order');
  if (!stage.roles.includes(actorRole)) throw fail(403, `Your role cannot sign the ${stage.title} stage`, 'stage_role_forbidden');
  if (!stage.allowSameSigner && signatures.some((s) => s.signerUserId != null && s.signerUserId === actorUserId)) {
    throw fail(403, `${stage.title} must be signed by a different person than the earlier stages`, 'same_signer_forbidden');
  }
  const isFinal = idx === stages.length - 1;
  const delivers = isFinal || stage.deliver;

  assertEditableKeys({ raw: body?.values, stages, fieldToStage, activeIndex: idx });
  const savedActive = plainOf(Object.fromEntries(Object.entries(instance.data).filter(([name]) => fieldToStage.get(name) === idx)));
  const data = normalizeValues(def, { ...savedActive, ...(body?.values || {}) }, { allowedFields: new Set(stage.fieldNames), enforceRequired: true });
  const errors = [];
  if (!data[stage.signature]) errors.push(`${stage.signature} is required to sign`);
  if (stage.intent && body?.intentConfirmed !== true) errors.push('signature intent must be confirmed to sign');
  let recipients = { to: [], errors: [] };
  if (delivers) recipients = validateRecipients(body?.to);
  errors.push(...recipients.errors);

  let serialScheme = null;
  if (def.serial) {
    serialScheme = (await getOrgSerialSettings(repo)).scheme;
    if (idx === 0) errors.push(...serialDataErrors(def, { ...instance.data, ...data }, { scheme: serialScheme }));
  }
  if (errors.length) throw fail(400, `Check: ${errors.join(', ')}`, 'invalid', { errors });

  if (stage.requirePin && authService) {
    await authService.verifyUserPin(actorUserId, body?.pin, { context: 'form.stage_sign', entityType: 'submission', entityId: instance.id });
  }

  const locked = await lockedValues({ repo, instance, signatures, stages });
  const allValues = { ...locked, ...data };
  let pdf = await form.handler.buildPdf(form, allValues, now);

  let serial = null;
  let issued = null;
  if (def.serial) {
    if (idx === 0) {
      if (instance.serialStatus === 'issued') {
        serial = { formatted: instance.serial };
      } else {
        // Allocated unlinked: recordStageSignature links it atomically, so a lost race or a failed
        // stamp can void only this number and never the submission.
        issued = await issueSerial(repo, def, allValues, { submissionId: null, issuedBy: actorUserId, scheme: serialScheme });
        serial = issued;
      }
    } else {
      if (instance.serialStatus !== 'issued') throw fail(409, 'This record\'s serial was voided; it cannot be signed further', 'serial_void');
      serial = { formatted: instance.serial };
    }
    try {
      pdf = await stampSerial(pdf, def.serial.stamp, serial.formatted);
    } catch (err) {
      if (issued) await voidUnlinked(repo, issued, actorUserId, 'PDF stamp failed after issue');
      throw err;
    }
  }

  const signaturePng = decodePngDataUrl(data[stage.signature]);
  const signatureSha256 = sha256(signaturePng);
  const signedAt = now.toISOString();
  const pdfSha256 = sha256(pdf);
  const stageData = toStored(def, data);
  const prevHash = signatures.length ? signatures[signatures.length - 1].stageHash : null;
  const fieldsHash = computeStageFieldsHash({ stageId: stage.id, stageIndex: idx, prevHash, stageData, signatureSha256 });
  const stageHash = computeStageHash({
    submissionId: instance.id,
    formId: def.id,
    formVersion: instance.formVersion,
    stageId: stage.id,
    stageIndex: idx,
    prevHash,
    fieldsHash,
    signerUserId: actorUserId,
    signerName: signerName || 'Unknown',
    signedAt,
    signatureIntent: stage.intent,
    signatureSha256,
    pdfSha256,
  });
  const merged = {
    ...Object.fromEntries(Object.entries(instance.data).filter(([name]) => fieldToStage.get(name) !== idx)),
    ...stageData,
  };
  const retainPdf = def.retainPdf !== false;

  let recorded;
  try {
    recorded = await repo.recordStageSignature({
      submissionId: instance.id,
      expectedStageIndex: idx,
      stageId: stage.id,
      nextStageId: isFinal ? null : stages[idx + 1].id,
      nextStatus: isFinal ? 'submitted' : 'in_progress',
      data: merged,
      tail: tailOf(form, merged),
      signerUserId: actorUserId,
      signerName: signerName || 'Unknown',
      signedAt,
      signatureIntent: stage.intent,
      signatureSha256,
      signaturePng,
      stageData,
      fieldsHash,
      prevHash,
      stageHash,
      pdfSha256,
      signedPdf: retainPdf ? pdf : null,
      serialId: issued?.id ?? null,
    });
  } catch (err) {
    if (issued) await voidUnlinked(repo, issued, actorUserId, 'Stage signing failed after issue');
    throw err;
  }

  let result = null;
  let submission = recorded.submission;
  if (delivers) {
    const message = { ...form.handler.message(form, { ...allValues, serial: serial?.formatted || '' }), to: recipients.to };
    result = await deliver(config, message, pdf, send);
    const emailed = Boolean(result.emailed?.length);
    if (isFinal && emailed) submission = await repo.setSubmissionStatus(instance.id, 'emailed');
    const kind = result.dryRun ? 'dry_run' : result.error ? 'email_failed' : emailed ? 'emailed' : 'download_only';
    await repo.appendAudit({
      actorUserId,
      action: isFinal ? `submission.${kind}` : `submission.stage_${kind}`,
      entityType: 'submission',
      entityId: instance.id,
      details: {
        formId: def.id,
        stageId: stage.id,
        recipients: recipients.to.length,
        pdfSha256,
        ...(serial ? { serial: serial.formatted } : {}),
      },
    });
  }

  const allSignatures = await repo.listSubmissionSignatures(instance.id);
  return {
    status: result?.error ? 502 : 200,
    body: {
      ...(result || {}),
      delivered: Boolean(delivers),
      instance: submission,
      stage: recorded.signature,
      stages: allSignatures,
      stageVerification: verifySubmissionStageChain(submission, allSignatures),
      pdfSha256,
      serial: serial?.formatted ?? null,
      submissionId: instance.id,
      final: isFinal,
      pdfBase64: pdf.toString('base64'),
    },
  };
}

async function voidUnlinked(repo, serial, actorUserId, reason) {
  await repo.voidSerial({ scope: serial.scope, number: serial.number, reason, voidedBy: actorUserId }).catch(() => {});
}

/** Instance detail: per-stage state, saved signature previews and the chain verification result. */
export async function instanceDetail({ form, instanceId, repo }) {
  const { stages } = requireStaged(form);
  const { instance, signatures } = await loadInstance(repo, form, instanceId);
  const views = [];
  for (const s of stages) {
    const sig = signatures.find((x) => x.stageIndex === s.index) || null;
    const png = sig ? await repo.getSubmissionStageSignaturePng(instance.id, s.index) : null;
    const state = sig ? 'signed' : OPEN.includes(instance.status) && s.index === instance.currentStageIndex ? 'active' : 'upcoming';
    views.push({
      id: s.id,
      index: s.index,
      title: s.title,
      state,
      signature: s.signature,
      roles: s.roles,
      deliver: s.deliver,
      requirePin: s.requirePin,
      intent: s.intent,
      allowSameSigner: s.allowSameSigner,
      fields: s.fieldNames,
      signed: sig,
      signaturePng: png ? `data:image/png;base64,${png.toString('base64')}` : null,
    });
  }
  return { instance, stages: views, stageVerification: verifySubmissionStageChain(instance, signatures) };
}
