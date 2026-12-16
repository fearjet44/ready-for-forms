import crypto from 'node:crypto';

export const MFA_KEY_BYTES = 32;
export const TOTP_SECRET_BYTES = 20;
export const TOTP_STEP_SEC = 30;
export const TOTP_DIGITS = 6;
export const TOTP_SKEW = 1;
export const RECOVERY_CODE_COUNT = 8;
export const EMAIL_OTP_DIGITS = 6;
export const EMAIL_OTP_TTL_MINUTES = 10;
export const CLAIM_PROOF_TTL_MINUTES = 15;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP = new Map([...BASE32_ALPHABET].map((ch, idx) => [ch, idx]));

/**
 * Parse a 32-byte canonical base64 MFA_KEY (as produced by `openssl rand -base64 32`).
 * Returns null if empty, non-canonical, or not 32 decoded bytes.
 */
export function parseMfaKey(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const buf = Buffer.from(s, 'base64');
  if (buf.length !== MFA_KEY_BYTES) return null;
  if (buf.toString('base64') !== s) return null;
  return buf;
}

/** Encode a Buffer into unpadded RFC 4648 uppercase Base32. */
export function base32Encode(buf) {
  const bytes = Buffer.from(buf);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

/** Decode an RFC 4648 Base32 string (ignoring whitespace, hyphens, and '=' padding). */
export function base32Decode(str) {
  const clean = String(str ?? '')
    .toUpperCase()
    .replace(/[\s=-]+/g, '');
  if (!clean) throw new Error('Invalid Base32 secret');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_LOOKUP.get(ch);
    if (idx === undefined) throw new Error('Invalid Base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Generate a 160-bit (20-byte) random TOTP secret encoded as Base32. */
export function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(TOTP_SECRET_BYTES));
}

/** Compute an RFC 6238 / RFC 4226 HMAC-SHA1 6-digit code for a specific integer time counter. */
export function totpAt(secretBase32, counter, { digits = TOTP_DIGITS } = {}) {
  const key = base32Decode(secretBase32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/**
 * Verify a 6-digit TOTP code within ±`skew` steps of `nowMs`, strictly above `lastCounter`
 * to prevent replay within the same or older 30-second windows.
 */
export function verifyTotp(
  secretBase32,
  code,
  { nowMs = Date.now(), lastCounter = -1, skew = TOTP_SKEW, stepSec = TOTP_STEP_SEC, digits = TOTP_DIGITS } = {},
) {
  const clean = String(code ?? '')
    .trim()
    .replace(/[\s-]+/g, '');
  if (!/^\d+$/.test(clean) || clean.length !== digits) {
    return { valid: false, counter: null };
  }
  const codeBuf = Buffer.from(clean, 'utf8');
  const currentStep = Math.floor(nowMs / 1000 / stepSec);
  const minAccepted = Math.max(0, currentStep - skew);
  const minReplayFloor = Number.isFinite(Number(lastCounter)) ? Number(lastCounter) : -1;

  for (let step = currentStep + skew; step >= minAccepted; step--) {
    if (step <= minReplayFloor) continue;
    const expected = Buffer.from(totpAt(secretBase32, step, { digits }), 'utf8');
    if (expected.length === codeBuf.length && crypto.timingSafeEqual(expected, codeBuf)) {
      return { valid: true, counter: step };
    }
  }
  return { valid: false, counter: null };
}

export function buildOtpauthUri({ secret, email, issuer = 'Ready 4 Forms' }) {
  const cleanIssuer = String(issuer || 'Ready 4 Forms').trim();
  const cleanEmail = String(email || '').trim();
  const label = encodeURIComponent(`${cleanIssuer}:${cleanEmail}`);
  const params = new URLSearchParams({
    secret,
    issuer: cleanIssuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SEC),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

const aadForUser = (userId) => Buffer.from(`r4f:mfa:v1:user:${Number(userId)}`, 'utf8');

/** Encrypt a Base32 TOTP secret with AES-256-GCM bound to userId via AAD. */
export function encryptMfaSecret(secretBase32, userId, key) {
  const keyBuf = Buffer.isBuffer(key) ? key : parseMfaKey(key);
  if (!keyBuf) throw new Error('Invalid MFA_KEY');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  cipher.setAAD(aadForUser(userId));
  const ct = Buffer.concat([cipher.update(String(secretBase32), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
}

/** Decrypt a stored AES-256-GCM TOTP secret and verify its userId AAD binding. */
export function decryptMfaSecret(blob, userId, key) {
  const keyBuf = Buffer.isBuffer(key) ? key : parseMfaKey(key);
  if (!keyBuf) throw new Error('Invalid MFA_KEY');
  const parts = String(blob || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Malformed encrypted MFA secret');
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ct = Buffer.from(parts[3], 'base64url');
  if (iv.length !== 12 || tag.length !== 16 || !ct.length) throw new Error('Malformed encrypted MFA secret');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAAD(aadForUser(userId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/** Generate `count` single-use recovery codes formatted `XXXXX-XXXXX` (10 uppercase hex chars). */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const hex = crypto.randomBytes(5).toString('hex').toUpperCase();
    out.push(`${hex.slice(0, 5)}-${hex.slice(5)}`);
  }
  return out;
}

/** Normalize a recovery code input (`xxxxx-xxxxx`, `XXXXXXXXXX`, etc.) or return null if syntactically invalid. */
export function normalizeRecoveryCode(raw) {
  const clean = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
  return /^[0-9A-F]{10}$/.test(clean) ? clean : null;
}

/** Compute SHA-256("${userId}:${normalizedCode}") digest for single-use recovery code storage. */
export function hashRecoveryCode(userId, rawCode) {
  const normalized = normalizeRecoveryCode(rawCode);
  if (!normalized) return null;
  return crypto.createHash('sha256').update(`${Number(userId)}:${normalized}`).digest('hex');
}

/** Generate a 6-digit numeric email verification code using crypto.randomInt. */
export function generateEmailOtpCode(digits = EMAIL_OTP_DIGITS) {
  return String(crypto.randomInt(0, 10 ** digits)).padStart(digits, '0');
}

/** Generate a random hex salt for email OTP code hashing. */
export function generateEmailOtpSalt() {
  return crypto.randomBytes(16).toString('hex');
}

/** Normalize an entered 6-digit email OTP code (strips spaces/hyphens) or return null. */
export function normalizeEmailOtpCode(raw, digits = EMAIL_OTP_DIGITS) {
  const clean = String(raw ?? '')
    .trim()
    .replace(/[\s-]+/g, '');
  if (!/^\d+$/.test(clean) || clean.length !== digits) return null;
  return clean;
}

/** Hash an email OTP code bound to salt, purpose, and normalized email. */
export function hashEmailOtpCode(salt, purpose, email, code) {
  const normalized = normalizeEmailOtpCode(code);
  if (!normalized) return null;
  const cleanEmail = String(email ?? '').trim().toLowerCase();
  return crypto.createHash('sha256').update(`${salt}:${purpose}:${cleanEmail}:${normalized}`).digest('hex');
}

/** Constant-time verification of an entered email OTP against stored hash. */
export function verifyEmailOtpHash(expectedHash, salt, purpose, email, code) {
  if (!expectedHash || !salt) return false;
  const candidate = hashEmailOtpCode(salt, purpose, email, code);
  if (!candidate) return false;
  const a = Buffer.from(String(expectedHash), 'hex');
  const b = Buffer.from(candidate, 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

/** Mask an email address for UI prompts (e.g. "j***@example.com"). */
export function maskEmailAddress(email) {
  const clean = String(email ?? '').trim();
  const at = clean.indexOf('@');
  if (at <= 0) return clean;
  const local = clean.slice(0, at);
  const domain = clean.slice(at);
  return `${local[0]}***${domain}`;
}
