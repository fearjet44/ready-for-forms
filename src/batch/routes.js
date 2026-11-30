import crypto from 'node:crypto';
import { eq, file, json, parseCookies, readRaw } from '../http.js';
import { megabytes } from '../storage/repository.js';
import { signedFilename } from './pdf.js';

const COOKIE = 'r4f_batch';
const MAX_BAD_PASSCODES = 5; // per IP per rate window
const ID = '(\\d{1,12})';
const route = (pattern) => new RegExp(`^/api/batch${pattern}$`);

/** Session token: `<expiry>.<HMAC(passcode, expiry)>`. Stateless; rotating BATCH_PASSCODE ends every session. */
export function batchSessionToken(passcode, expiresAt) {
  return `${expiresAt}.${crypto.createHmac('sha256', String(passcode)).update(`r4f-batch-session-v1.${expiresAt}`).digest('base64url')}`;
}

export function validBatchSession(passcode, token, now = Date.now()) {
  const [exp] = String(token || '').split('.');
  if (!passcode || !/^\d{10,16}$/.test(exp || '') || Number(exp) <= now) return false;
  return eq(token, batchSessionToken(passcode, exp));
}

/**
 * /api/batch/* routes. Until M1 logins land, the gate is BATCH_PASSCODE: unlocking sets an
 * HttpOnly, SameSite=Strict session cookie (Secure behind HTTPS). Every non-GET request must
 * also carry `X-R4F-Batch: 1`, which a cross-site form can't send. With no passcode configured,
 * everything here answers 503 (fail closed).
 */
