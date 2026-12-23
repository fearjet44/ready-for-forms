import { resolveRequestBaseUrl } from '../delivery/routes.js';
import { file, json, readRaw } from '../http.js';
import { megabytes } from '../storage/repository.js';
import { signedFilename } from './pdf.js';
import { BATCH_SIGNING_INTENT } from './service.js';

const ID = '(\\d{1,12})';
const route = (pattern) => new RegExp(`^/api/batch${pattern}$`);

/**
 * /api/batch/* routes gated by unified user sessions (Cookie + CSRF header) or scoped API tokens.
 * Agents with scoped Bearer tokens may inspect batches/PDFs, set placements, and rename unlocked
 * batches; human signing, skip, signature selection, and batch completion never accept Bearer tokens.
 */
export function batchRoutes({ config, service, requireAuth, authService, pdfSigner = null }) {
  const b = config.batch;
  const limits = { maxFiles: b.maxFiles, maxFileBytes: b.maxFileBytes, maxTotalBytes: b.maxTotalBytes };

  const humanRead = (fn) => requireAuth({ allowToken: false })(fn);
  const humanEdit = (fn) => requireAuth({ signCapable: true, allowToken: false, allowLegacyBatch: true })(fn);
  const batchRead = (fn) => requireAuth({ allowToken: true, tokenScopes: ['batch:read', 'bot:read'] })(fn);
  const batchPdfRead = (fn) => requireAuth({ allowToken: true, tokenScopes: ['batch:read', 'bot:read', 'batch:prepare'] })(fn);
  const batchDownload = (fn) => requireAuth({ allowToken: true, tokenScopes: ['batch:download', 'batch:read', 'bot:read'] })(fn);
  const batchPrepare = (fn) =>
    requireAuth({ signCapable: true, allowToken: true, tokenScopes: ['batch:prepare'], allowLegacyBatch: true })(fn);

  const ok = (data) => json(200, data);
  const viaOf = (auth) => (auth?.type === 'token' ? 'api-token' : null);

  return [
    [
      'GET',
      route('/session'),
      async ({ req }) => {
        const auth = authService ? await authService.authenticateRequest(req) : null;
        return ok({
          enabled: true,
          unlocked: Boolean(auth),
          user: auth?.user ?? null,
          batchPinVerified: Boolean(auth?.type === 'session' && authService.isBatchPinValid(auth.session, auth.user)),
          signingIntent: BATCH_SIGNING_INTENT,
          ...(auth
            ? {
                defaultKind: b.defaultKind || 'generic',
                defaultSerialEnabled: b.serialEnabled !== false,
                defaultSerialScope: b.serialScope || 'DA',
                defaultSerialPrefix: b.serialPrefix || 'DA-',
                pdfSigningEnabled: Boolean(pdfSigner?.isEnabled?.()),
              }
            : {}),
          limits,
        });
      },
    ],

    [
      'GET',
      route('/signers'),
      humanRead(async ({ auth }) => {
        const signers = await service.listSigners({ userId: auth.user.id });
        const defaultSigner = signers.find((s) => s.isDefault && s.hasSignature) || null;
        return ok({ signers, defaultSignerId: defaultSigner ? defaultSigner.id : null });
      }),
    ],
    [
      'GET',
      route(`/signers/${ID}/signature\\.png`),
      humanRead(async ({ auth }, [id]) =>
        file(await service.signerSignature(Number(id), { actorUserId: auth.user.id }), 'signature.png', { type: 'image/png' }),
      ),
    ],

    ['GET', route('/batches'), batchRead(async () => ok({ batches: await service.listBatches() }))],
    [
      'POST',
      route('/batches'),
      batchPrepare(async ({ body, auth }) =>
        json(201, {
          batch: await service.createBatch({
            name: body?.name,
            kind: body?.kind,
            serialEnabled: body?.serialEnabled,
            timezone: body?.timezone,
            serialScope: body?.serialScope,
            serialPrefix: body?.serialPrefix,
            actorUserId: auth.user.id,
            via: viaOf(auth),
          }),
        }),
      ),
    ],
    ['GET', route(`/batches/${ID}`), batchRead(async (_c, [id]) => ok(await service.getBatch(Number(id))))],
    [
      'PATCH',
      route(`/batches/${ID}`),
      batchPrepare(async ({ body, auth }, [id]) => ok({ batch: await service.renameBatch(Number(id), body?.name, { actorUserId: auth.user.id, via: viaOf(auth) }) })),
    ],
    [
      'POST',
      route(`/batches/${ID}/documents`),
      batchPrepare(async ({ req, url, auth }, [id]) => {
        const filename = url.searchParams.get('name') || '';
        const via = viaOf(auth);
        const declared = Number(req.headers['content-length'] || 0);
        const tooLarge = async (size) => {
          await service.rejectOversize(Number(id), size, { actorUserId: auth.user.id, via });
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
        return json(201, { document: await service.upload(Number(id), { filename, bytes, actorUserId: auth.user.id, via }) });
      }),
      { raw: true },
    ],
    ['PUT', route(`/batches/${ID}/signature`), humanEdit(async ({ body, auth }, [id]) => ok({ batch: await service.setSignature(Number(id), { ...body, actorUserId: auth.user.id }) }))],
    ['GET', route(`/batches/${ID}/signature\\.png`), humanRead(async (_c, [id]) => file(await service.batchSignature(Number(id)), 'signature.png', { type: 'image/png' }))],
    ['PUT', route(`/batches/${ID}/placement`), batchPrepare(async ({ body, auth }, [id]) => ok({ batch: await service.setPlacement(Number(id), body.placement, { actorUserId: auth.user.id, via: viaOf(auth) }) }))],
    [
      'GET',
      route(`/batches/${ID}/documents/${ID}/original\\.pdf`),
      batchPdfRead(async (_c, [id, docId]) => {
        const { doc, pdf } = await service.original(Number(id), Number(docId));
        return file(pdf, doc.filename);
      }),
    ],
    [
      'GET',
      route(`/batches/${ID}/documents/${ID}/preview\\.pdf`),
      batchPdfRead(async (_c, [id, docId]) => {
        const { pdf, filename } = await service.preview(Number(id), Number(docId));
        return file(pdf, filename);
      }),
    ],
    [
      'GET',
      route(`/batches/${ID}/documents/${ID}/signed\\.pdf`),
      batchDownload(async ({ url, auth }, [id, docId]) => {
        const { pdf, filename } = await service.signedCopy(Number(id), Number(docId), { actorUserId: auth.user.id, via: viaOf(auth) });
        return file(pdf, filename, { disposition: url.searchParams.has('download') ? 'attachment' : 'inline' });
      }),
    ],
    [
      'PUT',
      route(`/batches/${ID}/documents/${ID}/placement`),
      batchPrepare(async ({ body, auth }, [id, docId]) =>
        ok({ document: await service.setDocumentPlacement(Number(id), Number(docId), body.placement ?? null, { actorUserId: auth.user.id, via: viaOf(auth) }) }),
      ),
    ],
    ['POST', route(`/batches/${ID}/documents/${ID}/skip`), humanEdit(async ({ auth }, [id, docId]) => ok({ document: await service.skip(Number(id), Number(docId), { actorUserId: auth.user.id }) }))],
    [
      'POST',
      route(`/batches/${ID}/documents/${ID}/sign`),
      humanEdit(async ({ req, body, auth }, [id, docId]) => {
        const perLetter = body.requirePin === true || (body.pin !== undefined && body.pin !== null && String(body.pin).trim() !== '');
        if (perLetter) {
          if (body.intentConfirmed === false || (body.intentConfirmed !== true && !authService.isBatchPinValid(auth.session, auth.user))) {
            return json(400, { error: 'Confirm the signature intent statement before signing', code: 'intent_required' });
          }
          await authService.verifyUserPin(auth.user.id, body.pin, {
            context: 'batch.document.sign',
            entityType: 'batch_document',
            entityId: Number(docId),
          });
        } else {
          if (!auth.user.hasPin) {
            return json(403, { error: 'Set a signing PIN on your Account page before signing', code: 'pin_not_set' });
          }
          if (authService.isPinLocked(auth.user)) {
            return json(423, {
              error: `Signing PIN is locked until ${auth.user.pinLockedUntil} after too many failed attempts`,
              code: 'pin_locked',
              lockedUntil: auth.user.pinLockedUntil,
              attemptsRemaining: 0,
            });
          }
          if (!authService.isBatchPinValid(auth.session, auth.user)) {
            return json(403, { error: 'Enter your signing PIN to unlock batch signing', code: 'pin_required' });
          }
          if (body.intentConfirmed === false) {
            return json(400, { error: 'Confirm the signature intent statement before signing', code: 'intent_required' });
          }
        }
        const result = await service.sign(Number(id), Number(docId), {
          placement: body.placement,
          actorUserId: auth.user.id,
          signatureIntent: BATCH_SIGNING_INTENT,
          baseUrl: resolveRequestBaseUrl(req, config),
          holdForCosigners: body?.holdForCosigners === true,
        });
        if (!perLetter) await authService.refreshBatchPin(auth.session);
        return ok(result);
      }),
    ],
    [
      'GET',
      route(`/batches/${ID}/download\\.zip`),
      batchDownload(async ({ auth }, [id]) => {
        const { filename, chunks } = await service.zip(Number(id), { actorUserId: auth.user.id, via: viaOf(auth) });
        return { ...file(Buffer.alloc(0), filename, { type: 'application/zip', disposition: 'attachment' }), body: chunks };
      }),
    ],
    [
      'GET',
      route(`/batches/${ID}/documents/${ID}/cosigners`),
      batchRead(async (_c, [id, docId]) => ok(await service.listCosigners(Number(id), Number(docId)))),
    ],
    [
      'PUT',
      route(`/batches/${ID}/documents/${ID}/cosigners`),
      batchPrepare(async ({ body, auth }, [id, docId]) =>
        ok(await service.setCosigners(Number(id), Number(docId), body?.cosigners ?? body?.signers ?? [], { actorUserId: auth.user.id, via: viaOf(auth) })),
      ),
    ],
    [
      'POST',
      route(`/batches/${ID}/documents/${ID}/cosigners/resend`),
      humanEdit(async ({ req, auth, body }, [id, docId]) =>
        ok(await service.resendCosignerInvite(Number(id), Number(docId), { actorUserId: auth.user.id, baseUrl: resolveRequestBaseUrl(req, config), ttlMinutes: body?.ttlMinutes })),
      ),
    ],
    [
      'POST',
      route(`/batches/${ID}/documents/${ID}/cosigners/revoke`),
      humanEdit(async ({ body, auth }, [id, docId]) => ok(await service.revokeCosignerInvite(Number(id), Number(docId), body?.inviteId, { actorUserId: auth.user.id }))),
    ],
    [
      'POST',
      route(`/batches/${ID}/documents/${ID}/routing/send`),
      humanEdit(async ({ req, auth, body }, [id, docId]) =>
        ok(await service.sendHeldRouting(Number(id), Number(docId), { actorUserId: auth.user.id, baseUrl: resolveRequestBaseUrl(req, config), ttlMinutes: body?.ttlMinutes })),
      ),
    ],
    [
      'POST',
      route(`/batches/${ID}/documents/${ID}/routing/finish`),
      humanEdit(async ({ auth }, [id, docId]) => ok(await service.finishHeldDocument(Number(id), Number(docId), { actorUserId: auth.user.id }))),
    ],
    [
      'POST',
      route(`/batches/${ID}/documents/${ID}/routing/cancel`),
      humanEdit(async ({ auth }, [id, docId]) => ok(await service.cancelRouting(Number(id), Number(docId), { actorUserId: auth.user.id }))),
    ],
    [
      'POST',
      route(`/batches/${ID}/complete`),
      humanEdit(async ({ req, auth }, [id]) => ok(await service.complete(Number(id), { actorUserId: auth.user.id, baseUrl: resolveRequestBaseUrl(req, config), redeliver: false }))),
    ],
    [
      'POST',
      route(`/batches/${ID}/deliver`),
      humanEdit(async ({ req, auth }, [id]) => ok(await service.complete(Number(id), { actorUserId: auth.user.id, baseUrl: resolveRequestBaseUrl(req, config), redeliver: true }))),
    ],
  ];
}
