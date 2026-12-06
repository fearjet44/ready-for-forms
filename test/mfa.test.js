import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/app.js';
import { bootstrapAdminIfEmpty } from '../src/auth/bootstrap.js';
import {
  base32Decode,
  base32Encode,
  buildOtpauthUri,
  decryptMfaSecret,
  encryptMfaSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  parseMfaKey,
  totpAt,
  verifyTotp,
} from '../src/auth/mfa.js';
import { encodeQrMatrix, qrToDataUrl, qrToSvg } from '../src/auth/qr.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { batchBackends } from './batch/backends.js';
import { createAuthClient, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

describe('MFA pure crypto and QR helpers', () => {
  it('validates canonical 32-byte base64 MFA_KEY', () => {
    const key = parseMfaKey(TEST_MFA_KEY);
    assert.ok(Buffer.isBuffer(key));
    assert.equal(key.length, 32);
    assert.equal(parseMfaKey(''), null);
    assert.equal(parseMfaKey('too-short'), null);
    // Non-canonical trailing bit padding or whitespace difference
    assert.equal(parseMfaKey(Buffer.alloc(16, 1).toString('base64')), null);
    assert.equal(parseMfaKey(TEST_MFA_KEY.replace(/=$/, 'A')), null);
  });

  it('implements RFC 6238 SHA-1 TOTP, ±1 step skew window, and replay protection', () => {
    // RFC 6238 Appendix B 20-byte ASCII test secret "12345678901234567890"
    const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
    assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.equal(base32Decode(secret).toString('ascii'), '12345678901234567890');
    // At T = 59s -> step 1, RFC 6238 8-digit value is 94287082 -> 6-digit = 287082
    assert.equal(totpAt(secret, 1), '287082');

    const step = 100;
    const nowMs = step * 30_000;
    const codePrev = totpAt(secret, step - 1);
    const codeCurr = totpAt(secret, step);
    const codeNext = totpAt(secret, step + 1);
    const codeOld = totpAt(secret, step - 2);

    assert.deepEqual(verifyTotp(secret, codePrev, { nowMs, lastCounter: -1 }), { valid: true, counter: step - 1 });
    assert.deepEqual(verifyTotp(secret, codeCurr, { nowMs, lastCounter: -1 }), { valid: true, counter: step });
    assert.deepEqual(verifyTotp(secret, codeNext, { nowMs, lastCounter: -1 }), { valid: true, counter: step + 1 });
    assert.deepEqual(verifyTotp(secret, codeOld, { nowMs, lastCounter: -1 }), { valid: false, counter: null });

    // Replay rejection when lastCounter >= candidate step
    assert.deepEqual(verifyTotp(secret, codeCurr, { nowMs, lastCounter: step }), { valid: false, counter: null });
    assert.deepEqual(verifyTotp(secret, codePrev, { nowMs, lastCounter: step }), { valid: false, counter: null });
    assert.deepEqual(verifyTotp(secret, codeNext, { nowMs, lastCounter: step }), { valid: true, counter: step + 1 });
  });

  it('encrypts TOTP secrets with AES-256-GCM bound to userId AAD', () => {
    const secret = generateTotpSecret();
    assert.equal(secret.length, 32);
    const enc = encryptMfaSecret(secret, 42, TEST_MFA_KEY);
    assert.equal(decryptMfaSecret(enc, 42, TEST_MFA_KEY), secret);
    assert.throws(() => decryptMfaSecret(enc, 43, TEST_MFA_KEY));

    const wrongKey = Buffer.alloc(32, 0x99).toString('base64');
    assert.throws(() => decryptMfaSecret(enc, 42, wrongKey));
  });

  it('generates, normalizes, and hashes single-use recovery codes', () => {
    const codes = generateRecoveryCodes();
    assert.equal(codes.length, 8);
    for (const c of codes) assert.match(c, /^[0-9A-F]{5}-[0-9A-F]{5}$/);

    assert.equal(normalizeRecoveryCode(` ${codes[0].toLowerCase().replace('-', ' ')} `), codes[0].replace('-', ''));
    assert.equal(normalizeRecoveryCode('bad'), null);
    assert.equal(hashRecoveryCode(1, codes[0]), hashRecoveryCode(1, codes[0].toLowerCase().replace('-', '')));
    assert.notEqual(hashRecoveryCode(1, codes[0]), hashRecoveryCode(2, codes[0]));
  });

  it('renders valid otpauth QR SVG & data URI with finder patterns', () => {
    const uri = buildOtpauthUri({ secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', email: 'chief@example.com' });
    assert.match(uri, /^otpauth:\/\/totp\//);
    const { size, modules } = encodeQrMatrix(uri);
    assert.ok(size >= 29);
    // Top-left 7x7 finder outer border corner is dark
    assert.equal(modules[0][0], 1);
    assert.equal(modules[6][6], 1);
    assert.equal(modules[1][1], 0);
    const svg = qrToSvg(uri);
    assert.match(svg, /^<svg /);
    assert.match(qrToDataUrl(uri), /^data:image\/svg\+xml;base64,/);
  });
});

for (const backend of batchBackends()) {
  describe(`first-install admin claim, TOTP MFA & recovery codes (${backend.name})`, () => {
    it('fails closed (503) on MFA enrollment and /api/admin/* when MFA_KEY is missing or invalid', async () => {
      for (const mfaVal of ['', 'not-a-32-byte-key']) {
        const store = backend.create();
        const repo = await store.open();
        const config = loadConfig({ MFA_KEY: mfaVal });
        const authService = createAuthService({ repo, config });
        const server = createServer({ config, registry, repo, authService, logger: silentLogger });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        try {
          const client = createAuthClient(base);
          const me0 = await (await client.get('/api/auth/me')).json();
          assert.equal(me0.setupRequired, true);
          assert.equal(me0.mfaConfigured, false);

          const claimRes = await client.post('/api/auth/claim-admin', {
            email: 'chief@example.com',
            displayName: 'Chief Pilot',
            password: 'very-long-admin-password',
          });
          assert.equal(claimRes.status, 201);
          assert.equal((await claimRes.json()).mfaConfigured, false);

          const enrollStart = await client.post('/api/auth/mfa/enroll/start', { currentPassword: 'very-long-admin-password' });
          assert.equal(enrollStart.status, 503);
          assert.equal((await enrollStart.json()).code, 'mfa_unconfigured');

          const adminRes = await client.get('/api/admin/users');
          assert.equal(adminRes.status, 503);
          assert.equal((await adminRes.json()).code, 'mfa_unconfigured');
        } finally {
          await new Promise((r) => server.close(r));
          await repo.close();
          await store.dispose();
        }
      }
    });

    it('enforces atomic zero-user admin claim with optional claim token and MFA gate before /admin unlocks', async () => {
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 5, 18, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, ADMIN_CLAIM_TOKEN: 'auto' });
      const authService = createAuthService({ repo, config, clock });
      const boot = await bootstrapAdminIfEmpty({ repo, authService, config, logger: silentLogger });
      assert.ok(boot?.claimToken);

      const server = createServer({ config, registry, repo, authService, logger: silentLogger });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const c1 = createAuthClient(base);
        const c2 = createAuthClient(base);

        // Missing/bad claim token rejected when ADMIN_CLAIM_TOKEN is active
        const badTok = await c1.post('/api/auth/claim-admin', {
          email: 'a1@example.com',
          displayName: 'A1',
          password: 'long-password-one',
          claimToken: 'wrong-token',
        });
        assert.equal(badTok.status, 403);

        // Concurrent claims with valid token -> exactly one wins, second gets 409
        const [r1, r2] = await Promise.all([
          c1.post('/api/auth/claim-admin', {
            email: 'a1@example.com',
            displayName: 'Admin One',
            password: 'long-password-one',
            claimToken: boot.claimToken,
          }),
          c2.post('/api/auth/claim-admin', {
            email: 'a2@example.com',
            displayName: 'Admin Two',
            password: 'long-password-two',
            claimToken: boot.claimToken,
          }),
        ]);
        const statuses = [r1.status, r2.status].sort();
        assert.deepEqual(statuses, [201, 409]);

        const winner = r1.status === 201 ? c1 : c2;
        const winnerEmail = r1.status === 201 ? 'a1@example.com' : 'a2@example.com';

        // Holding role='admin' alone does NOT unlock /api/admin/* until MFA is enrolled
        const lockedAdmin = await winner.get('/api/admin/users');
        assert.equal(lockedAdmin.status, 403);
        assert.equal((await lockedAdmin.json()).code, 'mfa_enrollment_required');
        assert.equal((await winner.get('/api/audit/verify')).status, 403);

        // Also create a second pre-enrollment session to confirm enrollment revokes sibling sessions
        const sibling = createAuthClient(base);
        await sibling.login(winnerEmail, r1.status === 201 ? 'long-password-one' : 'long-password-two');
        assert.equal((await sibling.get('/api/forms')).status, 200);

        // Start MFA enrollment requires current password
        assert.equal((await winner.post('/api/auth/mfa/enroll/start', { currentPassword: 'wrong' })).status, 401);
        const startRes = await winner.post('/api/auth/mfa/enroll/start', {
          currentPassword: r1.status === 201 ? 'long-password-one' : 'long-password-two',
        });
        assert.equal(startRes.status, 200);
        const { secret, otpauthUri, qrDataUrl } = await startRes.json();
        assert.equal(secret.length, 32);
        assert.match(otpauthUri, /^otpauth:\/\/totp\//);
        assert.match(qrDataUrl, /^data:image\/svg\+xml;base64,/);

        // Bad code rejected; valid code confirms enrollment, rotates token, returns 8 recovery codes once
        assert.equal((await winner.post('/api/auth/mfa/enroll/confirm', { code: '000000' })).status, 401);
        const prevCookie = winner.getCookie();
        const code = totpAt(secret, Math.floor(nowMs / 1000 / 30));
        const confirmRes = await winner.post('/api/auth/mfa/enroll/confirm', { code });
        assert.equal(confirmRes.status, 200);
        const confirmBody = await confirmRes.json();
        assert.equal(confirmBody.recoveryCodes.length, 8);
        for (const rc of confirmBody.recoveryCodes) assert.match(rc, /^[0-9A-F]{5}-[0-9A-F]{5}$/);
        assert.notEqual(winner.getCookie(), prevCookie, 'session token rotated on enrollment');

        // Sibling pre-enrollment session is revoked
        assert.equal((await sibling.get('/api/forms')).status, 401);

        // /api/admin/* and /api/audit/verify now unlock!
        assert.equal((await winner.get('/api/admin/users')).status, 200);
        assert.equal((await winner.get('/api/audit/verify')).status, 200);

        // Admin cannot disable MFA in the web UI
        nowMs += 30_000;
        const nextCode = totpAt(secret, Math.floor(nowMs / 1000 / 30));
        const disRes = await winner.post('/api/auth/mfa/disable', {
          currentPassword: r1.status === 201 ? 'long-password-one' : 'long-password-two',
          code: nextCode,
        });
        assert.equal(disRes.status, 403);
        assert.equal((await disRes.json()).code, 'admin_mfa_required');
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });

    it('handles MFA login challenge, replay protection, single-use recovery codes, regeneration, and non-admin disable', async () => {
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 5, 19, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, MFA_PENDING_MINUTES: '10' });
      const authService = createAuthService({ repo, config, clock });
      await seedUser(repo, { email: 'pilot@example.com', displayName: 'Line Pilot', role: 'pilot', password: 'pilot-long-passphrase' });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const pilot = createAuthClient(base);
        await pilot.login('pilot@example.com', 'pilot-long-passphrase');
        const { secret } = await (await pilot.post('/api/auth/mfa/enroll/start', { currentPassword: 'pilot-long-passphrase' })).json();
        const enrollCode = totpAt(secret, Math.floor(nowMs / 1000 / 30));
        const { recoveryCodes } = await (await pilot.post('/api/auth/mfa/enroll/confirm', { code: enrollCode })).json();

        // Issue an API token for this pilot so we verify disabling MFA revokes tokens too
        await repo.createApiToken({
          userId: (await repo.getUserByEmail('pilot@example.com')).id,
          name: 'Pilot Reader',
          tokenPrefix: 'r4f_pilot001',
          tokenSha256: 'e'.repeat(64),
          scopes: ['forms:read'],
        });

        // Fresh login creates pending MFA session -> blocked on protected routes
        nowMs += 30_000;
        const c2 = createAuthClient(base);
        const login2 = await c2.login('pilot@example.com', 'pilot-long-passphrase');
        assert.equal((await login2.json()).mfaRequired, true);
        assert.equal((await c2.get('/api/forms')).status, 401);
        assert.equal((await (await c2.get('/api/auth/me')).json()).mfaRequired, true);

        // Old TOTP step from enrollment is rejected (replay protection)
        assert.equal((await c2.post('/api/auth/mfa/verify', { code: enrollCode })).status, 401);

        // Consume one recovery code to log in; cannot reuse the same code again
        const pendingCookie = c2.getCookie();
        const recLogin = await c2.post('/api/auth/mfa/verify', { code: recoveryCodes[0].toLowerCase() });
        assert.equal(recLogin.status, 200);
        const recBody = await recLogin.json();
        assert.equal(recBody.usedRecoveryCode, true);
        assert.equal(recBody.remainingRecoveryCodes, 7);
        assert.notEqual(c2.getCookie(), pendingCookie);
        assert.equal((await c2.get('/api/forms')).status, 200);

        // Reusing same recovery code fails on next login
        const c3 = createAuthClient(base);
        await c3.login('pilot@example.com', 'pilot-long-passphrase');
        assert.equal((await c3.post('/api/auth/mfa/verify', { code: recoveryCodes[0] })).status, 401);

        // Regenerating recovery codes requires password + fresh 6-digit TOTP (recovery code refused!)
        nowMs += 30_000;
        assert.equal(
          (await c2.post('/api/auth/mfa/recovery/regenerate', { currentPassword: 'pilot-long-passphrase', code: recoveryCodes[1] })).status,
          401,
        );
        const regenCode = totpAt(secret, Math.floor(nowMs / 1000 / 30));
        const regenRes = await c2.post('/api/auth/mfa/recovery/regenerate', { currentPassword: 'pilot-long-passphrase', code: regenCode });
        assert.equal(regenRes.status, 200);
        const { recoveryCodes: newCodes } = await regenRes.json();
        assert.equal(newCodes.length, 8);

        // Old recovery code is invalidated; new recovery code works
        assert.equal((await c3.post('/api/auth/mfa/verify', { code: recoveryCodes[1] })).status, 401);
        assert.equal((await c3.post('/api/auth/mfa/verify', { code: newCodes[0] })).status, 200);

        // Non-admin pilot disables MFA -> revokes sessions & API tokens and audits mfa.disable
        nowMs += 30_000;
        const disableCode = totpAt(secret, Math.floor(nowMs / 1000 / 30));
        const disRes = await c2.post('/api/auth/mfa/disable', { currentPassword: 'pilot-long-passphrase', code: disableCode });
        assert.equal(disRes.status, 200);
        assert.equal((await c3.get('/api/forms')).status, 401);
        const u = await repo.getUserByEmail('pilot@example.com');
        assert.equal(u.mfaEnabled, false);
        const toks = await repo.listApiTokens({ userId: u.id });
        assert.ok(toks[0].revokedAt);

        // Rate limit on MFA verify (5 wrong attempts -> 429)
        const c4 = createAuthClient(base);
        await c4.login('pilot@example.com', 'pilot-long-passphrase');
        const { secret: sec2 } = await (await c4.post('/api/auth/mfa/enroll/start', { currentPassword: 'pilot-long-passphrase' })).json();
        nowMs += 30_000;
        await c4.post('/api/auth/mfa/enroll/confirm', { code: totpAt(sec2, Math.floor(nowMs / 1000 / 30)) });
        const c5 = createAuthClient(base);
        await c5.login('pilot@example.com', 'pilot-long-passphrase', { headers: { 'X-Forwarded-For': '10.9.9.9' } });
        for (let i = 0; i < 4; i++) {
          assert.equal((await c5.post('/api/auth/mfa/verify', { code: '000000' }, { headers: { 'X-Forwarded-For': '10.9.9.9' } })).status, 401);
        }
        const fifth = await c5.post('/api/auth/mfa/verify', { code: '000000' }, { headers: { 'X-Forwarded-For': '10.9.9.9' } });
        assert.equal(fifth.status, 429);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });
  });
}

describe('CLI scripts/operator.mjs', () => {
  it('supports audited reset-mfa, demote, and promote with documented reasons', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'r4f-op-'));
    const dbPath = path.join(dir, 'op.sqlite');
    const runOp = (args) =>
      spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/operator.mjs', ...args], {
        cwd: path.resolve('.'),
        env: { PATH: process.env.PATH, DB_PATH: dbPath, MFA_KEY: TEST_MFA_KEY },
        encoding: 'utf8',
      });

    try {
      // Seed an admin user via create-admin CLI
      const seedRes = spawnSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          'scripts/create-admin.mjs',
          '--email',
          'op-admin@example.com',
          '--name',
          'Op Admin',
          '--password',
          'operator-long-passphrase',
        ],
        { cwd: path.resolve('.'), env: { PATH: process.env.PATH, DB_PATH: dbPath }, encoding: 'utf8' },
      );
      assert.equal(seedRes.status, 0, seedRes.stderr);

      // Short reason rejected
      const badReason = runOp(['demote', 'op-admin@example.com', 'short']);
      assert.equal(badReason.status, 2);

      // Enrich user with MFA + session + token directly in SQLite so we verify reset-mfa wipes all of them
      const { createRepository } = await import('../src/storage/index.js');
      const repo = await createRepository({ dbPath });
      await repo.migrate();
      const u = await repo.getUserByEmail('op-admin@example.com');
      await repo.updateUser(u.id, { mfaSecret: encryptMfaSecret(generateTotpSecret(), u.id, TEST_MFA_KEY), mfaCounter: 55 });
      await repo.createSession({ tokenSha256: 'z'.repeat(64), userId: u.id, expiresAt: '2099-01-01T00:00:00.000Z', mfaVerified: true });
      await repo.createApiToken({ userId: u.id, name: 'Tok', tokenPrefix: 'r4f_op000001', tokenSha256: 'y'.repeat(64), scopes: ['forms:read'] });
      await repo.close();

      // reset-mfa wipes MFA, demotes admin -> pilot, revokes sessions/tokens, writes audit
      const resetOut = runOp(['reset-mfa', 'op-admin@example.com', 'Phone lost during crew layover']);
      assert.equal(resetOut.status, 0, resetOut.stderr);
      const resetJson = JSON.parse(resetOut.stdout);
      assert.equal(resetJson.user.role, 'pilot');
      assert.equal(resetJson.user.mfaEnabled, false);

      const promoteOut = runOp(['promote', 'op-admin@example.com', 'Verified crew identity in person']);
      assert.equal(promoteOut.status, 0, promoteOut.stderr);
      assert.equal(JSON.parse(promoteOut.stdout).user.role, 'admin');

      const demoteOut = runOp(['demote', 'op-admin@example.com', 'Rotating chief pilot duty to backup']);
      assert.equal(demoteOut.status, 0, demoteOut.stderr);
      assert.equal(JSON.parse(demoteOut.stdout).user.role, 'pilot');

      const repoCheck = await createRepository({ dbPath });
      assert.equal(await repoCheck.getSessionByTokenHash('z'.repeat(64)), null);
      const toks = await repoCheck.listApiTokens({ userId: u.id });
      assert.ok(toks[0].revokedAt);
      const audit = await repoCheck.listAudit({ entityType: 'user', entityId: String(u.id) });
      assert.deepEqual(
        audit.map((a) => a.action),
        ['user.create', 'operator.reset_mfa', 'operator.promote', 'operator.demote'],
      );
      assert.equal((await repoCheck.verifyAuditChain()).ok, true);
      await repoCheck.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
