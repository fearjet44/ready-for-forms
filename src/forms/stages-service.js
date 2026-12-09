import { createHash } from 'node:crypto';
import { deliver, validateRecipients } from '../mail/deliver.js';
import { stampSerial } from '../pdf/stamp.js';
import { computeStageFieldsHash, computeStageHash, verifySubmissionStageChain } from '../storage/stage-chain.js';
import { DRAFT_SERIAL, issueSerial, serialDataErrors } from './serial.js';
import { getOrgSerialSettings } from './serial-settings.js';
import { runComputeStage, runValidateStage } from './hooks/index.js';
import { effectiveStageRoles, getHookSettings, getOrgStageRoleOverrides } from './org-settings.js';
import { evaluateStageRules } from './rules.js';
import { hasStages, matchesSkipIf, resolveStages } from './stages.js';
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

function stripCalculated(def, obj) {
  const calc = new Set((def.fields || []).filter((f) => f.type === 'calculated').map((f) => f.name));
  if (!calc.size) return obj;
  return Object.fromEntries(Object.entries(obj || {}).filter(([name]) => !calc.has(name)));
}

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

/** Plain field values of every completed stage, including each signed stage's stored signature image. */
async function lockedValues({ repo, instance, signatures, stages }) {
  const out = {};
  for (const sig of signatures) {
    Object.assign(out, plainOf(sig.stageData));
    if (sig.kind === 'skipped') continue;
    const png = await repo.getSubmissionStageSignaturePng(instance.id, sig.stageIndex);
    if (png) out[stages[sig.stageIndex].signature] = `data:image/png;base64,${png.toString('base64')}`;
  }
  return out;
}

/** Reject calculated fields (400) and keys owned by signed (409) or upcoming (400) stages before value normalization. */
function assertEditableKeys({ raw, form, stages, fieldToStage, activeIndex }) {
  const byName = form?.fieldsByName || new Map((form?.def?.fields || []).map((f) => [f.name, f]));
  for (const name of Object.keys(raw || {})) {
    if (byName.get(name)?.type === 'calculated') {
      throw fail(400, `Field "${name}" is calculated and cannot be entered`, 'calculated_field');
    }
    const idx = fieldToStage.get(name);
    if (idx === undefined || idx === activeIndex) continue;
    if (idx < activeIndex) throw fail(409, `Field "${name}" belongs to ${stages[idx].title}, which is already signed`, 'field_locked');
    throw fail(400, `Field "${name}" belongs to ${stages[idx].title}, which is not active yet`, 'stage_not_active');
  }
}

const tailOf = (form, values) => form.handler.record(form, values).tail;

