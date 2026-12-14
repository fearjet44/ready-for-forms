export function extractGuestToken(pathname) {
  const m = /^\/guest\/([^/]+)\/?$/.exec(String(pathname || ''));
  return m ? decodeURIComponent(m[1]) : '';
}

export function describeGuestTerminalState(status, body = {}) {
  const code = body?.code || '';
  if (status === 409 || code === 'invite_consumed') {
    const when = body?.completedAt ? ` on ${new Date(body.completedAt).toLocaleString()}` : '';
    return {
      kind: 'completed',
      badge: 'Already Completed',
      badgeClass: 'pill green',
      title: 'This form has already been signed',
      message: `This one-time signing link was completed${when}. For security and privacy, completed records cannot be reopened from this link.`,
    };
  }
  if (code === 'invite_revoked') {
    return {
      kind: 'revoked',
      badge: 'Link Revoked',
      badgeClass: 'pill red',
      title: 'This signing link is no longer active',
      message: 'The sender revoked this one-time signing link. Please contact them if you need a new link.',
    };
  }
  if (code === 'invite_expired') {
    return {
      kind: 'expired',
      badge: 'Link Expired',
      badgeClass: 'pill red',
      title: 'This signing link has expired',
      message: 'One-time signing links expire automatically. Please ask the sender to generate a fresh link.',
    };
  }
  if (code === 'guest_signing_disabled' || code === 'form_inactive') {
    return {
      kind: 'disabled',
      badge: 'Unavailable',
      badgeClass: 'pill amber',
      title: 'Guest signing is currently unavailable for this form',
      message: body?.error || 'This form is not accepting guest signatures right now. Please contact the sender.',
    };
  }
  return {
    kind: 'invalid',
    badge: 'Invalid Link',
    badgeClass: 'pill red',
    title: 'Signing link not found',
    message: body?.error || 'Check that you opened the full link provided by the sender.',
  };
}

export function validateGuestSignSubmission({
  signerName = '',
  intentConfirmed = false,
  requireEmailCode = false,
  emailCode = '',
  signatureField = null,
  values = {},
}) {
  const cleanName = String(signerName || '').trim();
  if (cleanName.length < 2) {
    return { ok: false, field: 'guestSignerName', message: 'Enter your full name to sign this form.' };
  }
  if (requireEmailCode && !/^\d{6}$/.test(String(emailCode || '').trim())) {
    return { ok: false, field: 'guestEmailCode', message: 'Enter the 6-digit verification code sent to your email.' };
  }
  if (signatureField && !values[signatureField]) {
    return { ok: false, field: `f_${signatureField}`, message: 'Please draw or upload your signature before submitting.' };
  }
  if (!intentConfirmed) {
    return { ok: false, field: 'guestIntentConfirm', message: 'Check the electronic signature attestation box before submitting.' };
  }
  return {
    ok: true,
    signerName: cleanName,
    emailCode: requireEmailCode ? String(emailCode || '').trim() : undefined,
  };
}
