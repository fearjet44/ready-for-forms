import { isValidRoleSlug } from './auth/roles.js';
import { parseMfaKey } from './auth/mfa.js';
import { SELF_REGISTRATION_ROLES } from './storage/repository.js';
import { validateScopeSettings } from './storage/serials.js';
import { parseStarterPacks } from './forms/packs.js';

export { SELF_REGISTRATION_ROLES };

// Postmark Broadcast streams are for bulk/marketing mail; form PDFs are transactional. Default broadcast stream id is 'broadcast'.
export const isBroadcastStream = (id) => /broadcast/i.test(String(id || ''));

// Single source of truth for DRY_RUN, used by both the send logic (deliver) and the UI label (/api/config).
// Defaults ON. Only an explicit off value (0/false/no/off, any case, surrounding whitespace ignored) turns it off.
export const parseDryRun = (v) => !/^(0|false|no|off)$/i.test(String(v ?? '').trim());

export const MAIL_PROVIDERS = ['postmark', 'smtp'];

const positive = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fallback);
const parseBool = (v, fallback) => {
  const s = String(v ?? '').trim();
  if (!s) return fallback;
  if (/^(1|true|yes|on)$/i.test(s)) return true;
  if (/^(0|false|no|off)$/i.test(s)) return false;
  return fallback;
};

export const WORKSPACE_PLANS = Object.freeze(['solo', 'team', 'demo']);
export const BATCH_KINDS = Object.freeze(['generic', 'duty-assignment']);

export function loadAuthConfig(env = process.env) {
  const cookieSecure = String(env.COOKIE_SECURE ?? '').trim();
  const rawMfaKey = String(env.MFA_KEY ?? '').trim();
  const mfaKey = parseMfaKey(rawMfaKey);
  const rawSelfRegRole = String(env.SELF_REGISTRATION_DEFAULT_ROLE ?? '').trim().toLowerCase();
  const selfRegRoleValid = isValidRoleSlug(rawSelfRegRole) && rawSelfRegRole !== 'admin';
  return {
    sessionHours: positive(env.SESSION_HOURS || env.BATCH_SESSION_HOURS, 12),
    cookieSecure: cookieSecure ? parseBool(cookieSecure, null) : null,
    pinMaxAttempts: Math.floor(positive(env.PIN_MAX_ATTEMPTS, 5)),
    pinLockoutMinutes: positive(env.PIN_LOCKOUT_MINUTES, 15),
    batchPinMinutes: positive(env.BATCH_PIN_MINUTES, 60),
    mfaKey,
    mfaConfigured: mfaKey !== null,
    mfaKeyInvalid: Boolean(rawMfaKey && !mfaKey),
    // Workspace subscription plan (solo | team | demo). Only 'solo' makes admin 2FA optional (#72).
    // Unset or unknown values keep the default: administrators must enroll and verify 2FA.
    plan: WORKSPACE_PLANS.includes(String(env.R4F_PLAN ?? '').trim().toLowerCase())
      ? String(env.R4F_PLAN ?? '').trim().toLowerCase()
      : null,
    adminMfaOptional: String(env.R4F_PLAN ?? '').trim().toLowerCase() === 'solo',
    mfaIssuer: String(env.MFA_ISSUER || '').trim() || 'Ready 4 Forms',
    mfaPendingMinutes: positive(env.MFA_PENDING_MINUTES, 10),
    passwordResetMinutes: Math.min(Math.max(Math.floor(positive(env.PASSWORD_RESET_MINUTES, 30)), 5), 120),
    claimLinkHours: Math.min(Math.max(Math.floor(positive(env.ADMIN_CLAIM_LINK_HOURS, 72)), 1), 720),
    claimToken: String(env.ADMIN_CLAIM_TOKEN ?? '').trim(),
    welcomeName: String(env.ADMIN_NAME || '').trim(),
    selfRegistrationEnabled: parseBool(env.SELF_REGISTRATION_ENABLED, false),
    selfRegistrationDefaultRole: selfRegRoleValid ? rawSelfRegRole : 'viewer',
    selfRegistrationDefaultRoleInvalid: Boolean(rawSelfRegRole && !selfRegRoleValid),
    bootstrapAdmin: {
      email: String(env.ADMIN_EMAIL || '').trim(),
      password: String(env.ADMIN_PASSWORD || ''),
      displayName: String(env.ADMIN_NAME || '').trim() || 'Admin',
      pin: String(env.ADMIN_PIN || '').trim(),
    },
  };
}

