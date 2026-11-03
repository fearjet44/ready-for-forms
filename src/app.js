import http from 'node:http';
import crypto from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from './config.js';
import { loadRegistry } from './forms/registry.js';
import { renderForm, submitForm } from './submit.js';

const MAX_BODY_BYTES = 1_000_000;
const WINDOW_MS = 600_000;
const MAX_SUBMITS = 10; // per IP per window
const MAX_BAD_CODES = 5; // per IP per window
const PUBLIC_DIR = path.resolve(new URL('../public/', import.meta.url).pathname);
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'";
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const eq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Unlock token: HMAC of a fixed label keyed by ACCESS_CODE. Lets the browser keep the unlock in sessionStorage
// without ever holding or seeing the code itself; rotating ACCESS_CODE invalidates all tokens.
export const unlockToken = (code) => crypto.createHmac('sha256', String(code)).update('cdc-att-unlock-v1').digest('base64url');

/**
 * Build the request handler. Dependencies are injected so tests can run the whole HTTP
 * surface with an in-memory repository; `send` overrides the mail transport.
 */
export function createApp({ config, registry, repo = null, send, logger = console }) {
  const hits = new Map(); // key -> [timestamps]
  const limited = (key, max) => {
    const now = Date.now();
    const a = (hits.get(key) || []).filter((t) => now - t < WINDOW_MS);
    a.push(now);
    hits.set(key, a);
    return a.length > max;
  };
  const recentBad = (ip) => (hits.get('bad:' + ip) || []).filter((t) => Date.now() - t < WINDOW_MS).length;
  const throttled = () => [429, { error: 'Too many attempts – try again in 10 minutes', throttled: true }];

  // Shared gate for unlock, render and submit. Returns null when allowed, else [status, body].
  const gate = (ip, b) => {
    if (!config.accessCode) return null;
    if (recentBad(ip) >= MAX_BAD_CODES) return throttled();
    if (eq(b.unlockToken || '', unlockToken(config.accessCode)) || eq(b.accessCode || '', config.accessCode)) return null;
    limited('bad:' + ip, MAX_BAD_CODES);
    return recentBad(ip) >= MAX_BAD_CODES ? throttled() : [401, { error: 'Incorrect access code' }];
  };

  const routes = [
    ['GET', /^\/healthz$/, async () => json(200, { ok: true, dryRun: config.dryRun, db: repo ? repo.dialect : 'none' })],
    [
      'GET',
      /^\/api\/config$/,
      async () =>
        json(200, {
          defaultTo: config.defaultTo,
          accessCodeRequired: Boolean(config.accessCode),
          dryRun: config.dryRun,
          mailReady: config.dryRun || config.missing.length === 0,
        }),
    ],
    ['GET', /^\/api\/forms$/, async () => json(200, { forms: registry.list() })],
    [
      'GET',
      /^\/api\/forms\/([a-z0-9-]+)$/,
      async (_ctx, [id]) => {
        const { def, templateSha256 } = registry.get(id);
        return json(200, { ...def, templateSha256 });
      },
    ],
    [
      'GET',
      /^\/api\/forms\/([a-z0-9-]+)\/template\.pdf$/,
      async (_ctx, [id]) => pdf(registry.get(id).templateBytes, `${id}-blank.pdf`),
    ],
    [
      'POST',
      /^\/api\/unlock$/,
      async ({ body, ip }) => {
        const g = gate(ip, body);
        if (g) return json(...g);
        return json(200, { ok: true, unlockToken: config.accessCode ? unlockToken(config.accessCode) : '' });
      },
    ],
    [
      'POST',
      /^\/api\/forms\/([a-z0-9-]+)\/render$/,
      async ({ body, ip }, [id]) => {
        const g = gate(ip, body);
        if (g) return json(...g);
        const out = await renderForm(registry.get(id), body);
        return pdf(out.pdf, out.filename);
      },
    ],
    [
      'POST',
      /^\/api\/forms\/([a-z0-9-]+)\/submit$/,
      async ({ body, ip }, [id]) => {
        const g = gate(ip, body);
        if (g) return json(...g);
        const form = registry.get(id);
        if (limited('ok:' + ip, MAX_SUBMITS)) return json(429, { error: 'Too many submissions' });
        const out = await submitForm({ form, body, config, repo, send });
        return json(out.status, out.body);
      },
    ],
  ];

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    try {
      for (const [method, re, fn] of routes) {
        const m = re.exec(url.pathname);
        if (!m || req.method !== method) continue;
        const body = method === 'POST' ? await readJson(req) : null;
        return respond(res, await fn({ body, ip }, m.slice(1)));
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
      const out = json(status, { error: status >= 500 ? 'Failed to generate PDF' : err.message, errors: err.errors });
      // The unread remainder of an oversize body would poison a kept-alive connection.
      if (status === 413) out.headers.Connection = 'close';
      return respond(res, out);
    }
  };
}

/** http.Server with config/registry defaults, for server.js and tests. */
export function createServer({ config = loadConfig(), registry = loadRegistry(config.formsDir), repo = null, send, logger } = {}) {
  return http.createServer(createApp({ config, registry, repo, send, logger }));
}

async function serveStatic(pathname) {
  let rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  const full = path.resolve(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR + path.sep)) return null;
  const type = STATIC_TYPES[path.extname(full)];
  if (!type) return null;
  try {
    if (!(await stat(full)).isFile()) return null;
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-store' };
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

const json = (status, data) => ({
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  body: JSON.stringify(data),
});

const pdf = (bytes, filename) => ({
  status: 200,
  headers: {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `inline; filename="${filename}"`,
    'Cache-Control': 'no-store',
  },
  body: Buffer.from(bytes),
});

function respond(res, { status, headers, body }) {
  res.writeHead(status, { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers });
  res.end(body);
}
