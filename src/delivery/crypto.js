import crypto from 'node:crypto';
import { parseMfaKey } from '../auth/mfa.js';

const DELIVERY_KEY_SALT = Buffer.from('ready-for-forms-delivery-v1', 'utf8');
const DELIVERY_KEY_INFO = Buffer.from('r4f:delivery:secrets:v1', 'utf8');
const DELIVERY_SECRET_AAD = Buffer.from('r4f:delivery:secret:v1', 'utf8');
const WEBHOOK_SECRET_PREFIX = 'whsec_';

/**
 * Derive a domain-separated 32-byte AES-256-GCM encryption key for delivery
 * destination secrets from MFA_KEY via HKDF-SHA256.
 */
export function deriveDeliveryKey(mfaKey) {
  const keyBuf = Buffer.isBuffer(mfaKey) ? mfaKey : parseMfaKey(mfaKey);
  if (!keyBuf) throw Object.assign(new Error('MFA_KEY must be configured to encrypt delivery secrets'), { status: 503, code: 'mfa_unconfigured', expose: true });
  return Buffer.from(crypto.hkdfSync('sha256', keyBuf, DELIVERY_KEY_SALT, DELIVERY_KEY_INFO, 32));
}

/**
 * Encrypt a destination secret payload (object or string) with AES-256-GCM.
 */
export function encryptDeliverySecret(secretObj, mfaKey) {
  const key = deriveDeliveryKey(mfaKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(DELIVERY_SECRET_AAD);
  const plaintext = typeof secretObj === 'string' ? secretObj : JSON.stringify(secretObj ?? {});
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
}

/**
 * Decrypt an encrypted delivery destination secret blob and parse its JSON payload.
 */
export function decryptDeliverySecret(blob, mfaKey) {
  if (!blob) return null;
  const key = deriveDeliveryKey(mfaKey);
  const parts = String(blob).split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Malformed encrypted delivery secret');
  }
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ct = Buffer.from(parts[3], 'base64url');
  if (iv.length !== 12 || tag.length !== 16 || !ct.length) {
    throw new Error('Malformed encrypted delivery secret');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(DELIVERY_SECRET_AAD);
  decipher.setAuthTag(tag);
  const raw = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  return JSON.parse(raw);
}

/** Generate a random webhook signing secret prefixed with `whsec_`. */
export function generateWebhookSecret() {
  return `${WEBHOOK_SECRET_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
}

/** Non-sensitive 4-character suffix hint for admin UI display. */
export function formatSecretHint(secret) {
  const s = String(secret || '');
  if (s.length < 4) return null;
  return `…${s.slice(-4)}`;
}

/** Generate an unguessable URL-safe download token and its SHA-256 digest. */
export function generateDownloadToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenSha256 = crypto.createHash('sha256').update(token).digest('hex');
  return { token, tokenSha256 };
}

/** Hash a presented download token for DB lookup. */
export function hashDownloadToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

/**
 * Sign a raw JSON webhook body using HMAC-SHA256 over `${timestampSec}.${rawBody}`.
 * Header format: `t=<unix_seconds>,v1=<hex_digest>` (`X-R4F-Signature`).
 */
export function signWebhookPayload(rawBody, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const ts = String(Math.floor(Number(timestampSec)));
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
  const hex = crypto.createHmac('sha256', String(secret)).update(`${ts}.${bodyStr}`).digest('hex');
  return {
    timestamp: ts,
    hex,
    signature: `t=${ts},v1=${hex}`,
  };
}

/**
 * Constant-time verification helper for `X-R4F-Signature: t=<unix>,v1=<hex>`.
 */
export function verifyWebhookSignature(rawBody, signatureHeader, secret, { nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300 } = {}) {
  const parts = Object.create(null);
  for (const part of String(signatureHeader || '').split(',')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      parts[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
  }
  const ts = Number(parts.t);
  const v1 = String(parts.v1 || '').toLowerCase();
  if (!Number.isInteger(ts) || !/^[0-9a-f]{64}$/.test(v1)) return false;
  if (toleranceSec > 0 && Math.abs(nowSec - ts) > toleranceSec) return false;
  const expected = signWebhookPayload(rawBody, secret, ts).hex;
  return crypto.timingSafeEqual(Buffer.from(v1, 'hex'), Buffer.from(expected, 'hex'));
}
