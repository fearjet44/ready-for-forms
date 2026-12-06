import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authRoutes, hasCsrfHeader } from './auth/routes.js';
import { createAuthService } from './auth/service.js';
import { batchRoutes } from './batch/routes.js';
import { createBatchService } from './batch/service.js';
import { loadConfig } from './config.js';
import { loadRegistry } from './forms/registry.js';
import { json, pdf } from './http.js';
import { appIconPng } from './icon.js';
import { recordsRoutes } from './records/routes.js';
import { renderForm, submitForm } from './submit.js';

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
export function createApp({ config, registry, repo = null, send, logger = console, batchService, authService }) {
  const hits = new Map(); // key -> [timestamps]
  const limited = (key, max) => {
    const now = Date.now();
    const a = (hits.get(key) || []).filter((t) => now - t < WINDOW_MS);
    a.push(now);
    hits.set(key, a);
    return a.length > max;
  };
  const recentCount = (key) => (hits.get(key) || []).filter((t) => Date.now() - t < WINDOW_MS).length;
  const auth = authService || (repo ? createAuthService({ repo, config }) : null);
  const batch = batchService || (repo ? createBatchService({ repo, limits: config.batch }) : null);

  const requireAuth =
    ({ roles = null, tokenScopes = null, allowToken = false, allowLegacyBatch = false, requireAdminMfa = false } = {}) =>
    (fn) =>
    async (ctx, params) => {
      if (!auth) return json(503, { error: 'Authentication requires a database' });
      const sessionAuth = await auth.authenticateRequest(ctx.req);
      if (!sessionAuth) return json(401, { error: 'Sign in required', locked: true });
      if (
        sessionAuth.type === 'session' &&
        ctx.req.method !== 'GET' &&
        ctx.req.method !== 'HEAD' &&
        !hasCsrfHeader(ctx.req, { allowLegacyBatch })
      ) {
        return json(403, { error: 'Missing X-R4F-CSRF header' });
      }
      if (sessionAuth.type === 'token') {
        if (!allowToken || !tokenScopes?.some((s) => sessionAuth.scopes.includes(s))) {
          return json(403, { error: 'Insufficient token scope' });
        }
      }
      if (roles && !roles.includes(sessionAuth.user.role)) {
        return json(403, { error: 'Forbidden' });
      }
      if (requireAdminMfa) {
        if (!auth.isMfaConfigured()) {
          return json(503, { error: 'MFA_KEY is not configured on the server', code: 'mfa_unconfigured' });
        }
        if (!(sessionAuth.user.mfaEnabled && sessionAuth.session?.mfaVerified)) {
          return json(403, {
            error: 'Administrator accounts must enroll and verify TOTP MFA before accessing admin controls',
            code: 'mfa_enrollment_required',
            mfaEnrollmentRequired: true,
          });
        }
      }
      return fn({ ...ctx, auth: sessionAuth }, params);
    };

  const formRead = (fn) => requireAuth({ allowToken: true, tokenScopes: ['forms:read'] })(fn);
  const formEdit = (fn) => requireAuth({ roles: ['admin', 'pilot', 'mechanic'], allowToken: false })(fn);

  const routes = [
    ['GET', /^\/healthz$/, async () => json(200, { ok: true, dryRun: config.dryRun, db: repo ? repo.dialect : 'none' })],
    [
      'GET',
      /^\/api\/config$/,
      async () =>
        json(200, {
          defaultTo: config.defaultTo,
          dryRun: config.dryRun,
          mailReady: config.dryRun || config.missing.length === 0,
          authRequired: true,
          setupRequired: auth ? await auth.setupRequired() : false,
        }),
    ],
    ...authRoutes({ config, authService: auth, repo, limited, recentCount, requireAuth }),
    ['GET', /^\/api\/forms$/, formRead(async () => json(200, { forms: registry.list() }))],
    [
      'GET',
      /^\/api\/forms\/([a-z0-9-]+)$/,
      formRead(async (_ctx, [id]) => {
        const { def, templateSha256 } = registry.get(id);
        return json(200, { ...def, templateSha256 });
      }),
    ],
    [
      'GET',
      /^\/api\/forms\/([a-z0-9-]+)\/template\.pdf$/,
      formRead(async (_ctx, [id]) => pdf(registry.get(id).templateBytes, `${id}-blank.pdf`)),
    ],
    [
      'POST',
      /^\/api\/forms\/([a-z0-9-]+)\/render$/,
      formEdit(async ({ body }, [id]) => {
        const out = await renderForm(registry.get(id), body);
        return pdf(out.pdf, out.filename);
      }),
    ],
    [
      'POST',
      /^\/api\/forms\/([a-z0-9-]+)\/submit$/,
      formEdit(async ({ body, ip, auth: sessionAuth }, [id]) => {
        const form = registry.get(id);
        if (limited('ok:' + ip, MAX_SUBMITS)) return json(429, { error: 'Too many submissions' });
        const out = await submitForm({
          form,
          body,
          config,
          repo,
          send,
          actorUserId: sessionAuth.user.id,
          signerName: sessionAuth.user.displayName,
          authService: auth,
        });
        return json(out.status, out.body);
      }),
    ],
    ['GET', /^\/apple-touch-icon\.png$/, async () => ({ status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }, body: appIconPng() })],
    ['GET', /^\/vendor\/pdfjs\/(.+)$/, async (_ctx, [rel]) => (PDFJS_FILES.test(rel) ? serveFile(path.join(PDFJS_DIR, rel), 'public, max-age=86400') : null)],
    ...recordsRoutes({ repo, registry, requireAuth }),
    ...(batch ? batchRoutes({ config, service: batch, requireAuth, authService: auth }) : []),
  ];

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    try {
      for (const [method, re, fn, opts = {}] of routes) {
        const m = re.exec(url.pathname);
        if (!m || req.method !== method) continue;
        const body = (method === 'POST' || method === 'PUT' || method === 'PATCH') && !opts.raw ? await readJson(req) : null;
        const out = await fn({ body, ip, req, url }, m.slice(1));
        if (out) return await respond(res, out);
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const file = await serveStatic(url.pathname);
        if (file) return respond(res, file);
      }
      return respond(res, json(404, { error: 'Not found' }));
    } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 500;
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
      });
      // The unread remainder of an oversize body would poison a kept-alive connection.
      if (status === 413) out.headers.Connection = 'close';
      return respond(res, out);
    }
  };
}

/** http.Server with config/registry defaults, for server.js and tests. */
export function createServer({ config = loadConfig(), registry = loadRegistry(config.formsDir), repo = null, send, logger, batchService, authService } = {}) {
  return http.createServer(createApp({ config, registry, repo, send, logger, batchService, authService }));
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
