import { createHash } from 'node:crypto';
import { signCapableRoleSlugs } from '../auth/roles.js';
import { deliver, validateRecipients } from '../mail/deliver.js';
import { appendSignatureCertificate } from '../pdf/evidence.js';
import { certifyPdf } from '../pdf/pades.js';
import { stampSerial } from '../pdf/stamp.js';
import { computeStageFieldsHash, computeStageHash, verifySubmissionStageChain } from '../storage/stage-chain.js';
import { isLinkedForm } from './links.js';
import { DRAFT_SERIAL, resolveFormSerialConfig, resolveSerialOwner, resolveSerialTarget } from './serial.js';
import { getOrgSerialSettings } from './serial-settings.js';
import { runComputeStage, runValidateStage } from './hooks/index.js';
import { effectiveStageRoles, getHookSettings, getOrgBrandingSettings, getOrgStageRoleOverrides } from './org-settings.js';
import { evaluateFormFormulas } from './formulas.js';
import { evaluateStageRules } from './rules.js';
import { matchesSkipIf, resolveInstanceStages, STAGE_ROLES, supportsInstances } from './stages.js';
import { resolveCarryForward } from './tech-log-service.js';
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
  if (!supportsInstances(form.def)) throw fail(400, `${form.def.id} does not support form instances`, 'not_staged');
  return resolveInstanceStages(form.def);
}

