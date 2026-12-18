import { createHash } from 'node:crypto';
import {
  eq,
  generateEmailVerificationCode,
  generateGuestInviteToken,
  guestInvitePrefix,
  hashToken,
} from '../auth/crypto.js';
import { evaluateFormFormulas } from '../forms/formulas.js';
import { runValidateStage } from '../forms/hooks/index.js';
import { isLinkedForm } from '../forms/links.js';
import { getHookSettings, getOrgBrandingSettings } from '../forms/org-settings.js';
import { evaluateRules } from '../forms/rules.js';
import {
  DRAFT_SERIAL,
  issueSerial,
  resolveFormSerialConfig,
  resolveSerialOwner,
  resolveSerialTarget,
} from '../forms/serial.js';
import { getFormSerialControlState, getOrgSerialSettings } from '../forms/serial-settings.js';
import { hasStages, resolveInstanceStages } from '../forms/stages.js';
import { resolveFormVersion } from '../forms/registry.js';
import { resolveCarryForward } from '../forms/tech-log-service.js';
import { decodePngDataUrl, normalizeValues } from '../forms/values.js';
import { DEFAULT_FORM_CATEGORIES } from '../forms/vault-service.js';
import { sendMail, validateRecipients } from '../mail/deliver.js';
import { appendSignatureCertificate } from '../pdf/evidence.js';
import { certifyPdf } from '../pdf/pades.js';
import { stampSerial } from '../pdf/stamp.js';

export const DEFAULT_GUEST_TTL_MINUTES = 72 * 60; // 72 hours
export const MIN_GUEST_TTL_MINUTES = 5;
export const MAX_GUEST_TTL_MINUTES = 30 * 24 * 60; // 30 days
export const EMAIL_CODE_TTL_MINUTES = 15;
export const MAX_EMAIL_CODE_ATTEMPTS = 5;
export const DEFAULT_GUEST_SIGNING_INTENT =
  'I certify that the information I have entered is accurate and complete, and I intend to execute this electronic signature.';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const httpError = (status, message, code, extra = {}) =>
  Object.assign(new Error(message), { status, expose: true, ...(code ? { code } : {}), ...extra });

export function computeGuestInviteStatus(invite, nowMs = Date.now()) {
  if (!invite) return 'unknown';
  if (invite.revokedAt) return 'revoked';
  if (invite.consumedAt) return 'consumed';
  if (invite.expiresAt && new Date(invite.expiresAt).getTime() <= nowMs) return 'expired';
  return 'pending';
}

