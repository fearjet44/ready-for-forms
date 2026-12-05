import { parseCookies } from '../http.js';
import { USER_ROLES } from '../storage/repository.js';
import {
  API_TOKEN_SCOPES,
  BOT_LISTENER_SCOPES,
  apiTokenPrefix,
  DUMMY_HASH,
  generateApiToken,
  generateSessionToken,
  hashPassword,
  hashPin,
  hashToken,
  PASSWORD_MIN_LENGTH,
  validatePin,
  verifyPassword,
  verifyPin,
} from './crypto.js';

export const SESSION_COOKIE = 'r4f_session';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BEARER_RE = /^Bearer\s+(\S+)$/i;
const SESSION_TOUCH_MS = 300_000;
const TOKEN_TOUCH_MS = 60_000;

const httpError = (status, message, code, extra = {}) =>
  Object.assign(new Error(message), { status, expose: true, ...(code ? { code } : {}), ...extra });

/**
 * Core authentication, user lifecycle, session management, and scoped API token service.
 */
export function createAuthService({ repo, config, clock = () => new Date() }) {
  const sessionHours = () => config.auth?.sessionHours || 12;
  const pinMaxAttempts = () => config.auth?.pinMaxAttempts || 5;
  const pinLockoutMs = () => (config.auth?.pinLockoutMinutes || 15) * 60_000;
  const batchPinMs = () => (config.auth?.batchPinMinutes || 60) * 60_000;

  const isPinLocked = (user, now = clock()) =>
    Boolean(user?.pinLockedUntil && new Date(user.pinLockedUntil).getTime() > now.getTime());

  const isBatchPinValid = (session, user, now = clock()) =>
    Boolean(
      session?.batchPinVerifiedAt &&
        user?.hasPin &&
        !isPinLocked(user, now) &&
        now.getTime() - new Date(session.batchPinVerifiedAt).getTime() < batchPinMs(),
    );

  async function authenticateRequest(req) {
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
      return { type: 'token', user, apiToken: token, scopes: token.scopes };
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
    if (!session.lastSeenAt || now.getTime() - new Date(session.lastSeenAt).getTime() >= SESSION_TOUCH_MS) {
      await repo.touchSession(session.id, now.toISOString());
    }
    return { type: 'session', user, session };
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
    const maxAge = Math.round(sessionHours() * 3600);
    const expiresAt = new Date(now.getTime() + maxAge * 1000).toISOString();
    const rawToken = generateSessionToken();
    const session = await repo.createSession({
      tokenSha256: hashToken(rawToken),
      userId: user.id,
      expiresAt,
      userAgent: userAgent ? String(userAgent).slice(0, 200) : null,
      ipAddress: ipAddress ? String(ipAddress).slice(0, 64) : null,
    });
    const updatedUser = await repo.updateUser(user.id, { lastLoginAt: now.toISOString() });
    await repo.appendAudit({
      actorUserId: user.id,
      action: 'auth.login',
      entityType: 'user',
      entityId: String(user.id),
      details: { sessionId: session.id },
    });
    return { token: rawToken, maxAge, session, user: updatedUser };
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
    const cleanEmail = String(email ?? '').trim();
    if (!EMAIL_RE.test(cleanEmail)) throw httpError(400, 'Enter a valid email address', 'invalid_email');
    const cleanName = String(displayName ?? '').trim();
    if (!cleanName || cleanName.length > 80) throw httpError(400, 'Display name must be 1–80 characters', 'invalid_name');
    if (!USER_ROLES.includes(role)) throw httpError(400, `Role must be one of: ${USER_ROLES.join(', ')}`, 'invalid_role');
    if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
      throw httpError(400, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`, 'invalid_password');
    }
    let pinHash = null;
    if (pin !== undefined && pin !== null && String(pin) !== '') {
      if (!validatePin(pin)) throw httpError(400, 'Signing PIN must be 4–8 digits', 'invalid_pin');
      pinHash = await hashPin(pin);
    }
    const passwordHash = await hashPassword(password);
    const user = await repo.createUser({ email: cleanEmail, displayName: cleanName, role, passwordHash, pinHash });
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

  return {
    authenticateRequest,
    verifyBotToken,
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
  };
}
