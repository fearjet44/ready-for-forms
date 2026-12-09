import { createHash } from 'node:crypto';
import { deliver, validateRecipients } from './mail/deliver.js';
import { isLinkedForm } from './forms/links.js';
import { DRAFT_SERIAL, issueSerial, resolveSerialOwner, scopeDefaults, serialDataErrors, serialScopeFor } from './forms/serial.js';
import { getOrgSerialSettings } from './forms/serial-settings.js';
import { evaluateFormFormulas } from './forms/formulas.js';
import { evaluateRules } from './forms/rules.js';
import { resolveCarryForward } from './forms/tech-log-service.js';
import { runValidateStage } from './forms/hooks/index.js';
import { getHookSettings } from './forms/org-settings.js';
import { decodePngDataUrl } from './forms/values.js';
import { stampSerial } from './pdf/stamp.js';
import { hasStages, resolveInstanceStages } from './forms/stages.js';

function rejectStaged(form) {
  if (hasStages(form.def)) {
    throw Object.assign(new Error('This is a multi-stage form; use the instance endpoints (POST /api/forms/:id/instances)'), { status: 400, code: 'staged_form', expose: true });
  }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function check(form, body, { serialScheme = null, serialOwnerDef = null, hookSettings = {}, submittedAt = new Date() } = {}) {
  const v = form.handler.validate(form, body.values);
  const r = validateRecipients(body.to);
  const errors = [...v.errors, ...r.errors];
  const data = v.ok ? { ...v.data, ...evaluateFormFormulas(form.def, v.data) } : null;
  if (v.ok) errors.push(...signErrors(form, data, body, { serialScheme, serialOwnerDef, hookSettings, submittedAt }));
  if (errors.length) {
    throw Object.assign(new Error('Check: ' + errors.join(', ')), { status: 400, errors });
  }
  return { data, to: r.to };
}

/** Submitting is the sign action: forms with a signing stage need its signature, intent, and serial scope. */
function signErrors(form, data, body, { serialScheme = null, serialOwnerDef = null, hookSettings = {}, submittedAt = new Date() } = {}) {
  const def = form.def;
  const errors = [];
  errors.push(...evaluateRules(def, data));
  errors.push(...runValidateStage({ form, stage: resolveInstanceStages(def).stages[0], values: data, locked: {}, now: submittedAt, settings: hookSettings }));
  if (def.signing && !data[def.signing.field]) errors.push(`${def.signing.field} is required to sign`);
  if (def.signing?.intent && body?.intentConfirmed !== true) errors.push('signature intent must be confirmed to sign');
  const ownerDef = serialOwnerDef || def;
  return [...errors, ...(ownerDef?.serial ? serialDataErrors(ownerDef, data, { scheme: serialScheme }) : [])];
}

/** Validate and render without sending (preview). Serialized forms show the DRAFT stamp (or inherited parent serial); no number is allocated. */
export async function renderForm(form, body, submittedAt = new Date(), { repo = null } = {}) {
  rejectStaged(form);
  const v = form.handler.validate(form, body.values);
  if (!v.ok) throw Object.assign(new Error('Check: ' + v.errors.join(', ')), { status: 400, errors: v.errors });
  const data = { ...v.data, ...evaluateFormFormulas(form.def, v.data) };
  let pdf = await form.handler.buildPdf(form, data, submittedAt);
  let serial = form.def.serial ? DRAFT_SERIAL : '';
  if (form.def.serial) {
    let stampText = '';
    if (repo && body?.parentSubmissionId) {
      const parent = await repo.getSubmission(Number(body.parentSubmissionId));
      if (parent?.serialStatus === 'issued') {
        stampText = parent.serial;
        serial = parent.serial;
      }
    }
    pdf = await stampSerial(pdf, form.def.serial.stamp, stampText);
  }
  return { pdf, filename: form.handler.message(form, { ...data, serial }).filename };
}

/**
 * Validate -> verify PIN -> render -> record -> (issue serial + stamp) -> deliver. The PDF is always
 * returned for download, including when mail fails or isn't configured (HTTP 502 with an error
 * message). The submission row is written before sending so a mail failure still leaves a record;
 * it never holds email addresses. The serial is issued only here, after validation, PIN verification,
 * and rendering succeed, so previews and rejected submissions never consume a number.
 */
export async function submitForm({
  form,
  body,
  config,
  repo = null,
  registry = null,
  send,
  actorUserId = null,
  signerName = null,
  authService = null,
  submittedAt = new Date(),
}) {
  rejectStaged(form);
  const serialDef = form.def.serial;
  const linked = isLinkedForm(form.def);
  if ((serialDef || linked) && !repo) throw Object.assign(new Error('Serial numbers and linked forms need a database'), { status: 503 });
  const serialOwner = serialDef ? resolveSerialOwner(form, registry) : null;
  const serialScheme = serialDef && repo ? (await getOrgSerialSettings(repo)).scheme : null;
  const hookSettings = await getHookSettings(repo);
  const { data, to } = check(form, body, { serialScheme, serialOwnerDef: serialOwner?.def || form.def, hookSettings, submittedAt });
  const signing = form.def.signing || null;
  if (signing?.requirePin && authService) {
    await authService.verifyUserPin(actorUserId, body.pin, {
      context: 'form.submit',
      entityType: 'form',
      entityId: form.def.id,
    });
  }
  let pdf = await form.handler.buildPdf(form, data, submittedAt);

  const signaturePng = signing && data[signing.field] ? decodePngDataUrl(data[signing.field]) : null;
  const signatureSha256 = signaturePng ? sha256(signaturePng) : null;
  const signedAtIso = signing ? submittedAt.toISOString() : null;
  const effectiveSignerName = signing ? signerName || null : null;
  const signatureIntent = signing?.intent || null;
  const retainPdf = form.def.retainPdf !== false;

  let submission = null;
  if (repo) {
    const { tail, data: stored } = form.handler.record(form, data);
    if (linked) {
      const link = form.def.link;
      let parentId = body?.parentSubmissionId != null && body.parentSubmissionId !== '' ? Number(body.parentSubmissionId) : null;
      if (parentId == null) {
        if (!link.autoCreateParent) {
          throw Object.assign(new Error(`${form.def.title} must be linked to an existing ${link.parentForm} record`), { status: 400, code: 'parent_required', expose: true });
        }
        const parentForm = registry ? registry.get(link.parentForm) : null;
        if (!parentForm) throw new Error(`Parent form "${link.parentForm}" is not registered`);
        const parentStages = resolveInstanceStages(parentForm.def);
        const parentScopeField = parentForm.def.serial?.scopeField || 'tail';
        const parentData = tail && parentForm.fieldsByName.has(parentScopeField) ? { [parentScopeField]: tail } : {};
        if (parentForm.def.carryForward && body?.carryForward !== false && tail) {
          const cf = await resolveCarryForward({ form: parentForm, tail, repo });
          if (cf.found) Object.assign(parentData, cf.values);
          Object.assign(parentData, evaluateFormFormulas(parentForm.def, parentData));
        }
        const parent = await repo.createSubmission({
          formId: parentForm.def.id,
          formVersion: parentForm.def.version || 1,
          templateSha256: parentForm.templateSha256,
          userId: actorUserId,
          tail,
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
        parentId = parent.id;
      }
      submission = await repo.createLinkedSubmission({
        parentSubmissionId: parentId,
        expectedParentFormId: link.parentForm,
        uniqueChildForm: (link.cardinality || 'many') === 'one',
        formId: form.def.id,
        formVersion: form.def.version || 1,
        templateSha256: form.templateSha256,
        userId: actorUserId,
        tail,
        status: 'submitted',
        data: stored,
        signerName: effectiveSignerName,
        signedAt: signedAtIso,
        signatureIntent,
        signatureSha256,
      });
    } else {
      submission = await repo.createSubmission({
        formId: form.def.id,
        formVersion: form.def.version || 1,
        templateSha256: form.templateSha256,
        userId: actorUserId,
        tail,
        status: 'submitted',
        data: stored,
        pdfSha256: serialDef ? null : sha256(pdf),
        signedPdf: serialDef ? null : retainPdf ? pdf : null,
        signerName: effectiveSignerName,
        signedAt: signedAtIso,
        signatureIntent,
        signatureSha256,
      });
    }
  }

  let serial = null;
  let allocatedSerial = false;
  if (serialDef) {
    if (serialDef.inheritFromParent) {
      const scope = serialScopeFor(serialOwner.def, data, { scheme: serialScheme });
      const claimed = await repo.ensureSubmissionSerial({
        submissionId: submission.id,
        scope,
        ...scopeDefaults(serialOwner.def, scope),
        issuedBy: actorUserId,
        syncTail: submission.tail,
      });
      serial = claimed.serial;
      allocatedSerial = claimed.allocated;
    } else {
      serial = await issueSerial(repo, form.def, data, {
        submissionId: submission.id,
        issuedBy: actorUserId,
        scheme: serialScheme,
      });
      allocatedSerial = true;
    }
    try {
      pdf = await stampSerial(pdf, serialDef.stamp, serial.formatted);
    } catch (err) {
      // The number stays on record (never reused); voiding explains why it has no PDF.
      if (allocatedSerial) {
        await repo.voidSerial({ scope: serial.scope, number: serial.number, reason: 'PDF stamp failed after issue', voidedBy: actorUserId }).catch(() => {});
      }
      await repo.setSubmissionStatus(submission.id, 'void').catch(() => {});
      throw err;
    }
    await repo.setSubmissionPdf(submission.id, sha256(pdf), retainPdf ? pdf : null);
  }
  const pdfSha256 = sha256(pdf);
  const message = { ...form.handler.message(form, { ...data, serial: serial?.formatted || '' }), to };

  const result = await deliver(config, message, pdf, send);

  if (submission) {
    const emailed = Boolean(result.emailed?.length);
    if (emailed) await repo.setSubmissionStatus(submission.id, 'emailed');
    const action = result.dryRun
      ? 'submission.dry_run'
      : result.error
        ? 'submission.email_failed'
        : emailed
          ? 'submission.emailed'
          : 'submission.download_only';
    await repo.appendAudit({
      actorUserId,
      action,
      entityType: 'submission',
      entityId: submission.id,
      details: {
        formId: form.def.id,
        recipients: to.length,
        pdfSha256,
        ...(serial ? { serial: serial.formatted } : {}),
        ...(signing
          ? {
              signerName: effectiveSignerName,
              signedAt: signedAtIso,
              signatureIntent,
              signatureSha256,
            }
          : {}),
      },
    });
  }

  return {
    status: result.error ? 502 : 200,
    body: {
      ...result,
      pdfSha256,
      serial: serial?.formatted ?? null,
      submissionId: submission?.id ?? null,
      parentSubmissionId: submission?.parentSubmissionId ?? null,
      ...(signing ? { signerName: effectiveSignerName, signedAt: signedAtIso, signatureSha256 } : {}),
      pdfBase64: pdf.toString('base64'),
    },
  };
}