export function batchRoutes({ config, service, limited, recentCount }) {
  const b = config.batch;
  const limits = { maxFiles: b.maxFiles, maxFileBytes: b.maxFileBytes, maxTotalBytes: b.maxTotalBytes };
  const unlocked = (req) => b.enabled && validBatchSession(b.passcode, parseCookies(req.headers.cookie)[COOKIE]);
  const https = (req) => req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  const cookie = (req, value, maxAge) =>
    `${COOKIE}=${value}; Path=/api/batch; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${https(req) ? '; Secure' : ''}`;

  const guard =
    (fn, { open = false } = {}) =>
    async (ctx, params) => {
      if (!b.enabled) return json(503, { error: 'Batch signing is off. Set BATCH_PASSCODE on the server.', disabled: true });
      if (ctx.req.method !== 'GET' && ctx.req.headers['x-r4f-batch'] !== '1') return json(403, { error: 'Missing X-R4F-Batch header' });
      if (!open && !unlocked(ctx.req)) return json(401, { error: 'Locked – enter the batch passcode', locked: true });
      return fn(ctx, params);
    };

  const ok = (data) => json(200, data);

  return [
    ['GET', route('/session'), async ({ req }) => ok({ enabled: b.enabled, unlocked: unlocked(req), limits })],
    [
      'POST',
      route('/unlock'),
      guard(
        async ({ body, ip, req }) => {
          const throttled = () => json(429, { error: 'Too many attempts – try again in 10 minutes', throttled: true });
          if (recentCount('batchbad:' + ip) >= MAX_BAD_PASSCODES) return throttled();
          if (!eq(String(body.passcode ?? ''), b.passcode)) {
            limited('batchbad:' + ip, MAX_BAD_PASSCODES);
            return recentCount('batchbad:' + ip) >= MAX_BAD_PASSCODES ? throttled() : json(401, { error: 'Incorrect passcode' });
          }
          const maxAge = Math.round(b.sessionHours * 3600);
          const token = batchSessionToken(b.passcode, Date.now() + maxAge * 1000);
          return json(200, { ok: true }, { 'Set-Cookie': cookie(req, token, maxAge) });
        },
        { open: true },
      ),
    ],
    ['POST', route('/lock'), guard(async ({ req }) => json(200, { ok: true }, { 'Set-Cookie': cookie(req, '', 0) }), { open: true })],

    ['GET', route('/signers'), guard(async () => ok({ signers: await service.listSigners() }))],
    ['GET', route(`/signers/${ID}/signature\\.png`), guard(async (_c, [id]) => file(await service.signerSignature(Number(id)), 'signature.png', { type: 'image/png' }))],

    ['GET', route('/batches'), guard(async () => ok({ batches: await service.listBatches() }))],
    ['POST', route('/batches'), guard(async ({ body }) => json(201, { batch: await service.createBatch({ timezone: body.timezone }) }))],
    ['GET', route(`/batches/${ID}`), guard(async (_c, [id]) => ok(await service.getBatch(Number(id))))],
    [
      'POST',
      route(`/batches/${ID}/documents`),
      guard(async ({ req, url }, [id]) => {
        const filename = url.searchParams.get('name') || '';
        const declared = Number(req.headers['content-length'] || 0);
        const tooLarge = async (size) => {
          await service.rejectOversize(Number(id), size);
          return json(413, { error: `"${filename}" is larger than ${megabytes(b.maxFileBytes)} MB.`, code: 'too_large' }, { Connection: 'close' });
        };
        if (declared > b.maxFileBytes) return tooLarge(declared);
        let bytes;
        try {
          bytes = await readRaw(req, b.maxFileBytes);
        } catch (err) {
          if (err.status === 413) return tooLarge(b.maxFileBytes + 1);
          throw err;
        }
        return json(201, { document: await service.upload(Number(id), { filename, bytes }) });
      }),
      { raw: true },
    ],
    ['PUT', route(`/batches/${ID}/signature`), guard(async ({ body }, [id]) => ok({ batch: await service.setSignature(Number(id), body) }))],
    ['GET', route(`/batches/${ID}/signature\\.png`), guard(async (_c, [id]) => file(await service.batchSignature(Number(id)), 'signature.png', { type: 'image/png' }))],
    ['PUT', route(`/batches/${ID}/placement`), guard(async ({ body }, [id]) => ok({ batch: await service.setPlacement(Number(id), body.placement) }))],
    [
      'GET',
      route(`/batches/${ID}/documents/${ID}/original\\.pdf`),
      guard(async (_c, [id, docId]) => {
        const { doc, pdf } = await service.original(Number(id), Number(docId));
        return file(pdf, doc.filename);
      }),
    ],
    [
      'GET',
      route(`/batches/${ID}/documents/${ID}/preview\\.pdf`),
      guard(async (_c, [id, docId]) => {
        const { doc, pdf } = await service.preview(Number(id), Number(docId));
        return file(pdf, doc.serial ? signedFilename(doc.serial, doc.filename) : `DRAFT_${doc.filename}`);
      }),
    ],
    [
      'GET',
      route(`/batches/${ID}/documents/${ID}/signed\\.pdf`),
      guard(async ({ url }, [id, docId]) => {
        const { pdf, filename } = await service.signedCopy(Number(id), Number(docId));
        return file(pdf, filename, { disposition: url.searchParams.has('download') ? 'attachment' : 'inline' });
      }),
    ],
    [
      'PUT',
      route(`/batches/${ID}/documents/${ID}/placement`),
      guard(async ({ body }, [id, docId]) => ok({ document: await service.setDocumentPlacement(Number(id), Number(docId), body.placement ?? null) })),
    ],
    ['POST', route(`/batches/${ID}/documents/${ID}/skip`), guard(async (_c, [id, docId]) => ok({ document: await service.skip(Number(id), Number(docId)) }))],
    [
      'POST',
      route(`/batches/${ID}/documents/${ID}/sign`),
      guard(async ({ body }, [id, docId]) => ok(await service.sign(Number(id), Number(docId), { placement: body.placement }))),
    ],
    [
      'GET',
      route(`/batches/${ID}/download\\.zip`),
      guard(async (_c, [id]) => {
        const { filename, chunks } = await service.zip(Number(id));
        return { ...file(Buffer.alloc(0), filename, { type: 'application/zip', disposition: 'attachment' }), body: chunks };
      }),
    ],
  ];
}
