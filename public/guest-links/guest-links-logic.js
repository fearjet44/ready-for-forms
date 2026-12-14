const EMAIL_RE = /^[^\s@,;<>"]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

export const TTL_PRESETS = Object.freeze([
  { hours: 1, label: '1 hour' },
  { hours: 24, label: '24 hours (1 day)' },
  { hours: 72, label: '72 hours (3 days)' },
  { hours: 168, label: '7 days' },
  { hours: 720, label: '30 days' },
]);

export function guestStatusPillKind(status) {
  if (status === 'pending') return 'amber';
  if (status === 'consumed') return 'green';
  if (status === 'revoked' || status === 'expired') return 'red';
  return '';
}

export function guestStatusLabel(status) {
  if (status === 'pending') return 'Pending';
  if (status === 'consumed') return 'Completed';
  if (status === 'revoked') return 'Revoked';
  if (status === 'expired') return 'Expired';
  return String(status || 'Unknown');
}

export function validateGuestInviteForm({
  formId,
  recipientName = '',
  recipientEmail = '',
  requireEmailCode = false,
  sendEmail = false,
  ttlHours = 72,
  serialLine = '',
  prefill = {},
  lockedFields = [],
}) {
  const cleanFormId = String(formId || '').trim();
  if (!cleanFormId) {
    return { ok: false, field: 'guestFormSelect', message: 'Select an opt-in form first.' };
  }
  const cleanName = String(recipientName || '').trim();
  if (cleanName.length > 120) {
    return { ok: false, field: 'guestRecipientName', message: 'Recipient name must be 120 characters or fewer.' };
  }
  const cleanEmail = String(recipientEmail || '').trim();
  if (cleanEmail && (!EMAIL_RE.test(cleanEmail) || cleanEmail.length > 254)) {
    return { ok: false, field: 'guestRecipientEmail', message: 'Enter a valid recipient email address.' };
  }
  if ((requireEmailCode || sendEmail) && !cleanEmail) {
    return {
      ok: false,
      field: 'guestRecipientEmail',
      message: 'Recipient email is required when emailing the link or requiring an email verification code.',
    };
  }
  const hours = Number(ttlHours);
  if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
    return { ok: false, field: 'guestTtlHours', message: 'Expiration must be between 1 hour and 30 days.' };
  }
  const cleanPrefill = {};
  for (const [k, v] of Object.entries(prefill || {})) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'boolean') {
      if (v) cleanPrefill[k] = true;
    } else if (String(v).trim() !== '') {
      cleanPrefill[k] = String(v).trim();
    }
  }
  const cleanLocked = [...new Set((lockedFields || []).map((k) => String(k || '').trim()).filter(Boolean))];
  const cleanSerialLine = String(serialLine || '').trim() || null;

  return {
    ok: true,
    value: {
      formId: cleanFormId,
      recipientName: cleanName || null,
      recipientEmail: cleanEmail || null,
      requireEmailCode: Boolean(requireEmailCode),
      sendEmail: Boolean(sendEmail),
      ttlHours: Math.round(hours),
      ...(cleanSerialLine ? { serialLine: cleanSerialLine } : {}),
      prefill: cleanPrefill,
      lockedFields: cleanLocked,
    },
  };
}