/**
 * Batch signing upload limits. Access requires a signed-in crew session (or scoped batch:prepare API token).
 */
export function loadBatchConfig(env = process.env) {
  const explicitRaw = String(env.BATCH_SIGNING_ENABLED ?? '').trim();
  const rawScope = String(env.BATCH_SERIAL_SCOPE ?? '').trim().toUpperCase();
  const serialScope = /^[A-Z0-9-]{1,10}$/.test(rawScope) ? rawScope : 'DA';
  const rawPrefix = env.BATCH_SERIAL_PREFIX;
  let serialPrefix = `${serialScope}-`;
  if (rawPrefix !== undefined && rawPrefix !== null && String(rawPrefix).trim() !== '') {
    try {
      serialPrefix = validateScopeSettings({ prefix: String(rawPrefix).trim(), padding: 4, startNumber: 1 }).prefix;
    } catch {
      serialPrefix = `${serialScope}-`;
    }
  }
  const rawPad = env.BATCH_SERIAL_PADDING;
  const padNum = rawPad !== undefined && String(rawPad).trim() !== '' ? Number(rawPad) : 4;
  const serialPadding = Number.isInteger(padNum) && padNum >= 0 && padNum <= 12 ? padNum : 4;
  const rawKind = String(env.BATCH_DEFAULT_KIND ?? '').trim().toLowerCase();
  const defaultKind = BATCH_KINDS.includes(rawKind) ? rawKind : 'generic';
  const serialEnabled = parseBool(env.BATCH_SERIAL_ENABLED, true);
  const rawTz = String(env.DEFAULT_TIMEZONE ?? '').trim();
  let tzValid = false;
  if (rawTz) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: rawTz });
      tzValid = true;
    } catch {
      tzValid = false;
    }
  }
  return {
    enabled: true,
    explicitEnabled: explicitRaw ? parseBool(explicitRaw, null) : null,
    maxFiles: Math.floor(positive(env.BATCH_MAX_FILES, 50)),
    maxFileBytes: Math.round(positive(env.BATCH_MAX_FILE_MB, 5) * 1_048_576),
    maxTotalBytes: Math.round(positive(env.BATCH_MAX_TOTAL_MB, 50) * 1_048_576),
    defaultKind,
    serialEnabled,
    serialScope,
    serialPrefix,
    serialPadding,
    defaultTimeZone: tzValid ? rawTz : null,
    defaultTimeZoneInvalid: Boolean(rawTz && !tzValid),
  };
}

/**
 * Read-only bot listener (src/bot/). Off unless BOT_READ_TOKEN_SHA256 holds a valid SHA-256 hex digest
 * OR BOT_API_ENABLED=1 is set (to accept DB-backed bot:read/batch:read API tokens).
 */
export function loadBotConfig(env = process.env) {
  const raw = String(env.BOT_READ_TOKEN_SHA256 || '').trim();
  const valid = /^[0-9a-f]{64}$/i.test(raw);
  const explicitOn = parseBool(env.BOT_API_ENABLED, false);
  const port = Number(String(env.BOT_PORT || '').trim() || 3001);
  const portOk = Number.isInteger(port) && port >= 1 && port <= 65535 && port !== Number(env.PORT || 3000);
  return {
    enabled: (valid || (raw === '' && explicitOn)) && portOk,
    tokenSha256: valid ? raw.toLowerCase() : '',
    port,
    invalid: (raw !== '' && !valid) || ((raw !== '' || explicitOn) && !portOk),
  };
}

