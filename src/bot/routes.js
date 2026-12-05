import crypto from 'node:crypto';
import { eq, json } from '../http.js';
import { readOnlyRepo } from './readonly-repo.js';

const WINDOW_MS = 600_000;
const MAX_BAD_TOKENS = 5; // per IP per window
const BATCH_LIMIT = 50; // the same cap the iPad batch list uses
const OPEN = ['pending', 'signing', 'skipped'];
const BEARER = /^Bearer\s+(\S+)$/i;
const DOC_ROUTE = /^\/api\/bot\/batches\/(\d{1,12})$/;

export const tokenSha256 = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const batchSummary = (b) => ({
  batchId: b.id,
  kind: b.kind,
  serialScope: b.serialScope,
  createdAt: b.createdAt,
  updatedAt: b.updatedAt,
  signerName: b.signerName,
  counts: b.counts,
});

// Metadata only. No PDF bytes, signature hashes, placement, error text or user ids ever leave through here.
const queueDocument = (d) => ({
  documentId: d.id,
  position: d.position,
  filename: d.filename,
  pageCount: d.pageCount,
  status: d.status,
  originalSha256: d.originalSha256,
  claimedAt: d.claimedAt,
  hasError: Boolean(d.lastError),
});

const detailDocument = (d) => ({ ...queueDocument(d), signedAt: d.signedAt, serial: d.serial, signedSha256: d.signedSha256 });

/**
 * Request handler for the bot-facing listener: GET/HEAD only, bearer token only, read-only repo only.
 * Order of checks: method (405), token (401/429), then route (404), so an unauthenticated caller
 * learns nothing about which paths exist.
 */
export function createBotApp({ config, repo, version = 'unknown', logger = console, verifyToken = null }) {
  const ro = readOnlyRepo(repo);
  const bad = new Map(); // ip -> failure timestamps
  const recentBad = (ip) => {
    const now = Date.now();
    const a = (bad.get(ip) || []).filter((t) => now - t < WINDOW_MS);
    if (a.length) bad.set(ip, a);
    else bad.delete(ip);
    return a.length;
  };
  const fail = (ip) => bad.set(ip, [...(bad.get(ip) || []), Date.now()]);

  const status = async () => {
    const batches = await ro.listBatches({ limit: BATCH_LIMIT });
    const sum = (key) => batches.reduce((n, b) => n + (b.counts[key] || 0), 0);
    let lastSignedAt = null;
    for (const b of batches.filter((x) => x.counts.signed > 0)) {
      for (const d of await ro.listBatchDocuments(b.id)) if (d.signedAt && (!lastSignedAt || d.signedAt > lastSignedAt)) lastSignedAt = d.signedAt;
    }
    return {
      ok: true,
      version,
      dryRun: config.dryRun,
      db: ro.dialect,
      batchEnabled: config.batch.enabled,
      queue: {
        pendingDocuments: sum('pending'),
        signingDocuments: sum('signing'),
        skippedDocuments: sum('skipped'),
        openBatches: batches.filter((b) => OPEN.some((s) => b.counts[s] > 0)).length,
      },
      lastSignedAt,
    };
  };

  const queue = async () => {
    const out = [];
    const totals = { pending: 0, signing: 0, skipped: 0 };
    for (const b of (await ro.listBatches({ limit: BATCH_LIMIT })).filter((x) => OPEN.some((s) => x.counts[s] > 0))) {
      const documents = (await ro.listBatchDocuments(b.id)).filter((d) => OPEN.includes(d.status));
      for (const d of documents) totals[d.status] += 1;
      out.push({ batchId: b.id, createdAt: b.createdAt, signerName: b.signerName, documents: documents.map(queueDocument) });
    }
    return { totals, batches: out };
  };

  const respond = (res, req, { status: code, headers, body }) => {
    res.writeHead(code, { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers });
    res.end(req.method === 'HEAD' ? undefined : body);
  };

  return async function handler(req, res) {
    const ip = req.socket.remoteAddress || ''; // never X-Forwarded-For: this port is reached directly, so the header is attacker-controlled
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return respond(res, req, json(405, { error: 'Read-only: GET and HEAD only' }, { Allow: 'GET, HEAD', Connection: 'close' }));
      }
      if (recentBad(ip) >= MAX_BAD_TOKENS) return respond(res, req, json(429, { error: 'Too many attempts – try again in 10 minutes', throttled: true }));
      const presented = BEARER.exec(String(req.headers.authorization || ''))?.[1];
      const staticOk = Boolean(presented && config.bot.tokenSha256 && eq(tokenSha256(presented), config.bot.tokenSha256));
      const dynamicOk = Boolean(!staticOk && presented && verifyToken && (await verifyToken(presented)));
      if (!staticOk && !dynamicOk) {
        fail(ip);
        return respond(res, req, json(401, { error: 'Bearer token required' }, { 'WWW-Authenticate': 'Bearer' }));
      }

      const { pathname } = new URL(req.url, 'http://localhost');
      let data;
      let m;
      if (pathname === '/api/bot/status') data = await status();
      else if (pathname === '/api/bot/queue') data = await queue();
      else if (pathname === '/api/bot/batches') data = { batches: (await ro.listBatches({ limit: BATCH_LIMIT })).map(batchSummary) };
      else if ((m = DOC_ROUTE.exec(pathname))) {
        const batch = await ro.getBatch(Number(m[1]));
        if (!batch) return respond(res, req, json(404, { error: 'Not found' }));
        data = { batch: batchSummary(batch), documents: (await ro.listBatchDocuments(batch.id)).map(detailDocument) };
      } else return respond(res, req, json(404, { error: 'Not found' }));
      return respond(res, req, json(200, data));
    } catch (err) {
      logger.error?.(`[bot ${req.method}] ${err.message}`); // message only: never paths, tokens or file names
      if (!res.headersSent) respond(res, req, json(500, { error: 'Failed to read the queue' }));
      else res.destroy();
    }
  };
}
