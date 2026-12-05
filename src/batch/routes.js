import { file, json, readRaw } from '../http.js';
import { megabytes } from '../storage/repository.js';
import { signedFilename } from './pdf.js';

const ID = '(\\d{1,12})';
const route = (pattern) => new RegExp(`^/api/batch${pattern}$`);

/**
 * /api/batch/* routes gated by unified user sessions (Cookie + CSRF header) or scoped API tokens.
 * Human signing, placement, skip, signature draw/select, and download routes never accept Bearer tokens.
 */
export function batchRoutes({ config, service, requireAuth, authService }) {
  const b = config.batch;
  const limits = { maxFiles: b.maxFiles, maxFileBytes: b.maxFileBytes, maxTotalBytes: b.maxTotalBytes };

  const humanRead = (fn) => requireAuth({ allowToken: false })(fn);
  const humanEdit = (fn) => requireAuth({ roles: ['admin', 'pilot', 'mechanic'], allowToken: false, allowLegacyBatch: true })(fn);
  const batchRead = (fn) => requireAuth({ allowToken: true, tokenScopes: ['batch:read'] })(fn);
  const batchPrepare = (fn) =>
    requireAuth({ roles: ['admin', 'pilot', 'mechanic'], allowToken: true, tokenScopes: ['batch:prepare'], allowLegacyBatch: true })(fn);

  const ok = (data) => json(200, data);

  return [
    [
      'GET',
      route('/session'),
      async ({ req }) => {
        const auth = authService ? await authService.authenticateRequest(req) : null;
        return ok({ enabled: true, unlocked: Boolean(auth), user: auth?.user ?? null, limits });
      },
    ],

    ['GET', route('/signers'), humanRead(async () => ok({ signers: await service.listSigners() }))],
    ['GET', route(`/signers/${ID}/signature\\.png`), humanRead(async (_c, [id]) => file(await service.signerSignature(Number(id)), 'signature.png', { type: 'image/png' }))],

    ['GET', route('/batches'), batchRead(async () => ok({ batches: await service.listBatches() }))],
    ['POST', route('/batches'), batchPrepare(async ({ body, auth }) => json(201, { batch: await service.createBatch({ timezone: body.timezone, actorUserId: auth.user.id }) }))],
    ['GET', route(`/batches/${ID}`), batchRead(async (_c, [id]) => ok(await service.getBatch(Number(id))))],
    [
      'POST',
      route(`/batches/${ID}/documents`),
      batchPrepare(async ({ req, url, auth }, [id]) => {
        const filename = url.searchParams.get('name') || '';
        const declared = Number(req.headers['content-length'] || 0);
        const tooLarge = async (size) => {
          await service.rejectOversize(Number(id), size, { actorUserId: auth.user.id });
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
        return json(201, { document: await service.upload(Number(id), { filename, bytes, actorUserId: auth.user.id }) });
      }),
      { raw: true },
    ],
    ['PUT', route(`/batches/${ID}/signature`), humanEdit(async ({ body, auth }, [id]) => ok({ batch: await service.setSignature(Number(id), { ...body, actorUserId: auth.user.id }) }))],
    ['GET', route(`/batches/${ID}/signature\\.png`), humanRead(async (_c, [id]) => file(await service.batchSignature(Number(id)), 'signature.png', { type: 'image/png' }))],
    ['PUT', route(`/batches/${ID}/placement`), humanEdit(async ({ body, auth }, [id]) => ok({ batch: await service.setPlacement(Number(id), body.placement, { actorUserId: auth.user.id }) }))],
    [
      'GET',
      route(`/batches/${ID}/documents/${ID}/original\\.pdf`),
      humanRead(async (_c, [id, docId]) => {
        const { doc, pdf } = await service.original(Number(id), Number(docId));
        return file(pdf, doc.filename);
      }),
    ],
    [
      'GET',
      route(`/batches/${ID}/documents/${ID}/preview\\.pdf`),
      humanRead(async (_c, [id, docId]) => {
        const { doc, pdf } = await service.preview(Number(id), Number(docId));
        return file(pdf, doc.serial ? signedFilename(doc.serial, doc.filename) : `DRAFT_${doc.filename}`);
      }),
    ],
    [
      'GET',
      route(`/batches/${ID}/documents/${ID}/signed\\.pdf`),
      humanRead(async ({ url, auth }, [id, docId]) => {
        const { pdf, filename } = await service.signedCopy(Number(id), Number(docId), { actorUserId: auth.user.id });
        return file(pdf, filename, { disposition: url.searchParams.has('download') ? 'attachment' : 'inline' });
      }),
    ],
    [
      'PUT',
      route(`/batches/${ID}/documents/${ID}/placement`),
      humanEdit(async ({ body, auth }, [id, docId]) => ok({ document: await service.setDocumentPlacement(Number(id), Number(docId), body.placement ?? null, { actorUserId: auth.user.id }) })),
    ],
    ['POST', route(`/batches/${ID}/documents/${ID}/skip`), humanEdit(async ({ auth }, [id, docId]) => ok({ document: await service.skip(Number(id), Number(docId), { actorUserId: auth.user.id }) }))],
    [
      'POST',
      route(`/batches/${ID}/documents/${ID}/sign`),
      humanEdit(async ({ body, auth }, [id, docId]) => ok(await service.sign(Number(id), Number(docId), { placement: body.placement, actorUserId: auth.user.id }))),
    ],
    [
      'GET',
      route(`/batches/${ID}/download\\.zip`),
      humanRead(async ({ auth }, [id]) => {
        const { filename, chunks } = await service.zip(Number(id), { actorUserId: auth.user.id });
        return { ...file(Buffer.alloc(0), filename, { type: 'application/zip', disposition: 'attachment' }), body: chunks };
      }),
    ],
  ];
}
