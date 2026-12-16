// Pure validation and response-parsing helpers shared by /admin/admin.js and Node tests. No DOM access.

export const ADMIN_USER_ROLES = Object.freeze(['pilot', 'mechanic', 'viewer', 'admin']);
export const SELF_REGISTRATION_ROLES = Object.freeze(['viewer', 'pilot', 'mechanic']);
export const ADMIN_PASSWORD_MIN_LENGTH = 10;
export const ROLE_SLUG_RE = /^[a-z][a-z0-9_-]{0,39}$/;
export const MAX_ROLE_LABEL_LENGTH = 60;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PIN_RE = /^\d{4,8}$/;

export function slugifyRoleLabel(label) {
  const cleaned = String(label ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!cleaned) return '';
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `r-${cleaned}`;
  return prefixed.slice(0, 40).replace(/[-_]+$/g, '');
}

function validateRoleLabelInput(label, field) {
  const clean = typeof label === 'string' ? label.trim() : '';
  if (!clean || clean.length > MAX_ROLE_LABEL_LENGTH) {
    return { ok: false, field, message: `Role name must be 1–${MAX_ROLE_LABEL_LENGTH} characters.` };
  }
  if (/[\x00-\x1f\x7f]/.test(clean)) {
    return { ok: false, field, message: 'Role name cannot contain control characters.' };
  }
  return { ok: true, value: clean };
}

export function validateCreateRoleInput({ label, slug, canSign = true } = {}, existingSlugs = []) {
  const labelCheck = validateRoleLabelInput(label, 'rLabel');
  if (!labelCheck.ok) return labelCheck;
  const rawSlug = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
  const cleanSlug = rawSlug || slugifyRoleLabel(labelCheck.value);
  if (!ROLE_SLUG_RE.test(cleanSlug)) {
    return {
      ok: false,
      field: 'rSlug',
      message: 'Role slug must start with a–z and contain only a–z, 0–9, hyphens, or underscores (max 40 chars).',
    };
  }
  if (Array.isArray(existingSlugs) && existingSlugs.includes(cleanSlug)) {
    return { ok: false, field: 'rSlug', message: `Role "${cleanSlug}" already exists.` };
  }
  return {
    ok: true,
    value: { label: labelCheck.value, slug: cleanSlug, canSign: Boolean(canSign) },
  };
}

export function validateUpdateRoleInput({ label, newSlug, canSign = true, currentSlug = '' } = {}, existingSlugs = []) {
  const labelCheck = validateRoleLabelInput(label, 'modalRoleLabel');
  if (!labelCheck.ok) return labelCheck;
  const cleanSlug = typeof newSlug === 'string' ? newSlug.trim().toLowerCase() : '';
  if (!ROLE_SLUG_RE.test(cleanSlug)) {
    return {
      ok: false,
      field: 'modalRoleSlug',
      message: 'Role slug must start with a–z and contain only a–z, 0–9, hyphens, or underscores (max 40 chars).',
    };
  }
  if (cleanSlug !== currentSlug && Array.isArray(existingSlugs) && existingSlugs.includes(cleanSlug)) {
    return { ok: false, field: 'modalRoleSlug', message: `Role "${cleanSlug}" already exists.` };
  }
  return {
    ok: true,
    value: { label: labelCheck.value, newSlug: cleanSlug, canSign: Boolean(canSign) },
  };
}

/**
 * Validate and normalize the Create User form payload before submitting to POST /api/admin/users.
 */