/**
 * Optional pre-claim/tenant-scoped bearer secret digest (SHA-256 hex) for automated agent
 * form authoring via /api/agent/forms/*. Works before and after initial admin claim.
 */
export function loadFormsAgentConfig(env = process.env) {
  const raw = String(env.FORMS_AGENT_TOKEN_SHA256 || '').trim();
  const valid = /^[0-9a-f]{64}$/i.test(raw);
  return {
    enabled: valid,
    tokenSha256: valid ? raw.toLowerCase() : '',
    invalid: raw !== '' && !valid,
  };
}

export function loadDeliveryConfig(env = process.env) {
  const rawPublicUrl = String(env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  let publicUrl = '';
  if (rawPublicUrl) {
    try {
      const parsed = new URL(rawPublicUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        publicUrl = `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}`.replace(/\/+$/, '');
      }
    } catch {
      publicUrl = '';
    }
  }
  const ttlRaw = Math.floor(positive(env.DELIVERY_DOWNLOAD_TTL_MINUTES, 15));
  const pollRaw = Math.floor(positive(env.DELIVERY_POLL_MS, 5000));
  const attemptsRaw = Math.floor(positive(env.DELIVERY_MAX_ATTEMPTS, 5));
  return {
    publicUrl,
    downloadTtlMinutes: Math.min(Math.max(ttlRaw, 1), 1440),
    pollIntervalMs: Math.min(Math.max(pollRaw, 250), 300_000),
    maxAttempts: Math.min(Math.max(attemptsRaw, 1), 20),
    allowPrivateUrls: parseBool(env.WEBHOOK_ALLOW_PRIVATE_URLS, false),
    workerEnabled: parseBool(env.DELIVERY_WORKER_ENABLED, true),
  };
}

export function loadPdfSigningConfig(env = process.env) {
  const unescapePem = (raw) => {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    return s.includes('\n') ? s : s.replace(/\\n/g, '\n');
  };
  const clampTimeout = (raw, fallback) => {
    const parsed = Math.floor(positive(raw, fallback));
    return Math.min(Math.max(parsed, 500), 30_000);
  };
  const tsaRaw = String(env.PDF_SIGNING_TSA_URL ?? '').trim();
  let tsaUrl = '';
  let tsaUrlInvalid = false;
  if (tsaRaw) {
    try {
      const parsed = new URL(tsaRaw);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        tsaUrl = parsed.toString();
      } else {
        tsaUrlInvalid = true;
      }
    } catch {
      tsaUrlInvalid = true;
    }
  }
  const rawReason = String(env.PDF_SIGNING_REASON ?? '').trim();
  return {
    certPem: unescapePem(env.PDF_SIGNING_CERT_PEM),
    certPath: String(env.PDF_SIGNING_CERT_PATH ?? '').trim(),
    chainPem: unescapePem(env.PDF_SIGNING_CHAIN_PEM),
    chainPath: String(env.PDF_SIGNING_CHAIN_PATH ?? '').trim(),
    keyPem: unescapePem(env.PDF_SIGNING_KEY_PEM),
    keyPath: String(env.PDF_SIGNING_KEY_PATH ?? '').trim(),
    keyPassphrase: String(env.PDF_SIGNING_KEY_PASSPHRASE ?? ''),
    required: parseBool(env.PDF_SIGNING_REQUIRED, false),
    name: String(env.PDF_SIGNING_NAME ?? '').trim(),
    reason: rawReason || 'Certified by Ready 4 Forms',
    reasonExplicit: Boolean(rawReason),
    location: String(env.PDF_SIGNING_LOCATION ?? '').trim(),
    contactInfo: String(env.PDF_SIGNING_CONTACT ?? '').trim(),
    tsaUrl,
    tsaUrlInvalid,
    tsaTimeoutMs: clampTimeout(env.PDF_SIGNING_TSA_TIMEOUT_MS, 5000),
    ltvEnabled: parseBool(env.PDF_SIGNING_LTV, true),
    ltvTimeoutMs: clampTimeout(env.PDF_SIGNING_LTV_TIMEOUT_MS, 5000),
  };
}

