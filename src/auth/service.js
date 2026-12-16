import { parseCookies } from '../http.js';
import { sendMail } from '../mail/deliver.js';
import { SELF_REGISTRATION_ROLES, USER_ROLES } from '../storage/repository.js';
import {
  API_TOKEN_SCOPES,
  BOT_LISTENER_SCOPES,
  apiTokenPrefix,
  DUMMY_HASH,
  eq,
  generateApiToken,
  generatePasswordResetToken,
  generateSessionToken,
  hashPassword,
  hashPin,
  hashToken,
  PASSWORD_MIN_LENGTH,
  validatePin,
  verifyPassword,
  verifyPin,
} from './crypto.js';
import {
  buildOtpauthUri,
  decryptMfaSecret,
  encryptMfaSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  verifyTotp,
} from './mfa.js';
import { qrToDataUrl } from './qr.js';

export const SESSION_COOKIE = 'r4f_session';
const SELF_REG_SETTING_KEY = 'auth.self_registration';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BEARER_RE = /^Bearer\s+(\S+)$/i;
const SESSION_TOUCH_MS = 300_000;
const TOKEN_TOUCH_MS = 60_000;
const isSigningRole = (role) => role === 'pilot' || role === 'mechanic' || role === 'admin';

const httpError = (status, message, code, extra = {}) =>
  Object.assign(new Error(message), { status, expose: true, ...(code ? { code } : {}), ...extra });

/**
 * Core authentication, user lifecycle, session management, and scoped API token service.
 */