export function maskEmail(email) {
  const s = String(email || '').trim();
  const at = s.indexOf('@');
  if (at <= 0) return '';
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  if (local.length <= 2) return `${local[0]}***@${domain}`;
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

function normalizeUrlBase(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

function cleanText(raw, maxLen) {
  const s = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim();
  return s ? s.slice(0, maxLen) : null;
}

function valuesEqual(a, b) {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (typeof a === 'boolean' || typeof b === 'boolean') return Boolean(a) === Boolean(b);
  return String(a ?? '').trim() === String(b ?? '').trim();
}

async function ensureDbFormRow(repo, registry, form) {
  const existing = await repo.getVaultForm(form.def.id);
  if (existing) return existing;
  await repo.upsertForm({
    id: form.def.id,
    title: form.def.title,
    version: form.def.version || 1,
    templateSha256: form.templateSha256,
    origin: registry.isBundled?.(form.def.id) ? 'bundled' : 'custom',
    category: form.def.category || DEFAULT_FORM_CATEGORIES[form.def.id] || '',
    active: registry.isActive(form.def.id),
    status: 'configured',
    guestSigningEnabled: Boolean(form.def.guestSigning),
  });
  return repo.getVaultForm(form.def.id);
}

/**
 * Single-use external guest signing link service.
 * Enforces per-form opt-in (off by default), hashed single-use tokens, locked prefills,
 * optional 6-digit email verification codes, atomic consumption, serial allocation,
 * PDF retention, Delivery Destinations dispatch, and hash-chained audit attribution.
 */
export function createGuestService({ repo, registry, config, send = null, logger = console, pdfSigner = null, clock = () => new Date() }) {
  const withStatus = (invite, nowMs = clock().getTime()) =>
    invite && {
      ...invite,
      status: computeGuestInviteStatus(invite, nowMs),
    };

  async function resolveGuestForm(formId, { version = null } = {}) {
    const cleanId = String(formId ?? '').trim().toLowerCase();
    if (!cleanId || !registry.has(cleanId)) {
      throw httpError(404, `Unknown form "${cleanId}"`, 'form_not_found');
    }
    const dbRow = repo ? await repo.getVaultForm(cleanId) : null;
    const active = dbRow ? Boolean(dbRow.active) : registry.isActive(cleanId);
    const liveForm = registry.get(cleanId);
    if (!active) {
      throw httpError(403, `Form "${liveForm.def.title}" is inactive in the Forms Vault`, 'form_inactive');
    }
    const guestEnabled = dbRow ? Boolean(dbRow.guestSigningEnabled) : registry.isGuestSigningEnabled(cleanId);
    if (!guestEnabled) {
      throw httpError(
        403,
        `Guest signing links are disabled for "${liveForm.def.title}". Enable Guest Signing for this form in the Forms Vault first.`,
        'guest_signing_disabled',
      );
    }
    const form =
      version != null
        ? await resolveFormVersion({ registry, repo, formId: cleanId, version })
        : liveForm;
    if (hasStages(form.def)) {
      throw httpError(400, 'Guest signing links are only supported on single-stage forms', 'staged_form_unsupported');
    }
    return { form, dbRow };
  }

  async function sendGuestEmail({ to, subject, text, overrideSend = null }) {
    const mailFn = overrideSend || send;
    if (mailFn) {
      const res = await mailFn(config, { to: [to], subject, text });
      return { sent: true, dryRun: false, id: res?.id ? String(res.id) : null };
    }
    if (config.dryRun) {
      return { sent: false, dryRun: true, wouldEmail: [to] };
    }
    if (Array.isArray(config.missing) && config.missing.length > 0) {
      return { sent: false, dryRun: false, error: 'Mail transport is not configured on this server' };
    }
    const res = await sendMail(config, { to: [to], subject, text });
    return { sent: true, dryRun: false, id: res?.id ? String(res.id) : null };
  }

  async function createInvite({
    formId,
    prefill = {},
    lockedFields = [],
    serialLine = null,
    recipientName = null,
    recipientEmail = null,
    requireEmailCode = false,
    sendEmail = false,
    ttlMinutes = null,
    ttlHours = null,
    baseUrl = '',
    actorUserId = null,
    overrideSend = null,
  } = {}) {
    const { form } = await resolveGuestForm(formId);

    // Resolve expiration TTL
    let minutes;
    if (ttlMinutes !== undefined && ttlMinutes !== null && ttlMinutes !== '') {
      minutes = Number(ttlMinutes);
    } else if (ttlHours !== undefined && ttlHours !== null && ttlHours !== '') {
      minutes = Math.round(Number(ttlHours) * 60);
    } else {
      minutes = DEFAULT_GUEST_TTL_MINUTES;
    }
    if (!Number.isInteger(minutes) || minutes < MIN_GUEST_TTL_MINUTES || minutes > MAX_GUEST_TTL_MINUTES) {
      throw httpError(
        400,
        `Link expiration must be between ${MIN_GUEST_TTL_MINUTES} minutes and 30 days`,
        'invalid_ttl',
      );
    }

    const cleanName = cleanText(recipientName, 120);
    let cleanEmail = null;
    if (recipientEmail !== undefined && recipientEmail !== null && String(recipientEmail).trim() !== '') {
      const check = validateRecipients(String(recipientEmail).trim(), { required: true, max: 1 });
      if (check.errors.length || check.to.length !== 1) {
        throw httpError(400, 'Recipient email must be a single valid email address', 'invalid_email');
      }
      cleanEmail = check.to[0];
    }

    const requireCode = Boolean(requireEmailCode);
    const shouldEmail = Boolean(sendEmail);
    if (requireCode && !cleanEmail) {
      throw httpError(400, 'Recipient email is required when email verification code is enabled', 'email_required');
    }
    if (shouldEmail && !cleanEmail) {
      throw httpError(400, 'Recipient email is required to email the guest link', 'email_required');
    }

    if (prefill !== undefined && prefill !== null && (typeof prefill !== 'object' || Array.isArray(prefill))) {
      throw httpError(400, 'prefill must be an object mapping field names to values', 'invalid_prefill');
    }
    const rawPrefill = prefill && typeof prefill === 'object' ? { ...prefill } : {};
    for (const key of Object.keys(rawPrefill)) {
      const field = form.fieldsByName.get(key);
      if (!field) {
        throw httpError(400, `Unknown prefill field "${key}"`, 'invalid_prefill');
      }
      if (field.type === 'calculated') {
        throw httpError(400, `Calculated field "${key}" cannot be prefilled`, 'invalid_prefill');
      }
      if (field.widget === 'signature') {
        throw httpError(400, `Signature field "${key}" cannot be prefilled by an operator`, 'invalid_prefill');
      }
    }
    const normalizedPrefill = normalizeValues(form.def, rawPrefill, { enforceRequired: false });

    if (lockedFields !== undefined && lockedFields !== null && !Array.isArray(lockedFields)) {
      throw httpError(400, 'lockedFields must be an array of field names', 'invalid_locked_fields');
    }
    const cleanLocked = [];
    for (const rawKey of lockedFields || []) {
      const key = String(rawKey || '').trim();
      const field = form.fieldsByName.get(key);
      if (!field || field.type !== 'input' || field.widget === 'signature') {
        throw httpError(400, `Field "${key}" cannot be locked`, 'invalid_locked_fields');
      }
      if (!cleanLocked.includes(key)) cleanLocked.push(key);
    }

    const cleanSerialLine = cleanText(serialLine, 64);

    await ensureDbFormRow(repo, registry, form);

    const now = clock();
    const expiresAt = new Date(now.getTime() + minutes * 60_000).toISOString();
    const rawToken = generateGuestInviteToken();
    const invite = await repo.createGuestInvite({
      tokenSha256: hashToken(rawToken),
      tokenPrefix: guestInvitePrefix(rawToken),
      formId: form.def.id,
      formVersion: form.def.version || 1,
      prefill: normalizedPrefill,
      lockedFields: cleanLocked,
      serialLine: cleanSerialLine,
      recipientName: cleanName,
      recipientEmail: cleanEmail,
      requireEmailCode: requireCode,
      expiresAt,
      createdByUserId: actorUserId,
    });

    await repo.appendAudit({
      actorUserId,
      action: 'guest_invite.create',
      entityType: 'guest_invite',
      entityId: String(invite.id),
      details: {
        formId: form.def.id,
        formVersion: form.def.version || 1,
        tokenPrefix: invite.tokenPrefix,
        recipientName: cleanName,
        hasRecipientEmail: Boolean(cleanEmail),
        requireEmailCode: requireCode,
        lockedFields: cleanLocked,
        prefillKeys: Object.keys(normalizedPrefill),
        expiresAt: invite.expiresAt,
      },
    });

    const origin = normalizeUrlBase(baseUrl);
    const guestPath = `/guest/${rawToken}`;
    const guestUrl = origin ? `${origin}${guestPath}` : guestPath;

    let emailDelivery = null;
    if (shouldEmail && cleanEmail) {
      const greeting = cleanName ? `Hello ${cleanName},` : 'Hello,';
      const subject = `Please sign: ${form.def.title}`;
      const text = [
        greeting,
        '',
        `You have been sent a one-time signing link for "${form.def.title}".`,
        '',
        `Open the form here: ${guestUrl}`,
        '',
        `This link can be used once and expires on ${new Date(invite.expiresAt).toUTCString()}.`,
        ...(requireCode
          ? ['For verification, you will be asked to enter a 6-digit code sent to this email address before submitting.']
          : []),
      ].join('\n');
      try {
        emailDelivery = await sendGuestEmail({ to: cleanEmail, subject, text, overrideSend });
      } catch (err) {
        logger?.warn?.(`[guest] invite email failed for invite ${invite.id}: ${err.message}`);
        emailDelivery = { sent: false, dryRun: false, error: 'Failed to email invite link; copy and share it manually.' };
      }
    }

    return {
      invite: withStatus(invite, now.getTime()),
      token: rawToken,
      guestPath,
      guestUrl,
      emailDelivery,
    };
  }

  async function listInvites({ formId = null, actorUserId = null, actorRole = null, limit = 100 } = {}) {
    const nowMs = clock().getTime();
    const createdByFilter = actorRole === 'admin' ? null : actorUserId;
    const rows = await repo.listGuestInvites({ formId, createdByUserId: createdByFilter, limit });
    return rows.map((row) => withStatus(row, nowMs));
  }

  async function listEnabledForms() {
    const dbForms = repo ? await repo.listForms() : [];
    const dbById = new Map(dbForms.map((f) => [f.id, f]));
    const out = [];
    for (const entry of registry.list({ includeInactive: false })) {
      if (entry.guestSigningSupported === false) continue;
      const dbRow = dbById.get(entry.id) || null;
      const enabled = dbRow ? Boolean(dbRow.guestSigningEnabled) : Boolean(entry.guestSigningEnabled);
      if (!enabled) continue;
      const form = registry.get(entry.id);
      let serialPicker = null;
      if (form.def.serial) {
        const owner = resolveSerialOwner(form, registry);
        const ownerState = await getFormSerialControlState({ repo, registry, formId: owner.def.id });
        if (ownerState.serialConfig.mode === 'lines' && ownerState.serialConfig.lines?.lineSource === 'picker') {
          serialPicker = {
            label: ownerState.serialConfig.lines.scopeLabel || 'Serial Line',
            activeLines: ownerState.activeLines,
          };
        }
      }
      out.push({
        id: form.def.id,
        title: form.def.title,
        description: form.def.description || '',
        fields: form.def.fields
          .filter((f) => f.type === 'input' && f.widget !== 'signature')
          .map((f) => ({
            name: f.name,
            label: f.label || f.name,
            widget: f.widget,
            section: f.section || null,
            required: Boolean(f.required),
            options: f.options || null,
          })),
        serialPicker,
      });
    }
    return out;
  }

  async function revokeInvite(id, { actorUserId = null, actorRole = null } = {}) {
    const inviteId = Number(id);
    if (!Number.isInteger(inviteId) || inviteId <= 0) {
      throw httpError(400, 'Invalid invite ID', 'invalid_id');
    }
    const existing = await repo.getGuestInvite(inviteId);
    if (!existing) throw httpError(404, 'Guest invite not found', 'not_found');
    if (actorRole !== 'admin' && existing.createdByUserId !== actorUserId) {
      throw httpError(403, 'You can only revoke guest links you created', 'forbidden');
    }
    const now = clock();
    const invite = await repo.revokeGuestInvite(inviteId, now.toISOString());
    await repo.appendAudit({
      actorUserId,
      action: 'guest_invite.revoke',
      entityType: 'guest_invite',
      entityId: String(invite.id),
      details: { formId: invite.formId, tokenPrefix: invite.tokenPrefix },
    });
    return withStatus(invite, now.getTime());
  }

  async function loadPendingInviteOrThrow(rawToken) {
    const cleanToken = String(rawToken ?? '').trim();
    if (!cleanToken) throw httpError(404, 'Invalid guest signing link', 'invalid_invite');
    const invite = await repo.getGuestInviteByTokenHash(hashToken(cleanToken));
    if (!invite) throw httpError(404, 'Invalid guest signing link', 'invalid_invite');
    const nowMs = clock().getTime();
    const status = computeGuestInviteStatus(invite, nowMs);
    if (status === 'revoked') {
      throw httpError(410, 'This guest signing link has been revoked by the sender.', 'invite_revoked');
    }
    if (status === 'consumed') {
      throw httpError(409, 'This form has already been completed and signed.', 'invite_consumed', {
        completedAt: invite.consumedAt,
      });
    }
    if (status === 'expired') {
      throw httpError(410, 'This guest signing link has expired.', 'invite_expired');
    }
    const { form } = await resolveGuestForm(invite.formId, { version: invite.formVersion });
    return { invite, form };
  }

  /**
   * Public read-only view of a single pending guest invite.
   * Never exposes workspace records, other forms, serial ledgers, or token hashes.
   */
  async function getGuestSession(rawToken) {
    const { invite, form } = await loadPendingInviteOrThrow(rawToken);
    const { def } = form;
    let serialMeta = null;
    if (def.serial) {
      const owner = resolveSerialOwner(form, registry);
      const ownerState = await getFormSerialControlState({ repo, registry, formId: owner.def.id });
      const serialCfg = ownerState.serialConfig;
      if (serialCfg.mode !== 'none') {
        serialMeta = {
          enabled: true,
          mode: serialCfg.mode,
          lineSource: serialCfg.lines?.lineSource || null,
          scopeField: serialCfg.lines?.scopeField || def.serial.scopeField || null,
          scopeLabel: serialCfg.lines?.scopeLabel || 'Serial Line',
          serialLine: invite.serialLine || null,
          // Only expose picker labels if picker mode is active and not already fixed by operator.
          activeLines:
            serialCfg.mode === 'lines' && serialCfg.lines?.lineSource === 'picker' && !invite.serialLine
              ? ownerState.activeLines.map((l) => ({ lineKey: l.lineKey, label: l.label }))
              : [],
        };
      }
    }

    const signatureField = def.signing?.field || def.fields.find((f) => f.widget === 'signature')?.name || null;
    const nowMs = clock().getTime();
    const emailCodeActive = Boolean(
      invite.hasEmailCode &&
        invite.emailCodeExpiresAt &&
        new Date(invite.emailCodeExpiresAt).getTime() > nowMs &&
        invite.emailCodeAttempts < MAX_EMAIL_CODE_ATTEMPTS,
    );

    return {
      status: 'pending',
      expiresAt: invite.expiresAt,
      recipientName: invite.recipientName,
      requireEmailCode: invite.requireEmailCode,
      maskedEmail: invite.requireEmailCode && invite.recipientEmail ? maskEmail(invite.recipientEmail) : null,
      emailCodeSent: emailCodeActive,
      prefill: invite.prefill || {},
      lockedFields: invite.lockedFields || [],
      serialLine: invite.serialLine || null,
      signingIntent: def.signing?.intent || DEFAULT_GUEST_SIGNING_INTENT,
      signatureField,
      form: {
        id: def.id,
        title: def.title,
        description: def.description || '',
        version: def.version || 1,
        sections: def.sections || null,
        grid: def.grid || null,
        fields: def.fields.map((f) => ({
          name: f.name,
          label: f.label,
          type: f.type,
          widget: f.widget,
          section: f.section,
          grid: f.grid,
          required: Boolean(f.required),
          options: f.options,
          multiple: f.multiple,
          min: f.min,
          max: f.max,
          formula: f.formula,
          whenChecked: f.whenChecked,
        })),
        rules: def.rules || null,
        serial: serialMeta,
      },
    };
  }

  async function sendEmailCode(rawToken, { overrideSend = null } = {}) {
    const { invite, form } = await loadPendingInviteOrThrow(rawToken);
    if (!invite.requireEmailCode || !invite.recipientEmail) {
      throw httpError(400, 'Email verification code is not required for this link', 'email_code_not_required');
    }
    const code = generateEmailVerificationCode();
    const now = clock();
    const expiresAt = new Date(now.getTime() + EMAIL_CODE_TTL_MINUTES * 60_000).toISOString();

    const subject = `Verification code for ${form.def.title}`;
    const text = [
      invite.recipientName ? `Hello ${invite.recipientName},` : 'Hello,',
      '',
      `Your 6-digit signing verification code for "${form.def.title}" is:`,
      '',
      `    ${code}`,
      '',
      `This code expires in ${EMAIL_CODE_TTL_MINUTES} minutes. If you did not request this code, you can ignore this message.`,
    ].join('\n');

    const delivery = await sendGuestEmail({ to: invite.recipientEmail, subject, text, overrideSend });
    if (!delivery.sent && !delivery.dryRun) {
      throw httpError(503, delivery.error || 'Could not send verification email', 'mail_not_configured');
    }

    await repo.setGuestInviteEmailCode({
      id: invite.id,
      emailCodeSha256: hashToken(code),
      emailCodeExpiresAt: expiresAt,
    });

    await repo.appendAudit({
      actorUserId: null,
      action: 'guest_invite.email_code_sent',
      entityType: 'guest_invite',
      entityId: String(invite.id),
      details: {
        via: 'guest-link',
        formId: form.def.id,
        tokenPrefix: invite.tokenPrefix,
        expiresAt,
        dryRun: Boolean(delivery.dryRun),
      },
    });

    return {
      ok: true,
      maskedEmail: maskEmail(invite.recipientEmail),
      expiresAt,
      dryRun: Boolean(delivery.dryRun),
    };
  }

  function mergeGuestValues(form, invite, rawSubmittedValues) {
    if (rawSubmittedValues !== undefined && rawSubmittedValues !== null && (typeof rawSubmittedValues !== 'object' || Array.isArray(rawSubmittedValues))) {
      throw httpError(400, 'values must be an object', 'invalid_values');
    }
    const submitted = rawSubmittedValues && typeof rawSubmittedValues === 'object' ? rawSubmittedValues : {};
    const prefill = invite.prefill && typeof invite.prefill === 'object' ? invite.prefill : {};
    const locked = Array.isArray(invite.lockedFields) ? invite.lockedFields : [];

    for (const fieldName of locked) {
      if (Object.prototype.hasOwnProperty.call(submitted, fieldName) && !valuesEqual(submitted[fieldName], prefill[fieldName])) {
        throw httpError(400, `Field "${fieldName}" is prefilled and locked by the sender`, 'locked_field');
      }
    }

    const merged = { ...prefill, ...submitted };
    for (const fieldName of locked) {
      if (Object.prototype.hasOwnProperty.call(prefill, fieldName)) {
        merged[fieldName] = prefill[fieldName];
      } else {
        delete merged[fieldName];
      }
    }
    // Strip any calculated fields sent by the browser; formulas are always recomputed server-side.
    for (const f of form.def.fields) {
      if (f.type === 'calculated') delete merged[f.name];
    }
    return merged;
  }

  async function previewGuestForm(rawToken, body = {}) {
    const { invite, form } = await loadPendingInviteOrThrow(rawToken);
    const mergedValues = mergeGuestValues(form, invite, body?.values);
    const v = form.handler.validate(form, mergedValues);
    if (!v.ok) {
      throw httpError(400, `Check: ${v.errors.join(', ')}`, 'validation_failed', { errors: v.errors });
    }
    const data = { ...v.data, ...evaluateFormFormulas(form.def, v.data) };
    const now = clock();
    let pdfBytes = await form.handler.buildPdf(form, data, now);
    let serialText = '';
    if (form.def.serial) {
      const owner = resolveSerialOwner(form, registry);
      const [ownerRecord, orgScheme] = await Promise.all([
        repo.getVaultForm(owner.def.id),
        (await getOrgSerialSettings(repo)).scheme,
      ]);
      const serialCfg = resolveFormSerialConfig(owner.def, ownerRecord, { orgScheme });
      if (serialCfg.mode !== 'none') {
        serialText = DRAFT_SERIAL;
        pdfBytes = await stampSerial(pdfBytes, form.def.serial.stamp, '');
      }
    }
    return {
      pdf: pdfBytes,
      filename: form.handler.message(form, { ...data, serial: serialText }).filename,
    };
  }

  async function submitGuestForm({
    rawToken,
    body = {},
    deliveryService = null,
    baseUrl = '',
  } = {}) {
    const { invite, form } = await loadPendingInviteOrThrow(rawToken);
    const def = form.def;
    const now = clock();
    const nowIso = now.toISOString();

    const cleanSignerName = cleanText(body?.signerName, 120);
    if (!cleanSignerName || cleanSignerName.length < 2) {
      throw httpError(400, 'Please enter your full name to sign this form', 'signer_name_required', {
        errors: ['signer full name is required'],
      });
    }

    if (body?.intentConfirmed !== true) {
      throw httpError(400, 'You must confirm your electronic signature intent to submit', 'intent_required', {
        errors: ['signature intent must be confirmed to sign'],
      });
    }

    // Verify optional one-time email verification code BEFORE consuming the invite
    let emailVerifiedAt = null;
    if (invite.requireEmailCode) {
      const submittedCode = String(body?.emailCode ?? '').trim();
      if (!/^\d{6}$/.test(submittedCode)) {
        throw httpError(401, 'Enter the 6-digit verification code sent to your email', 'email_code_required');
      }
      if (!invite.emailCodeSha256 || !invite.emailCodeExpiresAt) {
        throw httpError(401, 'Request a verification code first', 'email_code_not_sent');
      }
      if (invite.emailCodeAttempts >= MAX_EMAIL_CODE_ATTEMPTS) {
        throw httpError(429, 'Too many incorrect verification attempts. Request a new code.', 'email_code_locked');
      }
      if (new Date(invite.emailCodeExpiresAt).getTime() <= now.getTime()) {
        throw httpError(401, 'Verification code has expired. Request a new code.', 'email_code_expired');
      }
      if (!eq(hashToken(submittedCode), invite.emailCodeSha256)) {
        const attempts = await repo.recordGuestInviteEmailCodeFailure(invite.id);
        const remaining = Math.max(0, MAX_EMAIL_CODE_ATTEMPTS - (attempts ?? MAX_EMAIL_CODE_ATTEMPTS));
        throw httpError(401, 'Incorrect verification code', 'invalid_email_code', { attemptsRemaining: remaining });
      }
      emailVerifiedAt = nowIso;
    }

    // Merge prefill + locked fields and validate the full form payload
    const mergedValues = mergeGuestValues(form, invite, body?.values);
    const serialDef = def.serial || null;
    const linked = isLinkedForm(def);
    const serialOwner = serialDef ? resolveSerialOwner(form, registry) : null;
    const [ownerRecord, serialScheme, hookSettings] = await Promise.all([
      serialOwner ? repo.getVaultForm(serialOwner.def.id) : null,
      serialDef ? (await getOrgSerialSettings(repo)).scheme : null,
      getHookSettings(repo),
    ]);

    const v = form.handler.validate(form, mergedValues);
    const errors = [...v.errors];
    const data = v.ok ? { ...v.data, ...evaluateFormFormulas(def, v.data) } : null;
    let serialTarget = null;

    if (v.ok) {
      errors.push(...evaluateRules(def, data));
      errors.push(
        ...runValidateStage({
          form,
          stage: resolveInstanceStages(def).stages[0],
          values: data,
          locked: {},
          now,
          settings: hookSettings,
        }),
      );
      const sigField = def.signing?.field || def.fields.find((f) => f.widget === 'signature')?.name || null;
      if (sigField && !data[sigField]) {
        errors.push(`${sigField} is required to sign`);
      }
      const ownerDef = serialOwner?.def || def;
      if (ownerDef?.serial) {
        serialTarget = await resolveSerialTarget({
          def: ownerDef,
          formRecord: ownerRecord,
          data,
          serialLine: invite.serialLine || body?.serialLine,
          orgScheme: serialScheme,
          repo,
        });
        errors.push(...serialTarget.errors);
      }
    }

    if (errors.length) {
      throw httpError(400, `Check: ${errors.join(', ')}`, 'validation_failed', { errors });
    }

    // Render PDF BEFORE atomic single-use claim so render failures never burn the invite.
    let pdfBytes = await form.handler.buildPdf(form, data, now);
    const sigField = def.signing?.field || def.fields.find((f) => f.widget === 'signature')?.name || null;
    const signaturePng = sigField && data[sigField] ? decodePngDataUrl(data[sigField]) : null;
    const signatureSha256 = signaturePng ? sha256(signaturePng) : null;
    const signatureIntent = def.signing?.intent || DEFAULT_GUEST_SIGNING_INTENT;
    const retainPdf = def.retainPdf !== false;
    const willIssueSerial = Boolean(serialDef && serialTarget?.enabled);

    // Atomic single-use claim — only ONE concurrent submit can ever pass this point.
    const claimed = await repo.claimGuestInvite({
      tokenSha256: invite.tokenSha256,
      now: nowIso,
      signerName: cleanSignerName,
      emailVerifiedAt,
    });

    let submission = null;
    try {
      const { tail, data: baseStored } = form.handler.record(form, data);
      const stored =
        serialTarget?.lineSource === 'picker' && serialTarget.lineKey
          ? { ...baseStored, __serialLine: serialTarget.lineKey }
          : baseStored;

      if (linked) {
        const link = def.link;
        if (!link.autoCreateParent) {
          throw httpError(400, `${def.title} requires an existing linked ${link.parentForm} record`, 'parent_required');
        }
        const parentForm = registry.get(link.parentForm);
        const parentStages = resolveInstanceStages(parentForm.def);
        const parentScopeField = parentForm.def.serial?.scopeField || 'tail';
        const parentData = tail && parentForm.fieldsByName.has(parentScopeField) ? { [parentScopeField]: tail } : {};
        if (serialTarget?.lineSource === 'picker' && serialTarget.lineKey) {
          parentData.__serialLine = serialTarget.lineKey;
        }
        if (parentForm.def.carryForward && tail) {
          const cf = await resolveCarryForward({ form: parentForm, tail, repo });
          if (cf.found) Object.assign(parentData, cf.values);
          Object.assign(parentData, evaluateFormFormulas(parentForm.def, parentData));
        }
        const parent = await repo.createSubmission({
          formId: parentForm.def.id,
          formVersion: parentForm.def.version || 1,
          templateSha256: parentForm.templateSha256,
          userId: null,
          tail,
          status: 'draft',
          data: parentData,
          stageCount: parentStages.stages.length,
          currentStageIndex: 0,
          currentStageId: parentStages.stages[0].id,
        });
        await repo.appendAudit({
          actorUserId: null,
          action: 'submission.draft_created',
          entityType: 'submission',
          entityId: parent.id,
          details: {
            via: 'guest-link',
            guest_invite_id: claimed.id,
            created_by_user_id: claimed.createdByUserId,
            formId: parentForm.def.id,
            stageId: parentStages.stages[0].id,
            autoCreatedFor: def.id,
          },
        });
        submission = await repo.createLinkedSubmission({
          parentSubmissionId: parent.id,
          expectedParentFormId: link.parentForm,
          uniqueChildForm: (link.cardinality || 'many') === 'one',
          formId: def.id,
          formVersion: def.version || 1,
          templateSha256: form.templateSha256,
          userId: null,
          tail,
          status: 'submitted',
          data: stored,
          signerName: cleanSignerName,
          signedAt: nowIso,
          signatureIntent,
          signatureSha256,
        });
      } else {
        submission = await repo.createSubmission({
          formId: def.id,
          formVersion: def.version || 1,
          templateSha256: form.templateSha256,
          userId: null,
          tail,
          status: 'submitted',
          data: stored,
          pdfSha256: null,
          signedPdf: null,
          signerName: cleanSignerName,
          signedAt: nowIso,
          signatureIntent,
          signatureSha256,
        });
      }
    } catch (err) {
      if (!submission) {
        await repo.releaseGuestInviteClaim({ id: claimed.id, consumedAt: claimed.consumedAt }).catch(() => {});
      }
      throw err;
    }

    await repo.linkGuestInviteSubmission({ id: claimed.id, submissionId: submission.id });

    let serial = null;
    let allocatedSerial = false;
    if (willIssueSerial) {
      if (serialDef.inheritFromParent) {
        const claimedSerial = await repo.ensureSubmissionSerial({
          submissionId: submission.id,
          scope: serialTarget.scope,
          prefix: serialTarget.prefix,
          padding: serialTarget.padding,
          startNumber: serialTarget.startNumber,
          issuedBy: null,
          syncTail: submission.tail,
          formId: serialTarget.formId ?? null,
          lineKey: serialTarget.lineKey ?? null,
          label: serialTarget.label || '',
        });
        serial = claimedSerial.serial;
        allocatedSerial = claimedSerial.allocated;
      } else {
        serial = await issueSerial(repo, def, data, {
          submissionId: submission.id,
          issuedBy: null,
          scheme: serialScheme,
          target: serialTarget,
        });
        allocatedSerial = true;
      }
      try {
        pdfBytes = await stampSerial(pdfBytes, serialDef.stamp, serial.formatted);
      } catch (err) {
        if (allocatedSerial) {
          await repo.voidSerial({ scope: serial.scope, number: serial.number, reason: 'PDF stamp failed after issue', voidedBy: null }).catch(() => {});
        }
        await repo.setSubmissionStatus(submission.id, 'void').catch(() => {});
        throw err;
      }
    }

    try {
      const certified = Boolean(pdfSigner?.isEnabled?.());
      pdfBytes = await appendSignatureCertificate(pdfBytes, {
        formTitle: def.title,
        formId: def.id,
        formVersion: def.version || 1,
        recordId: submission.id,
        serial: serial?.formatted ?? submission?.serial ?? null,
        baseUrl,
        certified,
        entries: [
          {
            signerName: cleanSignerName,
            signerEmail: invite.recipientEmail || null,
            signedAt: nowIso,
            method: emailVerifiedAt ? 'One-time guest signing link (email verified)' : 'One-time guest signing link',
            intent: signatureIntent,
            signatureSha256,
          },
        ],
        now,
      });
      const tenantName = certified && repo ? (await getOrgBrandingSettings(repo)).orgName : null;
      pdfBytes = await certifyPdf(pdfBytes, { signer: pdfSigner, tenantName, signingDate: now, logger });
    } catch (err) {
      if (allocatedSerial) {
        await repo.voidSerial({ scope: serial.scope, number: serial.number, reason: 'PDF certificate failed after issue', voidedBy: null }).catch(() => {});
      }
      await repo.setSubmissionStatus(submission.id, 'void').catch(() => {});
      throw err;
    }
    await repo.setSubmissionPdf(submission.id, sha256(pdfBytes), retainPdf ? pdfBytes : null);

    const pdfSha256 = sha256(pdfBytes);
    const msg = form.handler.message(form, { ...data, serial: serial?.formatted || '' });

    await repo.appendAudit({
      actorUserId: null,
      action: 'submission.guest_signed',
      entityType: 'submission',
      entityId: submission.id,
      details: {
        via: 'guest-link',
        formId: def.id,
        guest_invite_id: claimed.id,
        guestInviteId: claimed.id,
        created_by_user_id: claimed.createdByUserId,
        createdByUserId: claimed.createdByUserId,
        tokenPrefix: claimed.tokenPrefix,
        signerName: cleanSignerName,
        ...(emailVerifiedAt ? { verifiedEmail: invite.recipientEmail, emailVerifiedAt } : {}),
        signedAt: nowIso,
        signatureIntent,
        signatureSha256,
        pdfSha256,
        ...(serial ? { serial: serial.formatted } : {}),
      },
    });

    if (deliveryService) {
      try {
        await deliveryService.enqueueFormSigned({
          submissionId: submission.id,
          formId: def.id,
          serial: serial?.formatted ?? submission.serial ?? null,
          actorUserId: claimed.createdByUserId,
          baseUrl,
        });
      } catch (err) {
        logger?.warn?.(`[delivery] enqueue form.signed failed for guest submission ${submission.id}: ${err.message}`);
      }
    }

    return {
      ok: true,
      completedAt: nowIso,
      formTitle: def.title,
      filename: msg.filename,
      serial: serial?.formatted ?? null,
      pdfSha256,
      signerName: cleanSignerName,
      signedAt: nowIso,
      signatureSha256,
      pdfBase64: pdfBytes.toString('base64'),
    };
  }

  return {
    createInvite,
    listInvites,
    listEnabledForms,
    revokeInvite,
    getGuestSession,
    sendEmailCode,
    previewGuestForm,
    submitGuestForm,
  };
}
