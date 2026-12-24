import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateSignaturePngDataUrl } from '../auth/signature.js';
import { BATCH_KINDS } from '../storage/repository.js';
import { DOCUMENT_SCOPES, normalizeScope, validateScopeSettings } from '../storage/serials.js';
import { createZipWriter } from '../zip.js';
import { getOrgBrandingSettings, getOrgTimeZoneSettings } from '../forms/org-settings.js';
import { certifyPdf } from '../pdf/pades.js';
import { manifestCsv } from './manifest.js';
import { detectSignaturePlacement } from './detect.js';
import {
  batchZipFilename,
  cleanFilename,
  inspectUpload,
  normalizeBatchName,
  signedDate,
  signedFilename,
  stampDocument,
  uniqueZipFilename,
  UploadError,
  validTimeZone,
} from './pdf.js';
import { normalizePlacement, resolvePlacementPages, samePlacement } from './placement.js';
import { computeBatchStageHash } from './stage-chain.js';
import {
  DEFAULT_GUEST_TTL_MINUTES,
  EMAIL_CODE_TTL_MINUTES,
  MAX_EMAIL_CODE_ATTEMPTS,
  MAX_GUEST_TTL_MINUTES,
  MIN_GUEST_TTL_MINUTES,
  computeGuestInviteStatus,
  maskEmail,
} from '../guest/service.js';
import {
  eq,
  generateEmailVerificationCode,
  generateGuestInviteToken,
  guestInvitePrefix,
  hashToken,
} from '../auth/crypto.js';
import { sendMail, validateRecipients } from '../mail/deliver.js';

export const BATCH_SCOPE = 'DA';
export const BATCH_SIGNING_INTENT =
  'I intend to sign these batch documents and attest that my signature is authentic.';
export const BATCH_GUEST_SIGNING_INTENT =
  'I intend to sign this document and attest that my signature is authentic.';
export const MAX_DOCUMENT_COSIGNERS = 5;
const STAMP_FAILED = 'PDF stamp failed after issue';
const SAVE_FAILED = 'Saving the signed PDF failed after issue';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, expose: true, ...extra });

/**
 * Resolve batch serial scope + prefix settings from request overrides and configured defaults.
 * When a caller provides only `serialPrefix` (e.g. `DOC-`), derives an uppercase scope key (`DOC`)
 * so each distinct batch prefix has its own isolated serial sequence.
 */
export function resolveBatchSerialConfig({ serialScope, serialPrefix, serialPadding, defaults = {} } = {}) {
  const defaultScope = defaults.serialScope || BATCH_SCOPE;
  const fallbackSettings = DOCUMENT_SCOPES[defaultScope] || { prefix: `${defaultScope}-`, padding: 4, startNumber: 1 };
  const defaultPrefix = defaults.serialPrefix ?? fallbackSettings.prefix;
  const defaultPadding = defaults.serialPadding ?? fallbackSettings.padding;

  const hasPrefix = serialPrefix !== undefined && serialPrefix !== null && String(serialPrefix).trim() !== '';
  const hasScope = serialScope !== undefined && serialScope !== null && String(serialScope).trim() !== '';

  let prefix = defaultPrefix;
  if (hasPrefix) {
    try {
      prefix = validateScopeSettings({ prefix: String(serialPrefix).trim(), padding: defaultPadding, startNumber: 1 }).prefix;
    } catch (err) {
      throw httpError(400, err.message || 'Invalid serial prefix', { code: err.code || 'invalid_prefix' });
    }
  }

  let scopeInput = hasScope ? String(serialScope).trim() : '';
  if (!scopeInput && hasPrefix) {
    if (prefix === defaultPrefix) {
      scopeInput = defaultScope;
    } else {
      const derived = prefix
        .toUpperCase()
        .replace(/[^A-Z0-9-]+/g, '')
        .replace(/^-+|-+$/g, '')
        .slice(0, 10);
      scopeInput = /^[A-Z0-9-]{1,10}$/.test(derived) ? derived : defaultScope;
    }
  }

  let scope = defaultScope;
  if (scopeInput) {
    try {
      scope = normalizeScope(scopeInput);
    } catch (err) {
      throw httpError(400, err.message || 'Invalid serial scope', { code: err.code || 'invalid_scope' });
    }
    if (scope === 'global' || scope.includes(':')) {
      throw httpError(400, 'Batch serial scope must be a short uppercase prefix code (e.g. DA or DOC)', { code: 'invalid_scope' });
    }
  }

  if (!hasPrefix && scope !== defaultScope) {
    prefix = DOCUMENT_SCOPES[scope]?.prefix || `${scope}-`;
  }

  let padding = defaultPadding;
  if (serialPadding !== undefined && serialPadding !== null && String(serialPadding).trim() !== '') {
    const parsedPad = Number(serialPadding);
    if (!Number.isInteger(parsedPad) || parsedPad < 0 || parsedPad > 12) {
      throw httpError(400, 'Serial padding must be an integer between 0 and 12', { code: 'invalid_padding' });
    }
    padding = parsedPad;
  }

  return { scope, prefix, padding, startNumber: 1 };
}

/**
 * Batch signing. Every PDF and signature lives in the repository (Postgres in
 * production), so a restart never loses a batch. Serials come from the batch's configured
 * document scope via the same transactional allocator as the Tech Log, and are issued only by sign().
 *
 * `stamp` is injectable so tests can make stamping fail after a serial was issued.
 */
