import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/app.js';
import { bootstrapAdminIfEmpty } from '../src/auth/bootstrap.js';
import { hashPassword, hashToken, verifyPassword } from '../src/auth/crypto.js';
import { createAuthService } from '../src/auth/service.js';
import { createBotApp } from '../src/bot/routes.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { safeNextUrl } from '../public/logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeLetterPdf } from './batch/fixtures.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

for (const backend of batchBackends()) {
  describe(`auth, roles, bootstrap & scoped tokens (${backend.name})`, () => {
    let store;
    let repo;
    let authService;
    let server;
    let base;
    let admin;
    let pilot;
    let viewer;

    before(async () => {
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY });
      authService = createAuthService({ repo, config });
      admin = await seedMfaAdmin(repo, { email: 'admin@example.com', displayName: 'Chief Pilot', password: 'admin-long-passphrase', pin: '1234' });
      pilot = await seedUser(repo, { email: 'pilot@example.com', displayName: 'Line Pilot', role: 'pilot', password: 'pilot-long-passphrase' });
      viewer = await seedUser(repo, { email: 'viewer@example.com', displayName: 'Auditor', role: 'viewer', password: 'viewer-long-passphrase' });
      server = createServer({ config, registry, repo, authService, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
    });

    it('hashes and verifies passwords with scrypt timingSafeEqual', async () => {
      const h = await hashPassword('very-secret-crew-phrase');
      assert.match(h, /^scrypt\$16384\$8\$1\$[0-9a-f]+\$[0-9a-f]+$/);
      assert.equal(await verifyPassword('very-secret-crew-phrase', h), true);
      assert.equal(await verifyPassword('wrong-phrase', h), false);
      assert.equal(await verifyPassword('anything', 'bad-format'), false);
    });

    it('enforces login, CSRF header, cookie attributes, logout session deletion, and rate limit', async () => {
      const anon = createAuthClient(base);
      assert.deepEqual(await (await anon.get('/api/auth/me')).json(), {
        authenticated: false,
        setupRequired: false,
        mfaConfigured: true,
        email2faAvailable: false,
        claimTokenRequired: false,
        adminMfaOptional: false,
        plan: null,
        selfRegistrationEnabled: false,
        selfRegistrationPinApplicable: false,
        branding: { orgName: null, hasLogo: false, logoUrl: null },
      });

      assert.equal((await anon.login('nobody@example.com', 'wrong')).status, 401);
      assert.equal((await anon.login('pilot@example.com', 'wrong')).status, 401);

      const noCsrf = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'pilot@example.com', password: 'pilot-long-passphrase' }),
      });
      assert.equal(noCsrf.status, 403);

      const okRes = await anon.login('pilot@example.com', 'pilot-long-passphrase', { headers: { 'X-Forwarded-Proto': 'https' } });
      assert.equal(okRes.status, 200);
      assert.match(okRes.headers.get('set-cookie'), /^r4f_session=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);

      const me = await (await anon.get('/api/auth/me')).json();
      assert.equal(me.authenticated, true);
      assert.equal(me.authType, 'session');
      assert.equal(me.user.email, 'pilot@example.com');
      assert.equal('passwordHash' in me.user, false);

      // Cookie writes require X-R4F-CSRF: 1
      assert.equal((await anon.post('/api/batch/batches', { timezone: 'UTC' }, { csrf: false })).status, 403);

      // Password change flow (verifies old password and rejects bad current password)
      assert.equal((await anon.post('/api/auth/password', { currentPassword: 'nope', newPassword: 'new-long-passphrase' })).status, 401);
      assert.equal((await anon.post('/api/auth/password', { currentPassword: 'pilot-long-passphrase', newPassword: 'new-long-passphrase' })).status, 200);

      // Logout deletes session on server
      const savedCookie = anon.getCookie();
      assert.equal((await anon.logout()).status, 200);
      assert.equal((await fetch(`${base}/api/forms`, { headers: { Cookie: savedCookie } })).status, 401);

      // Log back in with new password and restore original for subsequent tests
      assert.equal((await anon.login('pilot@example.com', 'pilot-long-passphrase')).status, 401);
      assert.equal((await anon.login('pilot@example.com', 'new-long-passphrase')).status, 200);
      assert.equal((await anon.post('/api/auth/password', { currentPassword: 'new-long-passphrase', newPassword: 'pilot-long-passphrase' })).status, 200);
    });

    it('enforces role permissions across forms, batch signing, and admin endpoints', async () => {
      const cViewer = createAuthClient(base);
      assert.equal((await cViewer.login(viewer.email, 'viewer-long-passphrase')).status, 200);
      assert.equal((await cViewer.get('/api/forms')).status, 200);
      assert.equal((await cViewer.post('/api/forms/tech-log-form1/render', { values: form1Values() })).status, 403);
      assert.equal((await cViewer.post('/api/forms/tech-log-form1/submit', { values: form1Values() })).status, 403);
      assert.equal((await cViewer.get('/api/batch/batches')).status, 200);
      assert.equal((await cViewer.post('/api/batch/batches', { timezone: 'UTC' })).status, 403);
      assert.equal((await cViewer.get('/api/admin/users')).status, 403);

      const cPilot = createAuthClient(base);
      assert.equal((await cPilot.login(pilot.email, 'pilot-long-passphrase')).status, 200);
      assert.equal((await cPilot.get('/api/admin/users')).status, 403);
      assert.equal((await cPilot.post('/api/admin/users', { email: 'x@example.com', displayName: 'X', password: 'long-password-123' })).status, 403);
    });

    it('supports admin user CRUD, last-active-admin protection, and immediate session revocation on deactivate', async () => {
      const cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret);

      // Last active admin cannot be demoted or deactivated
      assert.equal((await cAdmin.patch(`/api/admin/users/${admin.id}`, { role: 'pilot' })).status, 409);
      assert.equal((await cAdmin.patch(`/api/admin/users/${admin.id}`, { active: false })).status, 409);

      // Create another pilot, verify their session, then deactivate them
      const created = await cAdmin.post('/api/admin/users', {
        email: 'temp@example.com',
        displayName: 'Temp Crew',
        role: 'mechanic',
        password: 'temp-long-passphrase',
      });
      assert.equal(created.status, 201);
      const { user: temp } = await created.json();
      assert.equal(temp.role, 'mechanic');

      const cTemp = createAuthClient(base);
      assert.equal((await cTemp.login('temp@example.com', 'temp-long-passphrase')).status, 200);
      assert.equal((await cTemp.get('/api/forms')).status, 200);

      assert.equal((await cAdmin.patch(`/api/admin/users/${temp.id}`, { active: false })).status, 200);
      assert.equal((await cTemp.get('/api/forms')).status, 401);
      assert.equal((await cTemp.login('temp@example.com', 'temp-long-passphrase')).status, 401);
    });

    it('issues scoped API tokens that stage batches without CSRF header, block signing/admin, and fail once revoked or expired', async () => {
      const cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret, Date.now() + 30_000);

      const tokRes = await cAdmin.post('/api/admin/tokens', {
        userId: pilot.id,
        name: 'Staging Bot',
        scopes: ['batch:read', 'batch:prepare'],
        expiresInDays: 30,
      });
      assert.equal(tokRes.status, 201);
      const { token: raw, record } = await tokRes.json();
      assert.match(raw, /^r4f_/);
      assert.equal(record.tokenPrefix, raw.slice(0, 12));

      // Admin cannot use Bearer tokens to call admin routes
      assert.equal((await cAdmin.get('/api/admin/users', { bearer: raw })).status, 403);

      // Token can stage batches without X-R4F-CSRF header
      const botClient = createAuthClient(base);
      const bRes = await botClient.post('/api/batch/batches', { timezone: 'UTC' }, { bearer: raw, csrf: false });
      assert.equal(bRes.status, 201);
      const { batch } = await bRes.json();
      assert.equal(batch.createdBy, pilot.id);

      const pdf = await fakeLetterPdf({ pilot: 'A. Testpilot' });
      const uRes = await botClient.req('POST', `/api/batch/batches/${batch.id}/documents?name=Letter.pdf`, {
        body: pdf,
        headers: { 'Content-Type': 'application/pdf' },
        bearer: raw,
        csrf: false,
      });
      assert.equal(uRes.status, 201);
      const { document } = await uRes.json();

      // Token can read batch queue
      assert.equal((await botClient.get(`/api/batch/batches/${batch.id}`, { bearer: raw })).status, 200);

      // Token MUST NOT sign, skip, set signature, or submit forms
      assert.equal((await botClient.put(`/api/batch/batches/${batch.id}/signature`, { signerName: 'Bot', signature: fakeSignaturePng() }, { bearer: raw })).status, 403);
      assert.equal((await botClient.post(`/api/batch/batches/${batch.id}/documents/${document.id}/skip`, {}, { bearer: raw })).status, 403);
      assert.equal((await botClient.post(`/api/batch/batches/${batch.id}/documents/${document.id}/sign`, {}, { bearer: raw })).status, 403);
      assert.equal((await botClient.post('/api/forms/tech-log-form1/submit', { values: form1Values() }, { bearer: raw })).status, 403);
      assert.equal((await botClient.get('/api/forms', { bearer: raw })).status, 403);

      // Revoking invalidates token immediately
      assert.equal((await cAdmin.post(`/api/admin/tokens/${record.id}/revoke`, {})).status, 200);
      assert.equal((await botClient.get(`/api/batch/batches/${batch.id}`, { bearer: raw })).status, 401);

      // Expired API tokens are rejected on both main app and bot listener
      const expiredRaw = 'r4f_expired_test_token_value';
      await repo.createApiToken({
        userId: pilot.id,
        name: 'Expired Bot',
        tokenPrefix: expiredRaw.slice(0, 12),
        tokenSha256: hashToken(expiredRaw),
        scopes: ['bot:read', 'batch:read'],
        expiresAt: '2020-01-01T00:00:00.000Z',
      });
      assert.equal((await botClient.get('/api/batch/batches', { bearer: expiredRaw })).status, 401);

      // Also verify DB bot:read token works on createBotApp alongside static BOT_READ_TOKEN_SHA256
      const botTok = await (
        await cAdmin.post('/api/admin/tokens', { userId: pilot.id, name: 'Pilot Records', scopes: ['bot:read'] })
      ).json();
      const botConfig = loadConfig({ BOT_API_ENABLED: '1' });
      const botSrv = http.createServer(createBotApp({ config: botConfig, repo, verifyToken: (t) => authService.verifyBotToken(t), logger: silentLogger }));
      await new Promise((resolve) => botSrv.listen(0, '127.0.0.1', resolve));
      const botBase = `http://127.0.0.1:${botSrv.address().port}`;
      try {
        assert.equal((await fetch(`${botBase}/api/bot/status`, { headers: { Authorization: `Bearer ${botTok.token}` } })).status, 200);
        assert.equal((await fetch(`${botBase}/api/bot/status`, { headers: { Authorization: `Bearer ${expiredRaw}` } })).status, 401);
        assert.equal((await cAdmin.post(`/api/admin/tokens/${botTok.record.id}/revoke`, {})).status, 200);
        assert.equal((await fetch(`${botBase}/api/bot/status`, { headers: { Authorization: `Bearer ${botTok.token}` } })).status, 401);
      } finally {
        await new Promise((resolve) => botSrv.close(resolve));
      }
    });
  });
}

