import { file, json } from '../http.js';
import { getOrgBrandingSettings, getOrgLabelSettings } from '../forms/org-settings.js';
import { resolveRequestBaseUrl } from '../delivery/routes.js';
import { API_TOKEN_SCOPES, DEFAULT_AGENT_SCOPES, hashToken } from './crypto.js';
import { SESSION_COOKIE } from './service.js';
import { validateSignaturePngDataUrl } from './signature.js';

const MAX_BAD_ATTEMPTS = 5; // per IP (or IP+user) per window
const MAX_RESET_EMAIL_REQUESTS = 3; // per IP/email per window
const AVIATION_FORM_IDS = Object.freeze(['tech-log-form1', 'aircraft-release', 'mx-discrepancy-mel', 'cdc-attachment-a']);

const ID = '(\\d{1,12})';

export function hasCsrfHeader(req, { allowLegacyBatch = false } = {}) {
  if (req.headers['x-r4f-csrf'] === '1') return true;
  return Boolean(allowLegacyBatch && req.headers['x-r4f-batch'] === '1');
}

export function sessionCookieHeader(req, config, value, maxAge) {
  const https = req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  const secure = config.auth?.cookieSecure === true || (config.auth?.cookieSecure == null && https);
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function authRoutes({ config, authService, repo, registry = null, send = null, logger = console, limited, recentCount, requireAuth }) {
  const isSolo = config.auth?.plan === 'solo';
  const adminHuman = (fn) => requireAuth({ roles: ['admin'], allowToken: false, requireAdminMfa: true })(fn);
  const teamAdminOnly = (fn) => (ctx, params) =>
    isSolo ? json(404, { error: 'Not available on Solo workspaces', code: 'solo_plan_unavailable' }) : adminHuman(fn)(ctx, params);
  const authedHuman = (fn) => requireAuth({ allowToken: false })(fn);
  const signCapableHuman = (fn) => requireAuth({ signCapable: true, allowToken: false })(fn);

  const throttled = (msg = 'Too many attempts – try again in 10 minutes') =>
    json(429, { error: msg, throttled: true });

  return [
    [
      'GET',
      /^\/api\/auth\/me$/,
      async ({ req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        const [rawBranding, rawLabels] = await Promise.all([
          repo ? getOrgBrandingSettings(repo) : Promise.resolve(null),
          repo ? getOrgLabelSettings(repo) : getOrgLabelSettings(null),
        ]);
        const branding = rawBranding
          ? { orgName: rawBranding.orgName, hasLogo: rawBranding.hasLogo, logoUrl: rawBranding.logoUrl }
          : { orgName: null, hasLogo: false, logoUrl: null };
        const labels = rawLabels.effective;
        const mfaConfigured = authService.isMfaConfigured();
        const email2faAvailable = authService.isEmailMfaAvailable(send);
        const adminMfaOptional = Boolean(config.auth?.adminMfaOptional);
        const auth = await authService.authenticateRequest(req, { allowPendingMfa: true });
        if (!auth) {
          const setupRequired = await authService.setupRequired();
          const selfReg = !setupRequired ? await authService.getSelfRegistrationSettings() : null;
          const selfRegistrationEnabled = Boolean(selfReg?.enabled);
          const selfRegistrationPinApplicable = Boolean(selfRegistrationEnabled && selfReg?.canSign);
          return json(200, {
            authenticated: false,
            setupRequired,
            mfaConfigured,
            email2faAvailable,
            claimTokenRequired: await authService.isClaimTokenRequired(),
            adminMfaOptional,
            plan: config.auth?.plan ?? null,
            selfRegistrationEnabled,
            selfRegistrationPinApplicable,
            branding,
          });
        }
        if (auth.mfaPending) {
          return json(200, {
            authenticated: false,
            setupRequired: false,
            mfaRequired: true,
            mfaVerified: false,
            mfaConfigured,
            email2faAvailable,
            user: auth.user,
            branding,
          });
        }
        const remainingRecoveryCodes =
          auth.type === 'session' && auth.user.mfaEnabled ? await repo.countRemainingRecoveryCodes(auth.user.id) : 0;
        const mfaVerified = auth.type === 'session' ? auth.session.mfaVerified : false;
        let mfaEnrollmentPending = false;
        let mfaEnrollmentPendingExpiresAt = null;
        if (auth.type === 'session' && !auth.user.mfaEnabled && mfaConfigured) {
          const pendingStatus = await authService.getPendingMfaEnrollmentStatus(auth.session);
          mfaEnrollmentPending = pendingStatus.pending;
          mfaEnrollmentPendingExpiresAt = pendingStatus.expiresAt;
        }
        if (repo && registry?.syncFromRepo) {
          await registry.syncFromRepo(repo);
        }
        const workspaceRoles = !isSolo && repo ? await repo.listWorkspaceRoles() : null;
        const logbookEnabled = Boolean(registry && registry.has('tech-log-form1') && registry.isActive('tech-log-form1'));
        const hasAviationActive = registry
          ? AVIATION_FORM_IDS.some((id) => registry.has(id) && registry.isActive(id))
          : false;
        const batchEnabled =
          config.batch?.explicitEnabled !== null && config.batch?.explicitEnabled !== undefined
            ? Boolean(config.batch.explicitEnabled)
            : hasAviationActive || (repo ? (await repo.listBatches({ limit: 1 })).length > 0 : false);
        return json(200, {
          authenticated: true,
          user: auth.user,
          authType: auth.type,
          canSign: isSolo ? true : Boolean(auth.user.canSign),
          ...(isSolo
            ? {}
            : {
                roles: (workspaceRoles || []).map(({ slug, label, canSign, isSystem }) => ({
                  slug,
                  label,
                  canSign,
                  isSystem,
                })),
              }),
          mfaConfigured,
          email2faAvailable,
          mfaVerified,
            mfaEnrollmentRequired:
              auth.type === 'session' &&
              (isSolo || auth.user.role === 'admin') &&
              !(auth.user.mfaEnabled && mfaVerified) &&
              !(adminMfaOptional && !auth.user.mfaEnabled),
            adminMfaOptional,
            plan: config.auth?.plan ?? null,
            // True when this Solo session may use admin controls without 2FA enrolled.
            adminMfaWaived:
              adminMfaOptional && auth.type === 'session' && (isSolo || auth.user.role === 'admin') && !auth.user.mfaEnabled,
            mfaEnrollmentPending,
            mfaEnrollmentPendingExpiresAt,
            remainingRecoveryCodes,
            batchPinVerified: auth.type === 'session' ? authService.isBatchPinValid(auth.session, auth.user) : false,
            batchPinVerifiedAt: auth.session?.batchPinVerifiedAt ?? null,
            features: { logbook: logbookEnabled, batch: batchEnabled },
            branding,
            labels,
        });
      },
    ],
    [
      'POST',
      /^\/api\/auth\/login$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        if (recentCount('loginbad:' + ip) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.login({
            email: body.email,
            password: body.password,
            userAgent: req.headers['user-agent'],
            ipAddress: ip,
            send,
            logger,
          });
          return json(
            200,
            {
              ok: true,
              user: out.user,
              mfaRequired: out.mfaRequired,
              ...(out.mfaMethods ? { mfaMethods: out.mfaMethods } : {}),
              ...(out.emailCodeSent !== undefined ? { emailCodeSent: out.emailCodeSent } : {}),
            },
            { 'Set-Cookie': sessionCookieHeader(req, config, out.token, out.maxAge) },
          );
        } catch (err) {
          if (err.status === 401) {
            limited('loginbad:' + ip, MAX_BAD_ATTEMPTS);
            return recentCount('loginbad:' + ip) >= MAX_BAD_ATTEMPTS ? throttled() : json(401, { error: err.message });
          }
          throw err;
        }
      },
    ],
    [
      'POST',
      /^\/api\/auth\/register$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        const rlKey = 'register:' + ip;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.registerSelf({
            email: body.email,
            displayName: body.displayName,
            password: body.password,
            pin: body.pin,
            userAgent: req.headers['user-agent'],
            ipAddress: ip,
          });
          limited(rlKey, MAX_BAD_ATTEMPTS);
          return json(
            201,
            { ok: true, user: out.user },
            { 'Set-Cookie': sessionCookieHeader(req, config, out.token, out.maxAge) },
          );
        } catch (err) {
          if (err.code !== 'self_registration_disabled' && err.code !== 'setup_required') {
            limited(rlKey, MAX_BAD_ATTEMPTS);
          }
          throw err;
        }
      },
    ],
    [
      'POST',
      /^\/api\/auth\/claim-admin\/verify-code$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        if (recentCount('claimbad:' + ip) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.verifyClaimToken(body?.claimToken);
          return json(200, { ...out, email2faAvailable: authService.isEmailMfaAvailable(send) });
        } catch (err) {
          if (err.code === 'invalid_claim_token') {
            limited('claimbad:' + ip, MAX_BAD_ATTEMPTS);
            if (recentCount('claimbad:' + ip) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      },
    ],
    [
      'POST',
      /^\/api\/auth\/claim-admin\/send-email-code$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        const ipKey = 'claimemail:' + ip;
        if (recentCount(ipKey) >= MAX_BAD_ATTEMPTS) return throttled();
        const cleanEmail = String(body?.email ?? '').trim().toLowerCase();
        const emailKey = cleanEmail ? 'claimemailaddr:' + hashToken(cleanEmail) : null;
        if (emailKey && recentCount(emailKey) >= MAX_RESET_EMAIL_REQUESTS) return throttled();
        try {
          const out = await authService.sendClaimEmailCode({
            claimToken: body?.claimToken,
            email: body?.email,
            send,
            logger,
          });
          limited(ipKey, MAX_BAD_ATTEMPTS);
          if (emailKey) limited(emailKey, MAX_RESET_EMAIL_REQUESTS);
          return json(200, out);
        } catch (err) {
          if (err.code === 'invalid_claim_token') {
            limited('claimbad:' + ip, MAX_BAD_ATTEMPTS);
            if (recentCount('claimbad:' + ip) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      },
    ],
    [
      'POST',
      /^\/api\/auth\/claim-admin\/verify-email-code$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        const rlKey = 'claimemailbad:' + ip;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.verifyClaimEmailCode({
            claimToken: body?.claimToken,
            email: body?.email,
            code: body?.code,
          });
          return json(200, out);
        } catch (err) {
          if (err.status === 401 || err.code === 'invalid_claim_token') {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      },
    ],
    [
      'POST',
      /^\/api\/auth\/password-reset\/request$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        const ipKey = 'pwresetreq:' + ip;
        if (recentCount(ipKey) >= MAX_BAD_ATTEMPTS) return throttled();
        const cleanEmail = String(body?.email ?? '').trim().toLowerCase();
        const emailKey = cleanEmail ? 'pwresetemail:' + hashToken(cleanEmail) : null;
        if (emailKey && recentCount(emailKey) >= MAX_RESET_EMAIL_REQUESTS) return throttled();
        const out = await authService.requestPasswordReset({
          email: body?.email,
          baseUrl: resolveRequestBaseUrl(req, config),
          ipAddress: ip,
          send,
          logger,
        });
        limited(ipKey, MAX_BAD_ATTEMPTS);
        if (emailKey) limited(emailKey, MAX_RESET_EMAIL_REQUESTS);
        return json(200, out);
      },
    ],
    [
      'POST',
      /^\/api\/auth\/password-reset\/confirm$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        const rlKey = 'pwresetbad:' + ip;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.confirmPasswordReset({
            token: body?.token,
            newPassword: body?.newPassword,
          });
          return json(200, out);
        } catch (err) {
          if (err.code === 'invalid_reset_token') {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      },
    ],
    [
      'POST',
      /^\/api\/auth\/claim-admin$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        if (recentCount('claimbad:' + ip) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.claimInitialAdmin({
            email: body.email,
            displayName: body.displayName,
            password: body.password,
            pin: body.pin,
            claimToken: body.claimToken,
            emailVerifiedProof: body.emailVerifiedProof,
            userAgent: req.headers['user-agent'],
            ipAddress: ip,
          });
          return json(
            201,
            {
              ok: true,
              user: out.user,
              mfaEnrollmentRequired: out.mfaEnrollmentRequired,
              adminMfaOptional: Boolean(out.adminMfaOptional),
              ...(out.emailVerified ? { emailVerified: true } : {}),
              mfaConfigured: authService.isMfaConfigured(),
              email2faAvailable: authService.isEmailMfaAvailable(send),
              ...(out.mfaMethod ? { mfaMethod: out.mfaMethod } : {}),
              ...(out.recoveryCodes ? { recoveryCodes: out.recoveryCodes } : {}),
            },
            { 'Set-Cookie': sessionCookieHeader(req, config, out.token, out.maxAge) },
          );
        } catch (err) {
          if (err.code === 'invalid_claim_token') {
            limited('claimbad:' + ip, MAX_BAD_ATTEMPTS);
            if (recentCount('claimbad:' + ip) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      },
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/verify$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        const auth = await authService.authenticateRequest(req, { allowPendingMfa: true });
        if (!auth || auth.type !== 'session') return json(401, { error: 'Sign in required', locked: true });
        const rlKey = `mfabad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.verifyMfaChallenge(auth.session, auth.user.id, {
            code: body.code,
            method: body.method,
            userAgent: req.headers['user-agent'],
            ipAddress: ip,
          });
          return json(
            200,
            {
              ok: true,
              user: out.user,
              usedRecoveryCode: out.usedRecoveryCode,
              remainingRecoveryCodes: out.remainingRecoveryCodes,
            },
            { 'Set-Cookie': sessionCookieHeader(req, config, out.token, out.maxAge) },
          );
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            return recentCount(rlKey) >= MAX_BAD_ATTEMPTS ? throttled() : json(401, { error: err.message, code: err.code });
          }
          throw err;
        }
      },
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/email\/send$/,
      async ({ ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        const auth = await authService.authenticateRequest(req, { allowPendingMfa: true });
        if (!auth || auth.type !== 'session') return json(401, { error: 'Sign in required', locked: true });
        const rlKey = `mfaemailsend:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_RESET_EMAIL_REQUESTS) return throttled();
        const out = await authService.sendEmailMfaCode(auth.user.id, { purpose: 'challenge', send, logger });
        limited(rlKey, MAX_RESET_EMAIL_REQUESTS);
        return json(200, out);
      },
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/email\/send-action$/,
      authedHuman(async ({ auth, ip }) => {
        if (!(auth.user.mfaEnabled && auth.session.mfaVerified)) {
          return json(403, { error: 'MFA verification required', code: 'mfa_required' });
        }
        const rlKey = `mfaemailact:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_RESET_EMAIL_REQUESTS) return throttled();
        const out = await authService.sendEmailMfaCode(auth.user.id, { purpose: 'action', send, logger });
        limited(rlKey, MAX_RESET_EMAIL_REQUESTS);
        return json(200, out);
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/email\/enroll\/start$/,
      authedHuman(async ({ auth, body, ip }) => {
        const rlKey = `mfastartbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        const sendRlKey = `mfaemailenr:${ip}:${auth.user.id}`;
        if (recentCount(sendRlKey) >= MAX_RESET_EMAIL_REQUESTS) return throttled();
        try {
          const out = await authService.startEmailMfaEnrollment(auth.session, auth.user.id, {
            currentPassword: body?.currentPassword,
            send,
            logger,
          });
          limited(sendRlKey, MAX_RESET_EMAIL_REQUESTS);
          return json(200, out);
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/email\/enroll\/confirm$/,
      authedHuman(async ({ auth, body, ip, req }) => {
        const rlKey = `mfaenrollbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.confirmEmailMfaEnrollment(auth.session, auth.user.id, {
            code: body?.code,
            userAgent: req.headers['user-agent'],
            ipAddress: ip,
          });
          return json(
            200,
            {
              ok: true,
              user: out.user,
              ...(out.recoveryCodes ? { recoveryCodes: out.recoveryCodes } : {}),
            },
            out.token ? { 'Set-Cookie': sessionCookieHeader(req, config, out.token, out.maxAge) } : {},
          );
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/email\/remove$/,
      authedHuman(async ({ auth, body, ip }) => {
        const rlKey = `mfarmbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const user = await authService.removeMfaMethod(auth.session, auth.user.id, {
            method: 'email',
            currentPassword: body?.currentPassword,
          });
          return json(200, { ok: true, user });
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/totp\/remove$/,
      authedHuman(async ({ auth, body, ip }) => {
        const rlKey = `mfarmbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const user = await authService.removeMfaMethod(auth.session, auth.user.id, {
            method: 'totp',
            currentPassword: body?.currentPassword,
          });
          return json(200, { ok: true, user });
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'GET',
      /^\/api\/auth\/mfa\/passkeys$/,
      authedHuman(async ({ auth }) => {
        const passkeys = await authService.listPasskeys(auth.user.id);
        return json(200, { passkeys });
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/passkey\/register\/options$/,
      authedHuman(async ({ auth, body, ip, req }) => {
        const rlKey = `mfastartbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.startPasskeyRegistration(auth.session, auth.user.id, {
            currentPassword: body?.currentPassword,
            req,
          });
          return json(200, out);
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/passkey\/register\/verify$/,
      authedHuman(async ({ auth, body, ip, req }) => {
        const rlKey = `mfaenrollbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.verifyPasskeyRegistration(auth.session, auth.user.id, {
            response: body?.response ?? body,
            label: body?.label,
            req,
            userAgent: req.headers['user-agent'],
            ipAddress: ip,
          });
          return json(
            200,
            {
              ok: true,
              user: out.user,
              passkey: out.passkey,
              ...(out.recoveryCodes ? { recoveryCodes: out.recoveryCodes } : {}),
            },
            out.token ? { 'Set-Cookie': sessionCookieHeader(req, config, out.token, out.maxAge) } : {},
          );
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/passkey\/challenge\/options$/,
      async ({ body, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        const auth = await authService.authenticateRequest(req, { allowPendingMfa: true });
        if (!auth || auth.type !== 'session') return json(401, { error: 'Sign in required', locked: true });
        const purpose = body?.purpose === 'action' ? 'action' : 'authenticate';
        if (purpose === 'action' && !auth.session.mfaVerified) {
          return json(403, { error: 'MFA verification required', code: 'mfa_required' });
        }
        const out = await authService.startPasskeyChallenge(auth.session, auth.user.id, { purpose, req });
        return json(200, out);
      },
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/passkey\/challenge\/verify$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        const auth = await authService.authenticateRequest(req, { allowPendingMfa: true });
        if (!auth || auth.type !== 'session') return json(401, { error: 'Sign in required', locked: true });
        const rlKey = `mfabad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.verifyPasskeyChallenge(auth.session, auth.user.id, {
            response: body?.response ?? body,
            req,
            userAgent: req.headers['user-agent'],
            ipAddress: ip,
          });
          return json(
            200,
            {
              ok: true,
              user: out.user,
              usedRecoveryCode: false,
              remainingRecoveryCodes: out.remainingRecoveryCodes,
            },
            { 'Set-Cookie': sessionCookieHeader(req, config, out.token, out.maxAge) },
          );
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            return recentCount(rlKey) >= MAX_BAD_ATTEMPTS ? throttled() : json(401, { error: err.message, code: err.code });
          }
          throw err;
        }
      },
    ],
    [
      'POST',
      new RegExp(`^/api/auth/mfa/passkeys/${ID}/remove$`),
      authedHuman(async ({ auth, body, ip }, [id]) => {
        const rlKey = `mfarmbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.removePasskey(auth.session, auth.user.id, {
            passkeyId: Number(id),
            currentPassword: body?.currentPassword,
          });
          return json(200, { ok: true, user: out.user });
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'GET',
      /^\/api\/auth\/mfa\/enroll\/pending$/,
      authedHuman(async ({ auth }) => {
        const out = await authService.getPendingMfaEnrollment(auth.session, auth.user.id);
        return json(200, out);
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/enroll\/start$/,
      authedHuman(async ({ auth, body, ip }) => {
        const rlKey = `mfastartbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.startMfaEnrollment(auth.session, auth.user.id, body);
          return json(200, out);
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/enroll\/confirm$/,
      authedHuman(async ({ auth, body, ip, req }) => {
        const rlKey = `mfaenrollbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.confirmMfaEnrollment(auth.session, auth.user.id, {
            code: body.code,
            userAgent: req.headers['user-agent'],
            ipAddress: ip,
          });
          return json(
            200,
            {
              ok: true,
              user: out.user,
              ...(out.recoveryCodes ? { recoveryCodes: out.recoveryCodes } : {}),
            },
            out.token ? { 'Set-Cookie': sessionCookieHeader(req, config, out.token, out.maxAge) } : {},
          );
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/recovery\/regenerate$/,
      authedHuman(async ({ auth, body, ip, req }) => {
        if (!(auth.user.mfaEnabled && auth.session.mfaVerified)) {
          return json(403, { error: 'MFA verification required', code: 'mfa_required' });
        }
        const rlKey = `mfaregenbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const out = await authService.regenerateRecoveryCodes(auth.user.id, { ...body, req });
          return json(200, { ok: true, recoveryCodes: out.recoveryCodes });
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/mfa\/disable$/,
      authedHuman(async ({ auth, body, ip, req }) => {
        if (!(auth.user.mfaEnabled && auth.session.mfaVerified)) {
          return json(403, { error: 'MFA verification required', code: 'mfa_required' });
        }
        const rlKey = `mfadisablebad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          await authService.disableMfa(auth.user.id, { ...body, req });
          return json(200, { ok: true }, { 'Set-Cookie': sessionCookieHeader(req, config, '', 0) });
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/logout$/,
      async ({ req }) => {
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        if (authService) await authService.logout(req);
        return json(200, { ok: true }, { 'Set-Cookie': sessionCookieHeader(req, config, '', 0) });
      },
    ],
    [
      'POST',
      /^\/api\/auth\/password$/,
      authedHuman(async ({ auth, body }) => {
        await authService.changePassword(auth.user.id, body);
        return json(200, { ok: true });
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/pin$/,
      authedHuman(async ({ auth, body }) => {
        const user = await authService.setPin(auth.user.id, body);
        return json(200, { ok: true, user });
      }),
    ],
    [
      'POST',
      /^\/api\/auth\/verify-batch-pin$/,
      signCapableHuman(async ({ auth, body }) => {
        const out = await authService.verifyBatchPin(auth.session, auth.user, body);
        return json(200, { ok: true, verifiedAt: out.verifiedAt, expiresAt: out.expiresAt });
      }),
    ],

    [
      'GET',
      /^\/api\/account\/signature$/,
      authedHuman(async ({ auth }) => {
        const profile = await repo.getUserDefaultSignerProfile(auth.user.id);
        return json(200, {
          signature: profile
            ? {
                id: profile.id,
                name: profile.name,
                signatureSha256: profile.signatureSha256,
                updatedAt: profile.updatedAt,
                imageUrl: '/api/account/signature.png',
              }
            : null,
        });
      }),
    ],
    [
      'GET',
      /^\/api\/account\/signature\.png$/,
      authedHuman(async ({ auth }) => {
        const profile = await repo.getUserDefaultSignerProfile(auth.user.id);
        const png = profile ? await repo.getSignerSignature(profile.id) : null;
        if (!png) return json(404, { error: 'No default signature saved', code: 'not_found' });
        return file(png, 'default-signature.png', { type: 'image/png' });
      }),
    ],
    [
      'PUT',
      /^\/api\/account\/signature$/,
      authedHuman(async ({ auth, body }) => {
        const png = await validateSignaturePngDataUrl(body?.signature);
        const cleanName = String(body?.name ?? auth.user.displayName ?? '').trim();
        if (!cleanName || cleanName.length > 80) {
          return json(400, { error: 'Signer name must be 1–80 characters', code: 'invalid_name' });
        }
        const { profile, replaced } = await repo.setUserDefaultSignature({
          userId: auth.user.id,
          name: cleanName,
          signaturePng: png,
        });
        await repo.appendAudit({
          actorUserId: auth.user.id,
          action: 'account.default_signature_set',
          entityType: 'user',
          entityId: String(auth.user.id),
          details: { signerProfileId: profile.id, signatureSha256: profile.signatureSha256, replaced },
        });
        return json(200, {
          ok: true,
          signature: {
            id: profile.id,
            name: profile.name,
            signatureSha256: profile.signatureSha256,
            updatedAt: profile.updatedAt,
            imageUrl: '/api/account/signature.png',
          },
        });
      }),
    ],
    [
      'DELETE',
      /^\/api\/account\/signature$/,
      authedHuman(async ({ auth }) => {
        const { cleared } = await repo.clearUserDefaultSignature(auth.user.id);
        await repo.appendAudit({
          actorUserId: auth.user.id,
          action: 'account.default_signature_clear',
          entityType: 'user',
          entityId: String(auth.user.id),
          details: { cleared },
        });
        return json(200, { ok: true, cleared, signature: null });
      }),
    ],

    [
      'GET',
      /^\/api\/account\/export$/,
      authedHuman(async ({ auth }) => {
        const now = new Date();
        const canExportWorkspace = isSolo || auth.user.role === 'admin';
        const submissions = [];
        for (let page = 0; page < 10; page++) {
          const chunk = await repo.listSubmissions({ limit: 500, offset: page * 500 });
          submissions.push(...chunk);
          if (chunk.length < 500) break;
        }
        const visibleSubmissions = canExportWorkspace
          ? submissions
          : submissions.filter((s) => s.userId === auth.user.id);
        const batches = canExportWorkspace ? await repo.listBatches({ limit: 500 }) : [];
        const forms = canExportWorkspace && registry ? registry.list({ includeInactive: true }) : [];
        const auditChain = canExportWorkspace ? await repo.verifyAuditChain() : null;
        await repo.appendAudit({
          actorUserId: auth.user.id,
          action: 'account.data_export',
          entityType: 'user',
          entityId: String(auth.user.id),
          details: { scope: canExportWorkspace ? 'workspace' : 'personal', submissionCount: visibleSubmissions.length },
        });
        const exportPayload = {
          exportedAt: now.toISOString(),
          plan: config.auth?.plan ?? null,
          account: {
            id: auth.user.id,
            email: auth.user.email,
            displayName: auth.user.displayName,
            ...(isSolo ? {} : { role: auth.user.role }),
            hasPin: Boolean(auth.user.hasPin),
            mfaEnabled: Boolean(auth.user.mfaEnabled),
            mfaMethods: auth.user.mfaMethods || [],
            createdAt: auth.user.createdAt,
            lastLoginAt: auth.user.lastLoginAt,
          },
          ...(canExportWorkspace ? { forms, batches, auditChain } : {}),
          submissions: visibleSubmissions,
        };
        const dateTag = now.toISOString().slice(0, 10);
        return {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="r4f-data-export-${dateTag}.json"`,
            'Cache-Control': 'no-store',
          },
          body: `${JSON.stringify(exportPayload, null, 2)}\n`,
        };
      }),
    ],

    // Admin routes (human admin session with enrolled + verified TOTP MFA only; Bearer tokens always refused).
    // User/seat/role management routes are disabled on Solo workspaces (#81).
    [
      'GET',
      /^\/api\/admin\/settings$/,
      teamAdminOnly(async () => json(200, { selfRegistration: await authService.getSelfRegistrationSettings() })),
    ],
    [
      'PATCH',
      /^\/api\/admin\/settings$/,
      teamAdminOnly(async ({ auth, body }) => {
        const sr = body?.selfRegistration;
        if (!sr || typeof sr !== 'object' || Array.isArray(sr)) {
          return json(400, { error: 'Missing selfRegistration payload', code: 'invalid_setting' });
        }
        const selfRegistration = await authService.updateSelfRegistrationSettings({
          ...sr,
          actorUserId: auth.user.id,
        });
        return json(200, { selfRegistration });
      }),
    ],
    [
      'GET',
      /^\/api\/admin\/roles$/,
      teamAdminOnly(async () => json(200, { roles: await authService.listWorkspaceRoles() })),
    ],
    [
      'POST',
      /^\/api\/admin\/roles$/,
      teamAdminOnly(async ({ auth, body }) => json(201, await authService.createWorkspaceRole({ ...body, actorUserId: auth.user.id }))),
    ],
    [
      'PATCH',
      /^\/api\/admin\/roles\/([a-zA-Z0-9_-]+)$/,
      teamAdminOnly(async ({ auth, body }, [slug]) =>
        json(200, await authService.updateWorkspaceRole(slug, { ...body, actorUserId: auth.user.id })),
      ),
    ],
    [
      'DELETE',
      /^\/api\/admin\/roles\/([a-zA-Z0-9_-]+)$/,
      teamAdminOnly(async ({ auth, body, url }, [slug]) => {
        const reassignTo = body?.reassignTo ?? url.searchParams.get('reassignTo') ?? null;
        return json(200, await authService.deleteWorkspaceRole(slug, { reassignTo, actorUserId: auth.user.id }));
      }),
    ],
    ['GET', /^\/api\/admin\/users$/, teamAdminOnly(async () => json(200, { users: await repo.listUsers(), roles: await repo.listWorkspaceRoles() }))],
    [
      'POST',
      /^\/api\/admin\/users$/,
      teamAdminOnly(async ({ auth, body }) => {
        const user = await authService.createUser({ ...body, actorUserId: auth.user.id });
        return json(201, { user });
      }),
    ],
    [
      'PATCH',
      new RegExp(`^/api/admin/users/${ID}$`),
      teamAdminOnly(async ({ auth, body }, [id]) => {
        const user = await authService.updateUser(Number(id), { ...body, actorUserId: auth.user.id });
        return json(200, { user });
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/admin/users/${ID}/unlock-pin$`),
      teamAdminOnly(async ({ auth }, [id]) => {
        const user = await authService.unlockUserPin(Number(id), { actorUserId: auth.user.id });
        return json(200, { user });
      }),
    ],
    [
      'POST',
      new RegExp(`^/api\/admin\/users\/${ID}\/reset-pin$`),
      teamAdminOnly(async ({ auth, body }, [id]) => {
        const user = await authService.resetUserPin(Number(id), { pin: body.pin, actorUserId: auth.user.id });
        return json(200, { user });
      }),
    ],
    [
      'POST',
      new RegExp(`^/api\/admin\/users\/${ID}\/reset-mfa$`),
      teamAdminOnly(async ({ auth, body, ip, req }, [id]) => {
        const rlKey = `mfaresetbad:${ip}:${auth.user.id}`;
        if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
        try {
          const user = await authService.adminResetUserMfa(auth.session, auth.user.id, Number(id), {
            currentPassword: body?.currentPassword,
            reason: body?.reason,
            method: body?.method,
            code: body?.code,
            passkeyResponse: body?.passkeyResponse,
            req,
          });
          return json(200, { ok: true, user });
        } catch (err) {
          if (err.status === 401) {
            limited(rlKey, MAX_BAD_ATTEMPTS);
            if (recentCount(rlKey) >= MAX_BAD_ATTEMPTS) return throttled();
          }
          throw err;
        }
      }),
    ],
    [
      'GET',
      /^\/api\/admin\/tokens$/,
      adminHuman(async () => json(200, { tokens: await repo.listApiTokens(), scopes: API_TOKEN_SCOPES, defaultScopes: DEFAULT_AGENT_SCOPES })),
    ],
    [
      'POST',
      /^\/api\/admin\/tokens$/,
      adminHuman(async ({ auth, body }) => {
        const created = await authService.createApiToken({ ...body, actorUserId: auth.user.id });
        return json(201, created);
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/admin/tokens/${ID}/revoke$`),
      adminHuman(async ({ auth }, [id]) => {
        const record = await authService.revokeApiToken(Number(id), { actorUserId: auth.user.id });
        return json(200, { record });
      }),
    ],
    [
      'GET',
      /^\/api\/audit\/verify$/,
      async ({ req, setActorUserId }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        const auth = await authService.authenticateRequest(req);
        if (!auth) return json(401, { error: 'Sign in required', locked: true });
        setActorUserId?.(auth.user.id);
        if (auth.type === 'token') {
          if (!auth.scopes.includes('records:read')) {
            return json(403, { error: 'Insufficient token scope' });
          }
        } else {
          if (!isSolo && auth.user.role !== 'admin') return json(403, { error: 'Forbidden' });
          const soloMfaOptional = Boolean(config.auth?.adminMfaOptional) && !auth.user.mfaEnabled;
          if (!soloMfaOptional && !authService.isMfaConfigured()) {
            return json(503, { error: 'MFA_KEY is not configured on the server', code: 'mfa_unconfigured' });
          }
          if (!soloMfaOptional && !(auth.user.mfaEnabled && auth.session?.mfaVerified)) {
            return json(403, {
              error: 'Administrator accounts must enroll and verify two-factor authentication (2FA) before accessing admin controls',
              code: 'mfa_enrollment_required',
              mfaEnrollmentRequired: true,
            });
          }
        }
        const auditReport = await repo.verifyAuditChain();
        const stageChains = await repo.verifyStageChains();
        return json(200, { ...auditReport, ok: auditReport.ok && stageChains.ok, stageChains });
      },
    ],
  ];
}