export function createBatchService({ repo, limits = {}, deliveryService = null, logger = console, pdfSigner = null, stamp = stampDocument, clock = () => new Date(), staleMs = 120_000, waitMs = 15_000, config = null, send = null }) {
  const defaultSerial = resolveBatchSerialConfig({ defaults: limits });

  async function batchOr404(batchId) {
    const batch = await repo.getBatch(batchId);
    if (!batch) throw httpError(404, 'Batch not found');
    return batch;
  }

  function requireMutable(batch) {
    if (batch.completedAt != null) {
      throw httpError(409, 'This batch has been completed and locked', { code: 'batch_completed' });
    }
  }

  async function documentOr404(batchId, documentId) {
    const doc = await repo.getBatchDocument(documentId);
    if (!doc || doc.batchId !== Number(batchId)) throw httpError(404, 'Document not found');
    return doc;
  }

  const effectivePlacement = (batch, doc) => doc.placement || batch.placement || null;

  const cleanText = (raw, maxLen) => {
    const s = String(raw ?? '')
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .trim();
    return s ? s.slice(0, maxLen) : null;
  };

  function normalizeCosigners(raw) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw httpError(400, 'cosigners must be an array', { code: 'invalid_cosigners' });
    if (raw.length > MAX_DOCUMENT_COSIGNERS) {
      throw httpError(400, `A document can have at most ${MAX_DOCUMENT_COSIGNERS} co-signers`, { code: 'too_many_cosigners' });
    }
    const seen = new Set();
    return raw.map((item, i) => {
      const name = cleanText(item?.name ?? item?.recipientName, 120);
      if (!name || name.length < 2) throw httpError(400, `Co-signer ${i + 1}: enter their full name`, { code: 'invalid_cosigner' });
      const check = validateRecipients(String(item?.email ?? item?.recipientEmail ?? '').trim(), { required: true, max: 1 });
      if (check.errors.length || check.to.length !== 1) {
        throw httpError(400, `Co-signer ${i + 1}: enter a valid email address`, { code: 'invalid_email' });
      }
      const email = check.to[0];
      if (seen.has(email.toLowerCase())) throw httpError(400, `${email} is already a co-signer`, { code: 'duplicate_cosigner' });
      seen.add(email.toLowerCase());
      if (!item?.placement) throw httpError(400, `Co-signer ${i + 1}: place their signature field`, { code: 'placement_required' });
      return {
        recipientName: name,
        recipientEmail: email,
        requireEmailCode: Boolean(item.requireEmailCode),
        placement: normalizePlacement(item.placement),
      };
    });
  }

  async function sendBatchMail({ to, subject, text }) {
    if (send) {
      const res = await send(config, { to: [to], subject, text });
      return { sent: true, dryRun: false, id: res?.id ? String(res.id) : null };
    }
    if (config?.dryRun) return { sent: false, dryRun: true, wouldEmail: [to] };
    if (!config || (Array.isArray(config.missing) && config.missing.length > 0)) {
      return { sent: false, dryRun: false, error: 'Mail transport is not configured on this server' };
    }
    const res = await sendMail(config, { to: [to], subject, text });
    return { sent: true, dryRun: false, id: res?.id ? String(res.id) : null };
  }

  async function signedStageStamps(documentId) {
    const stages = (await repo.listDocumentSigners(documentId)).filter((s) => s.status === 'signed');
    const stamps = [];
    for (const stage of stages) {
      const png = await repo.getDocumentSignerSignature(stage.id);
      if (!png) continue;
      stamps.push({ placement: stage.placement, signaturePng: png, dateText: stage.dateText });
    }
    return stamps;
  }

  async function issueGuestInvite(doc, signer, { actorUserId, baseUrl, ttlMinutes, sendEmail }) {
    let minutes = ttlMinutes == null || ttlMinutes === '' ? DEFAULT_GUEST_TTL_MINUTES : Number(ttlMinutes);
    if (!Number.isInteger(minutes) || minutes < MIN_GUEST_TTL_MINUTES || minutes > MAX_GUEST_TTL_MINUTES) {
      throw httpError(400, `Link expiration must be between ${MIN_GUEST_TTL_MINUTES} minutes and 30 days`, { code: 'invalid_ttl' });
    }
    const now = clock();
    const rawToken = generateGuestInviteToken();
    const invite = await repo.createBatchGuestInvite({
      tokenSha256: hashToken(rawToken),
      tokenPrefix: guestInvitePrefix(rawToken),
      documentId: doc.id,
      signerId: signer.id,
      recipientName: signer.recipientName,
      recipientEmail: signer.recipientEmail,
      requireEmailCode: signer.requireEmailCode,
      expiresAt: new Date(now.getTime() + minutes * 60_000).toISOString(),
      createdByUserId: actorUserId,
    });
    const origin = String(baseUrl || '').trim().replace(/\/+$/, '');
    const guestPath = `/guest-batch/${rawToken}`;
    const guestUrl = origin ? `${origin}${guestPath}` : guestPath;
    let emailDelivery = null;
    if (sendEmail && signer.recipientEmail) {
      const greeting = signer.recipientName ? `Hello ${signer.recipientName},` : 'Hello,';
      const subject = `Please sign: ${doc.filename}`;
      const text = [
        greeting,
        '',
        `You have been sent a one-time signing link for "${doc.filename}".`,
        '',
        `Open the document here: ${guestUrl}`,
        '',
        `This link can be used once and expires on ${new Date(invite.expiresAt).toUTCString()}.`,
        ...(signer.requireEmailCode
          ? ['For verification, you will be asked to enter a 6-digit code sent to this email address before signing.']
          : []),
      ].join('\n');
      try {
        emailDelivery = await sendBatchMail({ to: signer.recipientEmail, subject, text });
      } catch (err) {
        logger?.warn?.(`[batch] co-signer invite email failed for invite ${invite.id}: ${err.message}`);
        emailDelivery = { sent: false, dryRun: false, error: 'Failed to email invite link; copy and share it manually.' };
      }
    }
    await repo.appendAudit({
      actorUserId,
      action: 'batch.guest_invite.create',
      entityType: 'batch_document',
      entityId: doc.id,
      details: {
        inviteId: invite.id,
        tokenPrefix: invite.tokenPrefix,
        recipientName: signer.recipientName,
        hasRecipientEmail: Boolean(signer.recipientEmail),
        requireEmailCode: Boolean(signer.requireEmailCode),
        expiresAt: invite.expiresAt,
        stageIndex: signer.stageIndex,
      },
    });
    return { invite: { ...invite, status: computeGuestInviteStatus(invite, now.getTime()) }, token: rawToken, guestPath, guestUrl, emailDelivery };
  }

  return {
    limits,

    async createBatch({ name, kind, serialEnabled, timezone, serialScope, serialPrefix, actorUserId = null, via = null } = {}) {
      const rawKind = kind === undefined || kind === null || String(kind).trim() === '' ? limits.defaultKind || 'generic' : String(kind).trim().toLowerCase();
      if (!BATCH_KINDS.includes(rawKind)) {
        throw httpError(400, `Batch kind must be one of: ${BATCH_KINDS.join(', ')}`, { code: 'invalid_kind' });
      }
      const cleanName = normalizeBatchName(name);
      const hasSerialOverride =
        (serialScope !== undefined && serialScope !== null && String(serialScope).trim() !== '') ||
        (serialPrefix !== undefined && serialPrefix !== null && String(serialPrefix).trim() !== '');
      const useSerial =
        serialEnabled === false || serialScope === null
          ? false
          : serialEnabled === true || hasSerialOverride
            ? true
            : limits.serialEnabled !== false;
      let resolved = null;
      if (useSerial) {
        resolved = resolveBatchSerialConfig({ serialScope, serialPrefix, defaults: limits });
        if (repo.ensureSerialScope && (serialScope || serialPrefix || resolved.prefix !== `${resolved.scope}-`)) {
          await repo.ensureSerialScope({
            scope: resolved.scope,
            prefix: resolved.prefix,
            padding: resolved.padding,
            startNumber: resolved.startNumber,
            actorUserId,
          });
        }
      }
      const rawTz = typeof timezone === 'string' ? timezone.trim() : '';
      let resolvedTimeZone = rawTz && validTimeZone(rawTz) ? rawTz : null;
      if (!resolvedTimeZone) {
        const tzSettings = await getOrgTimeZoneSettings(repo, { fallbackTimeZone: limits.defaultTimeZone || null });
        resolvedTimeZone = tzSettings.effectiveTimeZone;
      }
      return repo.createBatch({
        kind: rawKind,
        name: cleanName,
        serialEnabled: useSerial,
        serialScope: resolved ? resolved.scope : '',
        timezone: resolvedTimeZone,
        createdBy: actorUserId,
        via,
      });
    },

    async renameBatch(batchId, name, { actorUserId = null, via = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const cleanName = normalizeBatchName(name);
      return repo.renameBatch(batch.id, cleanName, { actorUserId, via });
    },

    listBatches: () => repo.listBatches({ limit: 50 }),

    async getBatch(batchId) {
      const batch = await batchOr404(batchId);
      const documents = await repo.listBatchDocuments(batch.id);
      const withSigners = [];
      for (const doc of documents) {
        const signers = await repo.listDocumentSigners(doc.id);
        withSigners.push({ ...doc, signers });
      }
      return { batch, documents: withSigners };
    },

    /** Validate and store one uploaded PDF. Rejections are audited (without the file name). */
    async upload(batchId, { filename, bytes, actorUserId = null, via = null }) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const name = cleanFilename(filename);
      const reject = async (err) => {
        await repo.appendAudit({
          actorUserId,
          action: 'batch.document.reject',
          entityType: 'batch',
          entityId: batch.id,
          details: { code: err.code, size: bytes?.length ?? 0, ...(via ? { via } : {}) },
        });
        throw Object.assign(err, { expose: true });
      };
      let pageCount;
      try {
        ({ pageCount } = await inspectUpload(bytes, name));
      } catch (err) {
        if (err instanceof UploadError) return reject(err);
        throw err;
      }
      const detected = await detectSignaturePlacement(bytes).catch(() => null);
      try {
        return await repo.addBatchDocument({
          batchId: batch.id,
          filename: name,
          pdf: bytes,
          sha256: sha256(bytes),
          pageCount,
          placement: detected,
          maxDocuments: limits.maxFiles,
          maxTotalBytes: limits.maxTotalBytes,
          actorUserId,
          via,
        });
      } catch (err) {
        if (err.code === 'batch_full' || err.code === 'batch_too_large') return reject(err);
        throw err;
      }
    },

    /** Audit an upload refused before its bytes were read (too large). */
    async rejectOversize(batchId, size, { actorUserId = null, via = null } = {}) {
      const batch = await batchOr404(batchId);
      await repo.appendAudit({ actorUserId, action: 'batch.document.reject', entityType: 'batch', entityId: batch.id, details: { code: 'too_large', size, ...(via ? { via } : {}) } });
    },

    listSigners: ({ userId = null } = {}) => repo.listSignerProfiles({ userId }),

    async signerSignature(id, { actorUserId = null } = {}) {
      const profile = await repo.getSignerProfile(id);
      if (!profile) throw httpError(404, 'No saved signature');
      if (profile.userId != null && actorUserId != null && profile.userId !== Number(actorUserId)) {
        throw httpError(403, 'Forbidden', { code: 'forbidden' });
      }
      const png = await repo.getSignerSignature(id);
      if (!png) throw httpError(404, 'No saved signature');
      return png;
    },

    async batchSignature(batchId) {
      await batchOr404(batchId);
      const png = await repo.getBatchSignature(batchId);
      if (!png) throw httpError(404, 'No signature yet');
      return png;
    },

    /**
     * Choose the batch's signer and signature: the profile's saved one (`useSaved`), or a newly
     * drawn one, optionally saved to the profile. A new name creates a profile.
     */
    async setSignature(batchId, { signerProfileId, signerName, signature, useSaved = false, saveToProfile = false, actorUserId = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      let profile = signerProfileId ? await repo.getSignerProfile(Number(signerProfileId)) : null;
      if (signerProfileId && !profile) throw httpError(404, 'Signer profile not found');
      if (profile && profile.userId != null && actorUserId != null && profile.userId !== Number(actorUserId)) {
        throw httpError(403, 'You can only use your own saved signatures', { code: 'forbidden' });
      }
      if (!profile) {
        const name = String(signerName ?? '').trim();
        if (!name) throw httpError(400, 'Enter the signer name');
        if (name.length > 80) throw httpError(400, 'Signer name is too long');
        profile = await repo.createSignerProfile({ name, userId: actorUserId });
      }
      let png;
      if (useSaved) {
        png = await repo.getSignerSignature(profile.id);
        if (!png) throw httpError(400, 'This signer has no saved signature – draw one');
      } else {
        png = await validateSignaturePngDataUrl(signature);
        if (saveToProfile) profile = await repo.setSignerSignature(profile.id, png);
      }
      return repo.setBatchSigner(batch.id, { signerProfileId: profile.id, signerName: profile.name, signaturePng: png, actorUserId });
    },

    async setPlacement(batchId, placement, { actorUserId = null, via = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      return repo.setBatchPlacement(batch.id, normalizePlacement(placement), { actorUserId, via });
    },

    /**
     * Per-document adjustment; `null` goes back to the batch placement. Alongside the stored
     * document, the response carries the pages the effective placement resolves to (0-based and
     * 1-based, plus the companion date page) so callers see exactly which page is targeted.
     */
    async setDocumentPlacement(batchId, documentId, placement, { actorUserId = null, via = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const doc = await documentOr404(batchId, documentId);
      const document = await repo.setDocumentPlacement(doc.id, placement == null ? null : normalizePlacement(placement), { actorUserId, via });
      const effective = document.placement || batch.placement || null;
      return { document, ...resolvePlacementPages(effective, document.pageCount ?? doc.pageCount) };
    },

    async skip(batchId, documentId, { actorUserId = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const doc = await documentOr404(batchId, documentId);
      return repo.skipBatchDocument(doc.id, { actorUserId });
    },

    async original(batchId, documentId) {
      const doc = await documentOr404(batchId, documentId);
      return { doc, pdf: await repo.getBatchDocumentPdf(doc.id, 'original') };
    },

    /** Signed copy for download (audited). */
    async signedCopy(batchId, documentId, { actorUserId = null, via = null } = {}) {
      const batch = await batchOr404(batchId);
      const doc = await documentOr404(batchId, documentId);
      if (doc.status !== 'signed') throw httpError(409, 'This document is not signed yet');
      const pdf = await repo.getBatchDocumentPdf(doc.id, 'signed');
      await repo.appendAudit({
        actorUserId,
        action: 'batch.document.download',
        entityType: 'batch_document',
        entityId: doc.id,
        details: { batchId: doc.batchId, serial: doc.serial, signedSha256: doc.signedSha256, ...(via ? { via } : {}) },
      });
      return { doc, pdf, filename: signedFilename(doc.serial, doc.filename, { serialEnabled: batch.serialEnabled !== false }) };
    },

    /** What signing would produce, with a DRAFT serial when serials are enabled. Never issues a number. */
    async preview(batchId, documentId) {
      const batch = await batchOr404(batchId);
      const doc = await documentOr404(batchId, documentId);
      const includeSerial = batch.serialEnabled !== false;
      if (doc.status === 'signed') {
        return {
          doc,
          pdf: await repo.getBatchDocumentPdf(doc.id, 'signed'),
          filename: signedFilename(doc.serial, doc.filename, { serialEnabled: includeSerial }),
        };
      }
      if (doc.routingStatus === 'in_progress' || doc.routingStatus === 'held') {
        const routingPdf = await repo.getDocumentRoutingPdf(doc.id);
        if (routingPdf) {
          return { doc, pdf: routingPdf, filename: `INPROGRESS_${cleanFilename(doc.filename)}` };
        }
      }
      const { pdf } = await stamp(await repo.getBatchDocumentPdf(doc.id, 'original'), {
        serial: '',
        includeSerial,
        placement: effectivePlacement(batch, doc),
        signaturePng: batch.hasSignature ? await repo.getBatchSignature(batch.id) : null,
        dateText: signedDate(clock(), batch.timezone),
      });
      const filename = doc.serial
        ? signedFilename(doc.serial, doc.filename, { serialEnabled: includeSerial })
        : includeSerial
          ? `DRAFT_${cleanFilename(doc.filename)}`
          : `PREVIEW_${cleanFilename(doc.filename)}`;
      return { doc, pdf, filename };
    },

    /**
     * The sign action, idempotent per document. A repeat (double tap, retry) gets the first
     * result back; a concurrent one waits for it. The serial is issued inside the claim
     * transaction, and voided with a reason if stamping or saving fails afterwards.
     */
    async sign(batchId, documentId, { placement, actorUserId = null, signatureIntent = BATCH_SIGNING_INTENT, baseUrl = '', holdForCosigners = false } = {}) {
      const batch = await batchOr404(batchId);
      let doc = await documentOr404(batchId, documentId);
      if (doc.status === 'signed') return { document: doc, alreadySigned: true };
      if (doc.routingStatus === 'in_progress') return { document: doc, alreadySigned: true, routed: true };
      if (doc.routingStatus === 'held') return { document: doc, alreadySigned: true, held: true };
      requireMutable(batch);
      if (!batch.hasSignature) throw httpError(409, 'Add the signature before signing');

      let use = effectivePlacement(batch, doc);
      if (placement) {
        const wanted = normalizePlacement(placement);
        if (!samePlacement(wanted, use) && (doc.status === 'pending' || doc.status === 'skipped')) {
          doc = await repo
            .setDocumentPlacement(doc.id, wanted, { actorUserId })
            .catch((err) => (err.code === 'busy' || err.code === 'already_signed' ? doc : Promise.reject(err)));
        }
        use = wanted;
      }
      if (!use) throw httpError(409, 'Choose where the signature goes before signing');

      const includeSerial = batch.serialEnabled !== false;
      const [original, signaturePng] = await Promise.all([repo.getBatchDocumentPdf(doc.id, 'original'), repo.getBatchSignature(batch.id)]);
      try {
        // Pre-flight with a DRAFT stamp when serialized, so a PDF that can't be stamped never consumes a number.
        await stamp(original, { serial: '', includeSerial, placement: use, signaturePng, dateText: signedDate(clock(), batch.timezone) });
      } catch {
        throw httpError(422, 'This PDF could not be stamped. No serial was used. Export it to PDF again and re-upload it.');
      }

      let scopeDefaults = {};
      if (includeSerial) {
        const batchScope = batch.serialScope || defaultSerial.scope;
        scopeDefaults =
          batchScope === defaultSerial.scope
            ? defaultSerial
            : { scope: batchScope, ...(DOCUMENT_SCOPES[batchScope] || { prefix: `${batchScope}-`, padding: defaultSerial.padding, startNumber: 1 }) };
      }
      const now = clock();
      const claim = await repo.claimDocumentSerial({
        documentId: doc.id,
        serialEnabled: includeSerial,
        ...scopeDefaults,
        claimedAt: now.toISOString(),
        staleBefore: new Date(now.getTime() - staleMs).toISOString(),
        issuedBy: actorUserId,
      });
      if (claim.state === 'signed') return { document: claim.document, alreadySigned: true };
      if (claim.state === 'busy') return waitForSigned(doc.id);

      const { serial } = claim;
      let stage = STAMP_FAILED;
      try {
        const signedAt = clock();
        const dateText = signedDate(signedAt, batch.timezone);
        const guests = (await repo.listDocumentSigners(doc.id)).filter((s) => s.kind === 'guest' && s.status === 'waiting');
        const { pdf: stamped } = await stamp(original, {
          serial: serial ? serial.formatted : '',
          includeSerial,
          placement: use,
          signaturePng,
          dateText,
        });
        if (guests.length || holdForCosigners) {
          const routingSha256 = sha256(stamped);
          const stageHash = computeBatchStageHash({
            documentId: doc.id,
            stageIndex: 0,
            prevHash: null,
            placement: use,
            signerUserId: actorUserId,
            signerName: batch.signerName,
            signedAt: signedAt.toISOString(),
            signatureIntent,
            signatureSha256: batch.signatureSha256,
            dateText,
            pdfSha256: routingSha256,
          });
          stage = SAVE_FAILED;
          const document = await repo.beginDocumentRouting({
            documentId: doc.id,
            serialId: serial ? serial.id : null,
            routingPdf: stamped,
            routingSha256,
            signedAt: signedAt.toISOString(),
            signerName: batch.signerName,
            signerUserId: actorUserId,
            signatureSha256: batch.signatureSha256,
            signatureIntent,
            signaturePng,
            placement: use,
            dateText,
            stageHash,
            actorUserId,
            hold: Boolean(holdForCosigners) && guests.length === 0,
          });
          if (document.routingStatus === 'held') {
            return { document, alreadySigned: false, held: true };
          }
          const first = (await repo.listDocumentSigners(doc.id)).find((s) => s.stageIndex === 1);
          const invite = first
            ? await issueGuestInvite(document, first, {
                actorUserId,
                baseUrl,
                sendEmail: Boolean(first.recipientEmail),
              })
            : null;
          return { document, alreadySigned: false, routed: true, invite };
        }
        const tenantName = pdfSigner?.isEnabled?.() && repo ? (await getOrgBrandingSettings(repo)).orgName : null;
        const pdf = await certifyPdf(stamped, {
          signer: pdfSigner,
          tenantName,
          signingDate: signedAt,
          logger,
        });
        stage = SAVE_FAILED;
        const document = await repo.completeDocumentSigning({
          documentId: doc.id,
          serialId: serial ? serial.id : null,
          signedPdf: pdf,
          signedSha256: sha256(pdf),
          signedAt: signedAt.toISOString(),
          signerName: batch.signerName,
          signatureSha256: batch.signatureSha256,
          signatureIntent,
          placement: use,
          actorUserId,
        });
        return { document, alreadySigned: false };
      } catch (err) {
        if (err.code === 'claim_lost') throw httpError(409, 'This document was re-claimed while signing; reload it');
        // The number stays on record (never reused); voiding explains why it has no PDF.
        await repo.abandonDocumentSigning({ documentId: doc.id, serialId: serial ? serial.id : null, reason: stage, actorUserId }).catch(() => {});
        if (serial) {
          throw httpError(500, `Signing failed and serial ${serial.formatted} was voided (it will not be reused). Tap Sign to try again.`, {
            voidedSerial: serial.formatted,
          });
        }
        throw httpError(500, 'Signing failed while stamping or saving the PDF. Tap Sign to try again.');
      }
    },

    /**
     * The batch as a ZIP: every signed PDF as DA-0001_<name>.pdf, plus manifest.csv listing every
     * document. Yields one entry at a time; the download is audited when the stream ends.
     */
    async zip(batchId, { actorUserId = null, via = null } = {}) {
      const batch = await batchOr404(batchId);
      const includeSerial = batch.serialEnabled !== false;
      const documents = await repo.listBatchDocuments(batch.id);
      const ids = new Set(documents.map((d) => d.id));
      const voided = new Map();
      if (includeSerial && batch.serialScope) {
        for (const s of await repo.listSerials({ scope: batch.serialScope })) {
          if (s.status === 'void' && ids.has(s.batchDocumentId)) voided.set(s.batchDocumentId, [...(voided.get(s.batchDocumentId) || []), s.formatted]);
        }
      }
      const signed = documents.filter((d) => d.status === 'signed');
      const filename = batchZipFilename(batch, signedDate(clock(), batch.timezone), defaultSerial.scope);

      async function* chunks() {
        const zip = createZipWriter();
        const hash = createHash('sha256');
        let bytes = 0;
        let complete = false;
        const emit = (buf) => {
          hash.update(buf);
          bytes += buf.length;
          return buf;
        };
        const usedNames = new Set();
        try {
          for (const d of signed) {
            const pdf = await repo.getBatchDocumentPdf(d.id, 'signed');
            const entryName = uniqueZipFilename(usedNames, signedFilename(d.serial, d.filename, { serialEnabled: includeSerial }));
            yield emit(zip.file(entryName, pdf, new Date(d.signedAt)));
          }
          yield emit(zip.file('manifest.csv', manifestCsv(documents, voided, { serialEnabled: includeSerial }), clock()));
          yield emit(zip.end());
          complete = true;
        } finally {
          await repo.appendAudit({
            actorUserId,
            action: 'batch.download',
            entityType: 'batch',
            entityId: batch.id,
            details: {
              signed: signed.length,
              unsigned: documents.length - signed.length,
              serials: signed.map((d) => d.serial),
              complete,
              ...(via ? { via } : {}),
              ...(complete ? { zipSha256: hash.digest('hex'), bytes } : {}),
            },
          });
        }
      }
      return { filename, chunks: chunks(), counts: { signed: signed.length, total: documents.length } };
    },

    /**
     * Lock a completed batch (at least one signed document, none currently signing) and enqueue
     * `batch.completed` deliveries to configured destinations. `redeliver: true` enqueues a fresh
     * delivery pass on an already-completed batch.
     */
    async complete(batchId, { actorUserId = null, baseUrl = '', redeliver = false } = {}) {
      let batch = await batchOr404(batchId);
      if (batch.completedAt && !redeliver) {
        return { batch, alreadyCompleted: true, deliveries: [] };
      }
      let triggerKey = 'complete';
      let alreadyCompleted = Boolean(batch.completedAt);
      if (!batch.completedAt) {
        const res = await repo.completeBatch(batch.id, { completedAt: clock().toISOString(), completedBy: actorUserId });
        batch = res.batch;
        alreadyCompleted = res.alreadyCompleted;
        if (alreadyCompleted && !redeliver) {
          return { batch, alreadyCompleted: true, deliveries: [] };
        }
      }
      if (alreadyCompleted && redeliver) {
        triggerKey = `redeliver:${clock().getTime()}:${Math.random().toString(36).slice(2, 8)}`;
      }
      let deliveries = [];
      if (deliveryService) {
        try {
          deliveries = await deliveryService.enqueueBatchCompleted({ batchId: batch.id, actorUserId, baseUrl, triggerKey });
        } catch (err) {
          logger?.warn?.(`[delivery] enqueue batch.completed failed for batch ${batch.id}: ${err.message}`);
        }
      }
      return { batch, alreadyCompleted, deliveries };
    },

    async listCosigners(batchId, documentId) {
      await documentOr404(batchId, documentId);
      const signers = await repo.listDocumentSigners(documentId);
      const invites = await repo.listBatchGuestInvites({ documentId, limit: 50 });
      const nowMs = clock().getTime();
      return {
        signers,
        invites: invites.map((invite) => ({ ...invite, status: computeGuestInviteStatus(invite, nowMs) })),
      };
    },

    async setCosigners(batchId, documentId, cosigners, { actorUserId = null, via = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const doc = await documentOr404(batchId, documentId);
      if (doc.status === 'signed') throw httpError(409, 'This document is already signed');
      if (doc.routingStatus === 'in_progress') throw httpError(409, 'Co-signers cannot be changed after the document has been sent', { code: 'routing_locked' });
      const normalized = normalizeCosigners(cosigners);
      const signers = await repo.replaceDocumentCosigners(doc.id, normalized, { actorUserId, via });
      return { document: await repo.getBatchDocument(doc.id), signers };
    },

    async resendCosignerInvite(batchId, documentId, { actorUserId = null, baseUrl = '', ttlMinutes = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const doc = await documentOr404(batchId, documentId);
      if (doc.routingStatus !== 'in_progress') throw httpError(409, 'This document is not waiting on a co-signer', { code: 'not_routing' });
      let signer = (await repo.listDocumentSigners(doc.id)).find((s) => s.stageIndex === doc.currentStageIndex);
      if (!signer || signer.kind !== 'guest') throw httpError(409, 'No co-signer is waiting', { code: 'not_routing' });
      const open = (await repo.listBatchGuestInvites({ documentId: doc.id, limit: 20 })).find(
        (inv) => inv.signerId === signer.id && !inv.consumedAt && !inv.revokedAt,
      );
      if (open) await repo.revokeBatchGuestInvite(open.id, clock().toISOString());
      signer = await repo.reopenDocumentSigner(signer.id);
      return issueGuestInvite(doc, signer, { actorUserId, baseUrl, ttlMinutes, sendEmail: Boolean(signer.recipientEmail) });
    },

    async revokeCosignerInvite(batchId, documentId, inviteId, { actorUserId = null } = {}) {
      await batchOr404(batchId);
      const doc = await documentOr404(batchId, documentId);
      const invite = await repo.getBatchGuestInvite(Number(inviteId));
      if (!invite || invite.documentId !== doc.id) throw httpError(404, 'Guest invite not found');
      const revoked = await repo.revokeBatchGuestInvite(invite.id, clock().toISOString());
      await repo.appendAudit({
        actorUserId,
        action: 'batch.guest_invite.revoke',
        entityType: 'batch_document',
        entityId: doc.id,
        details: { inviteId: invite.id, tokenPrefix: invite.tokenPrefix },
      });
      return { invite: { ...revoked, status: computeGuestInviteStatus(revoked, clock().getTime()) } };
    },

    async sendHeldRouting(batchId, documentId, { actorUserId = null, baseUrl = '', ttlMinutes = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const doc = await documentOr404(batchId, documentId);
      if (doc.routingStatus !== 'held') throw httpError(409, 'Sign your part before sending this document on', { code: 'not_held' });
      const document = await repo.startDocumentRouting(doc.id);
      const first = (await repo.listDocumentSigners(doc.id)).find((s) => s.stageIndex === 1);
      const invite = first
        ? await issueGuestInvite(document, first, {
            actorUserId,
            baseUrl,
            ttlMinutes,
            sendEmail: Boolean(first.recipientEmail),
          })
        : null;
      await repo.appendAudit({
        actorUserId,
        action: 'batch.document.route',
        entityType: 'batch_document',
        entityId: doc.id,
        details: { batchId: doc.batchId, sent: true, awaiting: first?.recipientName ?? null },
      });
      return { document: await repo.getBatchDocument(doc.id), routed: true, invite };
    },

    async finishHeldDocument(batchId, documentId, { actorUserId = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const doc = await documentOr404(batchId, documentId);
      if (doc.status === 'signed') return { document: doc, alreadySigned: true };
      if (doc.routingStatus !== 'held') throw httpError(409, 'This document is not waiting to be finished', { code: 'not_held' });
      const guests = (await repo.listDocumentSigners(doc.id)).filter((s) => s.kind === 'guest' && s.status === 'waiting');
      if (guests.length) throw httpError(409, 'Send this document to the co-signers, or remove them before finishing', { code: 'cosigners_pending' });
      const claimFinal = await repo.claimRoutedDocumentFinal(doc.id);
      if (claimFinal.state === 'signed') return { document: claimFinal.document, alreadySigned: true };
      try {
        const routingPdf = await repo.getDocumentRoutingPdf(doc.id);
        const tenantName = pdfSigner?.isEnabled?.() && repo ? (await getOrgBrandingSettings(repo)).orgName : null;
        const certified = await certifyPdf(routingPdf, { signer: pdfSigner, tenantName, signingDate: clock(), logger });
        const document = await repo.completeDocumentSigning({
          documentId: doc.id,
          serialId: doc.serialId,
          signedPdf: certified,
          signedSha256: sha256(certified),
          signedAt: clock().toISOString(),
          signerName: doc.signerName,
          signatureSha256: doc.signatureSha256,
          signatureIntent: doc.signatureIntent,
          placement: doc.placement,
          actorUserId,
        });
        return { document, alreadySigned: false };
      } catch (err) {
        await repo.releaseRoutedDocumentFinalClaim(doc.id).catch(() => {});
        throw err;
      }
    },

    async cancelRouting(batchId, documentId, { actorUserId = null } = {}) {
      const batch = await batchOr404(batchId);
      requireMutable(batch);
      const doc = await documentOr404(batchId, documentId);
      const cancelled = await repo.cancelDocumentRouting(doc.id, { actorUserId });
      if (doc.serialId) {
        await repo.voidSerial({ scope: doc.serialScope, number: doc.serialNumber, reason: 'Co-signer routing cancelled', voidedBy: actorUserId }).catch(() => {});
      }
      return { document: cancelled };
    },

    async loadPendingBatchInvite(rawToken) {
      const cleanToken = String(rawToken ?? '').trim();
      if (!cleanToken) throw httpError(404, 'Invalid guest signing link', { code: 'invalid_invite' });
      const invite = await repo.getBatchGuestInviteByTokenHash(hashToken(cleanToken));
      if (!invite) throw httpError(404, 'Invalid guest signing link', { code: 'invalid_invite' });
      const status = computeGuestInviteStatus(invite, clock().getTime());
      if (status === 'revoked') throw httpError(410, 'This guest signing link has been revoked by the sender.', { code: 'invite_revoked' });
      if (status === 'consumed') throw httpError(409, 'This document has already been signed with this link.', { code: 'invite_consumed', completedAt: invite.consumedAt });
      if (status === 'expired') throw httpError(410, 'This guest signing link has expired.', { code: 'invite_expired' });
      if (invite.routingStatus !== 'in_progress' || invite.signerStatus !== 'pending') {
        throw httpError(409, 'This document is not waiting for your signature.', { code: 'not_your_turn' });
      }
      return invite;
    },

    async getBatchGuestSession(rawToken) {
      const invite = await this.loadPendingBatchInvite(rawToken);
      const nowMs = clock().getTime();
      const emailCodeActive = Boolean(
        invite.hasEmailCode &&
          invite.emailCodeExpiresAt &&
          new Date(invite.emailCodeExpiresAt).getTime() > nowMs &&
          invite.emailCodeAttempts < MAX_EMAIL_CODE_ATTEMPTS,
      );
      return {
        status: 'pending',
        kind: 'batch_document',
        expiresAt: invite.expiresAt,
        recipientName: invite.recipientName,
        requireEmailCode: invite.requireEmailCode,
        maskedEmail: invite.requireEmailCode && invite.recipientEmail ? maskEmail(invite.recipientEmail) : null,
        emailCodeSent: emailCodeActive,
        signingIntent: BATCH_GUEST_SIGNING_INTENT,
        filename: invite.filename,
        pageCount: invite.pageCount,
        placement: invite.placement,
        stageIndex: invite.stageIndex,
      };
    },

    async batchGuestPdf(rawToken) {
      const invite = await this.loadPendingBatchInvite(rawToken);
      const pdf = (await repo.getDocumentRoutingPdf(invite.documentId)) || (await repo.getBatchDocumentPdf(invite.documentId, 'original'));
      return { pdf, filename: invite.filename || 'document.pdf' };
    },

    async sendBatchGuestEmailCode(rawToken) {
      const invite = await this.loadPendingBatchInvite(rawToken);
      if (!invite.requireEmailCode || !invite.recipientEmail) {
        throw httpError(400, 'Email verification code is not required for this link', { code: 'email_code_not_required' });
      }
      const code = generateEmailVerificationCode();
      const expiresAt = new Date(clock().getTime() + EMAIL_CODE_TTL_MINUTES * 60_000).toISOString();
      const subject = `Verification code for ${invite.filename || 'your document'}`;
      const text = [
        invite.recipientName ? `Hello ${invite.recipientName},` : 'Hello,',
        '',
        `Your 6-digit signing verification code is:`,
        '',
        `    ${code}`,
        '',
        `This code expires in ${EMAIL_CODE_TTL_MINUTES} minutes. If you did not request this code, you can ignore this message.`,
      ].join('\n');
      const delivery = await sendBatchMail({ to: invite.recipientEmail, subject, text });
      if (!delivery.sent && !delivery.dryRun) {
        throw httpError(503, delivery.error || 'Could not send verification email', { code: 'mail_not_configured' });
      }
      await repo.setBatchGuestInviteEmailCode({ id: invite.id, emailCodeSha256: hashToken(code), emailCodeExpiresAt: expiresAt });
      await repo.appendAudit({
        actorUserId: null,
        action: 'batch.guest_invite.email_code_sent',
        entityType: 'batch_document',
        entityId: invite.documentId,
        details: { via: 'guest-link', inviteId: invite.id, tokenPrefix: invite.tokenPrefix, expiresAt, dryRun: Boolean(delivery.dryRun) },
      });
      return { ok: true, maskedEmail: maskEmail(invite.recipientEmail), expiresAt, dryRun: Boolean(delivery.dryRun) };
    },

    async submitBatchGuestSignature({ rawToken, body = {}, baseUrl = '' } = {}) {
      const invite = await this.loadPendingBatchInvite(rawToken);
      const now = clock();
      const nowIso = now.toISOString();
      const cleanSignerName = cleanText(body?.signerName, 120);
      if (!cleanSignerName || cleanSignerName.length < 2) {
        throw httpError(400, 'Please enter your full name to sign this document', { code: 'signer_name_required' });
      }
      if (body?.intentConfirmed !== true) {
        throw httpError(400, 'You must confirm your electronic signature intent to submit', { code: 'intent_required' });
      }
      let emailVerifiedAt = null;
      if (invite.requireEmailCode) {
        const submittedCode = String(body?.emailCode ?? '').trim();
        if (!/^\d{6}$/.test(submittedCode)) throw httpError(401, 'Enter the 6-digit verification code sent to your email', { code: 'email_code_required' });
        if (!invite.emailCodeSha256 || !invite.emailCodeExpiresAt) throw httpError(401, 'Request a verification code first', { code: 'email_code_not_sent' });
        if (invite.emailCodeAttempts >= MAX_EMAIL_CODE_ATTEMPTS) {
          throw httpError(429, 'Too many incorrect verification attempts. Request a new code.', { code: 'email_code_locked' });
        }
        if (new Date(invite.emailCodeExpiresAt).getTime() <= now.getTime()) {
          throw httpError(401, 'Verification code has expired. Request a new code.', { code: 'email_code_expired' });
        }
        if (!eq(hashToken(submittedCode), invite.emailCodeSha256)) {
          const attempts = await repo.recordBatchGuestInviteEmailCodeFailure(invite.id);
          throw httpError(401, 'Incorrect verification code', { code: 'invalid_email_code', attemptsRemaining: Math.max(0, MAX_EMAIL_CODE_ATTEMPTS - (attempts ?? MAX_EMAIL_CODE_ATTEMPTS)) });
        }
        emailVerifiedAt = nowIso;
      }
      const signaturePng = await validateSignaturePngDataUrl(body?.signature);
      const signatureSha256 = sha256(signaturePng);
      const batch = await repo.getBatch(invite.batchId);
      const dateText = signedDate(now, batch?.timezone);
      const original = await repo.getBatchDocumentPdf(invite.documentId, 'original');
      const prior = await signedStageStamps(invite.documentId);
      const includeSerial = batch?.serialEnabled !== false;
      const doc = await repo.getBatchDocument(invite.documentId);
      const { pdf: stamped } = await stamp(original, {
        serial: doc.serial || '',
        includeSerial,
        placement: null,
        signaturePng: null,
        dateText: null,
        stamps: [...prior, { placement: invite.placement, signaturePng, dateText }],
      });
      const claimed = await repo.claimBatchGuestInvite({
        tokenSha256: invite.tokenSha256,
        now: nowIso,
        signerName: cleanSignerName,
        emailVerifiedAt,
      });
      try {
        const stages = await repo.listDocumentSigners(invite.documentId);
        const prev = stages.filter((s) => s.status === 'signed').at(-1);
        const pdfSha256 = sha256(stamped);
        const stageHash = computeBatchStageHash({
          documentId: invite.documentId,
          stageIndex: invite.stageIndex,
          prevHash: prev?.stageHash ?? null,
          placement: invite.placement,
          signerName: cleanSignerName,
          signerEmail: invite.recipientEmail,
          signedAt: nowIso,
          signatureIntent: BATCH_GUEST_SIGNING_INTENT,
          signatureSha256,
          dateText,
          pdfSha256,
        });
        const next = stages.find((s) => s.stageIndex === invite.stageIndex + 1 && s.kind === 'guest');
        await repo.recordDocumentSignerSignature({
          documentId: invite.documentId,
          signerId: invite.signerId,
          expectedStageIndex: invite.stageIndex,
          signerName: cleanSignerName,
          signedAt: nowIso,
          signatureIntent: BATCH_GUEST_SIGNING_INTENT,
          signatureSha256,
          signaturePng,
          dateText,
          prevHash: prev?.stageHash ?? null,
          stageHash,
          pdfSha256,
          signedPdf: stamped,
          nextStageIndex: next ? next.stageIndex : null,
          actorUserId: null,
          auditDetails: {
            via: 'guest-link',
            inviteId: claimed.id,
            tokenPrefix: claimed.tokenPrefix,
            ...(emailVerifiedAt ? { verifiedEmail: invite.recipientEmail, emailVerifiedAt } : {}),
          },
        });
        let document = await repo.getBatchDocument(invite.documentId);
        let nextInvite = null;
        if (next) {
          nextInvite = await issueGuestInvite(document, next, {
            actorUserId: invite.createdByUserId,
            baseUrl,
            sendEmail: Boolean(next.recipientEmail),
          });
        } else {
          const claimFinal = await repo.claimRoutedDocumentFinal(invite.documentId);
          if (claimFinal.state !== 'signed') {
            try {
              const tenantName = pdfSigner?.isEnabled?.() && repo ? (await getOrgBrandingSettings(repo)).orgName : null;
              const certified = await certifyPdf(stamped, { signer: pdfSigner, tenantName, signingDate: now, logger });
              document = await repo.completeDocumentSigning({
                documentId: invite.documentId,
                serialId: document.serialId,
                signedPdf: certified,
                signedSha256: sha256(certified),
                signedAt: nowIso,
                signerName: document.signerName,
                signatureSha256: document.signatureSha256,
                signatureIntent: document.signatureIntent,
                placement: document.placement,
                actorUserId: null,
              });
            } catch (err) {
              await repo.releaseRoutedDocumentFinalClaim(invite.documentId).catch(() => {});
              throw err;
            }
          } else {
            document = claimFinal.document;
          }
        }
        return {
          ok: true,
          completed: document.status === 'signed',
          filename: document.filename,
          signedAt: nowIso,
          signerName: cleanSignerName,
          pdfSha256: document.signedSha256 || pdfSha256,
          nextInviteSent: Boolean(nextInvite),
        };
      } catch (err) {
        await repo.releaseBatchGuestInviteClaim({ id: claimed.id, consumedAt: claimed.consumedAt }).catch(() => {});
        throw err;
      }
    },
  };

  async function waitForSigned(documentId) {
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      await sleep(150);
      const doc = await repo.getBatchDocument(documentId);
      if (doc.status === 'signed') return { document: doc, alreadySigned: true };
      if (doc.status !== 'signing') throw httpError(409, doc.lastError ? `Signing failed: ${doc.lastError}. Tap Sign to try again.` : 'Signing did not finish. Tap Sign to try again.');
    }
    throw httpError(409, 'This document is still being signed. Try again in a moment.');
  }
}
