import { hashToken } from '../auth/crypto.js';
import { hasCsrfHeader } from '../auth/routes.js';
import { eq, json, pdf, readRaw } from '../http.js';
import {
  copyAgentFormToDraft,
  getAgentFormVersions,
  MAX_AGENT_FORM_JSON_BYTES,
  previewAgentForm,
  publishAgentForm,
  setAgentFormGuestSigning,
  unpublishAgentForm,
  upsertAgentFormDraft,
} from './agent-forms-service.js';
import { getBuilderForm } from './builder-service.js';
import { listVaultCatalog, listVaultFormVersions } from './vault-service.js';

const FORM = '([a-z0-9-]+)';
const BEARER_RE = /^Bearer\s+(\S+)$/i;

async function readLargeJson(req) {
  const buf = await readRaw(req, MAX_AGENT_FORM_JSON_BYTES);
  const text = buf.toString('utf8');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    throw Object.assign(new Error(`Invalid JSON body: ${err.message}`), {
      status: 400,
      code: 'bad_json',
      expose: true,
    });
  }
}

/**
 * Agent-facing HTTP API for listing, authoring, copying, previewing, publishing,
 * and unpublishing forms in a tenant workspace (/api/agent/forms/*).
 *
 * Accepts either:
 *   - Pre-claim / tenant-scoped `FORMS_AGENT_TOKEN_SHA256` Bearer token
 *   - DB-backed Bearer API token with `forms:write` (admin owner) or `forms:read` (GET only)
 *   - Signed-in MFA-verified admin session + CSRF header
 *
 * Strictly isolated from `/api/records` and submission data.
 */
