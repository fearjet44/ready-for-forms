// Pure validation helpers shared by /login.js and Node tests. No DOM access.

export const LOGIN_PASSWORD_MIN_LENGTH = 10;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PIN_RE = /^\d{4,8}$/;

/**
 * Validate and normalize self-registration form fields before POST /api/auth/register.
 */
export function validateRegisterInput({ email, displayName, password, confirmPassword, pin } = {}) {
  const cleanEmail = String(email ?? '').trim();
  if (!EMAIL_RE.test(cleanEmail)) {
    return { ok: false, field: 'regEmail', message: 'Enter a valid email address.' };
  }

  const cleanName = String(displayName ?? '').trim();
  if (!cleanName || cleanName.length > 80) {
    return { ok: false, field: 'regName', message: 'Display name must be 1–80 characters.' };
  }

  const rawPassword = typeof password === 'string' ? password : '';
  if (rawPassword.length < LOGIN_PASSWORD_MIN_LENGTH) {
    return {
      ok: false,
      field: 'regPassword',
      message: `Password must be at least ${LOGIN_PASSWORD_MIN_LENGTH} characters.`,
    };
  }

  const rawConfirm = typeof confirmPassword === 'string' ? confirmPassword : '';
  if (rawPassword !== rawConfirm) {
    return { ok: false, field: 'regPasswordConfirm', message: 'Passwords do not match.' };
  }

  const cleanPin = pin === undefined || pin === null ? '' : String(pin).trim();
  if (cleanPin !== '' && !PIN_RE.test(cleanPin)) {
    return {
      ok: false,
      field: 'regPin',
      message: 'Signing PIN must be 4–8 numeric digits (or leave blank).',
    };
  }

  return {
    ok: true,
    value: {
      email: cleanEmail,
      displayName: cleanName,
      password: rawPassword,
      ...(cleanPin ? { pin: cleanPin } : {}),
    },
  };
}
