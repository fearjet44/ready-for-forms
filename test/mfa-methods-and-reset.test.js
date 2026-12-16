import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from '../src/app.js';
import { bootstrapAdminIfEmpty } from '../src/auth/bootstrap.js';
import {
  EMAIL_OTP_DIGITS,
  generateEmailOtpCode,
  generateEmailOtpSalt,
  hashEmailOtpCode,
  maskEmailAddress,
  normalizeEmailOtpCode,
  totpAt,
  verifyEmailOtpHash,
} from '../src/auth/mfa.js';
import {
  buildAuthenticationOptions,
  buildRegistrationOptions,
  coseKeyToSpki,
  decodeCbor,
  generateWebAuthnChallenge,
  parseAuthenticatorData,
  resolveWebAuthnRp,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '../src/auth/webauthn.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { formatUserMfaBadges, validateAdminResetMfaInput } from '../public/admin/admin-logic.js';
import { batchBackends } from './batch/backends.js';
import { createAuthClient, silentLogger, TEST_MFA_KEY } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

// ---------------------------------------------------------------------------
// Minimal deterministic CBOR encoder + WebAuthn synthetic authenticator helper
// ---------------------------------------------------------------------------

function encodeCborHeader(major, num) {
  if (num < 24) return Buffer.from([(major << 5) | num]);
  if (num <= 0xff) return Buffer.from([(major << 5) | 24, num]);
  if (num <= 0xffff) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(num, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(num >>> 0, 1);
  return b;
}

function encodeCbor(val) {
  if (typeof val === 'number' && Number.isInteger(val)) {
    return val >= 0 ? encodeCborHeader(0, val) : encodeCborHeader(1, -1 - val);
  }
  if (Buffer.isBuffer(val)) {
    return Buffer.concat([encodeCborHeader(2, val.length), val]);
  }
  if (typeof val === 'string') {
    const raw = Buffer.from(val, 'utf8');
    return Buffer.concat([encodeCborHeader(3, raw.length), raw]);
  }
  if (Array.isArray(val)) {
    return Buffer.concat([encodeCborHeader(4, val.length), ...val.map(encodeCbor)]);
  }
  if (val instanceof Map) {
    const parts = [encodeCborHeader(5, val.size)];
    for (const [k, v] of val.entries()) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return Buffer.concat(parts);
  }
  if (val === false) return Buffer.from([0xf4]);
  if (val === true) return Buffer.from([0xf5]);
  if (val === null) return Buffer.from([0xf6]);
  throw new Error(`Unsupported CBOR test value: ${typeof val}`);
}

function makeEcPasskeyAuthenticator({ rpId = '127.0.0.1', origin } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const xBuf = Buffer.from(jwk.x, 'base64url');
  const yBuf = Buffer.from(jwk.y, 'base64url');
  const coseMap = new Map([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, xBuf],
    [-3, yBuf],
  ]);
  const credentialIdRaw = crypto.randomBytes(32);
  const credentialId = credentialIdRaw.toString('base64url');
  return {
    credentialId,
    publicKey,
    privateKey,
    coseMap,
    createAttestation(options, { overrideOrigin, overrideChallenge, overrideRpId, userPresent = true, signCount = 0 } = {}) {
      const rp = overrideRpId ?? options.rp.id ?? rpId;
      const orig = overrideOrigin ?? origin ?? `http://${rp}`;
      const ch = overrideChallenge ?? options.challenge;
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: ch, origin: orig }), 'utf8');
      const rpIdHash = crypto.createHash('sha256').update(rp).digest();
      const flags = Buffer.from([(userPresent ? 0x01 : 0x00) | 0x04 | 0x40]); // UP + UV + AT
      const signBuf = Buffer.alloc(4);
      signBuf.writeUInt32BE(signCount >>> 0, 0);
      const aaguid = Buffer.alloc(16, 0xaa);
      const credIdLen = Buffer.alloc(2);
      credIdLen.writeUInt16BE(credentialIdRaw.length, 0);
      const coseBytes = encodeCbor(coseMap);
      const authData = Buffer.concat([rpIdHash, flags, signBuf, aaguid, credIdLen, credentialIdRaw, coseBytes]);
      const attestationObject = encodeCbor(
        new Map([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', authData],
        ]),
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJSON.toString('base64url'),
          attestationObject: attestationObject.toString('base64url'),
          transports: ['internal'],
        },
      };
    },
    createAssertion(options, { overrideOrigin, overrideChallenge, overrideRpId, userPresent = true, signCount = 1, tamperSig = false } = {}) {
      const rp = overrideRpId ?? options.rpId ?? rpId;
      const orig = overrideOrigin ?? origin ?? `http://${rp}`;
      const ch = overrideChallenge ?? options.challenge;
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: ch, origin: orig }), 'utf8');
      const rpIdHash = crypto.createHash('sha256').update(rp).digest();
      const flags = Buffer.from([(userPresent ? 0x01 : 0x00) | 0x04]); // UP + UV
      const signBuf = Buffer.alloc(4);
      signBuf.writeUInt32BE(signCount >>> 0, 0);
      const authData = Buffer.concat([rpIdHash, flags, signBuf]);
      const clientDataHash = crypto.createHash('sha256').update(clientDataJSON).digest();
      const signed = Buffer.concat([authData, clientDataHash]);
      const sig = crypto.sign('sha256', signed, privateKey);
      if (tamperSig) sig[sig.length - 1] ^= 0xff;
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataJSON.toString('base64url'),
          authenticatorData: authData.toString('base64url'),
          signature: sig.toString('base64url'),
        },
      };
    },
  };
}

