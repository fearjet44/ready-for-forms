import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { renderForm, submitForm } from './submit.js';

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const PUBLIC_DIR = new URL('../public/', import.meta.url).pathname;
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/**
 * Build the request handler. Dependencies are injected so tests can run the
 * whole HTTP surface with an in-memory repository and a fake fetch.
 */
export function createApp({ config, registry, repo = null, fetchImpl = globalThis.fetch, logger = console }) {
  const routes = [
    ['GET', /^\/healthz$/, async () => json(200, { ok: true, dryRun: config.dryRun, db: repo ? repo.dialect : 'none' })],
    [
      'GET',
      /^\/api\/config$/,
      async () => json(200, { dryRun: config.dryRun, defaultRecipient: config.mail.defaultRecipient || null }),
    ],
    ['GET', /^\/api\/forms$/, async () => json(200, { forms: registry.list() })],
    [
      'GET',
      /^\/api\/forms\/([a-z0-9-]+)$/,
      async (_req, [id]) => {
        const { def, templateSha256 } = registry.get(id);
        return json(200, { ...def, templateSha256 });
      },
    ],
    [
      'GET',
      /^\/api\/forms\/([a-z0-9-]+)\/template\.pdf$/,
      async (_req, [id]) => pdf(registry.get(id).templateBytes, `${id}-blank.pdf`),
    ],
    [
      'POST',
      /^\/api\/forms\/([a-z0-9-]+)\/render$/,
      async (req, [id]) => {
        const body = await readJson(req);
        const { bytes, filename, warnings } = await renderForm(registry.get(id), body.values);
        return pdf(bytes, filename, { 'X-Render-Warnings': String(warnings.length) });
      },
    ],
    [
      'POST',
      /^\/api\/forms\/([a-z0-9-]+)\/submit$/,
      async (req, [id]) => {
        const body = await readJson(req);
        const result = await submitForm({ form: registry.get(id), body, config, repo, fetchImpl, logger });
        return json(200, result);
      },
    ],
  ];

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    try {
      for (const [method, re, fn] of routes) {
        const m = re.exec(url.pathname);
        if (!m) continue;
        if (req.method !== method) continue;
        return send(res, await fn(req, m.slice(1)));
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const file = await serveStatic(url.pathname);
        if (file) return send(res, file);
      }
      return send(res, json(404, { ok: false, error: 'Not found' }));
    } catch (err) {
      const status = err.status && err.status < 600 ? err.status : 500;
      if (status >= 500) logger.error?.(`[${req.method} ${url.pathname}]`, err);
      return send(res, json(status, { ok: false, error: status >= 500 ? 'Internal error' : err.message, errors: err.errors }));
    }
  };
}

async function serveStatic(pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const full = path.resolve(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR)) return null;
  const type = STATIC_TYPES[path.extname(full)];
  if (!type) return null;
  try {
    return { status: 200, headers: { 'Content-Type': type, 'Cache-Control': 'no-cache' }, body: await readFile(full) };
  } catch {
    return null;
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('Request body must be JSON'), { status: 400 });
  }
}

const json = (status, data) => ({
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  body: JSON.stringify(data),
});

const pdf = (bytes, filename, extra = {}) => ({
  status: 200,
  headers: {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `inline; filename="${filename}"`,
    'Cache-Control': 'no-store',
    ...extra,
  },
  body: Buffer.from(bytes),
});

function send(res, { status, headers, body }) {
  res.writeHead(status, { 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(body);
}
