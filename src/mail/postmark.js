const POSTMARK_URL = 'https://api.postmarkapp.com/email';
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export function isValidEmail(address) {
  return typeof address === 'string' && EMAIL_RE.test(address.trim());
}

/**
 * Merge user-entered recipients with the optional default recipient, de-duplicated
 * case-insensitively. `includeDefault` lets the user opt out of the default copy.
 */
export function resolveRecipients({ recipients = [], defaultRecipient = '', includeDefault = true }) {
  const list = (Array.isArray(recipients) ? recipients : String(recipients).split(/[,;\s]+/))
    .map((r) => String(r).trim())
    .filter(Boolean);
  if (includeDefault && defaultRecipient) list.push(defaultRecipient);

  const seen = new Set();
  const out = [];
  for (const r of list) {
    const key = r.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  const invalid = out.filter((r) => !isValidEmail(r));
  if (invalid.length) {
    const err = new Error(`Invalid recipient address: ${invalid.join(', ')}`);
    err.status = 400;
    throw err;
  }
  if (!out.length) {
    const err = new Error('At least one recipient is required');
    err.status = 400;
    throw err;
  }
  return out;
}

export function buildPostmarkPayload({ from, to, subject, textBody, filename, pdfBytes, messageStream }) {
  return {
    From: from,
    To: to.join(', '),
    Subject: subject,
    TextBody: textBody,
    MessageStream: messageStream || 'outbound',
    Attachments: [
      {
        Name: filename,
        Content: Buffer.from(pdfBytes).toString('base64'),
        ContentType: 'application/pdf',
      },
    ],
  };
}

/**
 * Send a PDF via Postmark. In dry-run mode nothing leaves the process; the
 * would-be payload summary is returned instead.
 */
export async function sendPdfMail(mailConfig, { dryRun, fetchImpl = globalThis.fetch, logger = console }, message) {
  const payload = buildPostmarkPayload({ ...message, from: mailConfig.from, messageStream: mailConfig.messageStream });

  if (dryRun) {
    logger.info?.(
      `[DRY_RUN] would email "${payload.Subject}" to ${payload.To} with ${message.filename} (${message.pdfBytes.length} bytes)`,
    );
    return { dryRun: true, to: message.to, messageId: null };
  }

  if (!mailConfig.postmarkToken) throw new Error('POSTMARK_SERVER_TOKEN is not set');
  if (!mailConfig.from) throw new Error('MAIL_FROM is not set');

  const res = await fetchImpl(POSTMARK_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': mailConfig.postmarkToken,
    },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || (body.ErrorCode && body.ErrorCode !== 0)) {
    const err = new Error(`Postmark send failed (${res.status}): ${body.Message || 'unknown error'}`);
    err.status = 502;
    throw err;
  }
  return { dryRun: false, to: message.to, messageId: body.MessageID || null };
}