/**
 * Runtime config from environment variables. Secrets (POSTMARK_SERVER_TOKEN, ADMIN_PASSWORD,
 * DATABASE_URL) are only ever read from the environment.
 */
export function loadConfig(env = process.env) {
  const dryRun = parseDryRun(env.DRY_RUN);
  const smtpPort = Math.floor(positive(env.SMTP_PORT, 587));
  const cfg = {
    port: Number(env.PORT || 3000),
    host: env.HOST || '0.0.0.0',
    dryRun,
    defaultTo: (env.DEFAULT_TO_EMAIL || '').trim(), // pre-fills "Email to"; users can edit or clear it
    mailFrom: (env.MAIL_FROM || '').trim(),
    mailBcc: (env.MAIL_BCC || '').trim(),
    mailProvider: (env.MAIL_PROVIDER || 'postmark').trim().toLowerCase(),
    postmarkToken: env.POSTMARK_SERVER_TOKEN || '',
    postmarkStream: (env.POSTMARK_MESSAGE_STREAM || 'outbound').trim(),
    smtp: {
      host: (env.SMTP_HOST || '').trim(),
      port: smtpPort,
      secure: parseBool(env.SMTP_SECURE, smtpPort === 465),
      user: (env.SMTP_USER || '').trim(),
      pass: env.SMTP_PASS || '',
      rejectUnauthorized: parseBool(env.SMTP_TLS_REJECT_UNAUTHORIZED, true),
    },
    outDir: env.OUT_DIR || 'out',
    db: {
      databaseUrl: env.DATABASE_URL || '',
      dbPath: env.DB_PATH || './data/dev.sqlite',
    },
    formsDir: env.FORMS_DIR || new URL('../forms/', import.meta.url).pathname,
    bundledFormsActive: parseBool(env.BUNDLED_FORMS_ACTIVE, false),
    // Starter-form packs (Issue #84): which bundled packs to seed/load from disk (forms/packs.json).
    starterPacks: parseStarterPacks(env.STARTER_PACK),
    starterPackRaw: String(env.STARTER_PACK ?? '').trim(),
    auth: loadAuthConfig(env),
    batch: loadBatchConfig(env),
    bot: loadBotConfig(env),
    formsAgent: loadFormsAgentConfig(env),
    delivery: loadDeliveryConfig(env),
    pdfSigning: loadPdfSigningConfig(env),
  };

  const missing = [];
  if (!dryRun) {
    if (!cfg.mailFrom) missing.push('MAIL_FROM');
    if (!MAIL_PROVIDERS.includes(cfg.mailProvider)) missing.push(`MAIL_PROVIDER (${MAIL_PROVIDERS.join(' | ')})`);
    else if (cfg.mailProvider === 'postmark') {
      if (!cfg.postmarkToken) missing.push('POSTMARK_SERVER_TOKEN');
      if (isBroadcastStream(cfg.postmarkStream)) {
        missing.push('POSTMARK_MESSAGE_STREAM (must be a Transactional stream, e.g. outbound — not broadcast)');
      }
    } else if (cfg.mailProvider === 'smtp') {
      if (!cfg.smtp.host) missing.push('SMTP_HOST');
      if (cfg.smtp.user && !cfg.smtp.pass) missing.push('SMTP_PASS');
      if (!cfg.smtp.user && cfg.smtp.pass) missing.push('SMTP_USER');
    }
  }
  if (cfg.mailProvider === 'postmark' && isBroadcastStream(cfg.postmarkStream)) {
    console.warn('POSTMARK_MESSAGE_STREAM looks like a Broadcast stream; refusing to send. Use the Transactional stream (outbound).');
  }
  cfg.missing = missing; // mail cannot be sent while non-empty; the server refuses sends
  return cfg;
}