/** Create an unsigned draft holding the first stage's values. No serial is issued. */
export async function createDraft({ form, body, repo, actorUserId = null, now = new Date() }) {
  const { stages, fieldToStage } = requireStaged(form);
  if (!repo) throw fail(503, 'Multi-stage forms need a database', 'no_database');
  const first = stages[0];
  assertEditableKeys({ raw: body?.values, form, stages, fieldToStage, activeIndex: 0 });
  const values = normalizeValues(form.def, body?.values ?? {}, { allowedFields: new Set(first.fieldNames), enforceRequired: false });
  const hookSettings = await getHookSettings(repo);
  const computed = runComputeStage({ form, stage: first, values, locked: {}, now, settings: hookSettings });
  const stored = toStored(form.def, withoutSignatures(form.def, { ...values, ...computed }));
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
export async function updateDraft({ form, instanceId, body, repo, actorUserId = null, now = new Date() }) {
  const { stages, fieldToStage } = requireStaged(form);
  const { instance, signatures } = await loadInstance(repo, form, instanceId);
  requireOpen(instance);
  const active = stages[instance.currentStageIndex];
  assertEditableKeys({ raw: body?.values, form, stages, fieldToStage, activeIndex: active.index });
  const values = normalizeValues(form.def, body?.values ?? {}, { allowedFields: new Set(active.fieldNames), enforceRequired: false });
  const locked = await lockedValues({ repo, instance, signatures, stages });
  const hookSettings = await getHookSettings(repo);
  const computed = runComputeStage({ form, stage: active, values, locked, now, settings: hookSettings });
  const activeStored = toStored(form.def, withoutSignatures(form.def, { ...values, ...computed }));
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
  assertEditableKeys({ raw: body?.values, form, stages, fieldToStage, activeIndex: active.index });
  const saved = stripCalculated(form.def, plainOf(Object.fromEntries(Object.entries(instance.data).filter(([name]) => fieldToStage.get(name) === active.index))));
  const activeInputs = body?.values
    ? normalizeValues(form.def, body.values, { allowedFields: new Set(active.fieldNames), enforceRequired: false })
    : saved;
  const locked = await lockedValues({ repo, instance, signatures, stages });
  const hookSettings = await getHookSettings(repo);
  const computed = runComputeStage({ form, stage: active, values: activeInputs, locked, now, settings: hookSettings });
  const values = { ...locked, ...activeInputs, ...computed };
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
  registry = null,
  logger = null,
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
  const { overrides } = await getOrgStageRoleOverrides(repo, { registry, logger });
  const effectiveRoles = effectiveStageRoles(def.id, stage, overrides);
  if (!effectiveRoles.includes(actorRole)) throw fail(403, `Your role cannot sign the ${stage.title} stage`, 'stage_role_forbidden');
  if (!stage.allowSameSigner && signatures.some((s) => s.signerUserId != null && s.signerUserId === actorUserId)) {
    throw fail(403, `${stage.title} must be signed by a different person than the earlier stages`, 'same_signer_forbidden');
  }
  const isFinal = idx === stages.length - 1;
  const delivers = isFinal || stage.deliver;

  assertEditableKeys({ raw: body?.values, form, stages, fieldToStage, activeIndex: idx });
  const locked = await lockedValues({ repo, instance, signatures, stages });
  const savedActive = stripCalculated(def, plainOf(Object.fromEntries(Object.entries(instance.data).filter(([name]) => fieldToStage.get(name) === idx))));
  const inputData = normalizeValues(def, { ...savedActive, ...(body?.values || {}) }, { allowedFields: new Set(stage.fieldNames), enforceRequired: true });
  const hookSettings = await getHookSettings(repo);
  const computed = runComputeStage({ form, stage, values: inputData, locked, now, settings: hookSettings });
  const data = { ...inputData, ...computed };
  const allValues = { ...locked, ...data };
  const errors = [];
  errors.push(...evaluateStageRules(def, idx, allValues));
  errors.push(...runValidateStage({ form, stage, values: data, locked, now, settings: hookSettings }));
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

  let cascade;
  try {
    cascade = await buildAutoSkips({
      form,
      instance,
      stages,
      fieldToStage,
      startIndex: idx + 1,
      merged,
      allValues,
      serialFormatted: serial?.formatted ?? null,
      prevHash: stageHash,
      signedAt,
      retainPdf,
      now,
    });
  } catch (err) {
    if (issued) await voidUnlinked(repo, issued, actorUserId, 'Auto-skip render failed after issue');
    throw err;
  }
  const reachesEnd = cascade.nextIndex >= stages.length;

  let recorded;
  try {
    recorded = await repo.recordStageSignature({
      submissionId: instance.id,
      expectedStageIndex: idx,
      stageId: stage.id,
      nextStageIndex: cascade.nextIndex,
      nextStageId: reachesEnd ? null : stages[cascade.nextIndex].id,
      nextStatus: reachesEnd ? 'submitted' : 'in_progress',
      data: cascade.merged,
      tail: tailOf(form, cascade.merged),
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
      autoSkips: cascade.autoSkips,
    });
  } catch (err) {
    if (issued) await voidUnlinked(repo, issued, actorUserId, 'Stage signing failed after issue');
    throw err;
  }

  const finalPdf = cascade.lastPdf || pdf;
  const finalPdfSha = cascade.lastPdfSha || pdfSha256;
  let result = null;
  let submission = recorded.submission;
  if (delivers) {
    const message = { ...form.handler.message(form, { ...allValues, serial: serial?.formatted || '' }), to: recipients.to };
    result = await deliver(config, message, finalPdf, send);
    const emailed = Boolean(result.emailed?.length);
    if (reachesEnd && emailed) submission = await repo.setSubmissionStatus(instance.id, 'emailed');
    const kind = result.dryRun ? 'dry_run' : result.error ? 'email_failed' : emailed ? 'emailed' : 'download_only';
    await repo.appendAudit({
      actorUserId,
      action: reachesEnd ? `submission.${kind}` : `submission.stage_${kind}`,
      entityType: 'submission',
      entityId: instance.id,
      details: {
        formId: def.id,
        stageId: stage.id,
        recipients: recipients.to.length,
        pdfSha256: finalPdfSha,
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
      autoSkipped: recorded.autoSkipped,
      stages: allSignatures,
      stageVerification: verifySubmissionStageChain(submission, allSignatures),
      pdfSha256: finalPdfSha,
      serial: serial?.formatted ?? null,
      submissionId: instance.id,
      final: reachesEnd,
      pdfBase64: finalPdf.toString('base64'),
    },
  };
}

/**
 * Elective skip of the active stage when its own trigger field satisfies `skipIf`.
 * Enforces role, `allowSameSigner`, `requirePin`, and blankness of all non-trigger stage fields,
 * then cascades any consecutive auto-skip stages in the same transaction.
 */
export async function skipStage({
  form,
  instanceId,
  stageId,
  body,
  repo,
  registry = null,
  logger = null,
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
  if (!stage.skipIf || stage.skipMode !== 'elective') {
    throw fail(400, `Stage ${stage.title} cannot be skipped manually`, 'stage_not_skippable');
  }
  const { overrides } = await getOrgStageRoleOverrides(repo, { registry, logger });
  const effectiveRoles = effectiveStageRoles(def.id, stage, overrides);
  if (!effectiveRoles.includes(actorRole)) throw fail(403, `Your role cannot skip the ${stage.title} stage`, 'stage_role_forbidden');
  if (!stage.allowSameSigner && signatures.some((s) => s.signerUserId != null && s.signerUserId === actorUserId)) {
    throw fail(403, `${stage.title} must be completed by a different person than the earlier stages`, 'same_signer_forbidden');
  }

  assertEditableKeys({ raw: body?.values, form, stages, fieldToStage, activeIndex: idx });
  const savedActive = stripCalculated(def, plainOf(Object.fromEntries(Object.entries(instance.data).filter(([name]) => fieldToStage.get(name) === idx))));
  const rawValues = body?.values !== undefined ? body.values : savedActive;
  const data = normalizeValues(def, rawValues ?? {}, { allowedFields: new Set(stage.fieldNames), enforceRequired: false });
  const locked = await lockedValues({ repo, instance, signatures, stages });
  const cleanData = withoutSignatures(def, data);
  const hookSettings = await getHookSettings(repo);

  const errors = [];
  if (!matchesSkipIf(stage.skipIf, data, form.fieldsByName)) {
    errors.push(`${stage.skipIf.field} must equal ${JSON.stringify(stage.skipIf.equals)} to skip ${stage.title}`);
  }
  const otherFilled = Object.keys(data).filter((name) => name !== stage.skipIf.field);
  if (otherFilled.length) {
    errors.push(`Every other field of ${stage.title} must be empty to skip (${otherFilled.join(', ')})`);
  }
  errors.push(...runValidateStage({ form, stage, values: cleanData, locked, now, settings: hookSettings }));
  if (errors.length) throw fail(400, `Check: ${errors.join(', ')}`, 'invalid', { errors });

  if (stage.requirePin && authService) {
    await authService.verifyUserPin(actorUserId, body?.pin, { context: 'form.stage_skip', entityType: 'submission', entityId: instance.id });
  }

  let serial = null;
  if (def.serial) {
    if (instance.serialStatus !== 'issued') throw fail(409, "This record's serial was voided; it cannot be signed further", 'serial_void');
    serial = { formatted: instance.serial };
  }

  const allValues = { ...locked, ...cleanData };
  let pdf = await form.handler.buildPdf(form, allValues, now);
  if (def.serial && serial) pdf = await stampSerial(pdf, def.serial.stamp, serial.formatted);

  const signedAt = now.toISOString();
  const pdfSha256 = sha256(pdf);
  const stageData = toStored(def, cleanData);
  const prevHash = signatures.length ? signatures[signatures.length - 1].stageHash : null;
  const fieldsHash = computeStageFieldsHash({
    stageId: stage.id,
    stageIndex: idx,
    prevHash,
    stageData,
    signatureSha256: null,
    kind: 'skipped',
    skipIf: stage.skipIf,
  });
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
    signatureIntent: null,
    signatureSha256: null,
    pdfSha256,
    kind: 'skipped',
    skipIf: stage.skipIf,
  });
  const merged = {
    ...Object.fromEntries(Object.entries(instance.data).filter(([name]) => fieldToStage.get(name) !== idx)),
    ...stageData,
  };
  const retainPdf = def.retainPdf !== false;
  const cascade = await buildAutoSkips({
    form,
    instance,
    stages,
    fieldToStage,
    startIndex: idx + 1,
    merged,
    allValues,
    serialFormatted: serial?.formatted ?? null,
    prevHash: stageHash,
    signedAt,
    retainPdf,
    now,
  });
  const reachesEnd = cascade.nextIndex >= stages.length;

  const recorded = await repo.recordStageSignature({
    submissionId: instance.id,
    expectedStageIndex: idx,
    stageId: stage.id,
    kind: 'skipped',
    skipIf: stage.skipIf,
    auditAction: 'form.stage_skip',
    nextStageIndex: cascade.nextIndex,
    nextStageId: reachesEnd ? null : stages[cascade.nextIndex].id,
    nextStatus: reachesEnd ? 'submitted' : 'in_progress',
    data: cascade.merged,
    tail: tailOf(form, cascade.merged),
    signerUserId: actorUserId,
    signerName: signerName || 'Unknown',
    signedAt,
    signatureIntent: null,
    signatureSha256: null,
    signaturePng: null,
    stageData,
    fieldsHash,
    prevHash,
    stageHash,
    pdfSha256,
    signedPdf: retainPdf ? pdf : null,
    autoSkips: cascade.autoSkips,
  });

  const finalPdf = cascade.lastPdf || pdf;
  const finalPdfSha = cascade.lastPdfSha || pdfSha256;
  const allSignatures = await repo.listSubmissionSignatures(instance.id);
  return {
    status: 200,
    body: {
      delivered: false,
      instance: recorded.submission,
      stage: recorded.signature,
      autoSkipped: recorded.autoSkipped,
      stages: allSignatures,
      stageVerification: verifySubmissionStageChain(recorded.submission, allSignatures),
      pdfSha256: finalPdfSha,
      serial: serial?.formatted ?? null,
      submissionId: instance.id,
      final: reachesEnd,
      pdfBase64: finalPdf.toString('base64'),
    },
  };
}

async function buildAutoSkips({
  form,
  instance,
  stages,
  fieldToStage,
  startIndex,
  merged,
  allValues,
  serialFormatted,
  prevHash,
  signedAt,
  retainPdf,
  now,
}) {
  const autoSkips = [];
  let cursor = startIndex;
  let curPrevHash = prevHash;
  let curMerged = { ...merged };
  let curAllValues = { ...allValues };
  let lastPdf = null;
  let lastPdfSha = null;

  while (cursor < stages.length) {
    const nextStage = stages[cursor];
    if (!nextStage.skipIf || nextStage.skipMode !== 'auto') break;
    if (!matchesSkipIf(nextStage.skipIf, curAllValues, form.fieldsByName)) break;

    curMerged = Object.fromEntries(Object.entries(curMerged).filter(([name]) => fieldToStage.get(name) !== cursor));
    curAllValues = Object.fromEntries(Object.entries(curAllValues).filter(([name]) => fieldToStage.get(name) !== cursor));

    let autoPdf = await form.handler.buildPdf(form, curAllValues, now);
    if (form.def.serial && serialFormatted) {
      autoPdf = await stampSerial(autoPdf, form.def.serial.stamp, serialFormatted);
    }
    const autoPdfSha = sha256(autoPdf);
    const autoSignerName = `system (skipIf: ${nextStage.skipIf.field}=${nextStage.skipIf.equals})`;
    const autoStageData = {};
    const autoFieldsHash = computeStageFieldsHash({
      stageId: nextStage.id,
      stageIndex: cursor,
      prevHash: curPrevHash,
      stageData: autoStageData,
      signatureSha256: null,
      kind: 'skipped',
      skipIf: nextStage.skipIf,
    });
    const autoStageHash = computeStageHash({
      submissionId: instance.id,
      formId: form.def.id,
      formVersion: instance.formVersion,
      stageId: nextStage.id,
      stageIndex: cursor,
      prevHash: curPrevHash,
      fieldsHash: autoFieldsHash,
      signerUserId: null,
      signerName: autoSignerName,
      signedAt,
      signatureIntent: null,
      signatureSha256: null,
      pdfSha256: autoPdfSha,
      kind: 'skipped',
      skipIf: nextStage.skipIf,
    });
    autoSkips.push({
      stageIndex: cursor,
      stageId: nextStage.id,
      skipIf: nextStage.skipIf,
      signerName: autoSignerName,
      signedAt,
      stageData: autoStageData,
      fieldsHash: autoFieldsHash,
      prevHash: curPrevHash,
      stageHash: autoStageHash,
      pdfSha256: autoPdfSha,
      signedPdf: retainPdf ? autoPdf : null,
    });
    curPrevHash = autoStageHash;
    lastPdf = autoPdf;
    lastPdfSha = autoPdfSha;
    cursor += 1;
  }

  return { autoSkips, nextIndex: cursor, merged: curMerged, lastPdf, lastPdfSha };
}

async function voidUnlinked(repo, serial, actorUserId, reason) {
  await repo.voidSerial({ scope: serial.scope, number: serial.number, reason, voidedBy: actorUserId }).catch(() => {});
}

/** Instance detail: per-stage state, saved signature previews and the chain verification result. */
export async function instanceDetail({ form, instanceId, repo, registry = null, logger = null }) {
  const { stages } = requireStaged(form);
  const { instance, signatures } = await loadInstance(repo, form, instanceId);
  const [{ overrides }, hookSettings] = await Promise.all([
    getOrgStageRoleOverrides(repo, { registry, logger }),
    getHookSettings(repo),
  ]);
  const views = [];
  for (const s of stages) {
    const sig = signatures.find((x) => x.stageIndex === s.index) || null;
    const skipped = sig?.kind === 'skipped';
    const png = sig && !skipped ? await repo.getSubmissionStageSignaturePng(instance.id, s.index) : null;
    const state = sig
      ? skipped
        ? 'skipped'
        : 'signed'
      : OPEN.includes(instance.status) && s.index === instance.currentStageIndex
        ? 'active'
        : 'upcoming';
    views.push({
      id: s.id,
      index: s.index,
      title: s.title,
      state,
      signature: s.signature,
      roles: effectiveStageRoles(form.def.id, s, overrides),
      defaultRoles: s.roles,
      rolesConfigurable: s.rolesConfigurable,
      deliver: s.deliver,
      requirePin: s.requirePin,
      intent: s.intent,
      allowSameSigner: s.allowSameSigner,
      skipIf: s.skipIf,
      skipMode: s.skipMode,
      fields: s.fieldNames,
      signed: sig,
      signaturePng: png ? `data:image/png;base64,${png.toString('base64')}` : null,
    });
  }
  return {
    instance,
    stages: views,
    settings: hookSettings,
    stageVerification: verifySubmissionStageChain(instance, signatures),
  };
}
