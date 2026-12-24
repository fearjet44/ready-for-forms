import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { validateRegisterInput } from '../public/login-logic.js';
import { validateSelfRegistrationSettingsInput } from '../public/admin/admin-logic.js';
import { batchBackends } from './batch/backends.js';
import { form1Values } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

describe('Self-registration UI markup, CSP, autofill protection & sync bindings', () => {
  it('hardens /login.html against CSP inline scripts and PIN autofill', async () => {
    const html = await readFile(new URL('../public/login.html', import.meta.url), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);

    assert.match(html, /id="showRegisterWrap"[^>]*\bhidden\b/);
    assert.match(html, /id="showRegisterBtn"/);
    assert.match(html, /id="registerForm"[^>]*\bhidden\b/);
    assert.match(html, /id="regEmail"[^>]*\bautocomplete="username"/);
    assert.match(html, /id="regName"[^>]*\bautocomplete="name"/);
    assert.match(html, /id="regPassword"[^>]*\bautocomplete="new-password"[^>]*\bminlength="10"/);
    assert.match(html, /id="regPasswordConfirm"[^>]*\bautocomplete="new-password"[^>]*\bminlength="10"/);

    const pinTag = html.match(/<input[^>]*id="regPin"[^>]*>/)?.[0] || '';
    assert.ok(pinTag, '#regPin input exists');
    assert.match(pinTag, /\btype="text"/);
    assert.doesNotMatch(pinTag, /\btype="password"/);
    assert.match(pinTag, /\bautocomplete="one-time-code"/);
    assert.match(pinTag, /\binputmode="numeric"/);
    assert.match(pinTag, /\bmaxlength="8"/);
    assert.match(pinTag, /\bclass="[^"]*\bpin-masked\b/);
    assert.match(html, /id="registerMsg"[^>]*\baria-live="assertive"/);
  });

  it('registers login/register handlers synchronously in /login.js without top-level await', async () => {
    const loginJs = await readFile(new URL('../public/login.js', import.meta.url), 'utf8');
    assert.doesNotMatch(loginJs, /(?:^|\n)(?:(?:const|let|var)\s+[^;\n]*=\s*)?(?:await|for\s+await)\b/);
    const regBind = loginJs.indexOf("$('registerForm').addEventListener('submit'");
    const toggleBind = loginJs.indexOf("$('showRegisterBtn').addEventListener('click'");
    const initCall = loginJs.indexOf('void init();');
    assert.ok(regBind !== -1 && regBind < initCall);
    assert.ok(toggleBind !== -1 && toggleBind < initCall);
  });

  it('hardens /admin/index.html self-registration controls and excludes admin role option', async () => {
    const adminHtml = await readFile(new URL('../public/admin/index.html', import.meta.url), 'utf8');
    const adminJs = await readFile(new URL('../public/admin/admin.js', import.meta.url), 'utf8');

    assert.match(adminHtml, /<input[^>]*id="selfRegEnabled"[^>]*\bdisabled\b/);
    assert.match(adminHtml, /<select[^>]*id="selfRegDefaultRole"[^>]*\bdisabled\b/);
    assert.match(adminHtml, /<button[^>]*id="saveSelfRegBtn"[^>]*\bdisabled\b/);

    const selectBlock = adminHtml.match(/<select[^>]*id="selfRegDefaultRole"[\s\S]*?<\/select>/)?.[0] || '';
    assert.ok(selectBlock, '#selfRegDefaultRole exists');
    assert.match(selectBlock, /value="viewer"/);
    assert.match(selectBlock, /value="pilot"/);
    assert.match(selectBlock, /value="mechanic"/);
    assert.doesNotMatch(selectBlock, /value="admin"/);

    const selfRegBind = adminJs.indexOf("$('selfRegForm').addEventListener('submit'");
    const initCall = adminJs.indexOf('void init();');
    assert.ok(selfRegBind !== -1 && selfRegBind < initCall);
  });
});