describe('bootstrapAdminIfEmpty and create-admin CLI', () => {
  it('bootstraps an initial admin only when users table is empty', async () => {
    const { createRepository } = await import('../src/storage/index.js');
    const repo = await createRepository({ dbPath: ':memory:' });
    await repo.migrate();
    try {
      const cfg = loadConfig({
        ADMIN_EMAIL: 'chief@example.com',
        ADMIN_PASSWORD: 'bootstrap-long-passphrase',
        ADMIN_NAME: 'Chief',
        ADMIN_PIN: '4321',
      });
      const authService = createAuthService({ repo, config: cfg });
      const created = await bootstrapAdminIfEmpty({ repo, authService, config: cfg, logger: silentLogger });
      assert.equal(created.email, 'chief@example.com');
      assert.equal(created.role, 'admin');
      assert.equal(created.hasPin, true);

      // Second run is a no-op even with different env vars
      const cfg2 = loadConfig({ ADMIN_EMAIL: 'other@example.com', ADMIN_PASSWORD: 'other-long-passphrase' });
      assert.equal(await bootstrapAdminIfEmpty({ repo, authService, config: cfg2, logger: silentLogger }), null);
      assert.equal(await repo.countUsers(), 1);
    } finally {
      await repo.close();
    }
  });

  it('scripts/create-admin.mjs creates an admin in SQLite without printing secrets', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'r4f-cli-'));
    const dbPath = path.join(dir, 'cli.sqlite');
    try {
      const res = spawnSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          'scripts/create-admin.mjs',
          '--email',
          'cli-admin@example.com',
          '--name',
          'CLI Admin',
          '--password',
          'cli-secret-passphrase',
          '--pin',
          '9876',
        ],
        { cwd: path.resolve('.'), env: { PATH: process.env.PATH, DB_PATH: dbPath }, encoding: 'utf8' },
      );
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.deepEqual(
        { email: out.email, displayName: out.displayName, role: out.role, hasPin: out.hasPin },
        { email: 'cli-admin@example.com', displayName: 'CLI Admin', role: 'admin', hasPin: true },
      );
      assert.doesNotMatch(res.stdout + res.stderr, /cli-secret-passphrase|9876/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('safeNextUrl rejects open redirects cleanly', () => {
    assert.equal(safeNextUrl('/account.html'), '/account.html');
    assert.equal(safeNextUrl('https://attacker.test/'), '/');
    assert.equal(safeNextUrl('//attacker.test'), '/');
  });
});