function toLinkedSummary(sub, registry = null) {
  if (!sub) return null;
  let formTitle = sub.formId;
  if (registry) {
    try {
      formTitle = registry.get(sub.formId).def.title;
    } catch {
      // Unknown form id: keep falling back to the raw formId above.
    }
  }
  return {
    id: sub.id,
    formId: sub.formId,
    formTitle,
    tail: sub.tail,
    status: sub.status,
    serial: sub.serial,
    serialStatus: sub.serialStatus,
    signerName: sub.signerName,
    signedAt: sub.signedAt,
    hasPdf: sub.hasPdf,
    createdAt: sub.createdAt,
    updatedAt: sub.updatedAt,
  };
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

async function resolveStageSignerEmails(repo, userIds) {
  const map = new Map();
  if (!repo) return map;
  const unique = [...new Set(userIds.filter((id) => id != null))];
  await Promise.all(
    unique.map(async (uid) => {
      try {
        const u = await repo.getUser(uid);
        if (u?.email) map.set(uid, u.email);
      } catch {
        // Best-effort email lookup: a missing user just leaves the id out of the map.
      }
    }),
  );
  return map;
}

async function buildStageCertificateEntries({ repo, stages, priorSignatures, extraEntries = [] }) {
  const emailById = await resolveStageSignerEmails(
    repo,
    priorSignatures.map((s) => s.signerUserId),
  );
  const out = priorSignatures.map((s) => {
    const st = stages[s.stageIndex];
    const isSkipped = s.kind === 'skipped';
    return {
      stageTitle: st?.title || s.stageId,
      kind: isSkipped ? 'skipped' : 'signed',
      signerName: s.signerName || 'Unknown',
      signerEmail: s.signerUserId != null ? emailById.get(s.signerUserId) || null : null,
      signedAt: s.signedAt,
      method: isSkipped
        ? 'Stage skipped'
        : st?.requirePin
          ? 'Authenticated session + Signing PIN'
          : 'Authenticated session',
      intent: s.signatureIntent || null,
      signatureSha256: s.signatureSha256 || null,
      stageHash: s.stageHash || null,
    };
  });
  return [...out, ...extraEntries];
}

async function mergeCarryForward({ form, rawInput, body, repo }) {
  if (!form?.def?.carryForward || body?.carryForward === false) return;
  const scopeVal = rawInput?.[form.def.carryForward.scopeField];
  if (typeof scopeVal !== 'string' || !scopeVal.trim()) return;
  const cf = await resolveCarryForward({ form, tail: scopeVal, repo });
  if (!cf.found) return;
  for (const [targetField, val] of Object.entries(cf.values)) {
    if (rawInput[targetField] === undefined || String(rawInput[targetField]).trim() === '') {
      rawInput[targetField] = val;
    }
  }
}

/** Create an unsigned draft holding the first stage's values. No serial is issued. */
export async function createDraft({ form, body, repo, registry = null, actorUserId = null, now = new Date() }) {
  const { stages, fieldToStage } = requireStaged(form);
  if (registry && !registry.isActive(form.def.id)) {
    throw fail(403, `Form "${form.def.title}" is inactive in the Forms Vault and cannot accept new drafts`, 'form_inactive');
  }
  if (!repo) throw fail(503, 'Form drafts need a database', 'no_database');
  const first = stages[0];
  assertEditableKeys({ raw: body?.values, form, stages, fieldToStage, activeIndex: 0 });
  const rawInput = { ...(body?.values ?? {}) };
  const hookSettings = await getHookSettings(repo);
  const serialLineExtra =
    typeof body?.serialLine === 'string' && body.serialLine.trim()
      ? { __serialLine: body.serialLine.trim() }
      : {};

  let instance;
  if (isLinkedForm(form.def)) {
    const link = form.def.link;
    const parentForm = registry ? registry.get(link.parentForm) : null;
    const parentSubmissionId = body?.parentSubmissionId != null && body.parentSubmissionId !== '' ? Number(body.parentSubmissionId) : null;
    const uniqueChildForm = (link.cardinality || 'many') === 'one';

    if (parentSubmissionId != null) {
      if (!Number.isSafeInteger(parentSubmissionId) || parentSubmissionId <= 0) {
        throw fail(400, 'parentSubmissionId must be a valid submission id', 'invalid_parent_id');
      }
      const parent = await repo.getSubmission(parentSubmissionId);
      if (!parent) throw fail(404, `Parent record ${parentSubmissionId} not found`, 'parent_not_found');
      if (parent.formId !== link.parentForm) {
        throw fail(400, `Parent record must be ${link.parentForm}`, 'wrong_parent_form');
      }
      if (parent.status === 'void') {
        throw fail(409, 'Cannot link to a voided parent record', 'parent_void');
      }
      if (link.copyFromParent && parent.data) {
        for (const [parentField, childField] of Object.entries(link.copyFromParent)) {
          if (rawInput[childField] === undefined && parent.data[parentField] !== undefined) {
            rawInput[childField] = parent.data[parentField];
          }
        }
      }
      if (rawInput.tail === undefined && parent.tail && form.fieldsByName.has('tail')) {
        rawInput.tail = parent.tail;
      }
      await mergeCarryForward({ form, rawInput, body, repo });
      const values = normalizeValues(form.def, rawInput, { allowedFields: new Set(first.fieldNames), enforceRequired: false });
      const formulaComputed = evaluateFormFormulas(form.def, values, { allowedFields: first.fieldNames });
      const hookComputed = runComputeStage({ form, stage: first, values: { ...values, ...formulaComputed }, locked: {}, now, settings: hookSettings });
      const computed = { ...formulaComputed, ...hookComputed };
      const stored = { ...toStored(form.def, withoutSignatures(form.def, { ...values, ...computed })), ...serialLineExtra };
      instance = await repo.createLinkedSubmission({
        parentSubmissionId,
        expectedParentFormId: link.parentForm,
        uniqueChildForm,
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
    } else if (link.autoCreateParent) {
      if (!parentForm) throw fail(500, `Parent form "${link.parentForm}" is not registered`, 'parent_not_registered');
      const values = normalizeValues(form.def, rawInput, { allowedFields: new Set(first.fieldNames), enforceRequired: false });
      const formulaComputed = evaluateFormFormulas(form.def, values, { allowedFields: first.fieldNames });
      const hookComputed = runComputeStage({ form, stage: first, values: { ...values, ...formulaComputed }, locked: {}, now, settings: hookSettings });
      const computed = { ...formulaComputed, ...hookComputed };
      const stored = { ...toStored(form.def, withoutSignatures(form.def, { ...values, ...computed })), ...serialLineExtra };
      const childTail = tailOf(form, stored);
      const parentStages = resolveInstanceStages(parentForm.def);
      const parentScopeField = parentForm.def.serial?.scopeField || 'tail';
      const parentData = childTail && parentForm.fieldsByName.has(parentScopeField) ? { [parentScopeField]: childTail } : {};
      if (parentForm.def.carryForward && body?.carryForward !== false && childTail) {
        const cf = await resolveCarryForward({ form: parentForm, tail: childTail, repo });
        if (cf.found) Object.assign(parentData, cf.values);
        Object.assign(parentData, evaluateFormFormulas(parentForm.def, parentData));
      }
      const parent = await repo.createSubmission({
        formId: parentForm.def.id,
        formVersion: parentForm.def.version || 1,
        templateSha256: parentForm.templateSha256,
        userId: actorUserId,
        tail: childTail,
        status: 'draft',
        data: parentData,
        stageCount: parentStages.stages.length,
        currentStageIndex: 0,
        currentStageId: parentStages.stages[0].id,
      });
      await repo.appendAudit({
        actorUserId,
        action: 'submission.draft_created',
        entityType: 'submission',
        entityId: parent.id,
        details: { formId: parentForm.def.id, stageId: parentStages.stages[0].id, autoCreatedFor: form.def.id },
      });
      instance = await repo.createLinkedSubmission({
        parentSubmissionId: parent.id,
        expectedParentFormId: parentForm.def.id,
        uniqueChildForm,
        formId: form.def.id,
        formVersion: form.def.version || 1,
        templateSha256: form.templateSha256,
        userId: actorUserId,
        tail: childTail,
        status: 'draft',
        data: stored,
        stageCount: stages.length,
        currentStageIndex: 0,
        currentStageId: first.id,
      });
    } else {
      throw fail(400, `${form.def.title} must be linked to an existing ${link.parentForm} record`, 'parent_required');
    }
  } else {
    await mergeCarryForward({ form, rawInput, body, repo });
    const values = normalizeValues(form.def, rawInput, { allowedFields: new Set(first.fieldNames), enforceRequired: false });
    const formulaComputed = evaluateFormFormulas(form.def, values, { allowedFields: first.fieldNames });
    const hookComputed = runComputeStage({ form, stage: first, values: { ...values, ...formulaComputed }, locked: {}, now, settings: hookSettings });
    const computed = { ...formulaComputed, ...hookComputed };
    const stored = { ...toStored(form.def, withoutSignatures(form.def, { ...values, ...computed })), ...serialLineExtra };
    instance = await repo.createSubmission({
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
  }

  await repo.appendAudit({
    actorUserId,
    action: 'submission.draft_created',
    entityType: 'submission',
    entityId: instance.id,
    details: {
      formId: form.def.id,
      stageId: first.id,
      ...(instance.parentSubmissionId != null ? { parentSubmissionId: instance.parentSubmissionId } : {}),
    },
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
  const formulaComputed = evaluateFormFormulas(form.def, { ...locked, ...values }, { allowedFields: active.fieldNames });
  const hookComputed = runComputeStage({ form, stage: active, values: { ...values, ...formulaComputed }, locked, now, settings: hookSettings });
  const computed = { ...formulaComputed, ...hookComputed };
  const activeStored = toStored(form.def, withoutSignatures(form.def, { ...values, ...computed }));
  const base = Object.fromEntries(Object.entries(instance.data).filter(([name]) => fieldToStage.get(name) !== active.index));
  const merged = { ...base, ...activeStored };
  if (body?.serialLine !== undefined && instance.status === 'draft') {
    const cleanLine = String(body.serialLine ?? '').trim();
    if (cleanLine) merged.__serialLine = cleanLine;
    else delete merged.__serialLine;
  }
  const updated = await repo.updateSubmissionDraft({
    id: instance.id,
    tail: tailOf(form, merged),
    data: merged,
    actorUserId,
  });
  return { instance: updated };
}

/** Render the PDF preview: locked stages + stored signatures + the active stage's current values. */
export async function renderInstancePreview({ form, instanceId, body, repo, registry = null, now = new Date() }) {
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
  const formulaComputed = evaluateFormFormulas(form.def, { ...locked, ...activeInputs }, { allowedFields: active.fieldNames });
  const hookComputed = runComputeStage({ form, stage: active, values: { ...activeInputs, ...formulaComputed }, locked, now, settings: hookSettings });
  const computed = { ...formulaComputed, ...hookComputed };
  const values = { ...locked, ...activeInputs, ...computed };
  let pdf = await form.handler.buildPdf(form, values, now);
  let serial = instance.serialStatus === 'issued' ? instance.serial : null;
  if (form.def.serial) {
    const owner = resolveSerialOwner(form, registry);
    const [ownerRecord, orgScheme] = await Promise.all([
      repo ? repo.getVaultForm(owner.def.id) : null,
      repo ? (await getOrgSerialSettings(repo)).scheme : null,
    ]);
    const serialCfg = resolveFormSerialConfig(owner.def, ownerRecord, { orgScheme });
    if (serialCfg.mode !== 'none') {
      pdf = await stampSerial(pdf, form.def.serial.stamp, serial || '');
    } else {
      serial = '';
    }
  }
  return { pdf, filename: form.handler.message(form, { ...values, serial: serial ?? (form.def.serial ? DRAFT_SERIAL : '') }).filename };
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
  deliveryService = null,
  baseUrl = '',
  logger = null,
  send,
  actorUserId = null,
  actorRole = null,
  soloNoRoles = false,
  signerName = null,
  signerEmail = null,
  authService = null,
  pdfSigner = null,
  now = new Date(),
}) {
  const { stages, fieldToStage } = requireStaged(form);
  const { def } = form;
  const { instance, signatures } = await loadInstance(repo, form, instanceId);
  requireOpen(instance);
  const idx = instance.currentStageIndex;
  const stage = stages[idx];
  if (!stage || stage.id !== stageId) throw fail(409, 'That stage is not the active stage', 'stage_out_of_order');
  const workspaceRoles = repo?.listWorkspaceRoles ? await repo.listWorkspaceRoles() : null;
  const signRoles = workspaceRoles ? signCapableRoleSlugs(workspaceRoles) : [...STAGE_ROLES];
  const { overrides } = await getOrgStageRoleOverrides(repo, { registry, logger, allowedRoles: signRoles });
  const effectiveRoles = effectiveStageRoles(def.id, stage, overrides, signRoles);
  if (!soloNoRoles && !effectiveRoles.includes(actorRole)) throw fail(403, `Your role cannot sign the ${stage.title} stage`, 'stage_role_forbidden');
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
  const formulaComputed = evaluateFormFormulas(def, { ...locked, ...inputData }, { allowedFields: stage.fieldNames });
  const hookComputed = runComputeStage({ form, stage, values: { ...inputData, ...formulaComputed }, locked, now, settings: hookSettings });
  const computed = { ...formulaComputed, ...hookComputed };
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

  let serialScheme;
  let serialOwner;
  let serialCfg = null;
  let serialTarget = null;
  let scopeData = { ...instance.data, ...allValues };
  if (def.serial) {
    serialOwner = resolveSerialOwner(form, registry);
    const [ownerRecord, orgSettings] = await Promise.all([
      repo.getVaultForm(serialOwner.def.id),
      getOrgSerialSettings(repo),
    ]);
    serialScheme = orgSettings.scheme;
    serialCfg = resolveFormSerialConfig(serialOwner.def, ownerRecord, { orgScheme: serialScheme });
    const ownerField = serialCfg.lines?.scopeField || serialOwner.def.serial?.scopeField;
    if (instance.parentSubmissionId != null && ownerField) {
      if (!scopeData[ownerField] && instance.tail) scopeData[ownerField] = instance.tail;
      if (!scopeData[ownerField]) {
        const parent = await repo.getSubmission(instance.parentSubmissionId);
        if (parent?.tail) scopeData[ownerField] = parent.tail;
      }
    }
    if (idx === 0 && instance.serialStatus !== 'issued' && serialCfg.mode !== 'none') {
      serialTarget = await resolveSerialTarget({
        def: serialOwner.def,
        formRecord: ownerRecord,
        data: scopeData,
        serialLine: body?.serialLine ?? instance.data?.__serialLine,
        orgScheme: serialScheme,
        repo,
      });
      errors.push(...serialTarget.errors);
    }
  }
  if (errors.length) throw fail(400, `Check: ${errors.join(', ')}`, 'invalid', { errors });

  if (stage.requirePin && authService) {
    await authService.verifyUserPin(actorUserId, body?.pin, { context: 'form.stage_sign', entityType: 'submission', entityId: instance.id });
  }

  let pdf = await form.handler.buildPdf(form, allValues, now);

  let serial = null;
  let allocatedSerial = false;
  if (def.serial && serialCfg?.mode !== 'none') {
    if (idx === 0) {
      if (instance.serialStatus === 'void') {
        throw fail(409, "This record's serial was voided; it cannot be signed further", 'serial_void');
      }
      if (instance.serialStatus === 'issued') {
        serial = { formatted: instance.serial };
      } else if (serialTarget?.enabled) {
        const claimed = await repo.ensureSubmissionSerial({
          submissionId: instance.id,
          scope: serialTarget.scope,
          prefix: serialTarget.prefix,
          padding: serialTarget.padding,
          startNumber: serialTarget.startNumber,
          issuedBy: actorUserId,
          syncTail: tailOf(form, allValues),
          formId: serialTarget.formId ?? null,
          lineKey: serialTarget.lineKey ?? null,
          label: serialTarget.label || '',
        });
        serial = claimed.serial;
        allocatedSerial = claimed.allocated;
      }
    } else {
      if (instance.serialStatus !== 'issued') throw fail(409, 'This record\'s serial was voided; it cannot be signed further', 'serial_void');
      serial = { formatted: instance.serial };
    }
    if (serial) {
      try {
        pdf = await stampSerial(pdf, def.serial.stamp, serial.formatted);
      } catch (err) {
        if (allocatedSerial) await voidUnlinked(repo, serial, actorUserId, 'PDF stamp failed after issue');
        throw err;
      }
    }
  }

  const signaturePng = decodePngDataUrl(data[stage.signature]);
  const signatureSha256 = sha256(signaturePng);
  const signedAt = now.toISOString();
  const currentEntry = {
    stageTitle: stage.title,
    kind: 'signed',
    signerName: signerName || 'Unknown',
    signerEmail: signerEmail || null,
    signedAt,
    method: stage.requirePin ? 'Authenticated session + Signing PIN' : 'Authenticated session',
    intent: stage.intent || null,
    signatureSha256,
  };
  const certEntries = await buildStageCertificateEntries({
    repo,
    stages,
    priorSignatures: signatures,
    extraEntries: [currentEntry],
  });
  const certified = Boolean(pdfSigner?.isEnabled?.());
  const tenantName = certified && repo ? (await getOrgBrandingSettings(repo)).orgName : null;
  try {
    pdf = await appendSignatureCertificate(pdf, {
      formTitle: def.title,
      formId: def.id,
      formVersion: instance.formVersion,
      recordId: instance.id,
      serial: serial?.formatted ?? null,
      baseUrl,
      certified,
      entries: certEntries,
      now,
    });
    pdf = await certifyPdf(pdf, { signer: pdfSigner, tenantName, signingDate: now, logger });
  } catch (err) {
    if (allocatedSerial) await voidUnlinked(repo, serial, actorUserId, 'PDF certificate failed after issue');
    throw err;
  }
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
    ...(serialTarget?.lineSource === 'picker' && serialTarget.lineKey ? { __serialLine: serialTarget.lineKey } : {}),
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
      baseUrl,
      priorCertEntries: [...certEntries.slice(0, -1), { ...currentEntry, stageHash }],
      pdfSigner,
      tenantName,
      logger,
      now,
    });
  } catch (err) {
    if (allocatedSerial) await voidUnlinked(repo, serial, actorUserId, 'Auto-skip render failed after issue');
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
      serialId: null,
      auditDetails: serial
        ? {
            serial: serial.formatted,
            ...(instance.parentSubmissionId != null ? { parentSubmissionId: instance.parentSubmissionId } : {}),
          }
        : undefined,
      autoSkips: cascade.autoSkips,
    });
  } catch (err) {
    const safeRace = err?.code === 'stage_out_of_order' || err?.code === 'not_open' || err?.code === 'serial_void';
    if (allocatedSerial && !safeRace) await voidUnlinked(repo, serial, actorUserId, 'Stage signing failed after issue');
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

  if (reachesEnd && deliveryService) {
    try {
      await deliveryService.enqueueFormSigned({
        submissionId: instance.id,
        formId: def.id,
        serial: serial?.formatted ?? submission?.serial ?? null,
        actorUserId,
        baseUrl,
      });
    } catch (err) {
      logger?.warn?.(`[delivery] enqueue form.signed failed for submission ${instance.id}: ${err.message}`);
    }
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
  deliveryService = null,
  baseUrl = '',
  logger = null,
  actorUserId = null,
  actorRole = null,
  soloNoRoles = false,
  signerName = null,
  signerEmail = null,
  authService = null,
  pdfSigner = null,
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
  const workspaceRoles = repo?.listWorkspaceRoles ? await repo.listWorkspaceRoles() : null;
  const signRoles = workspaceRoles ? signCapableRoleSlugs(workspaceRoles) : [...STAGE_ROLES];
  const { overrides } = await getOrgStageRoleOverrides(repo, { registry, logger, allowedRoles: signRoles });
  const effectiveRoles = effectiveStageRoles(def.id, stage, overrides, signRoles);
  if (!soloNoRoles && !effectiveRoles.includes(actorRole)) throw fail(403, `Your role cannot skip the ${stage.title} stage`, 'stage_role_forbidden');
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
  const currentEntry = {
    stageTitle: stage.title,
    kind: 'skipped',
    signerName: signerName || 'Unknown',
    signerEmail: signerEmail || null,
    signedAt,
    method: `Stage skipped (${stage.skipIf.field}=${stage.skipIf.equals})`,
    intent: null,
    signatureSha256: null,
  };
  const certEntries = await buildStageCertificateEntries({
    repo,
    stages,
    priorSignatures: signatures,
    extraEntries: [currentEntry],
  });
  const certified = Boolean(pdfSigner?.isEnabled?.());
  const tenantName = certified && repo ? (await getOrgBrandingSettings(repo)).orgName : null;
  pdf = await appendSignatureCertificate(pdf, {
    formTitle: def.title,
    formId: def.id,
    formVersion: instance.formVersion,
    recordId: instance.id,
    serial: serial?.formatted ?? null,
    baseUrl,
    certified,
    entries: certEntries,
    now,
  });
  pdf = await certifyPdf(pdf, { signer: pdfSigner, tenantName, signingDate: now, logger });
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
    baseUrl,
    priorCertEntries: [...certEntries.slice(0, -1), { ...currentEntry, stageHash }],
    pdfSigner,
    tenantName,
    logger,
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
  if (reachesEnd && deliveryService) {
    try {
      await deliveryService.enqueueFormSigned({
        submissionId: instance.id,
        formId: def.id,
        serial: serial?.formatted ?? recorded?.submission?.serial ?? null,
        actorUserId,
        baseUrl,
      });
    } catch (err) {
      logger?.warn?.(`[delivery] enqueue form.signed failed for submission ${instance.id}: ${err.message}`);
    }
  }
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
  baseUrl = '',
  priorCertEntries = [],
  pdfSigner = null,
  tenantName = null,
  logger = console,
  now,
}) {
  const autoSkips = [];
  const runningEntries = [...priorCertEntries];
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
    const autoSignerName = `system (skipIf: ${nextStage.skipIf.field}=${nextStage.skipIf.equals})`;
    const autoEntry = {
      stageTitle: nextStage.title,
      kind: 'skipped',
      signerName: autoSignerName,
      signerEmail: null,
      signedAt,
      method: `Auto-skipped (${nextStage.skipIf.field}=${nextStage.skipIf.equals})`,
      intent: null,
      signatureSha256: null,
    };
    runningEntries.push(autoEntry);
    autoPdf = await appendSignatureCertificate(autoPdf, {
      formTitle: form.def.title,
      formId: form.def.id,
      formVersion: instance.formVersion,
      recordId: instance.id,
      serial: serialFormatted,
      baseUrl,
      certified: Boolean(pdfSigner?.isEnabled?.()),
      entries: runningEntries,
      now,
    });
    autoPdf = await certifyPdf(autoPdf, { signer: pdfSigner, tenantName, signingDate: now, logger });
    const autoPdfSha = sha256(autoPdf);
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
    runningEntries[runningEntries.length - 1] = { ...autoEntry, stageHash: autoStageHash };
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
  const workspaceRoles = repo?.listWorkspaceRoles ? await repo.listWorkspaceRoles() : null;
  const signRoles = workspaceRoles ? signCapableRoleSlugs(workspaceRoles) : [...STAGE_ROLES];
  const [{ overrides }, hookSettings] = await Promise.all([
    getOrgStageRoleOverrides(repo, { registry, logger, allowedRoles: signRoles }),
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
      roles: effectiveStageRoles(form.def.id, s, overrides, signRoles),
      defaultRoles: Array.isArray(s.roles) && s.roles.length ? [...s.roles] : [...signRoles],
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
  const [parentRaw, linkedRaw] = await Promise.all([
    instance.parentSubmissionId != null ? repo.getSubmission(instance.parentSubmissionId) : null,
    repo.listLinkedSubmissions(instance.id),
  ]);
  const activeFormVersion = registry?.has?.(form.def.id)
    ? Number(registry.get(form.def.id).def.version || 1)
    : Number(form.def.version || 1);
  return {
    instance,
    activeFormVersion,
    versionSuperseded: Number(instance.formVersion || 1) !== activeFormVersion,
    stages: views,
    settings: hookSettings,
    stageVerification: verifySubmissionStageChain(instance, signatures),
    parent: toLinkedSummary(parentRaw, registry),
    linked: linkedRaw.map((x) => toLinkedSummary(x, registry)),
  };
}
