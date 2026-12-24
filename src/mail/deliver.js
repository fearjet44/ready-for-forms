import fs from 'node:fs/promises';
import path from 'node:path';
import nodemailer from 'nodemailer';

const EMAIL = /^[^\s@,;<>"]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export const MAX_RECIPIENTS = 5;
export const MAX_DELIVERY_RECIPIENTS = 10;
export const RECIPIENTS_ERROR = `email to (one or more valid addresses, max ${MAX_RECIPIENTS})`;

export const parseEmails = (s) =>
  (Array.isArray(s) ? s : String(s || '').split(/[,;\s]+/)).map((x) => String(x).trim()).filter(Boolean);

/** "Email to": blank is allowed (download only); otherwise 1-max valid addresses. */
export function validateRecipients(raw, { required = false, max = MAX_RECIPIENTS } = {}) {
  const to = parseEmails(raw);
  const errors = [];
  if (to.length > max || to.some((x) => !EMAIL.test(x) || x.length > 254)) {
    errors.push(max === MAX_RECIPIENTS ? RECIPIENTS_ERROR : `email to (one or more valid addresses, max ${max})`);
  } else if (required && to.length === 0) errors.push('email to');
  return { to, errors };
}

// Postmark API error codes -> non-PII messages (https://postmarkapp.com/developer/api/overview#error-codes)
export const POSTMARK_ERRORS = {
  10: 'Postmark rejected the server token (check POSTMARK_SERVER_TOKEN)',
  300: 'Invalid email request (check the Email to / From addresses)',
  403: 'Invalid request field (check MAIL_FROM)',
  406: 'A recipient is inactive in Postmark (bounced or unsubscribed)',
  412: 'Postmark account pending approval: recipients must be on the sender domain until approved',
  413: 'Postmark account is not approved to send email',
  1235: 'Postmark message stream not found on this server (check POSTMARK_MESSAGE_STREAM)',
  1236: 'Sending is not supported for this Postmark stream type (use the Transactional stream)',
};

export class MailError extends Error {}

function normalizeAttachments(attachments, filename, pdf) {
  if (Array.isArray(attachments)) {
    return attachments.map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.content),
      contentType: a.contentType || 'application/octet-stream',
    }));
  }
  if (pdf != null && filename) {
    return [{ filename, content: Buffer.from(pdf), contentType: 'application/pdf' }];
  }
  return [];
}

export async function sendPostmark(cfg, { to, bcc, subject, text, filename, pdf, attachments }) {
  const items = normalizeAttachments(attachments, filename, pdf);
  const r = await fetch('https://api.postmarkapp.com/email', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Postmark-Server-Token': cfg.postmarkToken },
    body: JSON.stringify({
      From: cfg.mailFrom,
      To: to.join(', '),
      ...(bcc && bcc.length ? { Bcc: bcc.join(', ') } : {}),
      Subject: subject,
      TextBody: text,
      MessageStream: cfg.postmarkStream,
      ...(items.length
        ? {
            Attachments: items.map((a) => ({
              Name: a.filename,
              Content: a.content.toString('base64'),
              ContentType: a.contentType,
            })),
          }
        : {}),
    }),
  });
  let j = {};
  try {
    j = await r.json();
  } catch {
    // Non-JSON response body: j stays {} and the error path below uses the HTTP status.
  }
  if (r.ok && (j.ErrorCode === 0 || j.ErrorCode === undefined)) return { id: j.MessageID };
  const code = j.ErrorCode ?? r.status;
  throw new MailError(`postmark ${code}: ${POSTMARK_ERRORS[code] || 'send failed (HTTP ' + r.status + ')'}`);
}

function mapSmtpError(err) {
  const code = String(err?.code || '').toUpperCase();
  const status = Number.isInteger(err?.responseCode) ? err.responseCode : null;
  if (code === 'EAUTH' || status === 535 || status === 534 || status === 530) {
    return new MailError('smtp auth: SMTP authentication failed (check SMTP_USER / SMTP_PASS)');
  }
  if (code === 'ECONNECTION' || code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH') {
    return new MailError(`smtp ${code.toLowerCase()}: could not connect to SMTP server (check SMTP_HOST / SMTP_PORT)`);
  }
  if (code === 'ESOCKET' || /cert|tls|ssl|self[- ]signed/i.test(`${code} ${err?.message || ''}`)) {
    return new MailError('smtp tls: SMTP TLS handshake failed (check SMTP_SECURE / SMTP_TLS_REJECT_UNAUTHORIZED)');
  }
  if (status) {
    return new MailError(`smtp ${status}: SMTP server rejected the message (code ${status})`);
  }
  return new MailError('smtp error: SMTP send failed');
}

export async function sendSmtp(cfg, { to, bcc, subject, text, filename, pdf, attachments }) {
  const items = normalizeAttachments(attachments, filename, pdf);
  const transport = nodemailer.createTransport({
    host: cfg.smtp.host,
    port: cfg.smtp.port,
    secure: cfg.smtp.secure,
    ...(cfg.smtp.user ? { auth: { user: cfg.smtp.user, pass: cfg.smtp.pass } } : {}),
    tls: { rejectUnauthorized: cfg.smtp.rejectUnauthorized },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  try {
    const info = await transport.sendMail({
      from: cfg.mailFrom,
      to: to.join(', '),
      ...(bcc && bcc.length ? { bcc: bcc.join(', ') } : {}),
      subject,
      text,
      attachments: items.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType })),
    });
    return { id: info.messageId };
  } catch (err) {
    throw mapSmtpError(err);
  } finally {
    transport.close();
  }
}

export async function sendMail(cfg, message, pdf) {
  const bcc = !message?.skipBcc && cfg.mailBcc ? cfg.mailBcc.split(/[,;\s]+/).filter(Boolean) : undefined;
  if (cfg.mailProvider === 'smtp') return sendSmtp(cfg, { ...message, bcc, pdf });
  return sendPostmark(cfg, { ...message, bcc, pdf });
}

/**
 * Deliver a rendered PDF. `message` is { to, subject, text, filename }.
 * Returns { subject, filename, emailed?, dryRun?, wouldEmail?, file?, error? }; the caller always
 * returns the PDF itself to the browser for download.
 */
export async function deliver(cfg, message, pdf, send = sendMail) {
  const res = { subject: message.subject, filename: message.filename };
  if (cfg.dryRun) {
    await fs.mkdir(cfg.outDir, { recursive: true });
    res.file = path.join(cfg.outDir, path.basename(res.filename));
    await fs.writeFile(res.file, pdf);
    return { ...res, dryRun: true, wouldEmail: message.to };
  }
  if (message.to.length === 0) return { ...res, emailed: [] }; // download-only
  if (cfg.missing.length) return { ...res, error: 'Mail not configured on server; PDF not sent. Use Download PDF.' };
  try {
    await send(cfg, message, pdf);
    return { ...res, emailed: message.to };
  } catch (e) {
    console.error('mail failed:', e.message); // provider code + generic text only; no addresses/names
    const why = e instanceof MailError ? ' (' + e.message.replace(/^(?:postmark \d+|smtp [^\s:]+): /, '') + ')' : '';
    return { ...res, error: `Email failed${why}; PDF not sent. Use Download PDF and send it manually.` };
  }
}
