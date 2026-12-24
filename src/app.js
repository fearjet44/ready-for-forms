import http from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentRoutes } from './agent/routes.js';
import { createAgentService } from './agent/service.js';
import { authRoutes, hasCsrfHeader } from './auth/routes.js';
import { signCapableRoleSlugs } from './auth/roles.js';
import { createAuthService } from './auth/service.js';
import { batchGuestRoutes } from './batch/guest-routes.js';
import { batchRoutes } from './batch/routes.js';
import { createBatchService } from './batch/service.js';
import { loadConfig } from './config.js';
import { loadRegistry, resolveFormVersion } from './forms/registry.js';
import { effectiveStageRoles, getOrgBrandingSettings, getOrgStageRoleOverrides } from './forms/org-settings.js';
import { orgSettingsRoutes } from './forms/org-settings-routes.js';
import { agentFormsRoutes } from './forms/agent-forms-routes.js';
import { builderRoutes } from './forms/builder-routes.js';
import { resolveSerialOwner, resolveSerialScheme } from './forms/serial.js';
import { resolveEffectiveSigning } from './forms/signing.js';
import { serialRoutes } from './forms/serial-routes.js';
import { hasStages, STAGE_ROLES } from './forms/stages.js';
import { stageRoutes } from './forms/stage-routes.js';
import { getFormSerialControlState, getOrgSerialSettings } from './forms/serial-settings.js';
import { techLogRoutes } from './forms/tech-log-routes.js';
import { vaultRoutes } from './forms/vault-routes.js';
import { deliveryRoutes, resolveRequestBaseUrl } from './delivery/routes.js';
import { createDeliveryService } from './delivery/service.js';
import { guestRoutes } from './guest/routes.js';
import { createGuestService } from './guest/service.js';
import { json, pdf } from './http.js';
import { createPdfSigner } from './pdf/sign-provider.js';
import { appFaviconIco, appIconPng } from './icon.js';
import { mcpRoutes } from './mcp/routes.js';
import { recordsRoutes } from './records/routes.js';
import { renderForm, submitForm } from './submit.js';

const APP_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || 'unknown';

const MAX_BODY_BYTES = 1_000_000;
const WINDOW_MS = 600_000;
const MAX_SUBMITS = 10; // per IP per window
const PUBLIC_DIR = path.resolve(new URL('../public/', import.meta.url).pathname);
// pdf.js renders batch previews in the browser; its files are served from node_modules, not committed.
const PDFJS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.resolve('pdfjs-dist'))), '..');
const PDFJS_FILES = /^(legacy\/build\/pdf(\.worker)?\.min\.mjs|standard_fonts\/[\w.-]+\.(pfb|ttf)|cmaps\/[\w.-]+\.bcmap|wasm\/[\w.-]+\.(wasm|js))$/;
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'";
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.bcmap': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

/**
 * Build the request handler. Dependencies are injected so tests can run the whole HTTP
 * surface with an in-memory repository; `send` overrides the mail transport.
 */