export function agentFormsRoutes({ config, repo = null, registry = null, auth = null }) {
  const formsDir = () => registry?.formsDir || config.formsDir;

  const authorize =
    ({ write = false } = {}) =>
    (fn) =>
    async (ctx, params) => {
      if (!repo) return json(503, { error: 'Forms repository is not configured', code: 'no_database' });

      const authHeader = String(ctx.req.headers.authorization || '');
      const bearer = BEARER_RE.exec(authHeader)?.[1] || '';
      if (bearer && config.formsAgent?.tokenSha256 && eq(hashToken(bearer), config.formsAgent.tokenSha256)) {
        return fn(
          {
            ...ctx,
            agentAuth: {
              type: 'forms_agent_token',
              user: null,
              scopes: ['forms:read', 'forms:write'],
              apiToken: null,
            },
          },
          params,
        );
      }

      if (!auth) return json(503, { error: 'Authentication requires a database', code: 'auth_unavailable' });
      const sessionAuth = await auth.authenticateRequest(ctx.req);
      if (!sessionAuth) return json(401, { error: 'Sign in or valid Bearer token required', locked: true });
      ctx.setActorUserId?.(sessionAuth.user.id);

      if (sessionAuth.type === 'session') {
        if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD' && !hasCsrfHeader(ctx.req)) {
          return json(403, { error: 'Missing X-R4F-CSRF header', code: 'csrf_missing' });
        }
        if (sessionAuth.user.role !== 'admin') {
          return json(403, { error: 'Forbidden', code: 'forbidden' });
        }
        const soloMfaOptional = Boolean(config.auth?.adminMfaOptional) && !sessionAuth.user.mfaEnabled;
        if (!soloMfaOptional && !auth.isMfaConfigured()) {
          return json(503, { error: 'MFA_KEY is not configured on the server', code: 'mfa_unconfigured' });
        }
        if (!soloMfaOptional && !(sessionAuth.user.mfaEnabled && sessionAuth.session?.mfaVerified)) {
          return json(403, {
            error: 'Administrator accounts must enroll and verify two-factor authentication (2FA)',
            code: 'mfa_enrollment_required',
          });
        }
        return fn({ ...ctx, agentAuth: sessionAuth }, params);
      }

      const scopes = sessionAuth.scopes || [];
      if (write) {
        if (!scopes.includes('forms:write')) {
          return json(403, { error: 'Insufficient token scope (forms:write required)', code: 'insufficient_scope' });
        }
        if (sessionAuth.user.role !== 'admin') {
          return json(403, { error: 'forms:write token requires an administrator owner', code: 'forbidden' });
        }
      } else if (!scopes.includes('forms:write') && !scopes.includes('forms:read')) {
        return json(403, { error: 'Insufficient token scope (forms:read or forms:write required)', code: 'insufficient_scope' });
      }

      return fn({ ...ctx, agentAuth: sessionAuth }, params);
    };

  const readOnly = authorize({ write: false });
  const writeAuth = authorize({ write: true });

  const actorDetails = (agentAuth) => ({
    via: agentAuth.type === 'forms_agent_token' ? 'forms_agent_token' : agentAuth.type,
    ...(agentAuth.apiToken?.tokenPrefix ? { tokenPrefix: agentAuth.apiToken.tokenPrefix } : {}),
  });

  return [
    [
      'GET',
      /^\/api\/agent\/forms$/,
      readOnly(async () => {
        if (registry?.syncFromRepo) await registry.syncFromRepo(repo);
        return json(200, await listVaultCatalog({ registry, repo, formsDir: formsDir() }));
      }),
    ],
    [
      'GET',
      new RegExp(`^/api/agent/forms/${FORM}/versions$`),
      readOnly(async (_ctx, [id]) => json(200, await getAgentFormVersions({ registry, repo, id }))),
    ],
    [
      'GET',
      new RegExp(`^/api/agent/forms/${FORM}$`),
      readOnly(async (_ctx, [id]) => {
        if (registry?.syncFromRepo && !registry.has(id)) await registry.syncFromRepo(repo);
        const [detail, versionHistory] = await Promise.all([
          getBuilderForm({ formsDir: formsDir(), id, repo }),
          listVaultFormVersions({ registry, repo, formId: id }),
        ]);
        return json(200, { ...detail, versions: versionHistory.versions });
      }),
    ],
    [
      'PUT',
      new RegExp(`^/api/agent/forms/${FORM}$`),
      writeAuth(async ({ req, agentAuth }, [rawId]) => {
        const body = await readLargeJson(req);
        const rawDef = body?.def ?? (body?.fields ? body : null);
        const out = await upsertAgentFormDraft({
          formsDir: formsDir(),
          registry,
          repo,
          id: rawId,
          def: rawDef,
          templatePdfBase64: body?.templatePdfBase64 ?? null,
          blankTemplate: body?.blankTemplate ?? null,
          category: body?.category ?? null,
          actorUserId: agentAuth.user?.id ?? null,
          auditDetails: actorDetails(agentAuth),
        });
        const { status, ...payload } = out;
        return json(status, payload);
      }),
      { raw: true },
    ],
    [
      'POST',
      new RegExp(`^/api/agent/forms/${FORM}/copy$`),
      writeAuth(async ({ body, agentAuth }, [id]) => {
        const out = await copyAgentFormToDraft({
          formsDir: formsDir(),
          registry,
          repo,
          sourceFormId: id,
          sourceVersion: body?.version ?? null,
          draftId: body?.draftId || null,
          title: body?.title || null,
          actorUserId: agentAuth.user?.id ?? null,
          auditDetails: actorDetails(agentAuth),
        });
        const { status, ...payload } = out;
        return json(status, payload);
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/agent/forms/${FORM}/publish$`),
      writeAuth(async ({ body, agentAuth }, [id]) =>
        json(
          200,
          await publishAgentForm({
            formsDir: formsDir(),
            registry,
            repo,
            formId: id,
            mode: body?.mode || 'new',
            replaceFormId: body?.replaceFormId || null,
            includeParent: body?.includeParent === true,
            actorUserId: agentAuth.user?.id ?? null,
            auditDetails: actorDetails(agentAuth),
          }),
        ),
      ),
    ],
    [
      'POST',
      new RegExp(`^/api/agent/forms/${FORM}/unpublish$`),
      writeAuth(async ({ body, agentAuth }, [id]) =>
        json(
          200,
          await unpublishAgentForm({
            registry,
            repo,
            formId: id,
            cascade: body?.cascade === true,
            actorUserId: agentAuth.user?.id ?? null,
          }),
        ),
      ),
    ],
    [
      'PUT',
      new RegExp(`^/api/agent/forms/${FORM}/guest-signing$`),
      writeAuth(async ({ body, agentAuth }, [id]) =>
        json(
          200,
          await setAgentFormGuestSigning({
            registry,
            repo,
            formId: id,
            enabled: body?.enabled,
            actorUserId: agentAuth.user?.id ?? null,
          }),
        ),
      ),
    ],
    [
      'POST',
      new RegExp(`^/api/agent/forms/${FORM}/preview$`),
      writeAuth(async ({ body }, [id]) => {
        const out = await previewAgentForm({
          formsDir: formsDir(),
          registry,
          repo,
          id,
          def: body?.def ?? null,
          values: body?.values || {},
        });
        return pdf(out.pdf, out.filename);
      }),
    ],
  ];
}