function extractSixDigitCode(text) {
  const lineMatch = String(text || '').match(/^\s*(\d{6})\s*$/m);
  if (lineMatch) return lineMatch[1];
  const anyMatch = String(text || '').match(/\b(\d{6})\b/);
  return anyMatch ? anyMatch[1] : null;
}

function extractClaimToken(text) {
  const m = String(text || '').match(/[?&]claim=([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

function makeFakeMailer() {
  const sent = [];
  const send = async (_cfg, msg) => {
    sent.push(msg);
    return { ok: true, id: `fake-${sent.length}` };
  };
  return { sent, send };
}

// ---------------------------------------------------------------------------
// 1. Pure unit tests: Email OTP, WebAuthn CBOR/COSE/verify, Admin MFA logic
// ---------------------------------------------------------------------------

describe('Multi-method MFA pure helpers (#60 & #47)', () => {
  it('generates, normalizes, hashes, verifies, and masks 6-digit email OTP codes', () => {
    const code = generateEmailOtpCode();
    assert.match(code, new RegExp(`^\\d{${EMAIL_OTP_DIGITS}}$`));
    const salt = generateEmailOtpSalt();
    assert.ok(salt.length >= 16);

    assert.equal(normalizeEmailOtpCode(` ${code.slice(0, 3)}-${code.slice(3)} `), code);
    const salt2 = salt;
    const hash = hashEmailOtpCode(salt2, 'challenge', 'alex@example.com', code);
    assert.equal(verifyEmailOtpHash(hash, salt2, 'challenge', 'alex@example.com', code), true);
    assert.equal(verifyEmailOtpHash(hash, salt2, 'enroll', 'alex@example.com', code), false);
    assert.equal(verifyEmailOtpHash(hash, salt2, 'challenge', 'other@example.com', code), false);
    assert.equal(verifyEmailOtpHash(hash, salt2, 'challenge', 'alex@example.com', '000000'), code === '000000');

    assert.equal(maskEmailAddress('alex@example.com'), 'a***@example.com');
    assert.equal(maskEmailAddress('ab@example.com'), 'a***@example.com');
  });

  it('decodes CBOR maps/nested structures and verifies ES256 and RS256 WebAuthn registration & assertions', () => {
    const encoded = encodeCbor(
      new Map([
        ['nested', [1, -7, true, null]],
        [3, Buffer.from('abc')],
      ]),
    );
    const decoded = decodeCbor(encoded);
    assert.ok(decoded instanceof Map);
    assert.deepEqual(decoded.get('nested'), [1, -7, true, null]);
    assert.equal(decoded.get(3).toString('utf8'), 'abc');

    // RSA COSE key support (-257)
    const { publicKey: rsaPub } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaJwk = rsaPub.export({ format: 'jwk' });
    const rsaCose = new Map([
      [1, 3],
      [3, -257],
      [-1, Buffer.from(rsaJwk.n, 'base64url')],
      [-2, Buffer.from(rsaJwk.e, 'base64url')],
    ]);
    const rsaSpki = coseKeyToSpki(rsaCose);
    assert.equal(rsaSpki.algorithm, -257);
    assert.ok(rsaSpki.publicKeySpki.length > 50);

    // ES256 registration & authentication verification
    const origin = 'http://127.0.0.1:4321';
    const rp = resolveWebAuthnRp({ headers: { host: '127.0.0.1:4321' } }, {});
    assert.equal(rp.rpId, '127.0.0.1');
    assert.equal(rp.origin, origin);

    const ch1 = generateWebAuthnChallenge();
    const regOpts = buildRegistrationOptions({
      challenge: ch1,
      rp,
      user: { id: 7, email: 'pilot@example.com', displayName: 'Pilot' },
    });
    assert.equal(regOpts.rp.id, '127.0.0.1');
    assert.equal(regOpts.challenge, ch1);

    const authnr = makeEcPasskeyAuthenticator({ rpId: rp.rpId, origin });
    const att = authnr.createAttestation(regOpts, { signCount: 2 });
    const parsedAttObj = decodeCbor(Buffer.from(att.response.attestationObject, 'base64url'));
    const parsedAuthData = parseAuthenticatorData(parsedAttObj.get('authData'));
    assert.equal(parsedAuthData.credentialId, authnr.credentialId);
    assert.equal(parsedAuthData.signCount, 2);

    const verifiedReg = verifyRegistrationResponse({
      response: att,
      expectedChallenge: ch1,
      expectedOrigin: origin,
      expectedRpId: rp.rpId,
    });
    assert.equal(verifiedReg.algorithm, -7);
    assert.equal(verifiedReg.credentialId, authnr.credentialId);
    assert.equal(verifiedReg.signCount, 2);

    assert.throws(
      () =>
        verifyRegistrationResponse({
          response: authnr.createAttestation(regOpts, { overrideOrigin: 'https://evil.example' }),
          expectedChallenge: ch1,
          expectedOrigin: origin,
          expectedRpId: rp.rpId,
        }),
      /origin mismatch/i,
    );

    const ch2 = generateWebAuthnChallenge();
    const authOpts = buildAuthenticationOptions({
      challenge: ch2,
      rpId: rp.rpId,
      credentials: [{ credentialId: verifiedReg.credentialId, transports: ['internal'] }],
    });
    const okAssertion = authnr.createAssertion(authOpts, { signCount: 3 });
    const verAuth = verifyAuthenticationResponse({
      response: okAssertion,
      credential: verifiedReg,
      expectedChallenge: ch2,
      expectedOrigin: origin,
      expectedRpId: rp.rpId,
    });
    assert.equal(verAuth.verified, true);
    assert.equal(verAuth.newSignCount, 3);

    // Rejects tampered signature & non-advancing signCount
    assert.throws(
      () =>
        verifyAuthenticationResponse({
          response: authnr.createAssertion(authOpts, { signCount: 4, tamperSig: true }),
          credential: verifiedReg,
          expectedChallenge: ch2,
          expectedOrigin: origin,
          expectedRpId: rp.rpId,
        }),
      /Invalid passkey signature/i,
    );
    assert.throws(
      () =>
        verifyAuthenticationResponse({
          response: authnr.createAssertion(authOpts, { signCount: 2 }),
          credential: { ...verifiedReg, signCount: 3 },
          expectedChallenge: ch2,
          expectedOrigin: origin,
          expectedRpId: rp.rpId,
        }),
      /cloned credential/i,
    );
  });

  it('formats per-method user MFA badges and validates #47 admin MFA reset inputs', () => {
    assert.deepEqual(formatUserMfaBadges({ mfaEnabled: false }), [{ label: 'Not set', kind: 'amber' }]);
    assert.deepEqual(
      formatUserMfaBadges({ mfaEnabled: true, mfaMethods: ['email', 'totp', 'passkey'] }),
      [
        { label: 'EMAIL', kind: 'green' },
        { label: 'TOTP', kind: 'green' },
        { label: 'PASSKEY', kind: 'green' },
      ],
    );

    const rShort = validateAdminResetMfaInput({ reason: 'short', currentPassword: 'pw', method: 'totp', code: '123456' });
    assert.equal(rShort.ok, false);
    assert.match(rShort.message, /10 and 300/i);

    const rNoPw = validateAdminResetMfaInput({ reason: 'Lost phone on trip', currentPassword: '', method: 'totp', code: '123456' });
    assert.equal(rNoPw.ok, false);
    assert.match(rNoPw.message, /password/i);

    const rBadCode = validateAdminResetMfaInput({ reason: 'Lost phone on trip', currentPassword: 'secret', method: 'email', code: '12' });
    assert.equal(rBadCode.ok, false);
    assert.match(rBadCode.message, /6-digit/i);

    const rEmailOk = validateAdminResetMfaInput({ reason: 'Lost phone on trip', currentPassword: 'secret', method: 'email', code: '123 456' });
    assert.equal(rEmailOk.ok, true);
    assert.equal(rEmailOk.value.code, '123456');

    const rPkOk = validateAdminResetMfaInput({ reason: 'Lost phone on trip', currentPassword: 'secret', method: 'passkey' });
    assert.equal(rPkOk.ok, true);
    assert.equal(rPkOk.value.method, 'passkey');
  });
});

// ---------------------------------------------------------------------------
// 2. UI markup / script hygiene & static /webauthn.js delivery checks
// ---------------------------------------------------------------------------

describe('Multi-method MFA & admin reset UI asset contracts', () => {
  it('avoids inline scripts, native dialogs, and top-level await across modified UI pages', () => {
    const htmlFiles = ['public/login.html', 'public/mfa.html', 'public/account.html', 'public/admin/index.html'];
    const jsFiles = ['public/webauthn.js', 'public/login.js', 'public/mfa.js', 'public/account.js', 'public/admin/admin.js', 'public/admin/admin-logic.js'];

    for (const f of htmlFiles) {
      const html = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${f} must not contain inline <script>`);
    }
    for (const f of jsFiles) {
      const js = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
      assert.doesNotMatch(js, /\bwindow\.(prompt|alert|confirm)\b/, `${f} must not use native browser dialogs`);
      assert.doesNotMatch(
        js,
        /(?:^|\n)(?:(?:const|let|var)\s+[^;\n]*=\s*)?(?:await|for\s+await)\b/,
        `${f} must not contain top-level await`,
      );
    }

    const loginHtml = readFileSync(new URL('../public/login.html', import.meta.url), 'utf8');
    assert.match(loginHtml, /id="claimStepEmailVerifyForm"/);
    assert.match(loginHtml, /id="claimMfaSetupSection"/);
    assert.match(loginHtml, /Email code \(Recommended\)/);

    const mfaHtml = readFileSync(new URL('../public/mfa.html', import.meta.url), 'utf8');
    assert.match(mfaHtml, /id="mfaMethodTabs"/);
    assert.match(mfaHtml, /id="mfaPasskeyBtn"/);

    const accountHtml = readFileSync(new URL('../public/account.html', import.meta.url), 'utf8');
    assert.match(accountHtml, /id="emailMfaCard"/);
    assert.match(accountHtml, /id="passkeyMfaCard"/);
    assert.match(accountHtml, /id="totpMfaCard"/);
    assert.match(accountHtml, /id="mfaSetupBox"/); // legacy hook preserved

    const adminHtml = readFileSync(new URL('../public/admin/index.html', import.meta.url), 'utf8');
    assert.match(adminHtml, /id="modalMfaResetGroup"/);
    assert.match(adminHtml, /id="modalActorMfaMethod"/);
  });
});

// ---------------------------------------------------------------------------
// 3. Full E2E integration tests across SQLite and Postgres
// ---------------------------------------------------------------------------

for (const backend of batchBackends()) {
  describe(`Multi-method MFA (#60) & Admin MFA Reset (#47) E2E (${backend.name})`, () => {
    it('supports pre-claim Email 2FA default, login Email OTP replay/recovery fallback, and static /webauthn.js', async () => {
      const store = backend.create();
      const repo = await store.open();
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: '0',
        MAIL_PROVIDER: 'smtp',
        SMTP_HOST: 'smtp.example.com',
        MAIL_FROM: 'forms@acme.example',
        PUBLIC_URL: 'https://tenant.acme.example',
        ADMIN_EMAIL: 'founder@acme.example',
        ADMIN_NAME: 'Founder Admin',
        ADMIN_CLAIM_LINK_HOURS: '48',
      });
      const authService = createAuthService({ repo, config });
      const { sent, send } = makeFakeMailer();
      const server = createServer({ config, registry, repo, authService, send, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        // Static asset /webauthn.js serves cleanly with no-store cache headers
        const webauthnJsRes = await fetch(`${base}/webauthn.js`);
        assert.equal(webauthnJsRes.status, 200);
        assert.equal(webauthnJsRes.headers.get('cache-control'), 'no-store');
        assert.match(webauthnJsRes.headers.get('content-type') || '', /javascript/);

        // Bootstrap welcome mail gives claim token + prefilled signup email
        const boot = await bootstrapAdminIfEmpty({ repo, authService, config, logger: silentLogger, send });
        assert.equal(boot.welcomeSent, true);
        const claimToken = extractClaimToken(sent[0].text);
        assert.ok(claimToken);

        const c = createAuthClient(base);
        const verifyRes = await c.post('/api/auth/claim-admin/verify-code', { claimToken });
        assert.equal(verifyRes.status, 200);
        const verifyJson = await verifyRes.json();
        assert.equal(verifyJson.email, 'founder@acme.example');
        assert.equal(verifyJson.email2faAvailable, true);

        // Pre-claim Email 2FA verification (before password creation)
        const sendClaimCode = await c.post('/api/auth/claim-admin/send-email-code', {
          claimToken,
          email: 'founder@acme.example',
        });
        assert.equal(sendClaimCode.status, 200);
        assert.equal(sent.length, 2);
        assert.equal(sent[1].skipBcc, true);
        const preClaimOtp = extractSixDigitCode(sent[1].text);
        assert.ok(preClaimOtp);

        const checkPreClaim = await c.post('/api/auth/claim-admin/verify-email-code', {
          claimToken,
          email: 'founder@acme.example',
          code: preClaimOtp,
        });
        assert.equal(checkPreClaim.status, 200);
        const { emailVerifiedProof } = await checkPreClaim.json();
        assert.ok(emailVerifiedProof);

        // Reject email mismatch against proof
        const mismatchClaim = await c.post('/api/auth/claim-admin', {
          claimToken,
          email: 'different@acme.example',
          displayName: 'Founder Admin',
          password: 'very-strong-founder-password',
          emailVerifiedProof,
        });
        assert.equal(mismatchClaim.status, 400);
        assert.equal((await mismatchClaim.json()).code, 'invalid_email_proof');

        // Valid claim activates Email 2FA immediately + returns recovery codes
        const claimRes = await c.post('/api/auth/claim-admin', {
          claimToken,
          email: 'founder@acme.example',
          displayName: 'Founder Admin',
          password: 'very-strong-founder-password',
          emailVerifiedProof,
        });
        assert.equal(claimRes.status, 201);
        const claimBody = await claimRes.json();
        assert.equal(claimBody.mfaMethod, 'email');
        assert.equal(claimBody.mfaEnrollmentRequired, false);
        assert.equal(claimBody.user.mfaEnabled, true);
        assert.equal(claimBody.user.mfaEmailEnabled, true);
        assert.deepEqual(claimBody.user.mfaMethods, ['email']);
        assert.equal(claimBody.recoveryCodes.length, 8);

        // Admin access is unlocked immediately without extra MFA setup loop
        assert.equal((await c.get('/api/admin/users')).status, 200);
        const auditText = JSON.stringify(await repo.listAudit({}));
        assert.equal(auditText.includes(preClaimOtp), false);

        // Login with Email 2FA auto-sends OTP, verifies once, and blocks replay
        const cLogin = createAuthClient(base);
        const loginRes = await cLogin.login('founder@acme.example', 'very-strong-founder-password');
        assert.equal(loginRes.status, 200);
        const loginBody = await loginRes.json();
        assert.equal(loginBody.mfaRequired, true);
        assert.equal(loginBody.emailCodeSent, true);
        assert.deepEqual(loginBody.mfaMethods, ['email']);
        const loginOtp = extractSixDigitCode(sent[sent.length - 1].text);
        assert.ok(loginOtp);

        // Admin routes remain locked while pending MFA
        assert.equal((await cLogin.get('/api/admin/users')).status, 401);

        const verOk = await cLogin.post('/api/auth/mfa/verify', { method: 'email', code: loginOtp });
        assert.equal(verOk.status, 200);
        assert.equal((await cLogin.get('/api/admin/users')).status, 200);

        // Replay of the same OTP on a fresh session is rejected
        const cReplay = createAuthClient(base);
        await cReplay.login('founder@acme.example', 'very-strong-founder-password');
        const replayRes = await cReplay.post('/api/auth/mfa/verify', { method: 'email', code: loginOtp });
        assert.equal(replayRes.status, 401);

        // Recovery code fallback also works
        const recRes = await cReplay.post('/api/auth/mfa/verify', { method: 'recovery', code: claimBody.recoveryCodes[0] });
        assert.equal(recRes.status, 200);
        const recBody = await recRes.json();
        assert.equal(recBody.usedRecoveryCode, true);
        assert.equal(recBody.remainingRecoveryCodes, 7);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });

    it('supports adding TOTP & Passkey alongside Email 2FA, Passkey login/clone guard, and last-method removal guard', async () => {
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: '0',
        MAIL_PROVIDER: 'smtp',
        SMTP_HOST: 'smtp.example.com',
        MAIL_FROM: 'forms@acme.example',
      });
      const authService = createAuthService({ repo, config, clock });
      const { sent, send } = makeFakeMailer();
      const server = createServer({ config, registry, repo, authService, send, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      const rpId = '127.0.0.1';

      try {
        const c = createAuthClient(base);
        const claimRes = await c.post('/api/auth/claim-admin', {
          email: 'owner@acme.example',
          displayName: 'Owner',
          password: 'owner-strong-password',
        });
        assert.equal(claimRes.status, 201);

        // Enroll Email 2FA first via account flow
        const emailStart = await c.post('/api/auth/mfa/email/enroll/start', { currentPassword: 'owner-strong-password' });
        assert.equal(emailStart.status, 200);
        const enrollOtp = extractSixDigitCode(sent[sent.length - 1].text);
        const emailConfirm = await c.post('/api/auth/mfa/email/enroll/confirm', { code: enrollOtp });
        assert.equal(emailConfirm.status, 200);
        assert.equal((await emailConfirm.json()).recoveryCodes.length, 8);

        // Add TOTP as a 2nd factor
        const totpStart = await c.post('/api/auth/mfa/enroll/start', { currentPassword: 'owner-strong-password' });
        assert.equal(totpStart.status, 200);
        const { secret } = await totpStart.json();
        const totpConfirm = await c.post('/api/auth/mfa/enroll/confirm', {
          code: totpAt(secret, Math.floor(nowMs / 30_000)),
        });
        assert.equal(totpConfirm.status, 200);
        const afterTotp = await totpConfirm.json();
        assert.deepEqual(afterTotp.user.mfaMethods.sort(), ['email', 'totp']);

        // Add ES256 Passkey as a 3rd factor
        const pkRegOptsRes = await c.post('/api/auth/mfa/passkey/register/options', {
          currentPassword: 'owner-strong-password',
        });
        assert.equal(pkRegOptsRes.status, 200);
        const pkRegOpts = await pkRegOptsRes.json();
        const authnr = makeEcPasskeyAuthenticator({ rpId, origin: base });
        const pkRegVerify = await c.post('/api/auth/mfa/passkey/register/verify', {
          label: 'MacBook Touch ID',
          response: authnr.createAttestation(pkRegOpts.options, { signCount: 1 }),
        });
        assert.equal(pkRegVerify.status, 200);
        const afterPk = await pkRegVerify.json();
        assert.equal(afterPk.passkey.label, 'MacBook Touch ID');
        assert.deepEqual(afterPk.user.mfaMethods.sort(), ['email', 'passkey', 'totp']);

        const listPk = await (await c.get('/api/auth/mfa/passkeys')).json();
        assert.equal(listPk.passkeys.length, 1);

        // New session logs in with Passkey & advances signCount
        const cPk = createAuthClient(base);
        const loginPk = await (await cPk.login('owner@acme.example', 'owner-strong-password')).json();
        assert.deepEqual(loginPk.mfaMethods.sort(), ['email', 'passkey', 'totp']);

        const pkChallengeOpts = await (await cPk.post('/api/auth/mfa/passkey/challenge/options', { purpose: 'authenticate' })).json();
        // Cloned/stale signCount (= 1 <= 1) is rejected
        const clonedRes = await cPk.post('/api/auth/mfa/passkey/challenge/verify', {
          response: authnr.createAssertion(pkChallengeOpts.options, { signCount: 1 }),
        });
        assert.equal(clonedRes.status, 401);

        // Fresh signCount (= 5 > 1) succeeds & updates DB signCount
        const freshOpts = await (await cPk.post('/api/auth/mfa/passkey/challenge/options', { purpose: 'authenticate' })).json();
        const okPk = await cPk.post('/api/auth/mfa/passkey/challenge/verify', {
          response: authnr.createAssertion(freshOpts.options, { signCount: 5 }),
        });
        assert.equal(okPk.status, 200);
        assert.equal((await cPk.get('/api/admin/users')).status, 200);

        const listAfterLogin = await (await c.get('/api/auth/mfa/passkeys')).json();
        assert.equal(listAfterLogin.passkeys[0].signCount, 5);

        // Can remove Email and TOTP while Passkey remains, then last-method guard blocks Passkey removal
        assert.equal((await c.post('/api/auth/mfa/email/remove', { currentPassword: 'owner-strong-password' })).status, 200);
        assert.equal((await c.post('/api/auth/mfa/totp/remove', { currentPassword: 'owner-strong-password' })).status, 200);
        const removeLast = await c.post(`/api/auth/mfa/passkeys/${afterPk.passkey.id}/remove`, {
          currentPassword: 'owner-strong-password',
        });
        assert.equal(removeLast.status, 400);
        assert.equal((await removeLast.json()).code, 'last_mfa_method');

        // Non-admin user can regenerate recovery codes & disable MFA using Email action OTP
        const pilot = await c.post('/api/admin/users', {
          email: 'pilot@acme.example',
          displayName: 'Line Pilot',
          password: 'pilot-strong-password',
          role: 'pilot',
        });
        assert.equal(pilot.status, 201);

        const cPilot = createAuthClient(base);
        await cPilot.login('pilot@acme.example', 'pilot-strong-password');
        await cPilot.post('/api/auth/mfa/email/enroll/start', { currentPassword: 'pilot-strong-password' });
        await cPilot.post('/api/auth/mfa/email/enroll/confirm', { code: extractSixDigitCode(sent[sent.length - 1].text) });

        await cPilot.post('/api/auth/mfa/email/send-action', {});
        const regenRes = await cPilot.post('/api/auth/mfa/recovery/regenerate', {
          currentPassword: 'pilot-strong-password',
          method: 'email',
          code: extractSixDigitCode(sent[sent.length - 1].text),
        });
        assert.equal(regenRes.status, 200);
        assert.equal((await regenRes.json()).recoveryCodes.length, 8);

        await cPilot.post('/api/auth/mfa/email/send-action', {});
        const disableRes = await cPilot.post('/api/auth/mfa/disable', {
          currentPassword: 'pilot-strong-password',
          method: 'email',
          code: extractSixDigitCode(sent[sent.length - 1].text),
        });
        assert.equal(disableRes.status, 200);
        // disableMfa invalidates session; re-login requires no MFA now
        const rePilot = createAuthClient(base);
        const rePilotLogin = await rePilot.login('pilot@acme.example', 'pilot-strong-password');
        assert.equal(rePilotLogin.status, 200);
        const rePilotBody = await rePilotLogin.json();
        assert.equal(Boolean(rePilotBody.mfaRequired), false);
        const mePilot = await (await rePilot.get('/api/auth/me')).json();
        assert.equal(mePilot.user.mfaEnabled, false);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });

    it('supports #47 audited Admin-to-Admin MFA reset with acting-admin password + live 2FA check', async () => {
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 10, 14, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: '0',
        MAIL_PROVIDER: 'smtp',
        SMTP_HOST: 'smtp.example.com',
        MAIL_FROM: 'forms@acme.example',
      });
      const authService = createAuthService({ repo, config, clock });
      const { sent, send } = makeFakeMailer();
      const server = createServer({ config, registry, repo, authService, send, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        // Admin 1 enrolls TOTP
        const a1 = createAuthClient(base);
        const claim = await (
          await a1.post('/api/auth/claim-admin', {
            email: 'admin1@acme.example',
            displayName: 'Admin One',
            password: 'admin1-strong-password',
          })
        ).json();
        const a1Start = await (await a1.post('/api/auth/mfa/enroll/start', { currentPassword: 'admin1-strong-password' })).json();
        await a1.post('/api/auth/mfa/enroll/confirm', { code: totpAt(a1Start.secret, Math.floor(nowMs / 30_000)) });

        // Create Admin 2 who enrolls Email 2FA + Passkey + API token
        const a2User = (
          await (
            await a1.post('/api/admin/users', {
              email: 'admin2@acme.example',
              displayName: 'Admin Two',
              password: 'admin2-strong-password',
              role: 'admin',
            })
          ).json()
        ).user;

        const a2 = createAuthClient(base);
        await a2.login('admin2@acme.example', 'admin2-strong-password');
        await a2.post('/api/auth/mfa/email/enroll/start', { currentPassword: 'admin2-strong-password' });
        await a2.post('/api/auth/mfa/email/enroll/confirm', { code: extractSixDigitCode(sent[sent.length - 1].text) });
        const pkOpts = await (await a2.post('/api/auth/mfa/passkey/register/options', { currentPassword: 'admin2-strong-password' })).json();
        const authnr2 = makeEcPasskeyAuthenticator({ rpId: '127.0.0.1', origin: base });
        await a2.post('/api/auth/mfa/passkey/register/verify', {
          label: 'Backup Key',
          response: authnr2.createAttestation(pkOpts.options, { signCount: 1 }),
        });

        const { token: a2ApiToken } = await (
          await a2.post('/api/admin/tokens', { userId: a2User.id, name: 'a2-bot', scopes: ['records:read'] })
        ).json();
        assert.ok(a2ApiToken);

        // Guard rails on POST /api/admin/users/:id/reset-mfa
        nowMs += 30_000;
        const selfReset = await a1.post(`/api/admin/users/${claim.user.id}/reset-mfa`, {
          currentPassword: 'admin1-strong-password',
          reason: 'Cannot reset own MFA via admin reset',
          method: 'totp',
          code: totpAt(a1Start.secret, Math.floor(nowMs / 30_000)),
        });
        assert.equal(selfReset.status, 403);

        const shortReason = await a1.post(`/api/admin/users/${a2User.id}/reset-mfa`, {
          currentPassword: 'admin1-strong-password',
          reason: 'lost key',
          method: 'totp',
          code: totpAt(a1Start.secret, Math.floor(nowMs / 30_000)),
        });
        assert.equal(shortReason.status, 400);

        const badPass = await a1.post(`/api/admin/users/${a2User.id}/reset-mfa`, {
          currentPassword: 'wrong-password',
          reason: 'Verified identity over video call',
          method: 'totp',
          code: totpAt(a1Start.secret, Math.floor(nowMs / 30_000)),
        });
        assert.equal(badPass.status, 401);

        const badTotp = await a1.post(`/api/admin/users/${a2User.id}/reset-mfa`, {
          currentPassword: 'admin1-strong-password',
          reason: 'Verified identity over video call',
          method: 'totp',
          code: '000000',
        });
        assert.equal(badTotp.status, 401);

        // Valid admin-to-admin MFA reset
        nowMs += 30_000;
        const okReset = await a1.post(`/api/admin/users/${a2User.id}/reset-mfa`, {
          currentPassword: 'admin1-strong-password',
          reason: 'Verified Admin Two identity on video call after device loss',
          method: 'totp',
          code: totpAt(a1Start.secret, Math.floor(nowMs / 30_000)),
        });
        assert.equal(okReset.status, 200);
        const resetBody = await okReset.json();
        assert.equal(resetBody.user.role, 'admin');
        assert.equal(resetBody.user.mfaEnabled, false);
        assert.equal(resetBody.user.mfaEmailEnabled, false);
        assert.equal(resetBody.user.mfaPasskeyEnabled, false);
        assert.deepEqual(resetBody.user.mfaMethods, []);

        // Target's existing session & API token are immediately revoked
        assert.equal((await a2.get('/api/auth/me')).json ? (await (await a2.get('/api/auth/me')).json()).authenticated : null, false);
        const tokenCheck = await fetch(`${base}/api/audit/verify`, {
          headers: { Authorization: `Bearer ${a2ApiToken}` },
        });
        assert.equal(tokenCheck.status, 401);

        // Logging back in with password still keeps Admin Two locked out of /api/admin/* until re-enrolling MFA
        const a2Relogin = createAuthClient(base);
        const reloginRes = await a2Relogin.login('admin2@acme.example', 'admin2-strong-password');
        assert.equal(reloginRes.status, 200);
        const reloginBody = await reloginRes.json();
        assert.equal(Boolean(reloginBody.mfaRequired), false);
        assert.equal((await (await a2Relogin.get('/api/auth/me')).json()).mfaEnrollmentRequired, true);
        const lockedAdmin = await a2Relogin.get('/api/admin/users');
        assert.equal(lockedAdmin.status, 403);
        assert.equal((await lockedAdmin.json()).code, 'mfa_enrollment_required');

        // Re-enrolling Email 2FA unlocks Admin Two again
        await a2Relogin.post('/api/auth/mfa/email/enroll/start', { currentPassword: 'admin2-strong-password' });
        await a2Relogin.post('/api/auth/mfa/email/enroll/confirm', { code: extractSixDigitCode(sent[sent.length - 1].text) });
        assert.equal((await a2Relogin.get('/api/admin/users')).status, 200);

        // Audit chain valid and contains mfa_reset record without leaking secrets
        assert.equal((await repo.verifyAuditChain()).ok, true);
        const audits = await repo.listAudit({});
        const resetAudit = audits.find((e) => e.action === 'user.mfa_reset');
        assert.ok(resetAudit);
        assert.match(JSON.stringify(resetAudit.details), /Verified Admin Two identity/);
        assert.equal(JSON.stringify(resetAudit).includes('admin1-strong-password'), false);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });
  });
}