describe('Self-registration UI pure logic helpers', () => {
  it('validates /login.html registration fields cleanly', () => {
    assert.deepEqual(
      validateRegisterInput({
        email: '  new.crew@example.com ',
        displayName: ' New Crew ',
        password: 'strong-passphrase',
        confirmPassword: 'strong-passphrase',
        pin: ' 4321 ',
      }),
      {
        ok: true,
        value: {
          email: 'new.crew@example.com',
          displayName: 'New Crew',
          password: 'strong-passphrase',
          pin: '4321',
        },
      },
    );

    assert.equal(
      validateRegisterInput({
        email: 'new.crew@example.com',
        displayName: 'New Crew',
        password: 'strong-passphrase',
        confirmPassword: 'strong-passphrase',
        pin: '',
      }).value.pin,
      undefined,
    );

    assert.equal(validateRegisterInput({ email: 'bad', displayName: 'A', password: 'strong-passphrase', confirmPassword: 'strong-passphrase' }).field, 'regEmail');
    assert.equal(validateRegisterInput({ email: 'a@b.com', displayName: '  ', password: 'strong-passphrase', confirmPassword: 'strong-passphrase' }).field, 'regName');
    assert.equal(validateRegisterInput({ email: 'a@b.com', displayName: 'A', password: 'short', confirmPassword: 'short' }).field, 'regPassword');
    assert.equal(validateRegisterInput({ email: 'a@b.com', displayName: 'A', password: 'strong-passphrase', confirmPassword: 'different-passphrase' }).field, 'regPasswordConfirm');
    assert.equal(validateRegisterInput({ email: 'a@b.com', displayName: 'A', password: 'strong-passphrase', confirmPassword: 'strong-passphrase', pin: 'my-passw' }).field, 'regPin');
    assert.equal(validateRegisterInput({ email: 'a@b.com', displayName: 'A', password: 'strong-passphrase', confirmPassword: 'strong-passphrase', pin: '123' }).field, 'regPin');
  });

  it('validates admin self-registration settings and strictly rejects admin role', () => {
    assert.deepEqual(
      validateSelfRegistrationSettingsInput({ enabled: true, defaultRole: 'pilot' }),
      { ok: true, value: { enabled: true, defaultRole: 'pilot' } },
    );
    assert.equal(validateSelfRegistrationSettingsInput({ enabled: 'yes', defaultRole: 'viewer' }).ok, false);
    assert.equal(validateSelfRegistrationSettingsInput({ enabled: true, defaultRole: 'admin' }).ok, false);
    assert.equal(validateSelfRegistrationSettingsInput({ enabled: true, defaultRole: 'unknown' }).ok, false);
  });
});

