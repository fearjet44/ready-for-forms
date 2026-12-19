import crypto from 'node:crypto';
import { eq, file, json, readRaw } from '../http.js';
import { readOnlyRepo } from './readonly-repo.js';

const WINDOW_MS = 600_000;
const MAX_BAD_TOKENS = 5; // per IP per window
const BATCH_LIMIT = 50; // the same cap the iPad batch list uses
const OPEN = ['pending', 'signing', 'skipped'];
const BEARER = /^Bearer\s+(\S+)$/i;
const MAX_CREATES = 10; // empty batches a caller may create per window
const READ = ['bot:read', 'batch:read'];
const ID = '(\\d{1,12})';

export const tokenSha256 = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const batchSummary = (b) => ({
  batchId: b.id,
  kind: b.kind,
  name: b.name ?? null,
  serialEnabled: b.serialEnabled !== false,
  serialScope: b.serialScope,
  timezone: b.timezone,
  placement: b.placement ?? null,
  createdAt: b.createdAt,
  updatedAt: b.updatedAt,
  signerName: b.signerName,
  counts: b.counts,
});

// Metadata only. No PDF bytes, signature hashes, error text or user ids ever leave through here.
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

const detailDocument = (d) => ({ ...queueDocument(d), placement: d.placement ?? null, signedAt: d.signedAt, serial: d.serial, signedSha256: d.signedSha256 });

/**
 * Request handler for the bot-facing listener. Bearer tokens only, in two kinds:
 *   - the legacy static BOT_READ_TOKEN_SHA256 digest: read routes only (never writes or downloads)
 *   - DB-backed scoped tokens (src/auth, issued by an admin), checked per route:
 *       bot:read | batch:read   GET/HEAD status, queue and batch metadata
 *       batch:prepare           create an empty batch; upload a PDF into a pending batch
 *       batch:download          download a signed PDF
 * Scopes are independent (batch:prepare does not imply a read scope). Writes are attributed to the token's
 * user, who must hold the admin, pilot or mechanic role, as on the signed-in upload path. There is no route that
 * signs, approves, releases, skips, voids, edits or deletes; signing needs a human session on the iPad. Order of
 * checks: unsupported method (405), token (401/429), route (404/405), then scope/role (403), so an unauthenticated
 * caller learns nothing about which paths exist.
 */
