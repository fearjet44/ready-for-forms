import { createHash } from 'node:crypto';
import { deliver, validateRecipients } from './mail/deliver.js';
import { DRAFT_SERIAL, issueSerial, serialDataErrors } from './forms/serial.js';
import { getOrgSerialSettings } from './forms/serial-settings.js';
import { evaluateRules } from './forms/rules.js';
import { decodePngDataUrl } from './forms/values.js';
import { stampSerial } from './pdf/stamp.js';
import { hasStages } from './forms/stages.js';

function rejectStaged(form) {
  if (hasStages(form.def)) {
    throw Object.assign(new Error('This is a multi-stage form; use the instance endpoints (POST /api/forms/:id/instances)'), { status: 400, code: 'staged_form', expose: true });
  }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function check(form, body, { serialScheme = null } = {}) {
  const v = form.handler.validate(form, body.values);
  const r = validateRecipients(body.to);
  const errors = [...v.errors, ...r.errors];
  if (v.ok) errors.push(...signErrors(form.def, v.data, body, { serialScheme }));
  if (errors.length) {
    throw Object.assign(new Error('Check: ' + errors.join(', ')), { status: 400, errors });
  }
  return { data: v.data, to: r.to };
}

/** Submitting is the sign action: forms with a signing stage need its signature, intent, and serial scope. */
function signErrors(def, data, body, { serialScheme = null } = {}) {
  const errors = [];
  errors.push(...evaluateRules(def, data));
  if (def.signing && !data[def.signing.field]) errors.push(`${def.signing.field} is required to sign`);
  if (def.signing?.intent && body?.intentConfirmed !== true) errors.push('signature intent must be confirmed to sign');
  return [...errors, ...serialDataErrors(def, data, { scheme: serialScheme })];
}

/** Validate and render without sending (preview). Serialized forms show the DRAFT stamp; no number is allocated. */
export async function renderForm(form, body, submittedAt = new Date()) {
  rejectStaged(form);
  const v = form.handler.validate(form, body.values);
  if (!v.ok) throw Object.assign(new Error('Check: ' + v.errors.join(', ')), { status: 400, errors: v.errors });
  let pdf = await form.handler.buildPdf(form, v.data, submittedAt);
  if (form.def.serial) pdf = await stampSerial(pdf, form.def.serial.stamp);
  const serial = form.def.serial ? DRAFT_SERIAL : '';
  return { pdf, filename: form.handler.message(form, { ...v.data, serial }).filename };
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
  send,
  actorUserId = null,
  signerName = null,
  authService = null,
  submittedAt = new Date(),
}) {
  rejectStaged(form);
  const serialDef = form.def.serial;
  if (serialDef && !repo) throw Object.assign(new Error('Serial numbers need a database'), { status: 503 });
  const serialScheme = serialDef && repo ? (await getOrgSerialSettings(repo)).scheme : null;
  const { data, to } = check(form, body, { serialScheme });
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

  let serial = null;
  if (serialDef) {
    serial = await issueSerial(repo, form.def, data, {
      submissionId: submission.id,
      issuedBy: actorUserId,
      scheme: serialScheme,
    });
    try {
      pdf = await stampSerial(pdf, serialDef.stamp, serial.formatted);
    } catch (err) {
      // The number stays on record (never reused); voiding explains why it has no PDF.
      await repo.voidSerial({ scope: serial.scope, number: serial.number, reason: 'PDF stamp failed after issue', voidedBy: actorUserId }).catch(() => {});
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
      ...(signing ? { signerName: effectiveSignerName, signedAt: signedAtIso, signatureSha256 } : {}),
      pdfBase64: pdf.toString('base64'),
    },
  };
}