for (const backend of batchBackends()) {
  describe(`Self-service user registration (${backend.name})`, () => {
    it('gives zero-user bootstrap claim precedence even when SELF_REGISTRATION_ENABLED=true and caps invalid env role to viewer', async () => {
      const store = backend.create();
      const repo = await store.open();
      try {
        const config = loadConfig({
          MFA_KEY: TEST_MFA_KEY,
          SELF_REGISTRATION_ENABLED: 'true',
          SELF_REGISTRATION_DEFAULT_ROLE: 'admin',
        });
        assert.equal(config.auth.selfRegistrationDefaultRole, 'viewer');
        assert.equal(config.auth.selfRegistrationDefaultRoleInvalid, true);

        const authService = createAuthService({ repo, config });
        const server = createServer({ config, registry, repo, authService, logger: silentLogger });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        try {
          const anon = createAuthClient(base);

          const me0 = await (await anon.get('/api/auth/me')).json();
          assert.equal(me0.setupRequired, true);
          assert.equal(me0.selfRegistrationEnabled, false);
          assert.equal(me0.selfRegistrationPinApplicable, false);

          const cfg0 = await (await anon.get('/api/config')).json();
          assert.equal(cfg0.setupRequired, true);
          assert.equal(cfg0.selfRegistrationEnabled, false);
          assert.equal(cfg0.selfRegistrationPinApplicable, false);

          const regBeforeClaim = await anon.post('/api/auth/register', {
            email: 'early@example.com',
            displayName: 'Early User',
            password: 'very-long-password-1',
          });
          assert.equal(regBeforeClaim.status, 409);
          assert.equal((await regBeforeClaim.json()).code, 'setup_required');

          const claimRes = await anon.post('/api/auth/claim-admin', {
            email: 'chief@example.com',
            displayName: 'Chief Pilot',
            password: 'very-long-admin-password',
          });
          assert.equal(claimRes.status, 201);

          const anon2 = createAuthClient(base);
          const meAfter = await (await anon2.get('/api/auth/me')).json();
          assert.equal(meAfter.setupRequired, false);
          assert.equal(meAfter.selfRegistrationEnabled, true);
          assert.equal(meAfter.selfRegistrationPinApplicable, false); // viewer role
        } finally {
          await new Promise((r) => server.close(r));
        }
      } finally {
        await repo.close();
        await store.dispose();
      }
    });

    describe('disabled default, admin runtime settings, registration flows, rate limiting & audit chain', () => {
      let store;
      let repo;
      let authService;
      let server;
      let base;
      let config;
      let admin;
      let pilot;

      before(async () => {
        store = backend.create();
        repo = await store.open();
        for (const f of registry.list()) await repo.upsertForm(f);
        config = {
          ...loadConfig({ MFA_KEY: TEST_MFA_KEY }),
          outDir: mkdtempSync(path.join(tmpdir(), 'r4f-reg-out-')),
        };
        authService = createAuthService({ repo, config });
        admin = await seedMfaAdmin(repo, {
          email: 'reg-admin@example.com',
          displayName: 'Chief Pilot',
          password: 'admin-long-passphrase',
          pin: '1234',
        });
        pilot = await seedUser(repo, {
          email: 'existing-pilot@example.com',
          displayName: 'Existing Pilot',
          role: 'pilot',
          password: 'pilot-long-passphrase',
        });
        server = createServer({ config, registry, repo, authService, logger: silentLogger });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
      });

      after(async () => {
        await new Promise((resolve) => server.close(resolve));
        await repo.close();
        await store.dispose();
      });

      it('rejects self-registration with 403 by default and enforces auth/role/MFA/CSRF on /api/admin/settings', async () => {
        const anon = createAuthClient(base);
        const me = await (await anon.get('/api/auth/me')).json();
        assert.equal(me.selfRegistrationEnabled, false);
        assert.equal(me.selfRegistrationPinApplicable, false);

        const disabledRes = await anon.post('/api/auth/register', {
          email: 'blocked@example.com',
          displayName: 'Blocked',
          password: 'very-long-password-1',
        });
        assert.equal(disabledRes.status, 403);
        assert.equal((await disabledRes.json()).code, 'self_registration_disabled');

        assert.equal((await anon.get('/api/admin/settings')).status, 401);

        const cPilot = createAuthClient(base);
        assert.equal((await cPilot.login(pilot.email, 'pilot-long-passphrase')).status, 200);
        assert.equal((await cPilot.get('/api/admin/settings')).status, 403);
        assert.equal((await cPilot.patch('/api/admin/settings', { selfRegistration: { enabled: true } })).status, 403);

        const cAdmin = createAuthClient(base);
        await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret);

        assert.equal(
          (await cAdmin.patch('/api/admin/settings', { selfRegistration: { enabled: true } }, { csrf: false })).status,
          403,
        );

        const s0 = await (await cAdmin.get('/api/admin/settings')).json();
        assert.deepEqual(
          { enabled: s0.selfRegistration.enabled, defaultRole: s0.selfRegistration.defaultRole, canSign: s0.selfRegistration.canSign, source: s0.selfRegistration.source },
          { enabled: false, defaultRole: 'viewer', canSign: false, source: 'env' },
        );

        // Strictly refuses admin or invalid roles
        const adminRoleAttempt = await cAdmin.patch('/api/admin/settings', {
          selfRegistration: { enabled: true, defaultRole: 'admin' },
        });
        assert.equal(adminRoleAttempt.status, 400);
        assert.equal((await adminRoleAttempt.json()).code, 'invalid_role');

        const badToggle = await cAdmin.patch('/api/admin/settings', {
          selfRegistration: { enabled: 'yes', defaultRole: 'viewer' },
        });
        assert.equal(badToggle.status, 400);
      });

      it('allows admin runtime toggle and role changes (viewer -> pilot -> mechanic) and persists across restart', async () => {
        const admin2 = await seedMfaAdmin(repo, {
          email: 'reg-admin2@example.com',
          displayName: 'Admin Two',
          password: 'admin-long-passphrase',
        });
        const cAdmin = createAuthClient(base);
        await loginAdminWithMfa(cAdmin, admin2.email, 'admin-long-passphrase', admin2.mfaSecret);

        // Enable with viewer role
        const r1 = await cAdmin.patch('/api/admin/settings', {
          selfRegistration: { enabled: true, defaultRole: 'viewer' },
        });
        assert.equal(r1.status, 200);
        const b1 = await r1.json();
        assert.equal(b1.selfRegistration.enabled, true);
        assert.equal(b1.selfRegistration.defaultRole, 'viewer');
        assert.equal(b1.selfRegistration.canSign, false);
        assert.equal(b1.selfRegistration.source, 'admin');

        // Login form registration ignores injected role:'admin' and creates viewer
        const cViewer = createAuthClient(base);
        assert.equal(
          (
            await cViewer.post(
              '/api/auth/register',
              { email: 'Self.Viewer@example.com', displayName: 'Self Viewer', password: 'viewer-long-password', role: 'admin' },
              { csrf: false },
            )
          ).status,
          403,
        );

        const regViewer = await cViewer.post(
          '/api/auth/register',
          {
            email: '  Self.Viewer@example.com ',
            displayName: ' Self Viewer ',
            password: 'viewer-long-password',
            role: 'admin',
          },
          { headers: { 'X-Forwarded-Proto': 'https' } },
        );
        assert.equal(regViewer.status, 201);
        assert.match(regViewer.headers.get('set-cookie'), /^r4f_session=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);
        const viewerBody = await regViewer.json();
        assert.equal(viewerBody.ok, true);
        assert.equal(viewerBody.user.role, 'viewer');
        assert.equal(viewerBody.user.active, true);
        assert.equal(viewerBody.user.hasPin, false);
        assert.equal('passwordHash' in viewerBody.user, false);

        // Immediately authenticated as viewer: can read forms, cannot render/submit
        assert.equal((await cViewer.get('/api/forms')).status, 200);
        assert.equal((await cViewer.post('/api/forms/tech-log-form1/render', { values: form1Values() })).status, 403);

        // Switch default role to pilot; /api/config & /api/auth/me now expose PIN field applicability
        const r2 = await cAdmin.patch('/api/admin/settings', {
          selfRegistration: { enabled: true, defaultRole: 'pilot' },
        });
        assert.equal(r2.status, 200);
        assert.equal((await r2.json()).selfRegistration.canSign, true);

        const anon = createAuthClient(base);
        const mePilot = await (await anon.get('/api/auth/me')).json();
        assert.equal(mePilot.selfRegistrationEnabled, true);
        assert.equal(mePilot.selfRegistrationPinApplicable, true);
        const cfgPilot = await (await anon.get('/api/config')).json();
        assert.equal(cfgPilot.selfRegistrationEnabled, true);
        assert.equal(cfgPilot.selfRegistrationPinApplicable, true);

        // Register a pilot with optional signing PIN and submit a signed form using that PIN
        const regPilot = await anon.post('/api/auth/register', {
          email: 'new.pilot@example.com',
          displayName: 'Self Pilot',
          password: 'pilot-self-passphrase',
          pin: '4321',
        });
        assert.equal(regPilot.status, 201);
        const pilotUser = (await regPilot.json()).user;
        assert.equal(pilotUser.role, 'pilot');
        assert.equal(pilotUser.hasPin, true);

        const submitRes = await anon.post('/api/forms/tech-log-form1/submit', {
          values: form1Values(),
          to: '',
          pin: '4321',
          intentConfirmed: true,
        });
        assert.equal(submitRes.status, 200);

        // Admin can manage/update role of self-registered user and switch defaultRole to mechanic
        const promoted = await cAdmin.patch(`/api/admin/users/${viewerBody.user.id}`, { role: 'pilot' });
        assert.equal(promoted.status, 200);
        assert.equal((await promoted.json()).user.role, 'pilot');

        const r3 = await cAdmin.patch('/api/admin/settings', {
          selfRegistration: { enabled: true, defaultRole: 'mechanic' },
        });
        assert.equal(r3.status, 200);
        assert.equal((await r3.json()).selfRegistration.defaultRole, 'mechanic');

        // Re-instantiate authService with fresh config to confirm DB persistence across restarts
        const freshAuth = createAuthService({ repo, config });
        const persisted = await freshAuth.getSelfRegistrationSettings();
        assert.equal(persisted.enabled, true);
        assert.equal(persisted.defaultRole, 'mechanic');
        assert.equal(persisted.source, 'admin');
      });

      it('validates inputs, rejects duplicate emails case-insensitively, rate-limits per IP, and maintains audit hash chain', async () => {
        const admin3 = await seedMfaAdmin(repo, {
          email: 'reg-admin3@example.com',
          displayName: 'Admin Three',
          password: 'admin-long-passphrase',
        });
        const cAdmin = createAuthClient(base);
        await loginAdminWithMfa(cAdmin, admin3.email, 'admin-long-passphrase', admin3.mfaSecret);
        assert.equal((await cAdmin.patch('/api/admin/settings', { selfRegistration: { enabled: true, defaultRole: 'viewer' } })).status, 200);

        const cBad = createAuthClient(base);
        const h = { 'X-Forwarded-For': '198.51.100.77' };

        // 1..5 attempts from dedicated IP trigger validation / duplicate errors cleanly, then 6th triggers 429
        assert.equal((await cBad.post('/api/auth/register', { email: 'not-email', displayName: 'A', password: 'strong-passphrase' }, { headers: h })).status, 400);
        assert.equal((await cBad.post('/api/auth/register', { email: 'a@b.com', displayName: '   ', password: 'strong-passphrase' }, { headers: h })).status, 400);
        assert.equal((await cBad.post('/api/auth/register', { email: 'a@b.com', displayName: 'A', password: 'short' }, { headers: h })).status, 400);
        assert.equal((await cBad.post('/api/auth/register', { email: 'a@b.com', displayName: 'A', password: 'strong-passphrase', pin: 'abcd' }, { headers: h })).status, 400);

        const dup = await cBad.post(
          '/api/auth/register',
          { email: 'EXISTING-PILOT@EXAMPLE.COM', displayName: 'Dup', password: 'strong-passphrase' },
          { headers: h },
        );
        assert.equal(dup.status, 409);
        const dupBody = await dup.json();
        assert.equal(dupBody.code, 'unique_violation');
        assert.equal(dupBody.error, 'An account with that email already exists');

        const throttledRes = await cBad.post(
          '/api/auth/register',
          { email: 'sixth@example.com', displayName: 'Sixth', password: 'strong-passphrase' },
          { headers: h },
        );
        assert.equal(throttledRes.status, 429);
        assert.equal((await throttledRes.json()).throttled, true);

        // Verify chained audit entries (user.self_register + settings.self_registration_update) and zero secret/PII leakage
        const auditAll = await repo.listAudit({ limit: 500 });
        const selfRegAudits = auditAll.filter((a) => a.action === 'user.self_register');
        assert.ok(selfRegAudits.length >= 2);
        for (const a of selfRegAudits) {
          assert.equal(a.entityType, 'user');
          assert.equal(a.actorUserId, Number(a.entityId));
          assert.equal(typeof a.details.role, 'string');
          assert.equal(typeof a.details.hasPin, 'boolean');
        }
        const settingsAudits = auditAll.filter((a) => a.action === 'settings.self_registration_update');
        assert.ok(settingsAudits.length >= 1);

        // Exclude random SHA-256 chain hashes and row metadata so a 4-digit PIN cannot collide with hex substrings
        const serializedAudit = JSON.stringify(
          auditAll.map(({ id: _id, occurredAt: _occurredAt, prevHash: _prevHash, entryHash: _entryHash, ...payload }) => payload),
        );
        for (const secret of ['Self.Viewer@example.com', 'new.pilot@example.com', 'pilot-self-passphrase', 'viewer-long-password', '4321']) {
          assert.equal(serializedAudit.includes(secret), false, `audit leaked ${secret}`);
        }

        const verifyRes = await cAdmin.get('/api/audit/verify');
        assert.equal(verifyRes.status, 200);
        assert.equal((await verifyRes.json()).ok, true);

        // Admin disables self-registration at runtime -> 403 again
        assert.equal((await cAdmin.patch('/api/admin/settings', { selfRegistration: { enabled: false } })).status, 200);
        const anonAfterDisable = createAuthClient(base);
        const afterDisableRes = await anonAfterDisable.post(
          '/api/auth/register',
          { email: 'disabled-again@example.com', displayName: 'Disabled', password: 'strong-passphrase' },
          { headers: { 'X-Forwarded-For': '198.51.100.88' } },
        );
        assert.equal(afterDisableRes.status, 403);
      });
    });
  });
}
