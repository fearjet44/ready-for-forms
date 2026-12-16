import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { batchBackends } from './batch/backends.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';
import {
  formatAdminApiError,
  formatInviteStatus,
  parseApiResponse,
  validateCreateInviteInput,
  validateCreateUserInput,
  validateResetPasswordInput,
  validateResetPinInput,
} from '../public/admin/admin-logic.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

function makeSpyLogger() {
  const warnings = [];
  const errors = [];
  return {
    warnings,
    errors,
    info() {},
    log() {},
    warn(msg) {
      warnings.push(String(msg));
    },
    error(msg) {
      errors.push(String(msg));
    },
  };
}

describe('Admin page markup, CSP, autofill protection, and synchronous bindings', () => {
  it('hardens /admin/index.html against PIN autofill, deferred submit, and inline scripts', async () => {
    const html = await readFile(new URL('../public/admin/index.html', import.meta.url), 'utf8');
    const appCss = await readFile(new URL('../public/app.css', import.meta.url), 'utf8');

    // No inline <script> tags (CSP script-src 'self')
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);

    // Buttons start disabled until init() finishes auth/MFA checks
    assert.match(html, /<button[^>]*id="createUserBtn"[^>]*\bdisabled\b/);

    // Autofill hardening on #createUserForm
    assert.match(html, /<input[^>]*id="uEmail"[^>]*\bautocomplete="off"/);
    assert.match(html, /<input[^>]*id="uName"[^>]*\bautocomplete="off"/);
    assert.match(html, /<input[^>]*id="uPassword"[^>]*\btype="password"[^>]*\bautocomplete="new-password"[^>]*\bminlength="10"/);

    // #uPin must NOT be type="password" so password managers do not overwrite it
    const pinTag = html.match(/<input[^>]*id="uPin"[^>]*>/)?.[0] || '';
    assert.ok(pinTag, '#uPin input exists');
    assert.match(pinTag, /\btype="text"/);
    assert.doesNotMatch(pinTag, /\btype="password"/);
    assert.match(pinTag, /\bautocomplete="one-time-code"/);
    assert.match(pinTag, /\binputmode="numeric"/);
    assert.match(pinTag, /\bmaxlength="8"/);
    assert.match(pinTag, /\bclass="[^"]*\bpin-masked\b/);
    assert.match(appCss, /\.pin-masked\s*\{[^}]*-webkit-text-security:\s*disc/);

    // Assertive status banner and in-page modal elements
    assert.match(html, /<div[^>]*id="userMsg"[^>]*\baria-live="assertive"/);
    assert.match(html, /id="adminModal"/);
    assert.match(html, /id="adminModalForm"/);
    assert.match(html, /id="modalPassword"/);
    assert.match(html, /id="modalPin"[^>]*\btype="text"[^>]*\bclass="[^"]*\bpin-masked\b/);
    assert.match(html, /id="adminModalClearPinBtn"/);
  });

  it('registers form submit handlers synchronously without top-level await or window.prompt', async () => {
    const adminJs = await readFile(new URL('../public/admin/admin.js', import.meta.url), 'utf8');

    // Strip comments and string literals only minimally by checking code patterns directly
    assert.doesNotMatch(adminJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.doesNotMatch(adminJs, /(?:^|\n)(?:(?:const|let|var)\s+[^;\n]*=\s*)?(?:await|for\s+await)\b/);

    const createUserBind = adminJs.indexOf("$('createUserForm').addEventListener('submit'");
    const initCall = adminJs.indexOf('void init();');
    assert.ok(createUserBind !== -1, 'createUserForm submit listener exists');
    assert.ok(initCall !== -1, 'init() invocation exists');
    assert.ok(createUserBind < initCall, 'createUserForm listener registered before init()');

    // Agent onboarding, API tokens, and audit verify live on Configure (#81)
    const cfgHtml = await readFile(new URL('../public/configure/index.html', import.meta.url), 'utf8');
    const cfgJs = await readFile(new URL('../public/configure/configure.js', import.meta.url), 'utf8');
    assert.doesNotMatch(cfgHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
    assert.match(cfgHtml, /<button[^>]*id="quickAgentPromptBtn"[^>]*\bdisabled\b/);
    assert.match(cfgHtml, /<button[^>]*id="createInviteBtn"[^>]*\bdisabled\b/);
    assert.match(cfgHtml, /<button[^>]*id="createTokenBtn"[^>]*\bdisabled\b/);
    assert.match(cfgHtml, /<button[^>]*id="verifyAuditBtn"[^>]*\bdisabled\b/);
    assert.doesNotMatch(cfgJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    const quickInviteBind = cfgJs.indexOf("$('quickAgentPromptBtn').addEventListener('click'");
    const createInviteBind = cfgJs.indexOf("$('createInviteForm').addEventListener('submit'");
    const createTokenBind = cfgJs.indexOf("$('createTokenForm').addEventListener('submit'");
    const verifyAuditBind = cfgJs.indexOf("$('verifyAuditBtn').addEventListener('click'");
    const cfgInitCall = cfgJs.indexOf('void init();');
    assert.ok(quickInviteBind !== -1 && quickInviteBind < cfgInitCall, 'quickAgentPromptBtn listener registered before init()');
    assert.ok(createInviteBind !== -1 && createInviteBind < cfgInitCall, 'createInviteForm listener registered before init()');
    assert.ok(createTokenBind !== -1 && createTokenBind < cfgInitCall, 'createTokenForm listener registered before init()');
    assert.ok(verifyAuditBind !== -1 && verifyAuditBind < cfgInitCall, 'verifyAuditBtn listener registered before init()');
  });
});

describe('Admin UI pure logic helpers (admin-logic.js)', () => {
  it('validates Create User inputs cleanly, rejecting autofilled PINs and short passwords', () => {
    assert.deepEqual(
      validateCreateUserInput({
        email: '  new.pilot@example.com ',
        displayName: ' New Pilot ',
        role: 'pilot',
        password: 'strong-passphrase',
        pin: '',
      }),
      {
        ok: true,
        value: {
          email: 'new.pilot@example.com',
          displayName: 'New Pilot',
          role: 'pilot',
          password: 'strong-passphrase',
        },
      },
    );

    assert.deepEqual(
      validateCreateUserInput({
        email: 'new.pilot@example.com',
        displayName: 'New Pilot',
        role: 'mechanic',
        password: 'strong-passphrase',
        pin: ' 4321 ',
      }),
      {
        ok: true,
        value: {
          email: 'new.pilot@example.com',
          displayName: 'New Pilot',
          role: 'mechanic',
          password: 'strong-passphrase',
          pin: '4321',
        },
      },
    );

    assert.equal(validateCreateUserInput({ email: 'bad-email', displayName: 'A', role: 'pilot', password: 'strong-passphrase' }).field, 'uEmail');
    assert.equal(validateCreateUserInput({ email: 'a@b.com', displayName: '   ', role: 'pilot', password: 'strong-passphrase' }).field, 'uName');
    assert.equal(validateCreateUserInput({ email: 'a@b.com', displayName: 'A', role: 'superuser', password: 'strong-passphrase' }).field, 'uRole');
    assert.equal(validateCreateUserInput({ email: 'a@b.com', displayName: 'A', role: 'pilot', password: 'short' }).field, 'uPassword');

    // Simulates browser password manager autofilling an 8-char truncated password into #uPin
    const autofilledPin = validateCreateUserInput({
      email: 'a@b.com',
      displayName: 'A',
      role: 'pilot',
      password: 'strong-passphrase',
      pin: 'my-passw',
    });
    assert.equal(autofilledPin.ok, false);
    assert.equal(autofilledPin.field, 'uPin');

    assert.equal(validateCreateUserInput({ email: 'a@b.com', displayName: 'A', role: 'pilot', password: 'strong-passphrase', pin: '123' }).field, 'uPin');
    assert.equal(validateCreateUserInput({ email: 'a@b.com', displayName: 'A', role: 'pilot', password: 'strong-passphrase', pin: '123456789' }).field, 'uPin');
  });

  it('validates modal password and PIN reset inputs', () => {
    assert.equal(validateResetPasswordInput('short').ok, false);
    assert.equal(validateResetPasswordInput('valid-long-password').ok, true);
    assert.equal(validateResetPinInput('').ok, false);
    assert.equal(validateResetPinInput('abcd').ok, false);
    assert.equal(validateResetPinInput('5678').value, '5678');
  });

  it('parses JSON and handles HTML / Cloudflare Access proxy responses gracefully', async () => {
    const jsonRes = new Response(JSON.stringify({ error: 'Signing PIN must be 4–8 digits' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
    const parsedJson = await parseApiResponse(jsonRes);
    assert.equal(parsedJson.ok, false);
    assert.equal(parsedJson.isJson, true);
    assert.equal(formatAdminApiError(parsedJson), 'Signing PIN must be 4–8 digits');

    const htmlRes = new Response('<!doctype html><title>Cloudflare Access</title>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    const parsedHtml = await parseApiResponse(htmlRes);
    assert.equal(parsedHtml.isJson, false);
    assert.match(formatAdminApiError(parsedHtml), /non-JSON response \(HTTP 200\).*reload/i);

    const gatewayRes = new Response('<html>Bad Gateway</html>', {
      status: 502,
      headers: { 'Content-Type': 'text/html' },
    });
    const parsed502 = await parseApiResponse(gatewayRes);
    assert.equal(parsed502.isJson, false);
    assert.match(formatAdminApiError(parsed502), /non-JSON response \(HTTP 502\)/);
  });

  it('validates agent invite inputs and formats invite lifecycle statuses', () => {
    assert.deepEqual(
      validateCreateInviteInput({
        label: '  Ops Assistant  ',
        ttlMinutes: 60,
        scopes: ['records:read', 'records:read', 'forms:read'],
        userId: 1,
      }),
      {
        ok: true,
        value: {
          label: 'Ops Assistant',
          userId: 1,
          ttlMinutes: 60,
          scopes: ['records:read', 'forms:read'],
        },
      },
    );
    assert.equal(validateCreateInviteInput({ label: 'x'.repeat(81), ttlMinutes: 15, scopes: ['records:read'], userId: 1 }).field, 'invLabel');
    assert.equal(validateCreateInviteInput({ label: 'Bot', ttlMinutes: 0, scopes: ['records:read'], userId: 1 }).field, 'invTtl');
    assert.equal(validateCreateInviteInput({ label: 'Bot', ttlMinutes: 15, scopes: [], userId: 1 }).field, 'invScopes');
    assert.equal(validateCreateInviteInput({ label: 'Bot', ttlMinutes: 15, scopes: ['records:read'], userId: 0 }).field, 'invUser');

    const now = Date.parse('2026-12-12T12:00:00.000Z');
    assert.equal(formatInviteStatus({ revokedAt: '2026-12-12T11:00:00.000Z', expiresAt: '2026-12-12T12:15:00.000Z' }, now).status, 'revoked');
    assert.equal(formatInviteStatus({ consumedAt: '2026-12-12T11:05:00.000Z', expiresAt: '2026-12-12T12:15:00.000Z' }, now).status, 'consumed');
    assert.equal(formatInviteStatus({ expiresAt: '2026-12-12T11:59:00.000Z' }, now).status, 'expired');
    assert.equal(formatInviteStatus({ expiresAt: '2026-12-12T12:15:00.000Z' }, now).status, 'pending');
  });
});

for (const backend of batchBackends()) {
  describe(`Admin user creation diagnostics, rejection audits, SameSite=Lax & assets (${backend.name})`, () => {
    let store;
    let repo;
    let authService;
    let server;
    let base;
    let admin;
    let noMfaAdmin;
    let pilot;
    let spyLogger;

    before(async () => {
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      spyLogger = makeSpyLogger();
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY });
      authService = createAuthService({ repo, config });
      admin = await seedMfaAdmin(repo, { email: 'mfa-admin@example.com', displayName: 'Chief Pilot', password: 'admin-long-passphrase', pin: '1234' });
      noMfaAdmin = await seedUser(repo, { email: 'nomfa-admin@example.com', displayName: 'Unenrolled Admin', role: 'admin', password: 'admin-long-passphrase' });
      pilot = await seedUser(repo, { email: 'line-pilot@example.com', displayName: 'Line Pilot', role: 'pilot', password: 'pilot-long-passphrase' });
      server = createServer({ config, registry, repo, authService, logger: spyLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
    });

    it('serves /admin/, /admin/admin.js, and /admin/admin-logic.js with no-store cache headers', async () => {
      for (const p of ['/admin/', '/admin/admin.js', '/admin/admin-logic.js']) {
        const res = await fetch(`${base}${p}`);
        assert.equal(res.status, 200, p);
        assert.equal(res.headers.get('cache-control'), 'no-store', p);
        await res.text();
      }
    });

    it('sets SameSite=Lax on login session cookies while still enforcing X-R4F-CSRF: 1', async () => {
      const c = createAuthClient(base);
      const loginRes = await c.login(pilot.email, 'pilot-long-passphrase', { headers: { 'X-Forwarded-Proto': 'https' } });
      assert.equal(loginRes.status, 200);
      assert.match(loginRes.headers.get('set-cookie'), /^r4f_session=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);

      // Mutating requests still require X-R4F-CSRF even with cookie
      const noCsrf = await c.post('/api/admin/users', { email: 'x@example.com', displayName: 'X', password: 'very-long-password' }, { csrf: false });
      assert.equal(noCsrf.status, 403);
    });

    it('logs structured warnings and non-PII audit diagnostics when POST /api/admin/users is rejected', async () => {
      spyLogger.warnings.length = 0;

      // 1. Unauthenticated 401 -> warns, does NOT write audit row
      const auditBefore = await repo.listAudit({ limit: 500 });
      const auditBefore401 = auditBefore.length;
      const maxAuditIdBefore = auditBefore.reduce((max, a) => Math.max(max, a.id), 0);
      const anon = createAuthClient(base);
      const r401 = await anon.post('/api/admin/users', { email: 'secret-pii@example.com', displayName: 'Secret Name', password: 'SuperSecretPassword1!', pin: '9999' });
      assert.equal(r401.status, 401);
      assert.equal((await repo.listAudit({ limit: 500 })).length, auditBefore401);

      // 2. Non-admin pilot 403 -> warns + audit user.create_rejected (forbidden)
      const cPilot = createAuthClient(base);
      assert.equal((await cPilot.login(pilot.email, 'pilot-long-passphrase')).status, 200);
      assert.equal((await cPilot.post('/api/admin/users', { email: 'secret-pii@example.com', displayName: 'Secret Name', password: 'SuperSecretPassword1!' })).status, 403);

      // 3. Admin missing TOTP MFA 403 -> warns + audit user.create_rejected (mfa_enrollment_required)
      const cNoMfa = createAuthClient(base);
      assert.equal((await cNoMfa.login(noMfaAdmin.email, 'admin-long-passphrase')).status, 200);
      assert.equal((await cNoMfa.post('/api/admin/users', { email: 'secret-pii@example.com', displayName: 'Secret Name', password: 'SuperSecretPassword1!' })).status, 403);

      // 4. Verified admin with missing CSRF header 403 -> warns + audit user.create_rejected (csrf_missing)
      const cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret, Date.now());
      assert.equal(
        (await cAdmin.post('/api/admin/users', { email: 'secret-pii@example.com', displayName: 'Secret Name', password: 'SuperSecretPassword1!' }, { csrf: false })).status,
        403,
      );

      // 5. Verified admin submits autofilled/invalid PIN, short password, and bad email -> 400 + audit user.create_rejected
      const rBadPin = await cAdmin.post('/api/admin/users', {
        email: 'secret-pii@example.com',
        displayName: 'Secret Name',
        role: 'pilot',
        password: 'SuperSecretPassword1!',
        pin: 'my-passw',
      });
      assert.equal(rBadPin.status, 400);
      assert.equal((await rBadPin.json()).code, 'invalid_pin');

      const rShortPw = await cAdmin.post('/api/admin/users', {
        email: 'secret-pii@example.com',
        displayName: 'Secret Name',
        role: 'pilot',
        password: 'short',
      });
      assert.equal(rShortPw.status, 400);
      assert.equal((await rShortPw.json()).code, 'invalid_password');

      const rBadEmail = await cAdmin.post('/api/admin/users', {
        email: 'not-an-email',
        displayName: 'Secret Name',
        role: 'pilot',
        password: 'SuperSecretPassword1!',
      });
      assert.equal(rBadEmail.status, 400);
      assert.equal((await rBadEmail.json()).code, 'invalid_email');

      // 6. Duplicate email -> 409 without echoing raw email + audit user.create_rejected (unique_violation)
      const rDup = await cAdmin.post('/api/admin/users', {
        email: pilot.email,
        displayName: 'Duplicate Pilot',
        role: 'pilot',
        password: 'SuperSecretPassword1!',
      });
      assert.equal(rDup.status, 409);
      const dupBody = await rDup.json();
      assert.equal(dupBody.code, 'unique_violation');
      assert.equal(dupBody.error, 'A user with that email already exists');

      // Check structured logger warnings
      const events = spyLogger.warnings.map((w) => JSON.parse(w)).filter((w) => w.event === 'admin.user_create_rejected');
      assert.deepEqual(
        events.map((e) => ({ status: e.status, code: e.code, actorUserId: e.actorUserId })),
        [
          { status: 401, code: 'locked', actorUserId: null },
          { status: 403, code: 'forbidden', actorUserId: pilot.id },
          { status: 403, code: 'mfa_enrollment_required', actorUserId: noMfaAdmin.id },
          { status: 403, code: 'csrf_missing', actorUserId: admin.id },
          { status: 400, code: 'invalid_pin', actorUserId: admin.id },
          { status: 400, code: 'invalid_password', actorUserId: admin.id },
          { status: 400, code: 'invalid_email', actorUserId: admin.id },
          { status: 409, code: 'unique_violation', actorUserId: admin.id },
        ],
      );

      // Verify zero leakage of submitted email, displayName, password, or PIN in logs or audit rows
      const serializedWarnings = spyLogger.warnings.join('\n');
      for (const secret of ['secret-pii@example.com', 'Secret Name', 'SuperSecretPassword1!', 'my-passw', '9999', pilot.email]) {
        assert.equal(serializedWarnings.includes(secret), false, `warning log leaked ${secret}`);
      }

      const rejectedAudit = (await repo.listAudit({ entityType: 'user', limit: 200 })).filter(
        (a) => a.action === 'user.create_rejected' && a.id > maxAuditIdBefore,
      );
      assert.deepEqual(
        rejectedAudit.map((a) => ({ actorUserId: a.actorUserId, reason: a.details.reason, status: a.details.status })),
        [
          { actorUserId: pilot.id, reason: 'forbidden', status: 403 },
          { actorUserId: noMfaAdmin.id, reason: 'mfa_enrollment_required', status: 403 },
          { actorUserId: admin.id, reason: 'csrf_missing', status: 403 },
          { actorUserId: admin.id, reason: 'invalid_pin', status: 400 },
          { actorUserId: admin.id, reason: 'invalid_password', status: 400 },
          { actorUserId: admin.id, reason: 'invalid_email', status: 400 },
          { actorUserId: admin.id, reason: 'unique_violation', status: 409 },
        ],
      );
      const serializedAudit = JSON.stringify(rejectedAudit);
      for (const secret of ['secret-pii@example.com', 'Secret Name', 'SuperSecretPassword1!', 'my-passw', pilot.email]) {
        assert.equal(serializedAudit.includes(secret), false, `audit log leaked ${secret}`);
      }
    });

    it('logs structured warning and 503 audit when MFA_KEY is unconfigured', async () => {
      const noMfaLogger = makeSpyLogger();
      const cfgNoMfaKey = loadConfig({});
      const authNoMfa = createAuthService({ repo, config: cfgNoMfaKey });
      const srv = createServer({ config: cfgNoMfaKey, registry, repo, authService: authNoMfa, logger: noMfaLogger });
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const noMfaBase = `http://127.0.0.1:${srv.address().port}`;
      try {
        const c = createAuthClient(noMfaBase);
        assert.equal((await c.login(noMfaAdmin.email, 'admin-long-passphrase')).status, 200);
        const r503 = await c.post('/api/admin/users', {
          email: 'blocked-503@example.com',
          displayName: 'Blocked User',
          role: 'pilot',
          password: 'SuperSecretPassword1!',
        });
        assert.equal(r503.status, 503);
        const warn = noMfaLogger.warnings.map((w) => JSON.parse(w)).find((w) => w.event === 'admin.user_create_rejected');
        assert.deepEqual(
          { status: warn.status, code: warn.code, actorUserId: warn.actorUserId },
          { status: 503, code: 'mfa_unconfigured', actorUserId: noMfaAdmin.id },
        );
        const recent = (await repo.listAudit({ entityType: 'user', limit: 20 })).filter((a) => a.action === 'user.create_rejected').pop();
        assert.equal(recent.details.reason, 'mfa_unconfigured');
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }
    });

    it('creates users via POST /api/admin/users (with and without PIN) and preserves audit chain integrity', async () => {
      const admin2 = await seedMfaAdmin(repo, {
        email: 'mfa-admin2@example.com',
        displayName: 'Second Admin',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      const cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin2.email, 'admin-long-passphrase', admin2.mfaSecret);

      const rNoPin = await cAdmin.post('/api/admin/users', {
        email: 'created-nopin@example.com',
        displayName: 'Crew No PIN',
        role: 'pilot',
        password: 'crew-long-passphrase-1',
      });
      assert.equal(rNoPin.status, 201);
      const { user: u1 } = await rNoPin.json();
      assert.equal(u1.email, 'created-nopin@example.com');
      assert.equal(u1.hasPin, false);

      const rWithPin = await cAdmin.post('/api/admin/users', {
        email: 'created-withpin@example.com',
        displayName: 'Crew With PIN',
        role: 'mechanic',
        password: 'crew-long-passphrase-2',
        pin: '4321',
      });
      assert.equal(rWithPin.status, 201);
      const { user: u2 } = await rWithPin.json();
      assert.equal(u2.email, 'created-withpin@example.com');
      assert.equal(u2.hasPin, true);

      const persisted1 = await repo.getUserByEmail('created-nopin@example.com');
      const persisted2 = await repo.getUserByEmail('created-withpin@example.com');
      assert.equal(persisted1.id, u1.id);
      assert.equal(persisted2.id, u2.id);

      const verifyRes = await cAdmin.get('/api/audit/verify');
      assert.equal(verifyRes.status, 200);
      assert.equal((await verifyRes.json()).ok, true);
    });
  });
}
