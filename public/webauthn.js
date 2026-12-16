export function isWebAuthnSupported() {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential === 'function' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.credentials?.create === 'function' &&
    typeof navigator.credentials?.get === 'function'
  );
}

export function b64urlToBytes(str) {
  const norm = String(str || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64url(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function createPasskeyCredential(serverOptions) {
  if (!isWebAuthnSupported()) {
    throw new Error('Passkeys are not supported in this browser or context (HTTPS or localhost required).');
  }
  const publicKey = {
    ...serverOptions,
    challenge: b64urlToBytes(serverOptions.challenge),
    user: {
      ...serverOptions.user,
      id: b64urlToBytes(serverOptions.user.id),
    },
    excludeCredentials: (serverOptions.excludeCredentials || []).map((c) => ({
      ...c,
      id: b64urlToBytes(c.id),
    })),
  };
  const cred = await navigator.credentials.create({ publicKey });
  if (!cred) throw new Error('Passkey registration was cancelled.');
  const resp = cred.response;
  return {
    id: cred.id,
    rawId: bytesToB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: bytesToB64url(resp.clientDataJSON),
      attestationObject: bytesToB64url(resp.attestationObject),
      transports: typeof resp.getTransports === 'function' ? resp.getTransports() : [],
    },
  };
}

export async function getPasskeyAssertion(serverOptions) {
  if (!isWebAuthnSupported()) {
    throw new Error('Passkeys are not supported in this browser or context (HTTPS or localhost required).');
  }
  const publicKey = {
    ...serverOptions,
    challenge: b64urlToBytes(serverOptions.challenge),
    allowCredentials: (serverOptions.allowCredentials || []).map((c) => ({
      ...c,
      id: b64urlToBytes(c.id),
    })),
  };
  const cred = await navigator.credentials.get({ publicKey });
  if (!cred) throw new Error('Passkey verification was cancelled.');
  const resp = cred.response;
  return {
    id: cred.id,
    rawId: bytesToB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: bytesToB64url(resp.clientDataJSON),
      authenticatorData: bytesToB64url(resp.authenticatorData),
      signature: bytesToB64url(resp.signature),
      userHandle: resp.userHandle ? bytesToB64url(resp.userHandle) : null,
    },
  };
}
