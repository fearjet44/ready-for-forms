import { createHash } from 'node:crypto';
import { deliver, validateRecipients } from './mail/deliver.js';
import { isLinkedForm } from './forms/links.js';
import {
  DRAFT_SERIAL,
  issueSerial,
  resolveFormSerialConfig,
  resolveSerialOwner,
  resolveSerialTarget,
} from './forms/serial.js';
import { getOrgSerialSettings } from './forms/serial-settings.js';
import { evaluateFormFormulas } from './forms/formulas.js';
import { evaluateRules } from './forms/rules.js';
import { resolveCarryForward } from './forms/tech-log-service.js';
import { runValidateStage } from './forms/hooks/index.js';
import { getHookSettings, getOrgBrandingSettings } from './forms/org-settings.js';
import { decodePngDataUrl } from './forms/values.js';
import { appendSignatureCertificate } from './pdf/evidence.js';
import { certifyPdf } from './pdf/pades.js';
import { stampSerial } from './pdf/stamp.js';
import { resolveEffectiveSigning } from './forms/signing.js';
import { hasStages, resolveInstanceStages } from './forms/stages.js';

function rejectStaged(form) {
  if (hasStages(form.def)) {
    throw Object.assign(new Error('This is a multi-stage form; use the instance endpoints (POST /api/forms/:id/instances)'), { status: 400, code: 'staged_form', expose: true });
  }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function check(form, body, { repo = null, serialScheme = null, serialOwnerDef = null, ownerRecord = null, hookSettings = {}, submittedAt = new Date() } = {}) {
  const v = form.handler.validate(form, body.values);
  const r = validateRecipients(body.to);
  const errors = [...v.errors, ...r.errors];
  const data = v.ok ? { ...v.data, ...evaluateFormFormulas(form.def, v.data) } : null;
  let serialTarget = null;
  if (v.ok) {
    const signCheck = await signErrors(form, data, body, {
      repo,
      serialScheme,
      serialOwnerDef,
      ownerRecord,
      hookSettings,
      submittedAt,
    });
    errors.push(...signCheck.errors);
    serialTarget = signCheck.serialTarget;
  }
  if (errors.length) {
    throw Object.assign(new Error('Check: ' + errors.join(', ')), { status: 400, errors });
  }
  return { data, to: r.to, serialTarget };
}

/** Submitting is the sign action: forms with a signing stage need its signature, intent, and serial scope. */
async function signErrors(form, data, body, { repo = null, serialScheme = null, serialOwnerDef = null, ownerRecord = null, hookSettings = {}, submittedAt = new Date() } = {}) {
  const def = form.def;
  const errors = [];
  errors.push(...evaluateRules(def, data));
  errors.push(...runValidateStage({ form, stage: resolveInstanceStages(def).stages[0], values: data, locked: {}, now: submittedAt, settings: hookSettings }));
  const signing = resolveEffectiveSigning(def);
  if (signing && !data[signing.field]) errors.push(`${signing.field} is required to sign`);
  if (signing?.intent && body?.intentConfirmed !== true) errors.push('signature intent must be confirmed to sign');
  const ownerDef = serialOwnerDef || def;
  if (!ownerDef?.serial) return { errors, serialTarget: null };
  const serialTarget = await resolveSerialTarget({
    def: ownerDef,
    formRecord: ownerRecord,
    data,
    serialLine: body?.serialLine,
    orgScheme: serialScheme,
    repo,
  });
  return { errors: [...errors, ...serialTarget.errors], serialTarget };
}

/** Validate and render without sending (preview). Serialized forms show the DRAFT stamp (or inherited parent serial); no number is allocated. */
export async function renderForm(form, body, submittedAt = new Date(), { repo = null, registry = null } = {}) {
  rejectStaged(form);
  const v = form.handler.validate(form, body.values);
  if (!v.ok) throw Object.assign(new Error('Check: ' + v.errors.join(', ')), { status: 400, errors: v.errors });
  const data = { ...v.data, ...evaluateFormFormulas(form.def, v.data) };
  let pdf = await form.handler.buildPdf(form, data, submittedAt);
  let serial = '';
  if (form.def.serial) {
    const owner = resolveSerialOwner(form, registry);
    const [ownerRecord, orgScheme] = await Promise.all([
      repo ? repo.getVaultForm(owner.def.id) : null,
      repo ? (await getOrgSerialSettings(repo)).scheme : null,
    ]);
    const serialCfg = resolveFormSerialConfig(owner.def, ownerRecord, { orgScheme });
    if (serialCfg.mode !== 'none') {
      serial = DRAFT_SERIAL;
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
  deliveryService = null,
  baseUrl = '',
  logger = console,
  send,
  actorUserId = null,
  signerName = null,
  signerEmail = null,
  authService = null,
  pdfSigner = null,
  submittedAt = new Date(),
}) {
  rejectStaged(form);
  if (registry && !registry.isActive(form.def.id)) {
    throw Object.assign(new Error(`Form "${form.def.title}" is inactive in the Forms Vault and cannot accept new submissions`), {
      status: 403,
      code: 'form_inactive',
      expose: true,
    });
  }
  const serialDef = form.def.serial;
  const linked = isLinkedForm(form.def);
  if ((serialDef || linked) && !repo) throw Object.assign(new Error('Serial numbers and linked forms need a database'), { status: 503 });
  const serialOwner = serialDef ? resolveSerialOwner(form, registry) : null;
  const [ownerRecord, serialScheme, hookSettings] = await Promise.all([
    serialOwner && repo ? repo.getVaultForm(serialOwner.def.id) : null,
    serialDef && repo ? (await getOrgSerialSettings(repo)).scheme : null,
    getHookSettings(repo),
  ]);
  const { data, to, serialTarget } = await check(form, body, {
    repo,
    serialScheme,
    serialOwnerDef: serialOwner?.def || form.def,
    ownerRecord,
    hookSettings,
    submittedAt,
  });
  const willIssueSerial = Boolean(serialDef && serialTarget?.enabled);
  const signing = resolveEffectiveSigning(form.def);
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
  const deferPdfSeal = Boolean(willIssueSerial || signing);

  let submission = null;
  if (repo) {
    const { tail, data: baseStored } = form.handler.record(form, data);
    const stored =
      serialTarget?.lineSource === 'picker' && serialTarget.lineKey
        ? { ...baseStored, __serialLine: serialTarget.lineKey }
        : baseStored;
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
        if (serialTarget?.lineSource === 'picker' && serialTarget.lineKey) {
          parentData.__serialLine = serialTarget.lineKey;
        }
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
        pdfSha256: deferPdfSeal ? null : sha256(pdf),
        signedPdf: deferPdfSeal ? null : retainPdf ? pdf : null,
        signerName: effectiveSignerName,
        signedAt: signedAtIso,
        signatureIntent,
        signatureSha256,
      });
    }
  }

  let serial = null;
  let allocatedSerial = false;
  if (willIssueSerial) {
    if (serialDef.inheritFromParent) {
      const claimed = await repo.ensureSubmissionSerial({
        submissionId: submission.id,
        scope: serialTarget.scope,
        prefix: serialTarget.prefix,
        padding: serialTarget.padding,
        startNumber: serialTarget.startNumber,
        issuedBy: actorUserId,
        syncTail: submission.tail,
        formId: serialTarget.formId ?? null,
        lineKey: serialTarget.lineKey ?? null,
        label: serialTarget.label || '',
      });
      serial = claimed.serial;
      allocatedSerial = claimed.allocated;
    } else {
      serial = await issueSerial(repo, form.def, data, {
        submissionId: submission.id,
        issuedBy: actorUserId,
        scheme: serialScheme,
        target: serialTarget,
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
  }
  if (signing) {
    try {
      const certified = Boolean(pdfSigner?.isEnabled?.());
      pdf = await appendSignatureCertificate(pdf, {
        formTitle: form.def.title,
        formId: form.def.id,
        formVersion: form.def.version || 1,
        recordId: submission?.id ?? null,
        serial: serial?.formatted ?? submission?.serial ?? null,
        baseUrl,
        certified,
        entries: [
          {
            signerName: effectiveSignerName || 'Unknown',
            signerEmail: signerEmail || null,
            signedAt: signedAtIso,
            method: signing.requirePin ? 'Authenticated session + Signing PIN' : 'Authenticated session',
            intent: signatureIntent,
            signatureSha256,
          },
        ],
        now: submittedAt,
      });
      const tenantName = certified && repo ? (await getOrgBrandingSettings(repo)).orgName : null;
      pdf = await certifyPdf(pdf, { signer: pdfSigner, tenantName, signingDate: submittedAt, logger });
    } catch (err) {
      if (allocatedSerial && repo) {
        await repo.voidSerial({ scope: serial.scope, number: serial.number, reason: 'PDF certificate failed after issue', voidedBy: actorUserId }).catch(() => {});
      }
      if (submission && repo) await repo.setSubmissionStatus(submission.id, 'void').catch(() => {});
      throw err;
    }
  }
  if (submission && deferPdfSeal) {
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

  if (deliveryService && submission) {
    try {
      await deliveryService.enqueueFormSigned({
        submissionId: submission.id,
        formId: form.def.id,
        serial: serial?.formatted ?? submission.serial ?? null,
        actorUserId,
        baseUrl,
      });
    } catch (err) {
      logger?.warn?.(`[delivery] enqueue form.signed failed for submission ${submission.id}: ${err.message}`);
    }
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
