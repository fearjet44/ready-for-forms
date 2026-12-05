import { json } from '../http.js';
import { API_TOKEN_SCOPES } from './crypto.js';
import { SESSION_COOKIE } from './service.js';

const MAX_BAD_LOGINS = 5; // per IP per window
const ID = '(\\d{1,12})';

export function hasCsrfHeader(req, { allowLegacyBatch = false } = {}) {
  if (req.headers['x-r4f-csrf'] === '1') return true;
  return Boolean(allowLegacyBatch && req.headers['x-r4f-batch'] === '1');
}

export function sessionCookieHeader(req, config, value, maxAge) {
  const https = req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  const secure = config.auth?.cookieSecure === true || (config.auth?.cookieSecure == null && https);
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function authRoutes({ config, authService, repo, limited, recentCount, requireAuth }) {
  const adminHuman = (fn) => requireAuth({ roles: ['admin'], allowToken: false })(fn);
  const authedHuman = (fn) => requireAuth({ allowToken: false })(fn);
  const signCapableHuman = (fn) => requireAuth({ roles: ['admin', 'pilot', 'mechanic'], allowToken: false })(fn);

  return [
    [
      'GET',
      /^\/api\/auth\/me$/,
      async ({ req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        const auth = await authService.authenticateRequest(req);
        if (!auth) return json(200, { authenticated: false, setupRequired: await authService.setupRequired() });
        return json(200, {
          authenticated: true,
          user: auth.user,
          authType: auth.type,
          batchPinVerified: auth.type === 'session' ? authService.isBatchPinValid(auth.session, auth.user) : false,
          batchPinVerifiedAt: auth.session?.batchPinVerifiedAt ?? null,
        });
      },
    ],
    [
      'POST',
      /^\/api\/auth\/login$/,
      async ({ body, ip, req }) => {
        if (!authService) return json(503, { error: 'Authentication requires a database' });
        if (!hasCsrfHeader(req)) return json(403, { error: 'Missing X-R4F-CSRF header' });
        const throttled = () => json(429, { error: 'Too many attempts – try again in 10 minutes', throttled: true });
        if (recentCount('loginbad:' + ip) >= MAX_BAD_LOGINS) return throttled();
        try {
          const out = await authService.login({
            email: body.email,
            password: body.password,
            userAgent: req.headers['user-agent'],
            ipAddress: ip,
          });
          return json(200, { ok: true, user: out.user }, { 'Set-Cookie': sessionCookieHeader(req, config, out.token, out.maxAge) });
        } catch (err) {
          if (err.status === 401) {
            limited('loginbad:' + ip, MAX_BAD_LOGINS);
            return recentCount('loginbad:' + ip) >= MAX_BAD_LOGINS ? throttled() : json(401, { error: err.message });
          }
          throw err;
        }
      },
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

    // Admin routes (human admin session only; Bearer tokens always refused)
    ['GET', /^\/api\/admin\/users$/, adminHuman(async () => json(200, { users: await repo.listUsers() }))],
    [
      'POST',
      /^\/api\/admin\/users$/,
      adminHuman(async ({ auth, body }) => {
        const user = await authService.createUser({ ...body, actorUserId: auth.user.id });
        return json(201, { user });
      }),
    ],
    [
      'PATCH',
      new RegExp(`^/api/admin/users/${ID}$`),
      adminHuman(async ({ auth, body }, [id]) => {
        const user = await authService.updateUser(Number(id), { ...body, actorUserId: auth.user.id });
        return json(200, { user });
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/admin/users/${ID}/unlock-pin$`),
      adminHuman(async ({ auth }, [id]) => {
        const user = await authService.unlockUserPin(Number(id), { actorUserId: auth.user.id });
        return json(200, { user });
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/admin/users/${ID}/reset-pin$`),
      adminHuman(async ({ auth, body }, [id]) => {
        const user = await authService.resetUserPin(Number(id), { pin: body.pin, actorUserId: auth.user.id });
        return json(200, { user });
      }),
    ],
    [
      'GET',
      /^\/api\/admin\/tokens$/,
      adminHuman(async () => json(200, { tokens: await repo.listApiTokens(), scopes: API_TOKEN_SCOPES })),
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
      adminHuman(async () => json(200, await repo.verifyAuditChain())),
    ],
  ];
}