export function validateCreateUserInput({ email, displayName, role, password, pin } = {}, allowedRoles = ADMIN_USER_ROLES) {
  const allowed = Array.isArray(allowedRoles) && allowedRoles.length ? allowedRoles : ADMIN_USER_ROLES;
  const resolvedRole =
    role === undefined
      ? allowed.includes('pilot')
        ? 'pilot'
        : allowed[0]
      : typeof role === 'string'
        ? role.trim().toLowerCase()
        : '';
  const cleanEmail = String(email ?? '').trim();
  if (!EMAIL_RE.test(cleanEmail)) {
    return { ok: false, field: 'uEmail', message: 'Enter a valid email address.' };
  }

  const cleanName = String(displayName ?? '').trim();
  if (!cleanName || cleanName.length > 80) {
    return { ok: false, field: 'uName', message: 'Display name must be 1–80 characters.' };
  }

  if (!allowed.includes(resolvedRole)) {
    return { ok: false, field: 'uRole', message: `Role must be one of: ${allowed.join(', ')}.` };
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
      role: resolvedRole,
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
export function validateSelfRegistrationSettingsInput({ enabled, defaultRole } = {}, allowedRoles = SELF_REGISTRATION_ROLES) {
  const allowed = (Array.isArray(allowedRoles) && allowedRoles.length ? allowedRoles : SELF_REGISTRATION_ROLES).filter(
    (r) => r !== 'admin',
  );
  if (typeof enabled !== 'boolean') {
    return { ok: false, field: 'selfRegEnabled', message: 'Self-registration toggle must be a boolean.' };
  }
  const cleanRole = typeof defaultRole === 'string' ? defaultRole.trim().toLowerCase() : '';
  if (cleanRole === 'admin') {
    return { ok: false, field: 'selfRegDefaultRole', message: 'Admin role cannot be assigned via self-registration.' };
  }
  if (!allowed.includes(cleanRole)) {
    return {
      ok: false,
      field: 'selfRegDefaultRole',
      message: `Default role must be one of: ${allowed.join(', ')}.`,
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

export const DEFAULT_AGENT_SCOPES = Object.freeze([
  'bot:read',
  'batch:read',
  'batch:prepare',
  'batch:download',
  'records:read',
  'forms:read',
  'forms:write',
]);
export const DEFAULT_AGENT_READ_SCOPES = Object.freeze(['records:read', 'forms:read', 'batch:read', 'bot:read']);

/**
 * Validate admin agent-invite inputs before submitting to POST /api/admin/agent-invites.
 */
export function validateCreateInviteInput({ label, ttlMinutes = 15, scopes, userId } = {}) {
  const cleanLabel = String(label ?? '').trim() || 'AI Agent';
  if (cleanLabel.length > 80) {
    return { ok: false, field: 'invLabel', message: 'Invite label must be 1–80 characters.' };
  }

  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) {
    return { ok: false, field: 'invUser', message: 'Select an active user for the agent token.' };
  }

  const ttl = Number(ttlMinutes);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440) {
    return { ok: false, field: 'invTtl', message: 'Invite expiry must be between 1 and 1440 minutes.' };
  }

  const cleanScopes = Array.isArray(scopes) ? [...new Set(scopes.map((s) => String(s).trim()).filter(Boolean))] : [];
  if (!cleanScopes.length) {
    return { ok: false, field: 'invScopes', message: 'Select at least one scope for the agent invite.' };
  }

  return {
    ok: true,
    value: {
      label: cleanLabel,
      userId: uid,
      ttlMinutes: ttl,
      scopes: cleanScopes,
    },
  };
}

/**
 * Derive pill label, style kind, and detail text for an agent invite row.
 */
export function formatInviteStatus(invite, nowMs = Date.now()) {
  if (invite?.revokedAt) {
    return { status: 'revoked', label: 'Revoked', kind: 'red' };
  }
  if (invite?.consumedAt) {
    return { status: 'consumed', label: 'Redeemed', kind: 'green' };
  }
  if (invite?.expiresAt && new Date(invite.expiresAt).getTime() <= nowMs) {
    return { status: 'expired', label: 'Expired', kind: '' };
  }
  return { status: 'pending', label: 'Pending', kind: 'amber' };
}

/**
 * Format enrolled 2FA methods for the Admin users table.
 */
export function formatUserMfaBadges(user) {
  if (!user?.mfaEnabled) return [{ label: 'Not set', kind: 'amber' }];
  const methods = Array.isArray(user.mfaMethods) && user.mfaMethods.length ? user.mfaMethods : ['totp'];
  return methods.map((m) => ({
    label: m === 'email' ? 'EMAIL' : m === 'passkey' ? 'PASSKEY' : 'TOTP',
    kind: 'green',
  }));
}

/**
 * Validate admin-to-user web MFA reset modal inputs before POST /api/admin/users/:id/reset-mfa.
 */
export function validateAdminResetMfaInput({ reason, currentPassword, method, code } = {}) {
  const cleanReason = String(reason ?? '').trim();
  if (cleanReason.length < 10 || cleanReason.length > 300) {
    return {
      ok: false,
      field: 'modalMfaReason',
      message: 'Enter an audit reason between 10 and 300 characters.',
    };
  }
  const rawPw = typeof currentPassword === 'string' ? currentPassword : '';
  if (!rawPw) {
    return { ok: false, field: 'modalActorPassword', message: 'Enter your current administrator password.' };
  }
  const cleanMethod = String(method || 'totp').trim().toLowerCase();
  if (!['email', 'totp', 'passkey'].includes(cleanMethod)) {
    return { ok: false, field: 'modalActorMfaMethod', message: 'Select a valid 2FA verification method.' };
  }
  if (cleanMethod !== 'passkey') {
    const cleanCode = String(code ?? '')
      .trim()
      .replace(/[\s-]+/g, '');
    if (!/^\d{6}$/.test(cleanCode)) {
      return { ok: false, field: 'modalActorMfaCode', message: 'Enter your 6-digit verification code.' };
    }
    return { ok: true, value: { reason: cleanReason, currentPassword: rawPw, method: cleanMethod, code: cleanCode } };
  }
  return { ok: true, value: { reason: cleanReason, currentPassword: rawPw, method: cleanMethod } };
}
