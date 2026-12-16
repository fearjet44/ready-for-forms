import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { eq } from '../http.js';

const scrypt = promisify(crypto.scrypt);

export const PASSWORD_MIN_LENGTH = 10;
export const PIN_RE = /^\d{4,8}$/;
export const API_TOKEN_SCOPES = Object.freeze([
  'bot:read',
  'batch:read',
  'batch:prepare',
  'batch:download',
  'records:read',
  'forms:read',
  'forms:write',
]);
/** Default max non-signing scopes for one-click agent invites and API tokens. */
export const DEFAULT_AGENT_SCOPES = Object.freeze([...API_TOKEN_SCOPES]);
/** Legacy strict read-only scope subset (kept exported for tests and explicit read-only callers). */
export const DEFAULT_AGENT_READ_SCOPES = Object.freeze(['records:read', 'forms:read', 'batch:read', 'bot:read']);
/** Scopes that mean anything on the bot listener (port 3412); a token with none of them is refused there. */
export const BOT_LISTENER_SCOPES = Object.freeze(['bot:read', 'batch:read', 'batch:prepare', 'batch:download']);

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const SALT_BYTES = 16;

const formatScrypt = (salt, derived) =>
  `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;

export const DUMMY_HASH = formatScrypt(
  Buffer.alloc(SALT_BYTES, 0),
  crypto.scryptSync('dummy-password-for-timing', Buffer.alloc(SALT_BYTES, 0), KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  }),
);

/** Hash a password or PIN with scrypt and a random 16-byte salt. */
export async function hashSecret(plain) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const derived = await scrypt(String(plain), salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return formatScrypt(salt, derived);
}

/** Constant-time verification against a stored scrypt hash string. */
export async function verifySecret(plain, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N < 1024 || r < 1 || p < 1) return false;
  if (!/^[0-9a-f]+$/i.test(parts[4]) || !/^[0-9a-f]+$/i.test(parts[5])) return false;
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (!salt.length || !expected.length) return false;
  const derived = await scrypt(String(plain), salt, expected.length, { N, r, p });
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

export const hashPassword = (password) => hashSecret(password);
export const verifyPassword = (password, stored) => verifySecret(password, stored);
export const validatePin = (pin) => PIN_RE.test(String(pin ?? ''));
export const hashPin = (pin) => hashSecret(pin);
export const verifyPin = (pin, stored) => verifySecret(pin, stored);

export const generateSessionToken = () => crypto.randomBytes(32).toString('base64url');
export const generatePasswordResetToken = () => crypto.randomBytes(32).toString('base64url');
export const generateClaimLinkToken = () => crypto.randomBytes(32).toString('base64url');
export const generateApiToken = () => `r4f_${crypto.randomBytes(32).toString('base64url')}`;
export const apiTokenPrefix = (token) => String(token || '').slice(0, 12);
export const generateAgentInviteCode = () => `r4fi_${crypto.randomBytes(24).toString('base64url')}`;
export const agentInvitePrefix = (code) => String(code || '').slice(0, 12);
export const generateGuestInviteToken = () => `r4fg_${crypto.randomBytes(32).toString('base64url')}`;
export const guestInvitePrefix = (token) => String(token || '').slice(0, 12);
export const generateEmailVerificationCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

export { eq };