export function createApp({
  config,
  registry,
  repo = null,
  send,
  logger = console,
  batchService,
  authService,
  deliveryService,
  agentService,
  guestService,
  pdfSigner,
  version = APP_VERSION,
  fetchImpl,
  dnsLookup,
}) {
  const hits = new Map(); // key -> [timestamps]
  const limited = (key, max) => {
    const now = Date.now();
    const a = (hits.get(key) || []).filter((t) => now - t < WINDOW_MS);
    a.push(now);
    hits.set(key, a);
    return a.length > max;
  };
  const recentCount = (key) => (hits.get(key) || []).filter((t) => Date.now() - t < WINDOW_MS).length;
  const effectivePdfSigner = pdfSigner || createPdfSigner(config?.pdfSigning, { logger });
  const auth = authService || (repo ? createAuthService({ repo, config }) : null);
  const agent = agentService || (repo ? createAgentService({ repo }) : null);
  const delivery = deliveryService || (repo ? createDeliveryService({ repo, registry, config, send, fetchImpl, dnsLookup, logger }) : null);
  const guest = guestService || (repo ? createGuestService({ repo, registry, config, send, logger, pdfSigner: effectivePdfSigner }) : null);
  const batch = batchService || (repo ? createBatchService({ repo, limits: config.batch, deliveryService: delivery, logger, pdfSigner: effectivePdfSigner, config, send }) : null);

  const recordAdminCreateRejection = async ({ req, url, status, code, actorUserId = null, writeAudit = false }) => {
    if (req.method !== 'POST' || url.pathname !== '/api/admin/users') return;
    logger.warn?.(
      JSON.stringify({
        event: 'admin.user_create_rejected',
        method: req.method,
        path: url.pathname,
        status,
        code: code || null,
        actorUserId,
      }),
    );
    if (writeAudit && repo) {
      try {
        await repo.appendAudit({
          actorUserId,
          action: 'user.create_rejected',
          entityType: 'user',
          entityId: null,
          details: { reason: code || 'unknown', status },
        });
      } catch {
        // Never let audit logging failures mask the HTTP rejection response.
      }
    }
  };

  const requireAuth =
    ({ roles = null, signCapable = false, tokenScopes = null, allowToken = false, allowLegacyBatch = false, requireAdminMfa = false } = {}) =>
    (fn) =>
    async (ctx, params) => {
      const deny = async (status, code, payload, actorUserId = null) => {
        await recordAdminCreateRejection({
          req: ctx.req,
          url: ctx.url,
          status,
          code,
          actorUserId,
          writeAudit: actorUserId != null,
        });
        return json(status, payload);
      };
      if (!auth) return deny(503, 'auth_unavailable', { error: 'Authentication requires a database' });
      const sessionAuth = await auth.authenticateRequest(ctx.req);
      if (!sessionAuth) return deny(401, 'locked', { error: 'Sign in required', locked: true });
      const actorId = sessionAuth.user.id;
      ctx.setActorUserId?.(actorId);
      if (
        sessionAuth.type === 'session' &&
        ctx.req.method !== 'GET' &&
        ctx.req.method !== 'HEAD' &&
        !hasCsrfHeader(ctx.req, { allowLegacyBatch })
      ) {
        return deny(403, 'csrf_missing', { error: 'Missing X-R4F-CSRF header' }, actorId);
      }
      if (sessionAuth.type === 'token') {
        if (!allowToken) {
          return deny(
            403,
            'human_session_required',
            {
              error: 'This action requires a signed-in human session and cannot be performed with an API token',
              code: 'human_session_required',
            },
            actorId,
          );
        }
        if (!tokenScopes?.some((s) => sessionAuth.scopes.includes(s))) {
          return deny(
            403,
            'insufficient_scope',
            {
              error: `Insufficient token scope (requires ${tokenScopes.join(' or ')})`,
              code: 'insufficient_scope',
            },
            actorId,
          );
        }
      }
      if (roles && !(config.auth?.plan === 'solo' && sessionAuth.type === 'session') && !roles.includes(sessionAuth.user.role)) {
        return deny(403, 'forbidden', { error: 'Forbidden' }, actorId);
      }
      if (signCapable && !(config.auth?.plan === 'solo' && sessionAuth.type === 'session') && !sessionAuth.user.canSign) {
        return deny(403, 'forbidden', { error: 'Forbidden' }, actorId);
      }
      if (requireAdminMfa) {
        // Solo plan (#72, #80): 2FA is optional for the single user when not enrolled.
        // If 2FA is enrolled, they must still verify it for this session.
        const soloMfaOptional =
          Boolean(config.auth?.adminMfaOptional) &&
          sessionAuth.type === 'session' &&
          !sessionAuth.user.mfaEnabled;
        if (soloMfaOptional) {
          return fn({ ...ctx, auth: sessionAuth }, params);
        }
        if (!auth.isMfaConfigured()) {
          return deny(503, 'mfa_unconfigured', { error: 'MFA_KEY is not configured on the server', code: 'mfa_unconfigured' }, actorId);
        }
        if (!(sessionAuth.user.mfaEnabled && sessionAuth.session?.mfaVerified)) {
          return deny(
            403,
            'mfa_enrollment_required',
            {
              error: 'Administrator accounts must enroll and verify two-factor authentication (2FA) before accessing admin controls',
              code: 'mfa_enrollment_required',
              mfaEnrollmentRequired: true,
            },
            actorId,
          );
        }
      }
      return fn({ ...ctx, auth: sessionAuth }, params);
    };

  const formRead = (fn) => requireAuth({ allowToken: true, tokenScopes: ['forms:read'] })(fn);
  const formEdit = (fn) => requireAuth({ signCapable: true, allowToken: false })(fn);

  const routes = [
    ['GET', /^\/healthz$/, async () => json(200, { ok: true, dryRun: config.dryRun, db: repo ? repo.dialect : 'none' })],
    [
      'GET',
      /^\/api\/config$/,
      async () => {
        const setupRequired = auth ? await auth.setupRequired() : false;
        const selfReg = auth && !setupRequired ? await auth.getSelfRegistrationSettings() : null;
        const selfRegistrationEnabled = Boolean(selfReg?.enabled);
        const selfRegistrationPinApplicable = Boolean(selfRegistrationEnabled && selfReg?.canSign);
        const rawBranding = repo ? await getOrgBrandingSettings(repo) : null;
        const branding = rawBranding
          ? { orgName: rawBranding.orgName, hasLogo: rawBranding.hasLogo, logoUrl: rawBranding.logoUrl }
          : { orgName: null, hasLogo: false, logoUrl: null };
        return json(200, {
          defaultTo: config.defaultTo,
          dryRun: config.dryRun,
          mailReady: config.dryRun || config.missing.length === 0,
          authRequired: true,
          setupRequired,
          selfRegistrationEnabled,
          selfRegistrationPinApplicable,
          branding,
        });
      },
    ],
    ...authRoutes({ config, authService: auth, repo, registry, send, logger, limited, recentCount, requireAuth }),
    [
      'GET',
      /^\/api\/forms$/,
      formRead(async ({ url }) => {
        if (repo && registry?.syncFromRepo) await registry.syncFromRepo(repo);
        const inc = (url.searchParams.get('includeInactive') || '').trim().toLowerCase();
        const includeInactive = inc === '1' || inc === 'true';
        return json(200, { forms: registry.list({ includeInactive }) });
      }),
    ],
    [
      'GET',
      /^\/api\/forms\/([a-z0-9-]+)$/,
      formRead(async ({ url }, [id]) => {
        if (repo && registry?.syncFromRepo && !registry.has(id)) await registry.syncFromRepo(repo);
        const activeForm = registry.get(id);
        const requestedVersion = url.searchParams.get('version');
        const form = requestedVersion
          ? await resolveFormVersion({ registry, repo, formId: id, version: requestedVersion })
          : activeForm;
        const { def, templateSha256 } = form;
        let stages = def.stages;
        if (repo && hasStages(def)) {
          const workspaceRoles = await repo.listWorkspaceRoles();
          const signRoles = signCapableRoleSlugs(workspaceRoles);
          const { overrides } = await getOrgStageRoleOverrides(repo, { registry, logger, allowedRoles: signRoles });
          stages = def.stages.map((s) =>
            s.rolesConfigurable
              ? { ...s, defaultRoles: s.roles ? [...s.roles] : [...signRoles], roles: effectiveStageRoles(def.id, s, overrides, signRoles) }
              : { ...s, roles: effectiveStageRoles(def.id, s, overrides, signRoles) },
          );
        } else if (hasStages(def)) {
          stages = def.stages.map((s) => ({ ...s, roles: effectiveStageRoles(def.id, s, null, STAGE_ROLES) }));
        }
        const linkedForms = registry.linkedChildren(id);
        const active = registry.isActive(id);
        const guestSigningSupported = !hasStages(def);
        const dbFormRow = repo ? await repo.getVaultForm(id) : null;
        const guestSigningEnabled =
          guestSigningSupported && (dbFormRow ? Boolean(dbFormRow.guestSigningEnabled) : registry.isGuestSigningEnabled(id));
        const effectiveSigning = resolveEffectiveSigning(def);
        const activeVersion = Number(activeForm.def.version || 1);
        const out = {
          ...(stages !== def.stages ? { ...def, stages } : def),
          ...(effectiveSigning && !def.signing ? { signing: effectiveSigning } : {}),
          templateSha256,
          linkedForms,
          active,
          activeVersion,
          versionSuperseded: Number(def.version || 1) !== activeVersion,
          guestSigningSupported,
          guestSigningEnabled,
        };
        if (def.serial) {
          const owner = resolveSerialOwner(form, registry);
          const [ownerState, orgSettings] = await Promise.all([
            getFormSerialControlState({ repo, registry, formId: owner.def.id }),
            repo ? getOrgSerialSettings(repo) : null,
          ]);
          const scheme = resolveSerialScheme(owner.def, orgSettings?.scheme || null);
          const serialCfg = ownerState.serialConfig;
          return json(200, {
            ...out,
            serial: {
              ...def.serial,
              scheme,
              mode: serialCfg.mode,
              lineSource: serialCfg.lines?.lineSource || null,
              scopeField: serialCfg.lines?.scopeField || def.serial.scopeField || null,
              scopeLabel: serialCfg.lines?.scopeLabel || 'Serial Line',
              allowAdHocLines: Boolean(serialCfg.lines?.allowAdHocLines),
              activeLines: ownerState.activeLines,
            },
          });
        }
        return json(200, out);
      }),
    ],
    [
      'GET',
      /^\/api\/forms\/([a-z0-9-]+)\/template\.pdf$/,
      formRead(async ({ url }, [id]) => {
        const requestedVersion = url.searchParams.get('version');
        const form = requestedVersion
          ? await resolveFormVersion({ registry, repo, formId: id, version: requestedVersion })
          : registry.get(id);
        return pdf(form.templateBytes, `${id}-blank.pdf`);
      }),
    ],
    [
      'POST',
      /^\/api\/forms\/([a-z0-9-]+)\/render$/,
      formEdit(async ({ body }, [id]) => {
        const out = await renderForm(registry.get(id), body, new Date(), { repo, registry });
        return pdf(out.pdf, out.filename);
      }),
    ],
    [
      'POST',
      /^\/api\/forms\/([a-z0-9-]+)\/submit$/,
      formEdit(async ({ req, body, ip, auth: sessionAuth }, [id]) => {
        const form = registry.get(id);
        if (limited('ok:' + ip, MAX_SUBMITS)) return json(429, { error: 'Too many submissions' });
        const out = await submitForm({
          form,
          body,
          config,
          repo,
          registry,
          deliveryService: delivery,
          baseUrl: resolveRequestBaseUrl(req, config),
          logger,
          send,
          actorUserId: sessionAuth.user.id,
          signerName: sessionAuth.user.displayName,
          signerEmail: sessionAuth.user.email,
          authService: auth,
          pdfSigner: effectivePdfSigner,
        });
        return json(out.status, out.body);
      }),
    ],
    ['GET', /^\/apple-touch-icon\.png$/, async () => ({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }, body: appIconPng() })],
    ['GET', /^\/favicon\.ico$/, async () => ({ status: 200, headers: { 'Content-Type': 'image/x-icon', 'Cache-Control': 'public, max-age=86400' }, body: appFaviconIco() })],
    ['GET', /^\/vendor\/pdfjs\/(.+)$/, async (_ctx, [rel]) => (PDFJS_FILES.test(rel) ? serveFile(path.join(PDFJS_DIR, rel), 'public, max-age=86400') : null)],
    ...recordsRoutes({ repo, registry, requireAuth, pdfSigner: effectivePdfSigner }),
    ...(repo ? serialRoutes({ repo, registry, requireAuth }) : []),
    ...(repo ? vaultRoutes({ config, repo, registry, requireAuth }) : []),
    ...(repo ? orgSettingsRoutes({ repo, registry, requireAuth, logger, config }) : []),
    ...builderRoutes({ config, registry, repo, requireAuth }),
    ...agentFormsRoutes({ config, repo, registry, auth }),
    ...stageRoutes({ config, repo, registry, deliveryService: delivery, requireAuth, send, auth, logger, pdfSigner: effectivePdfSigner, limitSubmit: (ip) => limited('ok:' + ip, MAX_SUBMITS) }),
    ...techLogRoutes({ repo, registry, requireAuth }),
    ...(repo ? deliveryRoutes({ config, repo, registry, deliveryService: delivery, requireAuth }) : []),
    ...agentRoutes({ config, repo, agentService: agent, requireAuth, limited, recentCount }),
    ...guestRoutes({ config, repo, guestService: guest, deliveryService: delivery, requireAuth, limited, recentCount, send }),
    ...mcpRoutes({ repo, registry, authService: auth, config, version, limited, recentCount }),
    ...(batch ? batchRoutes({ config, service: batch, requireAuth, authService: auth, pdfSigner: effectivePdfSigner }) : []),
    ...(batch ? batchGuestRoutes({ config, repo, service: batch, limited, recentCount }) : []),
  ];

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    let actorUserId = null;
    try {
      for (const [method, re, fn, opts = {}] of routes) {
        const m = re.exec(url.pathname);
        if (!m || req.method !== method) continue;
        const body =
          (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') && !opts.raw
            ? await readJson(req)
            : null;
        const out = await fn({ body, ip, req, url, setActorUserId: (id) => { actorUserId = id; } }, m.slice(1));
        if (out) return await respond(res, out);
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (config.auth?.plan === 'solo' && /^\/admin(?:\/(?:index\.html)?)?$/.test(url.pathname)) {
          return respond(res, { status: 302, headers: { Location: '/configure/', 'Cache-Control': 'no-store' } });
        }
        const file = await serveStatic(url.pathname);
        if (file) return respond(res, file);
      }
      return respond(res, json(404, { error: 'Not found' }));
    } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 500;
      if (status >= 400) {
        await recordAdminCreateRejection({
          req,
          url,
          status,
          code: err.code || (status === 413 ? 'body_too_large' : status === 400 ? 'bad_json' : 'error'),
          actorUserId,
          writeAudit: false,
        });
      }
      // Message only: never log form values, names or addresses.
      if (status >= 500) logger.error?.(`[${req.method} ${url.pathname}] ${err.message}`);
      if (res.headersSent) return res.destroy();
      const message = status >= 500 && !err.expose ? 'Failed to generate PDF' : err.message;
      const out = json(status, {
        error: message,
        errors: err.errors,
        code: err.code,
        voidedSerial: err.voidedSerial,
        ...(err.lockedUntil !== undefined ? { lockedUntil: err.lockedUntil } : {}),
        ...(err.attemptsRemaining !== undefined ? { attemptsRemaining: err.attemptsRemaining } : {}),
        ...(err.completedAt !== undefined ? { completedAt: err.completedAt } : {}),
        ...(err.userCount !== undefined ? { userCount: err.userCount } : {}),
      });
      // The unread remainder of an oversize body would poison a kept-alive connection.
      if (status === 413) out.headers.Connection = 'close';
      return respond(res, out);
    }
  };
}

