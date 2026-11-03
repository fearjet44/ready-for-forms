import { createHash } from 'node:crypto';
import { deliver, validateRecipients } from './mail/deliver.js';

function check(form, body) {
  const v = form.handler.validate(form, body.values);
  const r = validateRecipients(body.to);
  const errors = [...v.errors, ...r.errors];
  if (errors.length) {
    throw Object.assign(new Error('Check: ' + errors.join(', ')), { status: 400, errors });
  }
  return { data: v.data, to: r.to };
}

/** Validate and render without sending (preview). */
export async function renderForm(form, body, submittedAt = new Date()) {
  const v = form.handler.validate(form, body.values);
  if (!v.ok) throw Object.assign(new Error('Check: ' + v.errors.join(', ')), { status: 400, errors: v.errors });
  const pdf = await form.handler.buildPdf(form, v.data, submittedAt);
  return { pdf, filename: form.handler.message(form, v.data).filename };
}

/**
 * Validate -> render -> (record) -> deliver. The PDF is always returned for download, including
 * when mail fails or isn't configured (HTTP 502 with an error message). The submission row is
 * written before sending so a mail failure still leaves a record; it never holds email addresses.
 */
export async function submitForm({ form, body, config, repo = null, send, submittedAt = new Date() }) {
  const { data, to } = check(form, body);
  const pdf = await form.handler.buildPdf(form, data, submittedAt);
  const pdfSha256 = createHash('sha256').update(pdf).digest('hex');
  const message = { ...form.handler.message(form, data), to };

  let submission = null;
  if (repo) {
    const { tail, data: stored } = form.handler.record(form, data);
    submission = await repo.createSubmission({
      formId: form.def.id,
      formVersion: form.def.version || 1,
      templateSha256: form.templateSha256,
      tail,
      status: 'submitted',
      data: stored,
      pdfSha256,
    });
  }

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
      action,
      entityType: 'submission',
      entityId: submission.id,
      details: { formId: form.def.id, recipients: to.length, pdfSha256 },
    });
  }

  return {
    status: result.error ? 502 : 200,
    body: { ...result, pdfSha256, submissionId: submission?.id ?? null, pdfBase64: pdf.toString('base64') },
  };
}
