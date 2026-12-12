import { API_TOKEN_SCOPES, DEFAULT_AGENT_READ_SCOPES } from '../auth/crypto.js';
import { resolveRequestBaseUrl } from '../delivery/routes.js';
import { json } from '../http.js';

const ID = '(\\d{1,12})';
const MAX_BAD_REGISTER_ATTEMPTS = 10;

/**
 * Admin invite CRUD routes (MFA-gated human session only) plus the unauthenticated,
 * rate-limited single-use POST /api/agent/register redemption endpoint.
 */
export function agentRoutes({ config, repo, agentService, requireAuth, limited, recentCount }) {
  const adminHuman = (fn) => requireAuth({ roles: ['admin'], allowToken: false, requireAdminMfa: true })(fn);
  const needDb = () => {
    if (!repo || !agentService) {
      throw Object.assign(new Error('Agent invites require a database'), { status: 503, expose: true });
    }
  };

  return [
    [
      'GET',
      /^\/api\/admin\/agent-invites$/,
      adminHuman(async () => {
        needDb();
        return json(200, {
          invites: await agentService.listInvites(),
          scopes: API_TOKEN_SCOPES,
          defaultScopes: DEFAULT_AGENT_READ_SCOPES,
        });
      }),
    ],
    [
      'POST',
      /^\/api\/admin\/agent-invites$/,
      adminHuman(async ({ auth, body, req }) => {
        needDb();
        const created = await agentService.createInvite({
          label: body?.label,
          scopes: body?.scopes,
          ttlMinutes: body?.ttlMinutes ?? 15,
          userId: body?.userId ?? auth.user.id,
          tokenExpiresInDays: body?.tokenExpiresInDays ?? null,
          baseUrl: resolveRequestBaseUrl(req, config) || 'http://127.0.0.1:3000',
          actorUserId: auth.user.id,
        });
        return json(201, created);
      }),
    ],
    [
      'DELETE',
      new RegExp(`^/api/admin/agent-invites/${ID}$`),
      adminHuman(async ({ auth }, [id]) => {
        needDb();
        const invite = await agentService.revokeInvite(Number(id), { actorUserId: auth.user.id });
        return json(200, { invite });
      }),
    ],
    [
      'POST',
      /^\/api\/agent\/register$/,
      async ({ body, ip, req }) => {
        if (!repo || !agentService) return json(503, { error: 'Agent registration requires a database' });
        const rlKey = `agentreg:${ip}`;
        if (recentCount(rlKey) >= MAX_BAD_REGISTER_ATTEMPTS) {
          return json(429, { error: 'Too many registration attempts – try again in 10 minutes', throttled: true });
        }
        try {
          const out = await agentService.redeemInvite({
            code: body?.code,
            agentName: body?.agent_name ?? body?.agentName,
            baseUrl: resolveRequestBaseUrl(req, config) || 'http://127.0.0.1:3000',
          });
          return json(201, out);
        } catch (err) {
          limited(rlKey, MAX_BAD_REGISTER_ATTEMPTS);
          if (recentCount(rlKey) >= MAX_BAD_REGISTER_ATTEMPTS) {
            return json(429, { error: 'Too many registration attempts – try again in 10 minutes', throttled: true });
          }
          throw err;
        }
      },
    ],
  ];
}