/** http.Server with config/registry defaults, for server.js and tests. */
export function createServer({
  config = loadConfig(),
  registry = loadRegistry(config.formsDir, { starterPacks: config.starterPacks }),
  repo = null,
  send,
  logger,
  batchService,
  authService,
  deliveryService,
  agentService,
  guestService,
  pdfSigner,
  version,
  fetchImpl,
  dnsLookup,
} = {}) {
  return http.createServer(
    createApp({ config, registry, repo, send, logger, batchService, authService, deliveryService, agentService, guestService, pdfSigner, version, fetchImpl, dnsLookup }),
  );
}

async function serveStatic(pathname) {
  let rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  const full = path.resolve(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR + path.sep)) return null;
  return serveFile(full);
}

async function serveFile(full, cacheControl = 'no-store') {
  const type = STATIC_TYPES[path.extname(full)];
  if (!type) return null;
  try {
    if (!(await stat(full)).isFile()) return null;
    const headers = { 'Content-Type': type, 'Cache-Control': cacheControl };
    if (type.startsWith('text/html')) headers['Content-Security-Policy'] = CSP;
    return { status: 200, headers, body: await readFile(full) };
  } catch {
    return null;
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Too large'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    return body && typeof body === 'object' ? body : {};
  } catch {
    throw Object.assign(new Error('Bad JSON'), { status: 400 });
  }
}

/** Buffer/string bodies are sent whole; async-iterable bodies (the batch ZIP) are streamed with backpressure. */
async function respond(res, { status, headers, body }) {
  res.writeHead(status, { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers });
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') return res.end(body);
  try {
    for await (const chunk of body) {
      if (res.destroyed) break;
      if (!res.write(chunk)) await new Promise((resolve) => (res.once('drain', resolve), res.once('close', resolve)));
    }
  } finally {
    res.end();
  }
}
