import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import {
  canVoidSerial,
  computeEffectiveNextNumber,
  expandPrefixTemplate,
  formatSerialPreview,
  MAX_VOID_REASON_LENGTH,
  validateSerialSchemeInput,
  validateSerialScopeInput,
  validateVoidSerialInput,
} from '../public/configure/configure-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeLetterPdf, parseCsv, readZip } from './batch/fixtures.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
import { createAuthClient, hexText, loginAdminWithMfa, pageContent, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

describe('Configure page markup, CSP, disabled defaults, and synchronous bindings', () => {
  it('hardens /configure/index.html against inline scripts and deferred controls', async () => {
    const html = await readFile(new URL('../public/configure/index.html', import.meta.url), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);

    for (const id of [
      'schemePerTail',
      'schemeGlobal',
      'saveSchemeBtn',
      'globalPrefix',
      'globalPadding',
      'globalStart',
      'saveGlobalBtn',
      'tailScope',
      'tailPrefix',
      'tailPadding',
      'tailStart',
      'saveTailScopeBtn',
      'resetTailFormBtn',
      'viewGlobalSerialsBtn',
      'ledgerScopeFilter',
      'ledgerStatusFilter',
      'ledgerQuery',
      'ledgerSearchBtn',
      'ledgerResetBtn',
    ]) {
      assert.match(html, new RegExp(`<(?:input|select|button)[^>]*id="${id}"[^>]*\\bdisabled\\b`), `#${id} starts disabled`);
    }

    assert.match(html, /id="schemeMsg"[^>]*\baria-live="assertive"/);
    assert.match(html, /id="globalMsg"[^>]*\baria-live="assertive"/);
    assert.match(html, /id="tailScopeMsg"[^>]*\baria-live="assertive"/);
    assert.match(html, /id="ledgerMsg"[^>]*\baria-live="assertive"/);
    assert.match(html, /id="voidSerialModal"[^>]*\brole="dialog"[^>]*\bhidden\b/);
    assert.match(html, /id="voidModalMsg"[^>]*\baria-live="assertive"/);
    assert.match(html, /<script type="module" src="\/configure\/configure\.js"><\/script>/);
  });

  it('registers form submit handlers synchronously in /configure/configure.js without top-level await or dialogs', async () => {
    const cfgJs = await readFile(new URL('../public/configure/configure.js', import.meta.url), 'utf8');
    assert.doesNotMatch(cfgJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.doesNotMatch(cfgJs, /(?:^|\n)(?:(?:const|let|var)\s+[^;\n]*=\s*)?(?:await|for\s+await)\b/);

    const initCall = cfgJs.indexOf('void init();');
    assert.ok(initCall !== -1, 'init() invocation exists');
    for (const formId of ['serialSchemeForm', 'globalScopeForm', 'tailScopeForm', 'ledgerFilterForm', 'voidModalForm']) {
      const bindIdx = cfgJs.indexOf(`$('${formId}').addEventListener('submit'`);
      assert.ok(bindIdx !== -1, `${formId} submit listener exists`);
      assert.ok(bindIdx < initCall, `${formId} submit listener bound before init()`);
    }
  });

  it('hardens /records/index.html and /records/records.js with void modal and synchronous bindings', async () => {
    const html = await readFile(new URL('../public/records/index.html', import.meta.url), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
    assert.match(html, /id="detailVoidBtn"[^>]*\bhidden\b/);
    assert.match(html, /id="voidSerialModal"[^>]*\brole="dialog"[^>]*\bhidden\b/);
    assert.match(html, /id="voidModalMsg"[^>]*\baria-live="assertive"/);
    assert.match(html, /<script type="module" src="\/records\/records\.js"><\/script>/);

    const recJs = await readFile(new URL('../public/records/records.js', import.meta.url), 'utf8');
    assert.doesNotMatch(recJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.doesNotMatch(recJs, /(?:^|\n)(?:(?:const|let|var)\s+[^;\n]*=\s*)?(?:await|for\s+await)\b/);

    const initCall = recJs.indexOf('void init();');
    assert.ok(initCall !== -1, 'records init() invocation exists');
    for (const formId of ['filterForm', 'voidModalForm']) {
      const bindIdx = recJs.indexOf(`$('${formId}').addEventListener('submit'`);
      assert.ok(bindIdx !== -1, `${formId} submit listener exists`);
      assert.ok(bindIdx < initCall, `${formId} submit listener bound before init()`);
    }
  });
});

describe('Configure UI pure logic helpers (configure-logic.js)', () => {
  it('expands prefix templates, formats previews, and enforces monotonic START calculation', () => {
    assert.equal(expandPrefixTemplate('{tail:3} ', 'N602AB'), '2AB ');
    assert.equal(expandPrefixTemplate('{tail:3} ', 'n602ab'), '2AB ');
    assert.equal(expandPrefixTemplate('{tail:3} ', 'global'), '');
    assert.equal(expandPrefixTemplate('TL-{tail:3}', 'global'), 'TL-');

    assert.equal(formatSerialPreview('2AB ', 6, 123), '2AB 000123');
    assert.equal(formatSerialPreview('', 6, 123), '000123');
    assert.equal(formatSerialPreview('NO-', 0, 7), 'NO-7');

    assert.equal(computeEffectiveNextNumber(123, null), 123);
    assert.equal(computeEffectiveNextNumber(5, 124), 124);
    assert.equal(computeEffectiveNextNumber(500, 124), 500);
  });

  it('validates serial scheme selection and scope settings strictly', () => {
    assert.deepEqual(validateSerialSchemeInput('per-tail'), { ok: true, value: { scheme: 'per-tail' } });
    assert.deepEqual(validateSerialSchemeInput('global'), { ok: true, value: { scheme: 'global' } });
    assert.equal(validateSerialSchemeInput('custom').ok, false);

    assert.deepEqual(
      validateSerialScopeInput({
        scope: ' n602ab ',
        prefix: '2AB ',
        padding: '6',
        startNumber: '123',
        allowGlobal: false,
      }),
      {
        ok: true,
        value: { scope: 'N602AB', prefix: '2AB ', padding: 6, startNumber: 123 },
      },
    );

    assert.deepEqual(
      validateSerialScopeInput({
        scope: 'global',
        prefix: '',
        padding: 6,
        startNumber: 123,
        allowGlobal: true,
      }),
      {
        ok: true,
        value: { scope: 'global', prefix: '', padding: 6, startNumber: 123 },
      },
    );

    assert.equal(
      validateSerialScopeInput({ scope: 'global', prefix: '', padding: 6, startNumber: 1, allowGlobal: false }).field,
      'tailScope',
    );
    assert.equal(
      validateSerialScopeInput({ scope: 'DA', prefix: 'DA-', padding: 4, startNumber: 1, allowGlobal: false }).field,
      'tailScope',
    );
    assert.equal(
      validateSerialScopeInput({ scope: 'N602 AB', prefix: '2AB ', padding: 6, startNumber: 1 }).field,
      'tailScope',
    );
    assert.equal(
      validateSerialScopeInput({ scope: 'N602AB', prefix: '2AB@', padding: 6, startNumber: 1 }).field,
      'tailPrefix',
    );
    assert.equal(
      validateSerialScopeInput({ scope: 'N602AB', prefix: '2AB ', padding: '13', startNumber: 1 }).field,
      'tailPadding',
    );
    assert.equal(
      validateSerialScopeInput({ scope: 'N602AB', prefix: '2AB ', padding: '', startNumber: 1 }).field,
      'tailPadding',
    );
    assert.equal(
      validateSerialScopeInput({ scope: 'N602AB', prefix: '2AB ', padding: '6', startNumber: '1.5' }).field,
      'tailStart',
    );
    assert.equal(
      validateSerialScopeInput({ scope: 'N602AB', prefix: '2AB ', padding: '6', startNumber: '-1' }).field,
      'tailStart',
    );
  });

  it('validates void serial inputs and admin MFA permission gate', () => {
    assert.deepEqual(
      validateVoidSerialInput({ scope: ' n602ab ', number: '123', reason: '  Spoiled logbook page  ' }),
      { ok: true, value: { scope: 'N602AB', number: 123, reason: 'Spoiled logbook page' } },
    );
    assert.deepEqual(
      validateVoidSerialInput({ scope: 'DA', number: 4, reason: 'Duplicate letter' }),
      { ok: true, value: { scope: 'DA', number: 4, reason: 'Duplicate letter' } },
    );
    assert.deepEqual(
      validateVoidSerialInput({ scope: 'GLOBAL', number: 1, reason: 'Mistaken global entry' }),
      { ok: true, value: { scope: 'global', number: 1, reason: 'Mistaken global entry' } },
    );

    assert.equal(validateVoidSerialInput({ scope: 'bad tail', number: 1, reason: 'reason' }).ok, false);
    assert.equal(validateVoidSerialInput({ scope: 'N602AB', number: -1, reason: 'reason' }).ok, false);
    assert.equal(validateVoidSerialInput({ scope: 'N602AB', number: 'abc', reason: 'reason' }).ok, false);
    assert.equal(validateVoidSerialInput({ scope: 'N602AB', number: 1, reason: '   ' }).field, 'voidReason');
    assert.equal(
      validateVoidSerialInput({ scope: 'N602AB', number: 1, reason: 'x'.repeat(MAX_VOID_REASON_LENGTH + 1) }).field,
      'voidReason',
    );

    assert.equal(canVoidSerial(null), false);
    assert.equal(
      canVoidSerial({
        authenticated: true,
        user: { role: 'pilot' },
        mfaConfigured: true,
        mfaVerified: true,
        mfaEnrollmentRequired: false,
      }),
      false,
    );
    assert.equal(
      canVoidSerial({
        authenticated: true,
        user: { role: 'admin' },
        mfaConfigured: true,
        mfaVerified: false,
        mfaEnrollmentRequired: true,
      }),
      false,
    );
    assert.equal(
      canVoidSerial({
        authenticated: true,
        user: { role: 'admin' },
        mfaConfigured: true,
        mfaVerified: true,
        mfaEnrollmentRequired: false,
      }),
      true,
    );
  });
});

for (const backend of batchBackends()) {
  describe(`Org serial configure API & persistence (${backend.name})`, () => {
    let store;
    let repo;
    let authService;
    let server;
    let base;
    let admin1;
    let admin2;
    let admin3;
    let noMfaAdmin;
    let pilot;

    before(async () => {
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY });
      authService = createAuthService({ repo, config });
      admin1 = await seedMfaAdmin(repo, {
        email: 'cfg-admin1@example.com',
        displayName: 'Config Admin 1',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      admin2 = await seedMfaAdmin(repo, {
        email: 'cfg-admin2@example.com',
        displayName: 'Config Admin 2',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      admin3 = await seedMfaAdmin(repo, {
        email: 'cfg-admin3@example.com',
        displayName: 'Config Admin 3',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      noMfaAdmin = await seedUser(repo, {
        email: 'cfg-nomfa@example.com',
        displayName: 'No MFA Admin',
        role: 'admin',
        password: 'admin-long-passphrase',
      });
      pilot = await seedUser(repo, {
        email: 'cfg-pilot@example.com',
        displayName: 'Line Pilot',
        role: 'pilot',
        password: 'pilot-long-passphrase',
        pin: '1234',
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

    it('serves /configure/ assets with no-store cache headers', async () => {
      for (const p of ['/configure/', '/configure/configure.js', '/configure/configure-logic.js']) {
        const res = await fetch(`${base}${p}`);
        assert.equal(res.status, 200, p);
        assert.equal(res.headers.get('cache-control'), 'no-store', p);
        await res.text();
      }
    });

    it('enforces auth, admin role, MFA verification, CSRF header, and MFA_KEY on /api/admin/serial-*', async () => {
      const anon = createAuthClient(base);
      assert.equal((await anon.get('/api/admin/serial-settings')).status, 401);
      assert.equal((await anon.get('/api/admin/serials')).status, 401);
      assert.equal((await anon.patch('/api/admin/serial-settings', { scheme: 'global' })).status, 401);
      assert.equal((await anon.put('/api/admin/serial-scopes', { scope: 'N602AB', startNumber: 123 })).status, 401);
      assert.equal((await anon.post('/api/admin/serials/void', { scope: 'N602AB', number: 1, reason: 'Test' })).status, 401);

      const cPilot = createAuthClient(base);
      assert.equal((await cPilot.login(pilot.email, 'pilot-long-passphrase')).status, 200);
      assert.equal((await cPilot.get('/api/admin/serial-settings')).status, 403);
      assert.equal((await cPilot.get('/api/admin/serials')).status, 403);
      assert.equal((await cPilot.patch('/api/admin/serial-settings', { scheme: 'global' })).status, 403);
      assert.equal((await cPilot.put('/api/admin/serial-scopes', { scope: 'N602AB', startNumber: 123 })).status, 403);
      assert.equal((await cPilot.post('/api/admin/serials/void', { scope: 'N602AB', number: 1, reason: 'Test' })).status, 403);

      const cNoMfa = createAuthClient(base);
      assert.equal((await cNoMfa.login(noMfaAdmin.email, 'admin-long-passphrase')).status, 200);
      assert.equal((await cNoMfa.get('/api/admin/serial-settings')).status, 403);
      assert.equal((await cNoMfa.get('/api/admin/serials')).status, 403);
      assert.equal((await cNoMfa.post('/api/admin/serials/void', { scope: 'N602AB', number: 1, reason: 'Test' })).status, 403);

      const cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin1.email, 'admin-long-passphrase', admin1.mfaSecret);
      const { token: bearerTok } = await authService.createApiToken({
        userId: admin1.id,
        name: 'Cfg Token',
        scopes: ['forms:read'],
        actorUserId: admin1.id,
      });
      assert.equal((await anon.get('/api/admin/serial-settings', { bearer: bearerTok })).status, 403);
      assert.equal((await anon.get('/api/admin/serials', { bearer: bearerTok })).status, 403);
      assert.equal((await cAdmin.patch('/api/admin/serial-settings', { scheme: 'global' }, { csrf: false })).status, 403);
      assert.equal(
        (await cAdmin.put('/api/admin/serial-scopes', { scope: 'N602AB', startNumber: 123 }, { csrf: false })).status,
        403,
      );
      assert.equal(
        (await cAdmin.post('/api/admin/serials/void', { scope: 'N602AB', number: 1, reason: 'Test' }, { csrf: false })).status,
        403,
      );

      // 503 when MFA_KEY is unconfigured
      const cfgNoKey = loadConfig({});
      const authNoKey = createAuthService({ repo, config: cfgNoKey });
      const srvNoKey = createServer({ config: cfgNoKey, registry, repo, authService: authNoKey, logger: silentLogger });
      await new Promise((resolve) => srvNoKey.listen(0, '127.0.0.1', resolve));
      const noKeyBase = `http://127.0.0.1:${srvNoKey.address().port}`;
      try {
        const c = createAuthClient(noKeyBase);
        assert.equal((await c.login(noMfaAdmin.email, 'admin-long-passphrase')).status, 200);
        const res = await c.get('/api/admin/serial-settings');
        assert.equal(res.status, 503);
        assert.equal((await res.json()).code, 'mfa_unconfigured');
        const resVoid = await c.post('/api/admin/serials/void', { scope: 'N602AB', number: 1, reason: 'Test' });
        assert.equal(resVoid.status, 503);
        assert.equal((await resVoid.json()).code, 'mfa_unconfigured');
      } finally {
        await new Promise((resolve) => srvNoKey.close(resolve));
      }
    });

    it('switches scheme between per-tail and global, sets START without moving backwards, and issues Form 1 serials cleanly', async () => {
      const cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin2.email, 'admin-long-passphrase', admin2.mfaSecret);

      const cPilot = createAuthClient(base);
      assert.equal((await cPilot.login(pilot.email, 'pilot-long-passphrase')).status, 200);

      // Seed a document scope DA to verify it is never exposed on /api/admin/serial-settings
      await repo.ensureSerialScope({ scope: 'DA', prefix: 'DA-', padding: 4, startNumber: 1 });
      await repo.allocateSerial({ scope: 'DA' });

      // Initial defaults
      const initRes = await cAdmin.get('/api/admin/serial-settings');
      assert.equal(initRes.status, 200);
      const initSettings = await initRes.json();
      assert.equal(initSettings.scheme, 'per-tail');
      assert.equal(initSettings.source, 'default');
      assert.deepEqual(initSettings.defaults.global, { prefix: '', padding: 6, startNumber: 1 });
      assert.equal(initSettings.scopes.some((s) => s.scope === 'DA'), false);

      // Effective form def reflects per-tail by default
      const formDefDefault = await (await cPilot.get('/api/forms/tech-log-form1')).json();
      assert.equal(formDefDefault.serial.scheme, 'per-tail');

      // Switch org scheme to global
      const swGlobal = await cAdmin.patch('/api/admin/serial-settings', { scheme: 'global' });
      assert.equal(swGlobal.status, 200);
      const globalSettings = await swGlobal.json();
      assert.equal(globalSettings.scheme, 'global');
      assert.equal(globalSettings.source, 'admin');

      const formDefGlobal = await (await cPilot.get('/api/forms/tech-log-form1')).json();
      assert.equal(formDefGlobal.serial.scheme, 'global');

      // Submitting Form 1 without a tail under global scheme succeeds and stamps plain sequential serial without leading space
      const { tail: _omittedTail, ...noTailValues } = form1Values();
      const firstGlobalSub = await cPilot.post('/api/forms/tech-log-form1/submit', {
        values: noTailValues,
        pin: '1234',
        intentConfirmed: true,
      });
      assert.equal(firstGlobalSub.status, 200);
      const firstGlobalBody = await firstGlobalSub.json();
      assert.equal(firstGlobalBody.serial, '000001');
      assert.ok((await pageContent(Buffer.from(firstGlobalBody.pdfBase64, 'base64'))).includes(hexText('000001')));

      // Raise global START to 123 with custom padding/prefix -> next global issue uses 000123
      const cfgGlobal = await cAdmin.put('/api/admin/serial-scopes', {
        scope: 'global',
        prefix: '',
        padding: 6,
        startNumber: 123,
      });
      assert.equal(cfgGlobal.status, 200);
      const cfgGlobalBody = await cfgGlobal.json();
      assert.equal(cfgGlobalBody.scope.scope, 'global');
      assert.equal(cfgGlobalBody.scope.nextNumber, 123);
      assert.equal(cfgGlobalBody.scope.nextFormatted, '000123');
      assert.equal(cfgGlobalBody.counterKept, false);

      const secondGlobalSub = await cPilot.post('/api/forms/tech-log-form1/submit', {
        values: form1Values(),
        pin: '1234',
        intentConfirmed: true,
      });
      assert.equal(secondGlobalSub.status, 200);
      assert.equal((await secondGlobalSub.json()).serial, '000123');

      // Switch back to per-tail and configure N602AB START 123 with prefix "2AB "
      const swTail = await cAdmin.patch('/api/admin/serial-settings', { scheme: 'per-tail' });
      assert.equal(swTail.status, 200);
      assert.equal((await swTail.json()).scheme, 'per-tail');

      const cfgTail = await cAdmin.put('/api/admin/serial-scopes', {
        scope: 'n602ab',
        prefix: '2AB ',
        padding: 6,
        startNumber: 123,
      });
      assert.equal(cfgTail.status, 200);
      const cfgTailBody = await cfgTail.json();
      assert.equal(cfgTailBody.scope.scope, 'N602AB');
      assert.equal(cfgTailBody.scope.prefix, '2AB ');
      assert.equal(cfgTailBody.scope.nextNumber, 123);
      assert.equal(cfgTailBody.scope.nextFormatted, '2AB 000123');
      assert.equal(cfgTailBody.counterKept, false);

      // First Form 1 for N602AB gets 2AB 000123
      const firstTailSub = await cPilot.post('/api/forms/tech-log-form1/submit', {
        values: { ...form1Values(), tail: 'N602AB' },
        pin: '1234',
        intentConfirmed: true,
      });
      assert.equal(firstTailSub.status, 200);
      assert.equal((await firstTailSub.json()).serial, '2AB 000123');

      // Void 2AB 000123 directly via repo to test voidCount summary in listSerialScopes
      await repo.voidSerial({ scope: 'N602AB', number: 123, reason: 'Spoiled test page', voidedBy: admin2.id });

      // Lowering N602AB START to 5 must NOT move nextNumber backwards (remains 124)
      const lowerRes = await cAdmin.put('/api/admin/serial-scopes', {
        scope: 'N602AB',
        prefix: '2AB ',
        padding: 6,
        startNumber: 5,
      });
      assert.equal(lowerRes.status, 200);
      const lowerBody = await lowerRes.json();
      assert.equal(lowerBody.counterKept, true);
      assert.equal(lowerBody.previousNextNumber, 124);
      assert.equal(lowerBody.scope.startNumber, 5);
      assert.equal(lowerBody.scope.nextNumber, 124);
      assert.equal(lowerBody.scope.nextFormatted, '2AB 000124');
      assert.equal(lowerBody.scope.issuedCount, 0);
      assert.equal(lowerBody.scope.voidCount, 1);

      const secondTailSub = await cPilot.post('/api/forms/tech-log-form1/submit', {
        values: { ...form1Values(), tail: 'N602AB' },
        pin: '1234',
        intentConfirmed: true,
      });
      assert.equal(secondTailSub.status, 200);
      assert.equal((await secondTailSub.json()).serial, '2AB 000124');

      // Raising N602AB START to 500 advances nextNumber to 500
      const raiseRes = await cAdmin.put('/api/admin/serial-scopes', {
        scope: 'N602AB',
        prefix: '2AB ',
        padding: 6,
        startNumber: 500,
      });
      assert.equal(raiseRes.status, 200);
      const raiseBody = await raiseRes.json();
      assert.equal(raiseBody.counterKept, false);
      assert.equal(raiseBody.scope.nextNumber, 500);
      assert.equal(raiseBody.scope.issuedCount, 1);
      assert.equal(raiseBody.scope.voidCount, 1);

      // Independent global scope remained unaffected
      const finalList = await (await cAdmin.get('/api/admin/serial-settings')).json();
      assert.equal(finalList.scopes[0].scope, 'global');
      assert.equal(finalList.scopes[0].nextNumber, 124);
      assert.equal(finalList.scopes[0].issuedCount, 2);
      assert.equal(finalList.scopes.some((s) => s.scope === 'DA'), false);

      // Validation errors
      assert.equal((await cAdmin.patch('/api/admin/serial-settings', { scheme: 'invalid' })).status, 400);
      const daErr = await cAdmin.put('/api/admin/serial-scopes', { scope: 'DA', prefix: 'DA-', padding: 4, startNumber: 1 });
      assert.equal(daErr.status, 400);
      assert.equal((await daErr.json()).code, 'reserved_scope');
      assert.equal((await cAdmin.put('/api/admin/serial-scopes', { scope: 'BAD TAIL', padding: 6, startNumber: 1 })).status, 400);
      assert.equal((await cAdmin.put('/api/admin/serial-scopes', { scope: 'N602AB', padding: 13, startNumber: 1 })).status, 400);
      assert.equal((await cAdmin.put('/api/admin/serial-scopes', { scope: 'N602AB', padding: 6, startNumber: -1 })).status, 400);
      assert.equal((await cAdmin.put('/api/admin/serial-scopes', { scope: 'N602AB', padding: '', startNumber: 1 })).status, 400);

      // Audit trail entries and hash-chain verification
      const schemeAudit = await repo.listAudit({ entityType: 'setting', entityId: 'org.serial' });
      assert.deepEqual(
        schemeAudit.map((a) => ({ scheme: a.details.scheme, previousScheme: a.details.previousScheme })),
        [
          { scheme: 'global', previousScheme: 'per-tail' },
          { scheme: 'per-tail', previousScheme: 'global' },
        ],
      );
      const verifyRes = await cAdmin.get('/api/audit/verify');
      assert.equal(verifyRes.status, 200);
      assert.equal((await verifyRes.json()).ok, true);
    });

    it('voids issued Form 1 and batch DA serials via API, updates records and manifests, and preserves audit integrity', async () => {
      const cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin3.email, 'admin-long-passphrase', admin3.mfaSecret);

      const cPilot = createAuthClient(base);
      assert.equal((await cPilot.login(pilot.email, 'pilot-long-passphrase')).status, 200);

      // Submit Form 1 for fresh tail N707VS
      const sub1Res = await cPilot.post('/api/forms/tech-log-form1/submit', {
        values: { ...form1Values(), tail: 'N707VS' },
        pin: '1234',
        intentConfirmed: true,
      });
      assert.equal(sub1Res.status, 200);
      const sub1 = await sub1Res.json();
      assert.equal(sub1.serial, '7VS 000001');

      // Validation errors
      assert.equal((await cAdmin.post('/api/admin/serials/void', { scope: 'N707VS', number: 1, reason: '   ' })).status, 400);
      assert.equal(
        (await cAdmin.post('/api/admin/serials/void', { scope: 'N707VS', number: 1, reason: 'x'.repeat(501) })).status,
        400,
      );
      assert.equal((await cAdmin.post('/api/admin/serials/void', { scope: 'BAD TAIL', number: 1, reason: 'test' })).status, 400);
      assert.equal((await cAdmin.post('/api/admin/serials/void', { scope: 'N707VS', number: -1, reason: 'test' })).status, 400);
      assert.equal((await cAdmin.get('/api/admin/serials?status=bogus')).status, 400);

      // Unknown serial -> 404
      assert.equal((await cAdmin.post('/api/admin/serials/void', { scope: 'N707VS', number: 999, reason: 'Missing' })).status, 404);

      // Void N707VS #1 -> 200, submission updated to void, audit recorded
      const voidRes = await cAdmin.post('/api/admin/serials/void', {
        scope: 'n707vs',
        number: 1,
        reason: '  Entered wrong flight date  ',
      });
      assert.equal(voidRes.status, 200);
      const voidBody = await voidRes.json();
      assert.equal(voidBody.serial.status, 'void');
      assert.equal(voidBody.serial.voidReason, 'Entered wrong flight date');
      assert.equal(voidBody.serial.voidedBy, admin3.id);
      assert.equal(voidBody.submission.id, sub1.submissionId);
      assert.equal(voidBody.submission.status, 'void');
      assert.equal(voidBody.submission.serialStatus, 'void');
      assert.equal(voidBody.submission.serialVoidReason, 'Entered wrong flight date');
      assert.ok(voidBody.submission.serialVoidedAt);
      const vScope = voidBody.settings.scopes.find((s) => s.scope === 'N707VS');
      assert.equal(vScope.issuedCount, 0);
      assert.equal(vScope.voidCount, 1);

      // Double void -> 409 already_void
      const doubleRes = await cAdmin.post('/api/admin/serials/void', {
        scope: 'N707VS',
        number: 1,
        reason: 'Again',
      });
      assert.equal(doubleRes.status, 409);
      assert.equal((await doubleRes.json()).code, 'already_void');

      // Record detail reflects voided submission, void reason, and submission.void audit; PDF still downloads
      const recDetail = await (await cPilot.get(`/api/records/${sub1.submissionId}`)).json();
      assert.equal(recDetail.record.status, 'void');
      assert.equal(recDetail.record.serialStatus, 'void');
      assert.equal(recDetail.record.serialVoidReason, 'Entered wrong flight date');
      assert.ok(recDetail.audit.some((a) => a.action === 'submission.void' && a.details.reason === 'Entered wrong flight date'));

      const recPdfRes = await cPilot.get(`/api/records/${sub1.submissionId}/pdf`);
      assert.equal(recPdfRes.status, 200);
      await recPdfRes.arrayBuffer();

      // Next Form 1 submission on N707VS never reuses #1 -> issues #2
      const sub2Res = await cPilot.post('/api/forms/tech-log-form1/submit', {
        values: { ...form1Values(), tail: 'N707VS' },
        pin: '1234',
        intentConfirmed: true,
      });
      assert.equal(sub2Res.status, 200);
      assert.equal((await sub2Res.json()).serial, '7VS 000002');

      // Batch signing: sign a DA letter and void its serial via /api/admin/serials/void
      assert.equal((await cPilot.post('/api/auth/verify-batch-pin', { pin: '1234', intentConfirmed: true })).status, 200);
      const batchRes = await cPilot.post('/api/batch/batches', { timezone: 'America/New_York' });
      assert.equal(batchRes.status, 201);
      const batch = (await batchRes.json()).batch;

      const letterBytes = await fakeLetterPdf({ pilot: 'A. Testpilot' });
      const uploadRes = await cPilot.req('POST', `/api/batch/batches/${batch.id}/documents?name=DutyLetter.pdf`, {
        body: letterBytes,
        headers: { 'Content-Type': 'application/pdf' },
      });
      assert.equal(uploadRes.status, 201);
      const doc = (await uploadRes.json()).document;

      assert.equal(
        (
          await cPilot.put(`/api/batch/batches/${batch.id}/signature`, {
            signerName: 'Line Pilot',
            signature: fakeSignaturePng(),
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await cPilot.put(`/api/batch/batches/${batch.id}/placement`, {
            placement: { page: 0, anchor: 'end', x: 0.12, y: 0.74, w: 0.3, h: 0.07 },
          })
        ).status,
        200,
      );

      const signDocRes = await cPilot.post(`/api/batch/batches/${batch.id}/documents/${doc.id}/sign`, {});
      assert.equal(signDocRes.status, 200);
      const signedDoc = (await signDocRes.json()).document;
      assert.equal(signedDoc.serialScope, 'DA');
      assert.equal(signedDoc.serialNumber, 2);
      assert.equal(signedDoc.serial, 'DA-0002');

      // Serial ledger includes DA-0002 (while /api/admin/serial-settings still hides DA)
      const ledgerDa = await (await cAdmin.get('/api/admin/serials?scope=DA')).json();
      assert.ok(ledgerDa.serials.some((s) => s.formatted === 'DA-0002' && s.batchDocumentFilename === 'DutyLetter.pdf'));
      assert.ok(ledgerDa.scopes.some((s) => s.scope === 'DA'));

      const voidDaRes = await cAdmin.post('/api/admin/serials/void', {
        scope: 'DA',
        number: 2,
        reason: 'Superseded letter',
      });
      assert.equal(voidDaRes.status, 200);
      assert.equal((await voidDaRes.json()).serial.status, 'void');

      // Single document download and batch ZIP handle the voided DA serial cleanly
      const dlSigned = await cPilot.get(`/api/batch/batches/${batch.id}/documents/${doc.id}/signed.pdf`);
      assert.equal(dlSigned.status, 200);
      assert.match(dlSigned.headers.get('content-disposition'), /filename="VOID_DutyLetter\.pdf"/);
      await dlSigned.arrayBuffer();

      const zipRes = await cPilot.get(`/api/batch/batches/${batch.id}/download.zip`);
      assert.equal(zipRes.status, 200);
      const entries = readZip(Buffer.from(await zipRes.arrayBuffer()));
      assert.deepEqual(entries.map((e) => e.name), ['VOID_DutyLetter.pdf', 'manifest.csv']);
      const manifestRows = parseCsv(entries[1].data.toString('utf8'));
      assert.equal(manifestRows[0].status, 'void');
      assert.equal(manifestRows[0].note, 'serial voided');
      assert.equal(manifestRows[0].voided_serials, 'DA-0002');

      // Audit chain remains valid end-to-end
      const finalVerify = await (await cAdmin.get('/api/audit/verify')).json();
      assert.equal(finalVerify.ok, true);
    });
  });
}
