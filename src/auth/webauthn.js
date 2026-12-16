import crypto from 'node:crypto';
import { resolveRequestBaseUrl } from '../delivery/routes.js';

export const WEBAUTHN_CHALLENGE_TTL_MINUTES = 5;
export const SUPPORTED_WEBAUTHN_ALGS = Object.freeze([-7, -257]); // ES256, RS256

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

const webauthnError = (status, message, code = 'invalid_webauthn') =>
  Object.assign(new Error(message), { status, expose: true, code });

/** Generate a 32-byte random base64url WebAuthn challenge. */
export function generateWebAuthnChallenge() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Derive `{ rpId, origin, rpName }` from request/config base URL.
 */
export function resolveWebAuthnRp(req, config = {}) {
  const rawBase = resolveRequestBaseUrl(req, config) || String(req?.headers?.origin || '').trim() || 'http://localhost';
  let u;
  try {
    u = new URL(rawBase);
  } catch {
    u = new URL('http://localhost');
  }
  return {
    rpId: u.hostname || 'localhost',
    origin: u.origin,
    rpName: String(config?.auth?.mfaIssuer || 'Ready 4 Forms').trim() || 'Ready 4 Forms',
  };
}

/**
 * Strict bounds-checked CBOR decoder returning `{ value, nextOffset }`.
 * Decodes CBOR maps as JS `Map` instances so negative integer keys (COSE keys) are preserved cleanly.
 */
export function decodeCborValue(buf, offset = 0, depth = 0) {
  if (depth > 16) throw new Error('CBOR nesting too deep');
  if (offset >= buf.length) throw new Error('Unexpected end of CBOR input');
  const initial = buf[offset++];
  const major = initial >>> 5;
  const info = initial & 0x1f;

  const readUint = (ai) => {
    if (ai < 24) return ai;
    if (ai === 24) {
      if (offset + 1 > buf.length) throw new Error('Truncated CBOR uint8');
      return buf[offset++];
    }
    if (ai === 25) {
      if (offset + 2 > buf.length) throw new Error('Truncated CBOR uint16');
      const v = buf.readUInt16BE(offset);
      offset += 2;
      return v;
    }
    if (ai === 26) {
      if (offset + 4 > buf.length) throw new Error('Truncated CBOR uint32');
      const v = buf.readUInt32BE(offset);
      offset += 4;
      return v;
    }
    if (ai === 27) {
      if (offset + 8 > buf.length) throw new Error('Truncated CBOR uint64');
      const v = Number(buf.readBigUInt64BE(offset));
      offset += 8;
      return v;
    }
    throw new Error(`Unsupported CBOR additional info: ${ai}`);
  };

  if (major === 0) {
    return { value: readUint(info), nextOffset: offset };
  }
  if (major === 1) {
    return { value: -1 - readUint(info), nextOffset: offset };
  }
  if (major === 2) {
    const len = readUint(info);
    if (offset + len > buf.length) throw new Error('Truncated CBOR byte string');
    const slice = buf.subarray(offset, offset + len);
    return { value: Buffer.from(slice), nextOffset: offset + len };
  }
  if (major === 3) {
    const len = readUint(info);
    if (offset + len > buf.length) throw new Error('Truncated CBOR text string');
    const text = buf.subarray(offset, offset + len).toString('utf8');
    return { value: text, nextOffset: offset + len };
  }
  if (major === 4) {
    const len = readUint(info);
    const arr = [];
    for (let i = 0; i < len; i++) {
      const item = decodeCborValue(buf, offset, depth + 1);
      arr.push(item.value);
      offset = item.nextOffset;
    }
    return { value: arr, nextOffset: offset };
  }
  if (major === 5) {
    const len = readUint(info);
    const map = new Map();
    for (let i = 0; i < len; i++) {
      const k = decodeCborValue(buf, offset, depth + 1);
      const v = decodeCborValue(buf, k.nextOffset, depth + 1);
      map.set(k.value, v.value);
      offset = v.nextOffset;
    }
    return { value: map, nextOffset: offset };
  }
  if (major === 6) {
    readUint(info);
    return decodeCborValue(buf, offset, depth + 1);
  }
  if (major === 7) {
    if (info === 20) return { value: false, nextOffset: offset };
    if (info === 21) return { value: true, nextOffset: offset };
    if (info === 22) return { value: null, nextOffset: offset };
    if (info === 23) return { value: undefined, nextOffset: offset };
    throw new Error(`Unsupported CBOR simple value: ${info}`);
  }
  throw new Error(`Unsupported CBOR major type: ${major}`);
}