export function createBotApp({ config, repo, actions = null, version = 'unknown', logger = console, verifyToken = null }) {
  const ro = readOnlyRepo(repo);
  const bad = new Map(); // ip -> bad-token timestamps
  const made = new Map(); // ip -> batch-creation timestamps
  const recent = (map, ip) => {
    const now = Date.now();
    const a = (map.get(ip) || []).filter((t) => now - t < WINDOW_MS);
    if (a.length) map.set(ip, a);
    else map.delete(ip);
    return a;
  };
  const note = (map, ip) => map.set(ip, [...(map.get(ip) || []), Date.now()]);

  /** Who is calling: the static read-only token, a valid DB-backed token, or null. */
  const principalOf = async (presented) => {
    if (config.bot.tokenSha256 && eq(tokenSha256(presented), config.bot.tokenSha256)) return { scopes: ['bot:read'], user: null };
    const found = verifyToken ? await verifyToken(presented) : null;
    return found ? { scopes: found.scopes ?? found.apiToken?.scopes ?? [], user: found.user } : null;
  };

  const status = async (principal) => {
    const batches = await ro.listBatches({ limit: BATCH_LIMIT });
    const sum = (key) => batches.reduce((n, b) => n + (b.counts[key] || 0), 0);
    let lastSignedAt = null;
    for (const b of batches.filter((x) => x.counts.signed > 0)) {
      for (const d of await ro.listBatchDocuments(b.id)) if (d.signedAt && (!lastSignedAt || d.signedAt > lastSignedAt)) lastSignedAt = d.signedAt;
    }
    return {
      ok: true,
      version,
      scopes: principal.scopes,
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

  const writesOn = () => (actions ? null : json(503, { error: 'Uploads and downloads are not enabled on this server.', disabled: true }));
  const limits = config.batch;

  // method, pattern, needed scopes (any one), handler(ctx, params, principal) -> response; opts.roles limits the token's user. Anything not listed here is 404/405.
  const routes = [
    ['GET', /^\/api\/bot\/status$/, READ, async (_c, _p, principal) => json(200, await status(principal))],
    ['GET', /^\/api\/bot\/queue$/, READ, async () => json(200, await queue())],
    ['GET', /^\/api\/bot\/batches$/, READ, async () => json(200, { batches: (await ro.listBatches({ limit: BATCH_LIMIT })).map(batchSummary) })],
    [
      'GET',
      new RegExp(`^/api/bot/batches/${ID}$`),
      READ,
      async (_c, [id]) => {
        const batch = await ro.getBatch(Number(id));
        if (!batch) return json(404, { error: 'Not found' });
        return json(200, { batch: batchSummary(batch), documents: (await ro.listBatchDocuments(batch.id)).map(detailDocument) });
      },
    ],

    // ---- batch:prepare / batch:download -------------------------------------------------------------------------
    [
      'POST',
      /^\/api\/bot\/batches$/,
      ['batch:prepare'],
      async ({ req, ip, url }, _p, principal) => {
        const off = writesOn();
        if (off) return off;
        if (recent(made, ip).length >= MAX_CREATES) return json(429, { error: 'Too many batches created – try again in 10 minutes', throttled: true });
        note(made, ip);
        let body = {};
        if (String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
          try {
            const raw = await readRaw(req, 32_768);
            if (raw.length) body = JSON.parse(raw.toString('utf8'));
          } catch {
            return json(400, { error: 'Invalid JSON body', code: 'bad_json' }, { Connection: 'close' });
          }
        }
        const rawSerialEnabled = url.searchParams.get('serialEnabled');
        const serialEnabled =
          body.serialEnabled !== undefined
            ? body.serialEnabled
            : rawSerialEnabled != null
              ? !['false', '0', 'no', 'off'].includes(rawSerialEnabled.trim().toLowerCase())
              : undefined;
        const batch = await actions.createBatch({
          name: body.name ?? (url.searchParams.get('name') || undefined),
          kind: body.kind ?? (url.searchParams.get('kind') || undefined),
          serialEnabled,
          serialScope: body.serialScope ?? (url.searchParams.get('serialScope') || undefined),
          serialPrefix: body.serialPrefix ?? (url.searchParams.get('serialPrefix') || undefined),
          timezone: body.timezone ?? (url.searchParams.get('timezone') || undefined),
          actorUserId: principal.user.id,
        });
        return json(201, { batch: batchSummary(batch) });
      },
      { requireSignCapable: true },
    ],
    [
      'POST',
      new RegExp(`^/api/bot/batches/${ID}/documents$`),
      ['batch:prepare'],
      async ({ req, url }, [id], principal) => {
        const off = writesOn();
        if (off) return off;
        const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (type !== 'application/pdf') {
          return json(415, { error: 'Send one PDF as the raw request body with Content-Type: application/pdf', code: 'unsupported_media_type' }, { Connection: 'close' });
        }
        const filename = url.searchParams.get('name') || '';
        if (!filename.trim()) return json(400, { error: 'Missing ?name=<file name>.pdf', code: 'missing_name' }, { Connection: 'close' });
        const tooLarge = async (size) => {
          await actions.rejectOversize(Number(id), size, { actorUserId: principal.user.id });
          return json(413, { error: 'The PDF is larger than the per-file limit.', code: 'too_large' }, { Connection: 'close' });
        };
        const declared = Number(req.headers['content-length'] || 0);
        if (declared > limits.maxFileBytes) return tooLarge(declared);
        let bytes;
        try {
          bytes = await readRaw(req, limits.maxFileBytes);
        } catch (err) {
          if (err.status === 413) return tooLarge(limits.maxFileBytes + 1);
          throw err;
        }
        const doc = await actions.uploadDocument(Number(id), { filename, bytes, actorUserId: principal.user.id });
        return json(201, { document: { batchId: doc.batchId, ...queueDocument(doc) } });
      },
      { requireSignCapable: true },
    ],
    [
      'GET',
      new RegExp(`^/api/bot/documents/${ID}/signed\\.pdf$`),
      ['batch:download'],
      async (_c, [id], principal) => {
        const off = writesOn();
        if (off) return off;
        const { pdf, filename } = await actions.signedDocument(Number(id), { actorUserId: principal.user.id });
        return file(pdf, filename, { disposition: 'attachment' });
      },
      { head: false },
    ],
  ];

  const respond = (res, req, { status: code, headers, body }) => {
    res.writeHead(code, { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers });
    res.end(req.method === 'HEAD' ? undefined : body);
  };

  return async function handler(req, res) {
    const ip = req.socket.remoteAddress || ''; // never X-Forwarded-For: this port is reached directly, so the header is attacker-controlled
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
        return respond(res, req, json(405, { error: 'Only GET, HEAD and the documented POST routes are allowed' }, { Allow: 'GET, HEAD, POST', Connection: 'close' }));
      }
      if (recent(bad, ip).length >= MAX_BAD_TOKENS) return respond(res, req, json(429, { error: 'Too many attempts – try again in 10 minutes', throttled: true }));
      const presented = BEARER.exec(String(req.headers.authorization || ''))?.[1];
      const principal = presented ? await principalOf(presented) : null;
      if (!principal) {
        note(bad, ip);
        return respond(res, req, json(401, { error: 'Bearer token required' }, { 'WWW-Authenticate': 'Bearer' }));
      }

      const { pathname } = new URL(req.url, 'http://localhost');
      const onPath = routes.filter(([, re]) => re.test(pathname));
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      const match = onPath.find(([m, , , , opts]) => m === method && !(req.method === 'HEAD' && opts?.head === false));
      if (!match) {
        // A POST anywhere else, or the wrong method on a real route, is 405; an unknown GET path is 404.
        if (req.method === 'POST' || onPath.length) {
          const allow = [...new Set(onPath.flatMap(([m, , , , o]) => (m === 'GET' && o?.head !== false ? ['GET', 'HEAD'] : [m])))].join(', ');
          return respond(res, req, json(405, { error: 'Method not allowed here' }, { Allow: allow || 'GET, HEAD', ...(req.method === 'POST' ? { Connection: 'close' } : {}) }));
        }
        return respond(res, req, json(404, { error: 'Not found' }));
      }
      const [, re, needs, run, opts] = match;
      if (!needs.some((s) => principal.scopes.includes(s))) {
        return respond(res, req, json(403, { error: `This token lacks the required scope (${needs.join(' or ')}).`, code: 'insufficient_scope' }, { Connection: 'close' }));
      }
      if (opts?.requireSignCapable) {
        const canPrepare =
          typeof principal.user?.canSign === 'boolean'
            ? principal.user.canSign
            : Boolean(principal.user?.role) && principal.user.role !== 'viewer';
        if (!canPrepare) {
          return respond(res, req, json(403, { error: 'This token\'s user may not upload batches.', code: 'forbidden_role' }, { Connection: 'close' }));
        }
      }
      return respond(res, req, await run({ ip, req, url: new URL(req.url, 'http://localhost') }, re.exec(pathname).slice(1), principal));
    } catch (err) {
      const code = err.status && err.status < 500 ? err.status : 500;
      if (code >= 500) logger.error?.(`[bot ${req.method}] ${err.message}`); // message only: never paths, tokens or file names
      if (res.headersSent) return res.destroy();
      const message = code >= 500 && !err.expose ? 'Failed to complete the request' : err.message;
      return respond(res, req, json(code, { error: message, code: err.code }, code === 413 || req.method === 'POST' ? { Connection: 'close' } : {}));
    }
  };
}
