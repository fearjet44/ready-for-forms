import { createHash } from 'node:crypto';
import { interpolate, normalizeValues, safeFilename } from './forms/values.js';
import { fillPdf } from './pdf/fill.js';
import { resolveRecipients, sendPdfMail } from './mail/postmark.js';

/** Validate and render a form without sending it (preview). */
export async function renderForm(form, rawValues) {
  const values = normalizeValues(form.def, rawValues);
  const { bytes, warnings } = await fillPdf(form, values);
  return { values, bytes, warnings, filename: safeFilename(interpolate(form.def.email?.filename || form.def.id, values)) };
}

/**
 * Fill -> (record) -> email. The submission row is written before sending so a
 * mail failure still leaves a record; its status moves to 'emailed' on success.
 */
export async function submitForm({ form, body = {}, config, repo = null, fetchImpl, logger = console }) {
  const recipients = resolveRecipients({
    recipients: body.recipients,
    defaultRecipient: config.mail.defaultRecipient,
    includeDefault: body.includeDefaultRecipient !== false,
  });
  const { values, bytes, warnings, filename } = await renderForm(form, body.values);
  const pdfSha256 = createHash('sha256').update(bytes).digest('hex');
  const { def } = form;

  let submission = null;
  if (repo) {
    submission = await repo.createSubmission({
      formId: def.id,
      formVersion: def.version || 1,
      templateSha256: form.templateSha256,
      tail: values.tail || values.tail_number || null,
      status: 'submitted',
      data: withoutSignatureImages(def, values),
      pdfSha256,
    });
  }

  const mail = await sendPdfMail(
    config.mail,
    { dryRun: config.dryRun, fetchImpl, logger },
    {
      to: recipients,
      subject: interpolate(def.email?.subject || def.title, values),
      textBody: interpolate(def.email?.body || `Attached: ${def.title}`, values),
      filename,
      pdfBytes: bytes,
    },
  );

  if (repo && submission) {
    if (!mail.dryRun) submission = await repo.setSubmissionStatus(submission.id, 'emailed');
    await repo.appendAudit({
      action: mail.dryRun ? 'submission.dry_run' : 'submission.emailed',
      entityType: 'submission',
      entityId: submission.id,
      details: { formId: def.id, to: recipients, messageId: mail.messageId, pdfSha256 },
    });
  }

  return {
    ok: true,
    dryRun: mail.dryRun,
    to: recipients,
    messageId: mail.messageId,
    filename,
    pdfSha256,
    submissionId: submission?.id ?? null,
    warnings,
  };
}

/** Signature images live in the emailed PDF; the stored record only notes they were captured. */
function withoutSignatureImages(def, values) {
  const out = { ...values };
  for (const f of def.fields) if (f.widget === 'signature' && out[f.name]) out[f.name] = { signed: true };
  return out;
}