/** Decode a complete CBOR buffer into its JS representation (`Map` for CBOR maps). */
export function decodeCbor(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const { value } = decodeCborValue(buf, 0, 0);
  return value;
}

/**
 * Convert a decoded COSE key (`Map`) into DER-encoded SPKI base64url + algorithm id.
 * Supports ES256 (EC2 P-256, alg -7) and RS256 (RSA, alg -257).
 */
export function coseKeyToSpki(coseMap) {
  if (!(coseMap instanceof Map)) {
    throw webauthnError(400, 'Invalid COSE credential public key');
  }
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);
  if (kty === 2 && alg === -7) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw webauthnError(400, 'Unsupported EC2 passkey curve parameters');
    }
    const keyObj = crypto.createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') },
      format: 'jwk',
    });
    return {
      algorithm: -7,
      publicKeySpki: keyObj.export({ type: 'spki', format: 'der' }).toString('base64url'),
    };
  }
  if (kty === 3 && alg === -257) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 128) {
      throw webauthnError(400, 'Unsupported RSA passkey parameters');
    }
    const keyObj = crypto.createPublicKey({
      key: { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') },
      format: 'jwk',
    });
    return {
      algorithm: -257,
      publicKeySpki: keyObj.export({ type: 'spki', format: 'der' }).toString('base64url'),
    };
  }
  throw webauthnError(400, `Unsupported passkey algorithm (${String(alg)})`);
}

/**
 * Parse WebAuthn authenticatorData binary structure.
 */
export function parseAuthenticatorData(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (buf.length < 37) {
    throw webauthnError(400, 'Malformed authenticatorData');
  }
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const signCount = buf.readUInt32BE(33);
  const userPresent = Boolean(flags & FLAG_UP);
  const userVerified = Boolean(flags & FLAG_UV);
  const attestedCredentialData = Boolean(flags & FLAG_AT);

  let aaguid = null;
  let credentialId = null;
  let credentialPublicKey = null;

  if (attestedCredentialData) {
    if (buf.length < 55) throw webauthnError(400, 'Truncated attested credential data');
    aaguid = buf.subarray(37, 53).toString('hex');
    const credIdLen = buf.readUInt16BE(53);
    const credStart = 55;
    const credEnd = credStart + credIdLen;
    if (credIdLen <= 0 || credEnd >= buf.length) {
      throw webauthnError(400, 'Invalid attested credential ID length');
    }
    credentialId = buf.subarray(credStart, credEnd).toString('base64url');
    const decodedKey = decodeCborValue(buf, credEnd, 0);
    credentialPublicKey = decodedKey.value;
  }

  return {
    rpIdHash,
    flags,
    userPresent,
    userVerified,
    attestedCredentialData,
    signCount,
    aaguid,
    credentialId,
    credentialPublicKey,
  };
}

/** Build PublicKeyCredentialCreationOptions JSON for navigator.credentials.create(). */
export function buildRegistrationOptions({ challenge, rp, user, existingCredentials = [] }) {
  return {
    challenge,
    rp: { name: rp.rpName, id: rp.rpId },
    user: {
      id: Buffer.from(String(user.id), 'utf8').toString('base64url'),
      name: String(user.email),
      displayName: String(user.displayName || user.email),
    },
    pubKeyCredParams: [
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -257 },
    ],
    timeout: WEBAUTHN_CHALLENGE_TTL_MINUTES * 60_000,
    attestation: 'none',
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
    excludeCredentials: existingCredentials.map((c) => ({
      type: 'public-key',
      id: c.credentialId,
      ...(Array.isArray(c.transports) && c.transports.length ? { transports: c.transports } : {}),
    })),
  };
}

/** Build PublicKeyCredentialRequestOptions JSON for navigator.credentials.get(). */
export function buildAuthenticationOptions({ challenge, rpId, credentials = [] }) {
  return {
    challenge,
    rpId,
    timeout: WEBAUTHN_CHALLENGE_TTL_MINUTES * 60_000,
    userVerification: 'preferred',
    allowCredentials: credentials.map((c) => ({
      type: 'public-key',
      id: c.credentialId,
      ...(Array.isArray(c.transports) && c.transports.length ? { transports: c.transports } : {}),
    })),
  };
}

