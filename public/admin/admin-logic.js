// Pure validation and response-parsing helpers shared by /admin/admin.js and Node tests. No DOM access.

export const ADMIN_USER_ROLES = Object.freeze(['pilot', 'mechanic', 'viewer', 'admin']);
export const SELF_REGISTRATION_ROLES = Object.freeze(['viewer', 'pilot', 'mechanic']);
export const ADMIN_PASSWORD_MIN_LENGTH = 10;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PIN_RE = /^\d{4,8}$/;

/**
 * Validate and normalize the Create User form payload before submitting to POST /api/admin/users.
 */
export function validateCreateUserInput({ email, displayName, role = 'pilot', password, pin } = {}) {
  const cleanEmail = String(email ?? '').trim();
  if (!EMAIL_RE.test(cleanEmail)) {
    return { ok: false, field: 'uEmail', message: 'Enter a valid email address.' };
  }

  const cleanName = String(displayName ?? '').trim();
  if (!cleanName || cleanName.length > 80) {
    return { ok: false, field: 'uName', message: 'Display name must be 1–80 characters.' };
  }

  if (!ADMIN_USER_ROLES.includes(role)) {
    return { ok: false, field: 'uRole', message: `Role must be one of: ${ADMIN_USER_ROLES.join(', ')}.` };
  }

  const rawPassword = typeof password === 'string' ? password : '';
  if (rawPassword.length < ADMIN_PASSWORD_MIN_LENGTH) {
    return {
      ok: false,
      field: 'uPassword',
      message: `Password must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters.`,
    };
  }

  const cleanPin = pin === undefined || pin === null ? '' : String(pin).trim();
  if (cleanPin !== '' && !PIN_RE.test(cleanPin)) {
    return {
      ok: false,
      field: 'uPin',
      message: 'Signing PIN must be 4–8 numeric digits (or leave blank).',
    };
  }

  return {
    ok: true,
    value: {
      email: cleanEmail,
      displayName: cleanName,
      role,
      password: rawPassword,
      ...(cleanPin ? { pin: cleanPin } : {}),
    },
  };
}

/**
 * Validate the in-page Reset Password modal input.
 */
export function validateResetPasswordInput(password) {
  const raw = typeof password === 'string' ? password : '';
  if (raw.length < ADMIN_PASSWORD_MIN_LENGTH) {
    return {
      ok: false,
      field: 'modalPassword',
      message: `Password must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters.`,
    };
  }
  return { ok: true, value: raw };
}

/**
 * Validate the in-page Reset PIN modal input (non-empty 4–8 numeric digits).
 */
export function validateResetPinInput(pin) {
  const cleanPin = pin === undefined || pin === null ? '' : String(pin).trim();
  if (!PIN_RE.test(cleanPin)) {
    return { ok: false, field: 'modalPin', message: 'Signing PIN must be 4–8 numeric digits.' };
  }
  return { ok: true, value: cleanPin };
}

/**
 * Validate admin self-registration settings before PATCH /api/admin/settings.
 */
export function validateSelfRegistrationSettingsInput({ enabled, defaultRole } = {}) {
  if (typeof enabled !== 'boolean') {
    return { ok: false, field: 'selfRegEnabled', message: 'Self-registration toggle must be a boolean.' };
  }
  const cleanRole = typeof defaultRole === 'string' ? defaultRole.trim().toLowerCase() : '';
  if (cleanRole === 'admin') {
    return { ok: false, field: 'selfRegDefaultRole', message: 'Admin role cannot be assigned via self-registration.' };
  }
  if (!SELF_REGISTRATION_ROLES.includes(cleanRole)) {
    return {
      ok: false,
      field: 'selfRegDefaultRole',
      message: `Default role must be one of: ${SELF_REGISTRATION_ROLES.join(', ')}.`,
    };
  }
  return { ok: true, value: { enabled, defaultRole: cleanRole } };
}

/**
 * Safely read and parse an HTTP fetch response without throwing on non-JSON (e.g. proxy HTML) bodies.
 */
export async function parseApiResponse(res) {
  const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
  let text = '';
  try {
    text = await res.text();
  } catch {
    return { ok: Boolean(res.ok), status: res.status, contentType, data: null, isJson: false };
  }
  try {
    const data = JSON.parse(text);
    const isObject = Boolean(data && typeof data === 'object');
    return { ok: Boolean(res.ok), status: res.status, contentType, data: isObject ? data : null, isJson: isObject };
  } catch {
    return { ok: Boolean(res.ok), status: res.status, contentType, data: null, isJson: false };
  }
}

/**
 * Build a clear user-facing error message from a parsed API response.
 */
export function formatAdminApiError(parsed, fallback = 'Request failed') {
  if (parsed?.isJson && parsed.data && typeof parsed.data.error === 'string' && parsed.data.error.trim()) {
    return parsed.data.error;
  }
  const status = parsed?.status ?? 0;
  if (!parsed?.isJson) {
    return `Received an unexpected non-JSON response (HTTP ${status}). Your session or upstream access proxy may have expired — reload this page and sign in again.`;
  }
  return `${fallback} (HTTP ${status})`;
}