export function createAuthService({ repo, config, clock = () => new Date() }) {
  const sessionHours = () => config.auth?.sessionHours || 12;
  const mfaPendingMinutes = () => config.auth?.mfaPendingMinutes || 10;
  const passwordResetMinutes = () => config.auth?.passwordResetMinutes || 30;
  const pinMaxAttempts = () => config.auth?.pinMaxAttempts || 5;
  const pinLockoutMs = () => (config.auth?.pinLockoutMinutes || 15) * 60_000;
  const batchPinMs = () => (config.auth?.batchPinMinutes || 60) * 60_000;
  let activeClaimToken =
    config.auth?.claimToken && config.auth.claimToken.toLowerCase() !== 'auto' ? config.auth.claimToken : '';

  const setClaimToken = (token) => {
    activeClaimToken = String(token || '').trim();
  };
  const isClaimTokenRequired = async () => Boolean(activeClaimToken) || Boolean(await repo.hasAnyAdminClaimToken());
  const isMfaConfigured = () => Boolean(config.auth?.mfaKey);
  const requireMfaKey = () => {
    if (!config.auth?.mfaKey) {
      throw httpError(503, 'MFA_KEY is not configured on the server', 'mfa_unconfigured');
    }
    return config.auth.mfaKey;
  };

  const isPinLocked = (user, now = clock()) =>
    Boolean(user?.pinLockedUntil && new Date(user.pinLockedUntil).getTime() > now.getTime());

  const isBatchPinValid = (session, user, now = clock()) =>
    Boolean(
      session?.batchPinVerifiedAt &&
        user?.hasPin &&
        !isPinLocked(user, now) &&
        now.getTime() - new Date(session.batchPinVerifiedAt).getTime() < batchPinMs(),
    );

  async function authenticateRequest(req, { allowPendingMfa = false } = {}) {
    const authHeader = String(req.headers.authorization || '');
    if (/^Bearer\b/i.test(authHeader)) {
      const raw = BEARER_RE.exec(authHeader)?.[1];
      if (!raw) return null;
      const found = await repo.getApiTokenByHash(hashToken(raw));
      if (!found) return null;
      const { token, user } = found;
      const now = clock();
      if (!user.active || token.revokedAt) return null;
      if (token.expiresAt && new Date(token.expiresAt).getTime() <= now.getTime()) return null;
      if (!token.lastUsedAt || now.getTime() - new Date(token.lastUsedAt).getTime() >= TOKEN_TOUCH_MS) {
        await repo.touchApiToken(token.id, now.toISOString());
      }
      return { type: 'token', user, apiToken: token, scopes: token.scopes, mfaPending: false };
    }

    const rawCookie = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!rawCookie) return null;
    const found = await repo.getSessionByTokenHash(hashToken(rawCookie));
    if (!found) return null;
    const { session, user } = found;
    const now = clock();
    if (!user.active || new Date(session.expiresAt).getTime() <= now.getTime()) {
      await repo.deleteSession(session.id);
      return null;
    }
    const mfaPending = Boolean(user.mfaEnabled && !session.mfaVerified);
    if (mfaPending && !allowPendingMfa) return null;
    if (!session.lastSeenAt || now.getTime() - new Date(session.lastSeenAt).getTime() >= SESSION_TOUCH_MS) {
      await repo.touchSession(session.id, now.toISOString());
    }
    return { type: 'session', user, session, mfaPending };
  }

  async function verifyBotToken(rawToken) {
    if (!rawToken) return null;
    const found = await repo.getApiTokenByHash(hashToken(rawToken));
    if (!found) return null;
    const { token, user } = found;
    const now = clock();
    if (!user.active || token.revokedAt) return null;
    if (token.expiresAt && new Date(token.expiresAt).getTime() <= now.getTime()) return null;
    if (!token.scopes.some((s) => BOT_LISTENER_SCOPES.includes(s))) return null;
    if (!token.lastUsedAt || now.getTime() - new Date(token.lastUsedAt).getTime() >= TOKEN_TOUCH_MS) {
      await repo.touchApiToken(token.id, now.toISOString());
    }
    return { user, apiToken: token, scopes: token.scopes };
  }

  async function login({ email, password, userAgent = null, ipAddress = null } = {}) {
    const cleanEmail = String(email ?? '').trim();
    const user = cleanEmail ? await repo.getUserAuthByEmail(cleanEmail) : null;
    const ok = await verifyPassword(String(password ?? ''), user?.passwordHash || DUMMY_HASH);
    if (!user || !user.active || !user.passwordHash || !ok) {
      const reason = !user ? 'unknown_email' : !user.active ? 'inactive' : !user.passwordHash ? 'no_password' : 'bad_password';
      await repo.appendAudit({
        actorUserId: user?.id ?? null,
        action: 'auth.login_failed',
        entityType: 'user',
        entityId: user ? String(user.id) : null,
        details: { reason },
      });
      throw httpError(401, 'Invalid email or password', 'invalid_credentials');
    }

    const now = clock();
    if (user.mfaEnabled) {
      requireMfaKey();
      const maxAge = Math.round(mfaPendingMinutes() * 60);
      const expiresAt = new Date(now.getTime() + maxAge * 1000).toISOString();
      const rawToken = generateSessionToken();
      const session = await repo.createSession({
        tokenSha256: hashToken(rawToken),
        userId: user.id,
        expiresAt,
        userAgent: userAgent ? String(userAgent).slice(0, 200) : null,
        ipAddress: ipAddress ? String(ipAddress).slice(0, 64) : null,
        mfaVerified: false,
      });
      await repo.appendAudit({
        actorUserId: user.id,
        action: 'auth.login_mfa_pending',
        entityType: 'user',
        entityId: String(user.id),
        details: { sessionId: session.id },
      });
      return { token: rawToken, maxAge, session, user, mfaRequired: true };
    }

    const maxAge = Math.round(sessionHours() * 3600);
    const expiresAt = new Date(now.getTime() + maxAge * 1000).toISOString();
    const rawToken = generateSessionToken();
    const session = await repo.createSession({
      tokenSha256: hashToken(rawToken),
      userId: user.id,
      expiresAt,
      userAgent: userAgent ? String(userAgent).slice(0, 200) : null,
      ipAddress: ipAddress ? String(ipAddress).slice(0, 64) : null,
      mfaVerified: false,
    });
    const updatedUser = await repo.updateUser(user.id, { lastLoginAt: now.toISOString() });
    await repo.appendAudit({
      actorUserId: user.id,
      action: 'auth.login',
      entityType: 'user',
      entityId: String(user.id),
      details: { sessionId: session.id },
    });
    return { token: rawToken, maxAge, session, user: updatedUser, mfaRequired: false };
  }

  async function logout(req) {
    const rawCookie = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!rawCookie) return;
    const hash = hashToken(rawCookie);
    const found = await repo.getSessionByTokenHash(hash);
    await repo.deleteSessionByTokenHash(hash);
    if (found) {
      await repo.appendAudit({
        actorUserId: found.user.id,
        action: 'auth.logout',
        entityType: 'user',
        entityId: String(found.user.id),
        details: { sessionId: found.session.id },
      });
    }
  }

  async function changePassword(userId, { currentPassword, newPassword } = {}) {
    const user = await repo.getUserAuth(userId);
    if (!user) throw httpError(404, 'User not found', 'not_found');
    if (!user.passwordHash || !(await verifyPassword(String(currentPassword ?? ''), user.passwordHash))) {
      throw httpError(401, 'Current password is incorrect', 'invalid_credentials');
    }
    if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN_LENGTH) {
      throw httpError(400, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`, 'invalid_password');
    }
    const passwordHash = await hashPassword(newPassword);
    await repo.updateUser(user.id, { passwordHash });
    await repo.appendAudit({
      actorUserId: user.id,
      action: 'user.password_change',
      entityType: 'user',
      entityId: String(user.id),
      details: {},
    });
  }

  async function createUser({ email, displayName, role = 'pilot', password, pin, actorUserId = null } = {}) {
    const hasPinProvided = pin !== undefined && pin !== null && String(pin) !== '';
    const rejectCreate = async (err) => {
      if (actorUserId != null) {
        try {
          await repo.appendAudit({
            actorUserId,
            action: 'user.create_rejected',
            entityType: 'user',
            entityId: null,
            details: {
              reason: err.code || 'unknown',
              status: err.status || 400,
              role: USER_ROLES.includes(role) ? role : 'invalid',
              hasPinProvided,
            },
          });
        } catch {
          // Never mask the primary validation/conflict error if audit append fails.
        }
      }
      throw err;
    };

    const cleanEmail = String(email ?? '').trim();
    if (!EMAIL_RE.test(cleanEmail)) return rejectCreate(httpError(400, 'Enter a valid email address', 'invalid_email'));
    const cleanName = String(displayName ?? '').trim();
    if (!cleanName || cleanName.length > 80) return rejectCreate(httpError(400, 'Display name must be 1–80 characters', 'invalid_name'));
    if (!USER_ROLES.includes(role)) return rejectCreate(httpError(400, `Role must be one of: ${USER_ROLES.join(', ')}`, 'invalid_role'));
    if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
      return rejectCreate(httpError(400, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`, 'invalid_password'));
    }
    let pinHash = null;
    if (hasPinProvided) {
      if (!validatePin(pin)) return rejectCreate(httpError(400, 'Signing PIN must be 4–8 digits', 'invalid_pin'));
      pinHash = await hashPin(pin);
    }
    const passwordHash = await hashPassword(password);
    let user;
    try {
      user = await repo.createUser({ email: cleanEmail, displayName: cleanName, role, passwordHash, pinHash });
    } catch (err) {
      if (err?.code === 'unique_violation') {
        return rejectCreate(httpError(409, 'A user with that email already exists', 'unique_violation'));
      }
      throw err;
    }
    await repo.appendAudit({
      actorUserId,
      action: 'user.create',
      entityType: 'user',
      entityId: String(user.id),
      details: { role: user.role, hasPin: user.hasPin },
    });
    return user;
  }

  async function updateUser(id, { displayName, role, active, password, actorUserId = null } = {}) {
    const existing = await repo.getUser(id);
    if (!existing) throw httpError(404, 'User not found', 'not_found');

    const removingAdmin = existing.role === 'admin' && existing.active && ((role !== undefined && role !== 'admin') || active === false);
    if (removingAdmin) {
      const activeAdmins = (await repo.listUsers()).filter((u) => u.role === 'admin' && u.active);
      if (activeAdmins.length <= 1) {
        throw httpError(409, 'Cannot remove or deactivate the last active admin', 'last_admin');
      }
    }

    const patch = {};
    const changed = [];
    if (displayName !== undefined) {
      const cleanName = String(displayName ?? '').trim();
      if (!cleanName || cleanName.length > 80) throw httpError(400, 'Display name must be 1–80 characters', 'invalid_name');
      patch.displayName = cleanName;
      changed.push('displayName');
    }
    if (role !== undefined) {
      if (!USER_ROLES.includes(role)) throw httpError(400, `Role must be one of: ${USER_ROLES.join(', ')}`, 'invalid_role');
      patch.role = role;
      changed.push('role');
    }
    if (active !== undefined) {
      patch.active = Boolean(active);
      changed.push('active');
    }
    if (password !== undefined && password !== '') {
      if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
        throw httpError(400, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`, 'invalid_password');
      }
      patch.passwordHash = await hashPassword(password);
      changed.push('password');
    }

    const user = await repo.updateUser(id, patch);
    if (patch.active === false || patch.passwordHash) {
      await repo.deleteUserSessions(id);
    }
    await repo.appendAudit({
      actorUserId,
      action: 'user.update',
      entityType: 'user',
      entityId: String(id),
      details: { changed },
    });
    return user;
  }

  async function createApiToken({ userId, name, scopes, expiresInDays = null, actorUserId = null } = {}) {
    const target = await repo.getUser(Number(userId));
    if (!target) throw httpError(404, 'User not found', 'not_found');
    if (!target.active) throw httpError(409, 'Cannot create a token for an inactive user', 'inactive_user');

    const cleanName = String(name ?? '').trim();
    if (!cleanName || cleanName.length > 80) throw httpError(400, 'Token name must be 1–80 characters', 'invalid_name');

    if (!Array.isArray(scopes) || scopes.length === 0) throw httpError(400, 'Select at least one scope', 'invalid_scopes');
    const uniqueScopes = [...new Set(scopes.map((s) => String(s).trim()))];
    for (const s of uniqueScopes) {
      if (!API_TOKEN_SCOPES.includes(s)) throw httpError(400, `Invalid token scope "${s}"`, 'invalid_scopes');
    }

    let expiresAt = null;
    if (expiresInDays !== undefined && expiresInDays !== null && expiresInDays !== '') {
      const days = Number(expiresInDays);
      if (!Number.isInteger(days) || days < 1 || days > 3650) {
        throw httpError(400, 'expiresInDays must be an integer between 1 and 3650', 'invalid_expiry');
      }
      expiresAt = new Date(clock().getTime() + days * 86_400_000).toISOString();
    }

    const raw = generateApiToken();
    const record = await repo.createApiToken({
      userId: target.id,
      name: cleanName,
      tokenPrefix: apiTokenPrefix(raw),
      tokenSha256: hashToken(raw),
      scopes: uniqueScopes,
      expiresAt,
      createdBy: actorUserId,
    });
    await repo.appendAudit({
      actorUserId,
      action: 'api_token.create',
      entityType: 'api_token',
      entityId: String(record.id),
      details: { targetUserId: target.id, name: record.name, tokenPrefix: record.tokenPrefix, scopes: record.scopes },
    });
    return { token: raw, record };
  }

  async function revokeApiToken(id, { actorUserId = null } = {}) {
    const record = await repo.revokeApiToken(id, clock().toISOString());
    await repo.appendAudit({
      actorUserId,
      action: 'api_token.revoke',
      entityType: 'api_token',
      entityId: String(record.id),
      details: { targetUserId: record.userId, tokenPrefix: record.tokenPrefix },
    });
    return record;
  }

  async function setupRequired() {
    return (await repo.countUsers()) === 0;
  }

  async function setPin(userId, { currentPassword, pin } = {}) {
    const user = await repo.getUserAuth(userId);
    if (!user) throw httpError(404, 'User not found', 'not_found');
    if (!user.passwordHash || !(await verifyPassword(String(currentPassword ?? ''), user.passwordHash))) {
      throw httpError(401, 'Current password is incorrect', 'invalid_credentials');
    }
    const cleanPin = String(pin ?? '').trim();
    if (!validatePin(cleanPin)) {
      throw httpError(400, 'Signing PIN must be 4–8 digits', 'invalid_pin');
    }
    const pinHash = await hashPin(cleanPin);
    const updated = await repo.updateUser(user.id, { pinHash, pinFailedAttempts: 0, pinLockedUntil: null });
    await repo.clearUserBatchPinSessions(user.id);
    await repo.appendAudit({
      actorUserId: user.id,
      action: user.hasPin ? 'user.pin_change' : 'user.pin_set',
      entityType: 'user',
      entityId: String(user.id),
      details: {},
    });
    return updated;
  }

  async function verifyUserPin(userId, pin, { context = 'sign', entityType = null, entityId = null } = {}) {
    const user = await repo.getUserAuth(userId);
    if (!user || !user.active) throw httpError(401, 'Sign in required', 'locked');
    if (!user.pinHash) {
      throw httpError(403, 'Set a signing PIN on your Account page before signing', 'pin_not_set');
    }
    const now = clock();
    if (isPinLocked(user, now)) {
      await repo.appendAudit({
        actorUserId: user.id,
        action: 'auth.pin_blocked',
        entityType: 'user',
        entityId: String(user.id),
        details: { context, lockedUntil: user.pinLockedUntil },
      });
      throw httpError(423, `Signing PIN is locked until ${user.pinLockedUntil} after too many failed attempts`, 'pin_locked', {
        lockedUntil: user.pinLockedUntil,
        attemptsRemaining: 0,
      });
    }
    const cleanPin = pin === undefined || pin === null ? '' : String(pin).trim();
    if (!cleanPin) {
      throw httpError(400, 'Enter your signing PIN', 'pin_required');
    }

    const expiredLock = Boolean(user.pinLockedUntil && new Date(user.pinLockedUntil).getTime() <= now.getTime());
    const baseAttempts = expiredLock ? 0 : user.pinFailedAttempts;
    const ok = await verifyPin(cleanPin, user.pinHash);
    if (!ok) {
      const attempts = baseAttempts + 1;
      const max = pinMaxAttempts();
      if (attempts >= max) {
        const lockedUntil = new Date(now.getTime() + pinLockoutMs()).toISOString();
        await repo.updateUser(user.id, { pinFailedAttempts: attempts, pinLockedUntil: lockedUntil });
        await repo.clearUserBatchPinSessions(user.id);
        await repo.appendAudit({
          actorUserId: user.id,
          action: 'auth.pin_locked',
          entityType: 'user',
          entityId: String(user.id),
          details: { context, attempts, lockedUntil },
        });
        throw httpError(
          423,
          `Signing PIN locked for ${config.auth?.pinLockoutMinutes || 15} minutes after ${max} failed attempts`,
          'pin_locked',
          { lockedUntil, attemptsRemaining: 0 },
        );
      }
      await repo.updateUser(user.id, { pinFailedAttempts: attempts, pinLockedUntil: null });
      const remaining = max - attempts;
      await repo.appendAudit({
        actorUserId: user.id,
        action: 'auth.pin_failed',
        entityType: 'user',
        entityId: String(user.id),
        details: { context, attempts, attemptsRemaining: remaining },
      });
      throw httpError(401, `Incorrect signing PIN (${remaining} attempt${remaining === 1 ? '' : 's'} remaining)`, 'invalid_pin', {
        attemptsRemaining: remaining,
      });
    }

    if (user.pinFailedAttempts !== 0 || user.pinLockedUntil !== null) {
      await repo.updateUser(user.id, { pinFailedAttempts: 0, pinLockedUntil: null });
    }
    await repo.appendAudit({
      actorUserId: user.id,
      action: 'auth.pin_verified',
      entityType: 'user',
      entityId: String(user.id),
      details: {
        context,
        ...(entityType ? { entityType } : {}),
        ...(entityId != null ? { entityId: String(entityId) } : {}),
      },
    });
    return { verifiedAt: now.toISOString() };
  }

  async function verifyBatchPin(session, user, { pin, intentConfirmed } = {}) {
    if (intentConfirmed !== true) {
      throw httpError(400, 'Confirm the signature intent statement before unlocking batch signing', 'intent_required');
    }
    const { verifiedAt } = await verifyUserPin(user.id, pin, { context: 'batch.sitting' });
    const updatedSession = await repo.setSessionBatchPinVerified(session.id, verifiedAt);
    return {
      verifiedAt,
      expiresAt: new Date(new Date(verifiedAt).getTime() + batchPinMs()).toISOString(),
      session: updatedSession,
    };
  }

  async function refreshBatchPin(session) {
    await repo.setSessionBatchPinVerified(session.id, clock().toISOString());
  }

  async function unlockUserPin(id, { actorUserId = null } = {}) {
    const existing = await repo.getUser(id);
    if (!existing) throw httpError(404, 'User not found', 'not_found');
    const user = await repo.updateUser(id, { pinFailedAttempts: 0, pinLockedUntil: null });
    await repo.appendAudit({
      actorUserId,
      action: 'user.pin_unlock',
      entityType: 'user',
      entityId: String(id),
      details: {},
    });
    return user;
  }

  async function resetUserPin(id, { pin = null, actorUserId = null } = {}) {
    const existing = await repo.getUser(id);
    if (!existing) throw httpError(404, 'User not found', 'not_found');
    let pinHash = null;
    if (pin !== undefined && pin !== null && String(pin).trim() !== '') {
      const cleanPin = String(pin).trim();
      if (!validatePin(cleanPin)) throw httpError(400, 'Signing PIN must be 4–8 digits', 'invalid_pin');
      pinHash = await hashPin(cleanPin);
    }
    const user = await repo.updateUser(id, { pinHash, pinFailedAttempts: 0, pinLockedUntil: null });
    await repo.clearUserBatchPinSessions(id);
    await repo.appendAudit({
      actorUserId,
      action: 'user.pin_reset',
      entityType: 'user',
      entityId: String(id),
      details: { cleared: pinHash === null },
    });
    return user;
  }

  async function verifyClaimToken(claimToken) {
    if (!(await setupRequired())) {
      throw httpError(409, 'Administrator seat has already been claimed', 'already_claimed');
    }
    const trimmed = String(claimToken ?? '').trim();
    if (activeClaimToken && eq(trimmed, activeClaimToken)) {
      return { ok: true };
    }
    if (trimmed) {
      const dbToken = await repo.getActiveAdminClaimTokenByHash(hashToken(trimmed), clock().toISOString());
      if (dbToken) {
        return {
          ok: true,
          email: dbToken.recipientEmail,
          displayName: dbToken.recipientName || '',
        };
      }
    }
    if (await isClaimTokenRequired()) {
      throw httpError(403, 'Setup link or code is invalid or has expired', 'invalid_claim_token');
    }
    return { ok: true };
  }

  async function requestPasswordReset({ email, baseUrl = '', ipAddress = null, send = null, logger = console } = {}) {
    const cleanEmail = String(email ?? '').trim();
    if (!cleanEmail) throw httpError(400, 'Enter your email address', 'invalid_email');
    if (!EMAIL_RE.test(cleanEmail)) throw httpError(400, 'Enter a valid email address', 'invalid_email');

    const sender = send || sendMail;
    if (!send && (config.dryRun || (config.missing && config.missing.length > 0))) {
      throw httpError(
        503,
        'Password reset email is not configured on this server; contact your administrator or operator.',
        'mail_unconfigured',
      );
    }

    const ttlMinutes = passwordResetMinutes();
    const genericResponse = {
      ok: true,
      message: `If an active account exists for that email, a password reset link has been sent. Check your inbox (expires in ${ttlMinutes} minutes).`,
    };

    const user = await repo.getUserAuthByEmail(cleanEmail);
    if (!user || !user.active) return genericResponse;

    const now = clock();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000).toISOString();
    const rawToken = generatePasswordResetToken();
    await repo.createPasswordResetToken({
      userId: user.id,
      tokenSha256: hashToken(rawToken),
      expiresAt,
      requestedIp: ipAddress,
      nowIso,
    });

    const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
    const resetUrl = `${cleanBase}/reset-password.html?token=${encodeURIComponent(rawToken)}`;
    const text = [
      `Hello ${user.displayName || ''},`.replace(' ,', ','),
      '',
      'A password reset was requested for your Ready 4 Forms account.',
      '',
      'Open this link to choose a new password:',
      resetUrl,
      '',
      `This single-use link expires in ${ttlMinutes} minutes. Resetting your password signs out active sessions and does not change your two-factor authentication settings.`,
      '',
      'If you did not request a password reset, you can safely ignore this email.',
    ].join('\n');

    try {
      await sender(config, {
        to: [user.email],
        subject: 'Reset your Ready 4 Forms password',
        text,
        skipBcc: true,
      });
    } catch (err) {
      logger?.warn?.(`password reset mail failed: ${err?.message || 'unknown error'}`);
    }

    return genericResponse;
  }

  async function confirmPasswordReset({ token, newPassword } = {}) {
    const rawToken = String(token ?? '').trim();
    if (!rawToken) {
      throw httpError(400, 'Reset link is invalid or has expired', 'invalid_reset_token');
    }
    if (typeof newPassword !== 'string' || newPassword.length < PASSWORD_MIN_LENGTH) {
      throw httpError(400, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`, 'invalid_password');
    }
    const newPasswordHash = await hashPassword(newPassword);
    await repo.consumePasswordResetToken({
      tokenSha256: hashToken(rawToken),
      newPasswordHash,
      nowIso: clock().toISOString(),
    });
    return { ok: true };
  }

  async function claimInitialAdmin({ email, displayName, password, pin, claimToken, userAgent = null, ipAddress = null } = {}) {
    const trimmed = String(claimToken ?? '').trim();
    const envMatches = Boolean(activeClaimToken && eq(trimmed, activeClaimToken));
    const dbRequired = await repo.hasAnyAdminClaimToken();
    const requireDbToken = (Boolean(activeClaimToken) || dbRequired) && !envMatches;
    if (requireDbToken && !trimmed) {
      throw httpError(403, 'Invalid or missing setup code', 'invalid_claim_token');
    }
    const cleanEmail = String(email ?? '').trim();
    if (!EMAIL_RE.test(cleanEmail)) throw httpError(400, 'Enter a valid email address', 'invalid_email');
    const cleanName = String(displayName ?? '').trim();
    if (!cleanName || cleanName.length > 80) throw httpError(400, 'Display name must be 1–80 characters', 'invalid_name');
    if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
      throw httpError(400, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`, 'invalid_password');
    }
    let pinHash = null;
    if (pin !== undefined && pin !== null && String(pin) !== '') {
      if (!validatePin(pin)) throw httpError(400, 'Signing PIN must be 4–8 digits', 'invalid_pin');
      pinHash = await hashPin(pin);
    }
    const passwordHash = await hashPassword(password);
    const nowIso = clock().toISOString();
    const user = await repo.claimInitialAdmin({
      email: cleanEmail,
      displayName: cleanName,
      passwordHash,
      pinHash,
      claimTokenSha256: requireDbToken ? hashToken(trimmed) : null,
      nowIso,
    });
    activeClaimToken = '';

    const now = clock();
    const maxAge = Math.round(sessionHours() * 3600);
    const expiresAt = new Date(now.getTime() + maxAge * 1000).toISOString();
    const rawToken = generateSessionToken();
    const session = await repo.createSession({
      tokenSha256: hashToken(rawToken),
      userId: user.id,
      expiresAt,
      userAgent: userAgent ? String(userAgent).slice(0, 200) : null,
      ipAddress: ipAddress ? String(ipAddress).slice(0, 64) : null,
      mfaVerified: false,
    });
    const updatedUser = await repo.updateUser(user.id, { lastLoginAt: now.toISOString() });
    return { token: rawToken, maxAge, session, user: updatedUser, mfaEnrollmentRequired: true };
  }

  async function getPendingMfaEnrollmentStatus(session) {
    if (!session?.id) return { pending: false, expiresAt: null };
    const pending = await repo.getSessionMfaPending(session.id);
    if (!pending?.mfaPending || !pending.mfaPendingExpires || new Date(pending.mfaPendingExpires).getTime() <= clock().getTime()) {
      return { pending: false, expiresAt: null };
    }
    return { pending: true, expiresAt: pending.mfaPendingExpires };
  }

  async function getPendingMfaEnrollment(session, userId) {
    const key = requireMfaKey();
    const user = await repo.getUserAuth(userId);
    if (!user || !user.active) throw httpError(401, 'Sign in required', 'locked');
    if (user.mfaEnabled) return { pending: false };
    const pending = await repo.getSessionMfaPending(session.id);
    if (!pending?.mfaPending || !pending.mfaPendingExpires || new Date(pending.mfaPendingExpires).getTime() <= clock().getTime()) {
      return { pending: false };
    }
    const secret = decryptMfaSecret(pending.mfaPending, user.id, key);
    const otpauthUri = buildOtpauthUri({
      secret,
      email: user.email,
      issuer: config.auth?.mfaIssuer || 'Ready 4 Forms',
    });
    return {
      pending: true,
      secret,
      otpauthUri,
      qrDataUrl: qrToDataUrl(otpauthUri),
      expiresAt: pending.mfaPendingExpires,
    };
  }

  async function startMfaEnrollment(session, userId, { currentPassword } = {}) {
    const key = requireMfaKey();
    const user = await repo.getUserAuth(userId);
    if (!user || !user.active) throw httpError(401, 'Sign in required', 'locked');
    if (user.mfaEnabled) throw httpError(409, 'MFA is already enrolled on this account', 'already_enrolled');
    if (!user.passwordHash || !(await verifyPassword(String(currentPassword ?? ''), user.passwordHash))) {
      throw httpError(401, 'Current password is incorrect', 'invalid_credentials');
    }
    const secret = generateTotpSecret();
    const encryptedSecret = encryptMfaSecret(secret, user.id, key);
    const expiresAt = new Date(clock().getTime() + mfaPendingMinutes() * 60_000).toISOString();
    await repo.setSessionMfaPending(session.id, { encryptedSecret, expiresAt });
    const otpauthUri = buildOtpauthUri({
      secret,
      email: user.email,
      issuer: config.auth?.mfaIssuer || 'Ready 4 Forms',
    });
    return {
      secret,
      otpauthUri,
      qrDataUrl: qrToDataUrl(otpauthUri),
      expiresAt,
    };
  }

  async function confirmMfaEnrollment(session, userId, { code, userAgent = null, ipAddress = null } = {}) {
    const key = requireMfaKey();
    const user = await repo.getUserAuth(userId);
    if (!user || !user.active) throw httpError(401, 'Sign in required', 'locked');
    if (user.mfaEnabled) throw httpError(409, 'MFA is already enrolled on this account', 'already_enrolled');

    const pending = await repo.getSessionMfaPending(session.id);
    const now = clock();
    if (!pending?.mfaPending || !pending.mfaPendingExpires || new Date(pending.mfaPendingExpires).getTime() <= now.getTime()) {
      throw httpError(400, 'MFA setup expired or not started; start enrollment again', 'mfa_pending_expired');
    }
    const secret = decryptMfaSecret(pending.mfaPending, user.id, key);
    const v = verifyTotp(secret, code, { nowMs: now.getTime(), lastCounter: -1 });
    if (!v.valid) {
      throw httpError(401, 'Invalid 6-digit authenticator code', 'invalid_mfa_code');
    }

    const recoveryCodes = generateRecoveryCodes();
    const recoveryCodeHashes = recoveryCodes.map((c) => hashRecoveryCode(user.id, c));
    const maxAge = Math.round(sessionHours() * 3600);
    const newExpiresAt = new Date(now.getTime() + maxAge * 1000).toISOString();
    const rawToken = generateSessionToken();
    const encryptedSecret = encryptMfaSecret(secret, user.id, key);
    const out = await repo.completeMfaEnrollment({
      userId: user.id,
      sessionId: session.id,
      encryptedSecret,
      counter: v.counter,
      recoveryCodeHashes,
      newTokenSha256: hashToken(rawToken),
      newExpiresAt,
      userAgent: userAgent ? String(userAgent).slice(0, 200) : null,
      ipAddress: ipAddress ? String(ipAddress).slice(0, 64) : null,
    });
    return { token: rawToken, maxAge, user: out.user, session: out.session, recoveryCodes };
  }

  async function verifyMfaChallenge(session, userId, { code, userAgent = null, ipAddress = null } = {}) {
    const key = requireMfaKey();
    const user = await repo.getUserAuth(userId);
    if (!user || !user.active || !user.mfaSecret) {
      throw httpError(400, 'MFA is not enabled on this account', 'mfa_not_enabled');
    }
    if (session.mfaVerified) {
      throw httpError(409, 'Session is already MFA-verified', 'already_verified');
    }

    const rawCode = String(code ?? '').trim();
    const cleanDigits = rawCode.replace(/[\s-]+/g, '');
    const now = clock();
    const maxAge = Math.round(sessionHours() * 3600);
    const newExpiresAt = new Date(now.getTime() + maxAge * 1000).toISOString();
    const rawToken = generateSessionToken();
    const common = {
      sessionId: session.id,
      userId: user.id,
      newTokenSha256: hashToken(rawToken),
      newExpiresAt,
      userAgent: userAgent ? String(userAgent).slice(0, 200) : null,
      ipAddress: ipAddress ? String(ipAddress).slice(0, 64) : null,
      lastLoginAt: now.toISOString(),
    };

    if (/^\d{6}$/.test(cleanDigits)) {
      const secret = decryptMfaSecret(user.mfaSecret, user.id, key);
      const v = verifyTotp(secret, cleanDigits, { nowMs: now.getTime(), lastCounter: user.mfaCounter });
      if (!v.valid) {
        await repo.appendAudit({
          actorUserId: user.id,
          action: 'auth.mfa_failed',
          entityType: 'user',
          entityId: String(user.id),
          details: { method: 'totp' },
        });
        throw httpError(401, 'Invalid authenticator code', 'invalid_mfa_code');
      }
      const rotated = await repo.rotateSessionMfaVerified({ ...common, counter: v.counter });
      return {
        token: rawToken,
        maxAge,
        user: rotated.user,
        session: rotated.session,
        usedRecoveryCode: false,
        remainingRecoveryCodes: rotated.remainingRecoveryCodes,
      };
    }

    const recoveryCodeHash = normalizeRecoveryCode(rawCode) ? hashRecoveryCode(user.id, rawCode) : null;
    if (recoveryCodeHash) {
      try {
        const rotated = await repo.rotateSessionMfaVerified({
          ...common,
          recoveryCodeHash,
          usedAt: now.toISOString(),
        });
        return {
          token: rawToken,
          maxAge,
          user: rotated.user,
          session: rotated.session,
          usedRecoveryCode: true,
          remainingRecoveryCodes: rotated.remainingRecoveryCodes,
        };
      } catch (err) {
        if (err.code === 'invalid_recovery_code') {
          await repo.appendAudit({
            actorUserId: user.id,
            action: 'auth.mfa_failed',
            entityType: 'user',
            entityId: String(user.id),
            details: { method: 'recovery' },
          });
        }
        throw err;
      }
    }

    await repo.appendAudit({
      actorUserId: user.id,
      action: 'auth.mfa_failed',
      entityType: 'user',
      entityId: String(user.id),
      details: { method: 'malformed' },
    });
    throw httpError(401, 'Enter a 6-digit authenticator code or XXXXX-XXXXX recovery code', 'invalid_mfa_code');
  }

  async function regenerateRecoveryCodes(userId, { currentPassword, code } = {}) {
    const key = requireMfaKey();
    const user = await repo.getUserAuth(userId);
    if (!user || !user.active) throw httpError(401, 'Sign in required', 'locked');
    if (!user.mfaSecret) throw httpError(400, 'MFA is not enabled on this account', 'mfa_not_enabled');
    if (!user.passwordHash || !(await verifyPassword(String(currentPassword ?? ''), user.passwordHash))) {
      throw httpError(401, 'Current password is incorrect', 'invalid_credentials');
    }
    const cleanDigits = String(code ?? '').trim().replace(/[\s-]+/g, '');
    if (!/^\d{6}$/.test(cleanDigits)) {
      throw httpError(401, 'Enter a valid 6-digit authenticator code (recovery codes are not accepted here)', 'invalid_mfa_code');
    }
    const secret = decryptMfaSecret(user.mfaSecret, user.id, key);
    const v = verifyTotp(secret, cleanDigits, { nowMs: clock().getTime(), lastCounter: user.mfaCounter });
    if (!v.valid) {
      throw httpError(401, 'Invalid 6-digit authenticator code', 'invalid_mfa_code');
    }
    const recoveryCodes = generateRecoveryCodes();
    const recoveryCodeHashes = recoveryCodes.map((c) => hashRecoveryCode(user.id, c));
    await repo.replaceRecoveryCodes({ userId: user.id, counter: v.counter, recoveryCodeHashes, actorUserId: user.id });
    return { recoveryCodes };
  }

  async function disableMfa(userId, { currentPassword, code } = {}) {
    const key = requireMfaKey();
    const user = await repo.getUserAuth(userId);
    if (!user || !user.active) throw httpError(401, 'Sign in required', 'locked');
    if (user.role === 'admin') {
      throw httpError(
        403,
        'Administrators cannot disable MFA from the web UI; use the operator CLI for emergency recovery',
        'admin_mfa_required',
      );
    }
    if (!user.mfaSecret) throw httpError(400, 'MFA is not enabled on this account', 'mfa_not_enabled');
    if (!user.passwordHash || !(await verifyPassword(String(currentPassword ?? ''), user.passwordHash))) {
      throw httpError(401, 'Current password is incorrect', 'invalid_credentials');
    }
    const cleanDigits = String(code ?? '').trim().replace(/[\s-]+/g, '');
    if (!/^\d{6}$/.test(cleanDigits)) {
      throw httpError(401, 'Enter a valid 6-digit authenticator code', 'invalid_mfa_code');
    }
    const secret = decryptMfaSecret(user.mfaSecret, user.id, key);
    const v = verifyTotp(secret, cleanDigits, { nowMs: clock().getTime(), lastCounter: user.mfaCounter });
    if (!v.valid) {
      throw httpError(401, 'Invalid 6-digit authenticator code', 'invalid_mfa_code');
    }
    await repo.disableUserMfa({
      userId: user.id,
      counter: v.counter,
      actorUserId: user.id,
      revokedAt: clock().toISOString(),
    });
    return { ok: true };
  }

  async function getSelfRegistrationSettings() {
    const stored = await repo.getAppSetting(SELF_REG_SETTING_KEY);
    const envEnabled = Boolean(config.auth?.selfRegistrationEnabled);
    const envDefaultRole = SELF_REGISTRATION_ROLES.includes(config.auth?.selfRegistrationDefaultRole)
      ? config.auth.selfRegistrationDefaultRole
      : 'viewer';
    const enabled = typeof stored?.value?.enabled === 'boolean' ? stored.value.enabled : envEnabled;
    const defaultRole = SELF_REGISTRATION_ROLES.includes(stored?.value?.defaultRole)
      ? stored.value.defaultRole
      : envDefaultRole;
    return {
      enabled,
      defaultRole,
      canSign: isSigningRole(defaultRole),
      allowedRoles: [...SELF_REGISTRATION_ROLES],
      source: stored ? 'admin' : 'env',
      updatedAt: stored?.updatedAt ?? null,
      updatedBy: stored?.updatedBy ?? null,
    };
  }

  async function updateSelfRegistrationSettings({ enabled, defaultRole, actorUserId = null } = {}) {
    if (enabled === undefined && defaultRole === undefined) {
      throw httpError(400, 'Provide enabled or defaultRole to update', 'invalid_setting');
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw httpError(400, 'enabled must be a boolean', 'invalid_setting');
    }
    let normalizedRole;
    if (defaultRole !== undefined) {
      normalizedRole = typeof defaultRole === 'string' ? defaultRole.trim().toLowerCase() : '';
      if (normalizedRole === 'admin') {
        throw httpError(400, 'Admin role cannot be assigned via self-registration', 'invalid_role');
      }
      if (!SELF_REGISTRATION_ROLES.includes(normalizedRole)) {
        throw httpError(400, `Default role must be one of: ${SELF_REGISTRATION_ROLES.join(', ')}`, 'invalid_role');
      }
    }

    const current = await getSelfRegistrationSettings();
    const nextEnabled = enabled !== undefined ? enabled : current.enabled;
    const nextDefaultRole = normalizedRole !== undefined ? normalizedRole : current.defaultRole;

    await repo.setAppSetting(
      SELF_REG_SETTING_KEY,
      { enabled: nextEnabled, defaultRole: nextDefaultRole },
      { updatedBy: actorUserId },
    );
    await repo.appendAudit({
      actorUserId,
      action: 'settings.self_registration_update',
      entityType: 'setting',
      entityId: SELF_REG_SETTING_KEY,
      details: {
        enabled: nextEnabled,
        defaultRole: nextDefaultRole,
        previousEnabled: current.enabled,
        previousDefaultRole: current.defaultRole,
      },
    });
    return getSelfRegistrationSettings();
  }

  async function registerSelf({ email, displayName, password, pin, userAgent = null, ipAddress = null } = {}) {
    if (await setupRequired()) {
      throw httpError(409, 'Initial administrator setup must be completed before self-registration', 'setup_required');
    }
    const settings = await getSelfRegistrationSettings();
    if (!settings.enabled) {
      throw httpError(403, 'Self-registration is disabled', 'self_registration_disabled');
    }

    const role = SELF_REGISTRATION_ROLES.includes(settings.defaultRole) ? settings.defaultRole : 'viewer';
    const cleanEmail = String(email ?? '').trim();
    if (!EMAIL_RE.test(cleanEmail)) throw httpError(400, 'Enter a valid email address', 'invalid_email');
    const cleanName = String(displayName ?? '').trim();
    if (!cleanName || cleanName.length > 80) throw httpError(400, 'Display name must be 1–80 characters', 'invalid_name');
    if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
      throw httpError(400, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`, 'invalid_password');
    }

    const cleanPin = pin === undefined || pin === null ? '' : String(pin).trim();
    let pinHash = null;
    if (cleanPin !== '') {
      if (!validatePin(cleanPin)) throw httpError(400, 'Signing PIN must be 4–8 digits', 'invalid_pin');
      pinHash = await hashPin(cleanPin);
    }
    const passwordHash = await hashPassword(password);

    let user;
    try {
      user = await repo.createUser({ email: cleanEmail, displayName: cleanName, role, passwordHash, pinHash });
    } catch (err) {
      if (err?.code === 'unique_violation') {
        throw httpError(409, 'An account with that email already exists', 'unique_violation');
      }
      throw err;
    }

    await repo.appendAudit({
      actorUserId: user.id,
      action: 'user.self_register',
      entityType: 'user',
      entityId: String(user.id),
      details: { role: user.role, hasPin: user.hasPin },
    });

    const now = clock();
    const maxAge = Math.round(sessionHours() * 3600);
    const expiresAt = new Date(now.getTime() + maxAge * 1000).toISOString();
    const rawToken = generateSessionToken();
    const session = await repo.createSession({
      tokenSha256: hashToken(rawToken),
      userId: user.id,
      expiresAt,
      userAgent: userAgent ? String(userAgent).slice(0, 200) : null,
      ipAddress: ipAddress ? String(ipAddress).slice(0, 64) : null,
      mfaVerified: false,
    });
    const updatedUser = await repo.updateUser(user.id, { lastLoginAt: now.toISOString() });
    return { token: rawToken, maxAge, session, user: updatedUser };
  }

  return {
    authenticateRequest,
    verifyBotToken,
    setClaimToken,
    isClaimTokenRequired,
    isMfaConfigured,
    login,
    logout,
    changePassword,
    createUser,
    updateUser,
    createApiToken,
    revokeApiToken,
    setupRequired,
    isPinLocked,
    isBatchPinValid,
    setPin,
    verifyUserPin,
    verifyBatchPin,
    refreshBatchPin,
    unlockUserPin,
    resetUserPin,
    verifyClaimToken,
    requestPasswordReset,
    confirmPasswordReset,
    claimInitialAdmin,
    getPendingMfaEnrollmentStatus,
    getPendingMfaEnrollment,
    startMfaEnrollment,
    confirmMfaEnrollment,
    verifyMfaChallenge,
    regenerateRecoveryCodes,
    disableMfa,
    getSelfRegistrationSettings,
    updateSelfRegistrationSettings,
    registerSelf,
  };
}