function verifyClientData(clientDataJSONB64, { expectedType, expectedChallenge, expectedOrigin }) {
  if (!clientDataJSONB64) throw webauthnError(400, 'Missing WebAuthn clientDataJSON');
  let rawJson;
  let clientData;
  try {
    rawJson = Buffer.from(String(clientDataJSONB64), 'base64url');
    clientData = JSON.parse(rawJson.toString('utf8'));
  } catch {
    throw webauthnError(400, 'Invalid WebAuthn clientDataJSON');
  }
  if (clientData.type !== expectedType) {
    throw webauthnError(400, 'Unexpected WebAuthn ceremony type');
  }
  if (clientData.challenge !== expectedChallenge) {
    throw webauthnError(401, 'Passkey challenge mismatch or expired');
  }
  if (clientData.origin !== expectedOrigin) {
    throw webauthnError(401, 'Passkey origin mismatch');
  }
  return rawJson;
}

function verifyRpIdHash(rpIdHash, expectedRpId) {
  const expectedHash = crypto.createHash('sha256').update(String(expectedRpId)).digest();
  if (!Buffer.isBuffer(rpIdHash) || rpIdHash.length !== expectedHash.length || !crypto.timingSafeEqual(rpIdHash, expectedHash)) {
    throw webauthnError(401, 'Passkey relying party ID mismatch');
  }
}

/** Verify a WebAuthn registration response (`attestationObject` + `clientDataJSON`). */
export function verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin, expectedRpId }) {
  const resp = response?.response;
  if (!response || !resp) throw webauthnError(400, 'Missing passkey registration payload');

  verifyClientData(resp.clientDataJSON, {
    expectedType: 'webauthn.create',
    expectedChallenge,
    expectedOrigin,
  });

  if (!resp.attestationObject) throw webauthnError(400, 'Missing WebAuthn attestationObject');
  let attObj;
  try {
    attObj = decodeCbor(Buffer.from(String(resp.attestationObject), 'base64url'));
  } catch {
    throw webauthnError(400, 'Invalid WebAuthn attestationObject CBOR');
  }
  const authDataRaw = attObj instanceof Map ? attObj.get('authData') : null;
  if (!Buffer.isBuffer(authDataRaw)) throw webauthnError(400, 'Missing authData in attestationObject');

  const authData = parseAuthenticatorData(authDataRaw);
  verifyRpIdHash(authData.rpIdHash, expectedRpId);
  if (!authData.userPresent) throw webauthnError(401, 'Passkey user presence check failed');
  if (!authData.attestedCredentialData || !authData.credentialId || !authData.credentialPublicKey) {
    throw webauthnError(400, 'Missing attested credential public key');
  }

  const { algorithm, publicKeySpki } = coseKeyToSpki(authData.credentialPublicKey);
  const transports = Array.isArray(resp.transports)
    ? resp.transports.map((t) => String(t).trim()).filter(Boolean).slice(0, 8)
    : [];

  return {
    credentialId: authData.credentialId,
    publicKeySpki,
    algorithm,
    signCount: authData.signCount,
    transports,
  };
}

/** Verify a WebAuthn authentication assertion against stored credential SPKI public key. */
export function verifyAuthenticationResponse({ response, credential, expectedChallenge, expectedOrigin, expectedRpId }) {
  const resp = response?.response;
  if (!response || !resp || !credential?.publicKeySpki) {
    throw webauthnError(400, 'Missing passkey authentication payload');
  }

  const clientDataBytes = verifyClientData(resp.clientDataJSON, {
    expectedType: 'webauthn.get',
    expectedChallenge,
    expectedOrigin,
  });

  if (!resp.authenticatorData || !resp.signature) {
    throw webauthnError(400, 'Missing passkey authenticatorData or signature');
  }
  const authDataBytes = Buffer.from(String(resp.authenticatorData), 'base64url');
  const authData = parseAuthenticatorData(authDataBytes);
  verifyRpIdHash(authData.rpIdHash, expectedRpId);
  if (!authData.userPresent) throw webauthnError(401, 'Passkey user presence check failed');

  const clientDataHash = crypto.createHash('sha256').update(clientDataBytes).digest();
  const signedData = Buffer.concat([authDataBytes, clientDataHash]);
  const sigBytes = Buffer.from(String(resp.signature), 'base64url');

  const keyObj = crypto.createPublicKey({
    key: Buffer.from(credential.publicKeySpki, 'base64url'),
    format: 'der',
    type: 'spki',
  });

  const ok = crypto.verify('sha256', signedData, keyObj, sigBytes);
  if (!ok) {
    throw webauthnError(401, 'Invalid passkey signature', 'invalid_passkey_signature');
  }

  const prevCount = Number(credential.signCount || 0);
  const nextCount = Number(authData.signCount || 0);
  if ((prevCount > 0 || nextCount > 0) && nextCount <= prevCount) {
    throw webauthnError(401, 'Passkey signature counter did not advance (possible cloned credential)', 'cloned_passkey');
  }

  return {
    verified: true,
    newSignCount: nextCount,
  };
}
