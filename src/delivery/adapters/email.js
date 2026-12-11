import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_DELIVERY_RECIPIENTS, sendMail, validateRecipients } from '../../mail/deliver.js';
import { DeliveryError } from '../errors.js';

const MAX_EMAIL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const NON_RETRYABLE_MAIL_RE = /^(?:postmark (?:10|300|403|406|412|413|1235|1236)|smtp auth):/;

export const EMAIL_ADAPTER_META = Object.freeze({
  id: 'email',
  label: 'Email Recipients',
  description: 'Deliver signed PDFs or batch ZIP + manifest.csv via configured SMTP or Postmark.',
  requiresSecret: false,
});

export function validateEmailConfig(raw = {}) {
  const { to, errors } = validateRecipients(raw.to, { required: true, max: MAX_DELIVERY_RECIPIENTS });
  if (errors.length) {
    throw Object.assign(new Error(`Invalid email recipients: ${errors.join(', ')}`), { status: 400, expose: true });
  }
  const subjectPrefix = String(raw.subjectPrefix ?? '').trim().slice(0, 80);
  const attachPdf = raw.attachPdf !== false;
  const includeSummary = raw.includeSummary !== false;
  return {
    to,
    subjectPrefix,
    attachPdf,
    includeSummary,
  };
}

export async function deliverEmail({ destination, artifacts, config, send = sendMail }) {
  const cfg = destination.config || {};
  const to = Array.isArray(cfg.to) ? cfg.to : [];
  if (!to.length) {
    throw new DeliveryError('Email destination has no recipients configured', { retryable: false, code: 'missing_recipients' });
  }

  const subject = cfg.subjectPrefix ? `${cfg.subjectPrefix} ${artifacts.subject}` : artifacts.subject;
  const attachments = cfg.attachPdf === false ? [] : artifacts.attachments || [];
  const totalBytes = attachments.reduce((sum, a) => sum + (a.content?.length || 0), 0);
  if (totalBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
    throw new DeliveryError(`Attachment total (${Math.round(totalBytes / 1048576)} MB) exceeds 20 MB email limit`, {
      retryable: false,
      code: 'attachment_too_large',
    });
  }

  const text =
    cfg.includeSummary === false
      ? `Delivered event ${artifacts.eventType} from Ready 4 Forms.`
      : artifacts.summaryText;

  if (config.dryRun) {
    const dir = path.join(config.outDir || 'out', 'delivery');
    await fs.mkdir(dir, { recursive: true });
    for (const att of attachments) {
      const safeName = path.basename(att.filename).replace(/[^A-Za-z0-9._-]+/g, '_');
      await fs.writeFile(path.join(dir, `${artifacts.payload?.eventId || 'job'}-${safeName}`), att.content);
    }
    return {
      ok: true,
      dryRun: true,
      responseStatus: 200,
      externalId: 'dry-run',
    };
  }

  if (Array.isArray(config.missing) && config.missing.length) {
    throw new DeliveryError(`Mail transport is not configured (${config.missing.join(', ')})`, {
      retryable: false,
      code: 'mail_not_configured',
    });
  }

  try {
    const res = await send(config, { to, subject, text, attachments }, attachments[0]?.content);
    return {
      ok: true,
      dryRun: false,
      responseStatus: 200,
      externalId: res?.id ? String(res.id) : null,
    };
  } catch (err) {
    const msg = String(err?.message || 'Email delivery failed');
    const retryable = !NON_RETRYABLE_MAIL_RE.test(msg);
    throw new DeliveryError(msg, { retryable, code: 'email_send_failed' });
  }
}
