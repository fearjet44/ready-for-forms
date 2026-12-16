import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import {
  filterVaultCatalog,
  validateFormSerialPolicyInput,
  validateSerialLineInput,
} from '../public/vault/vault-logic.js';
import { validateVoidSerialInput } from '../public/configure/configure-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const REAL_FORMS_DIR = new URL('../forms/', import.meta.url).pathname;

async function makeBlankPdf({ width = 612, height = 792 } = {}) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([width, height]);
  return Buffer.from(await doc.save());
}

function mxReportValues(overrides = {}) {
  return {
    operatorName: 'Testflight Aviation LLC',
    operatorCertificate: 'OpSpec D095 / 135-TEST-01',
    tail: 'N123AB',
    makeModel: 'CL-600-2B16 (604)',
    aircraftSerial: '5501',
    station: 'KAPA',
    discoveredDate: '2026-12-03',
    discoveredTime: '07:40',
    phasePreflight: true,
    ataChapter: '34-41',
    discrepancy: 'Weather radar WX FAIL on both MFDs during preflight self-test.',
    reporterName: 'A. Testpilot',
    reporterCertificate: 'ATP 3999001',
    picNotified: true,
    reporterSignature: fakeSignaturePng(),
    ...overrides,
  };
}

describe('Vault & Per-Form Control UI hardening and pure logic helpers', () => {
  it('hardens /vault/index.html, /vault/form.html, /vault/vault.js, and /vault/form-control.js', async () => {
    const [vaultHtml, vaultJs, formHtml, formJs, navJs] = await Promise.all([
      readFile(new URL('../public/vault/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/vault/vault.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/vault/form.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/vault/form-control.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/nav.js', import.meta.url), 'utf8'),
    ]);

    assert.match(navJs, /id:\s*'vault'[^}]*href:\s*'\/vault\/'/);

    for (const html of [vaultHtml, formHtml]) {
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
      assert.match(html, /<dialog[^>]*id="vaultConfirmModal"[^>]*\baria-labelledby="vaultModalTitle"/);
      assert.doesNotMatch(html, /<dialog[^>]*id="vaultConfirmModal"[^>]*\bopen\b/);
      assert.match(html, /id="vaultModalMsg"[^>]*\baria-live="assertive"/);
    }

    for (const id of ['vaultQuery', 'vaultStatusFilter', 'vaultOriginFilter']) {
      assert.match(vaultHtml, new RegExp(`<(?:input|select)[^>]*id="${id}"[^>]*\\bdisabled\\b`));
    }
    for (const id of [
      'toggleFormActiveBtn',
      'modeSingle',
      'modeLines',
      'modeNone',
      'savePolicyBtn',
      'lineKey',
      'saveLineBtn',
      'ledgerLineFilter',
      'ledgerSearchBtn',
    ]) {
      assert.match(formHtml, new RegExp(`<(?:input|select|button)[^>]*id="${id}"[^>]*\\bdisabled\\b`));
    }

    assert.doesNotMatch(vaultJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.doesNotMatch(formJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.ok(vaultJs.indexOf("$('vaultFilterForm').addEventListener('submit'") < vaultJs.indexOf('void init();'));
    assert.ok(vaultJs.indexOf("$('vaultConfirmForm').addEventListener('submit'") < vaultJs.indexOf('void init();'));
    for (const fId of ['serialPolicyForm', 'serialLineForm', 'ledgerFilterForm', 'voidModalForm', 'vaultConfirmForm']) {
      assert.ok(formJs.indexOf(`$('${fId}').addEventListener('submit'`) < formJs.indexOf('void init();'), `${fId} bound synchronously`);
    }
  });

  it('validates Vault filters, per-form serial policies, serial lines, and composite void scopes', () => {
    const sample = [
      { id: 'a', title: 'Tech Log', active: true, origin: 'bundled', status: 'configured', category: 'Flight' },
      { id: 'b', title: 'Patient Intake', active: false, origin: 'custom', status: 'configured', category: 'Clinic' },
      { id: 'c', title: 'Blank Sheet', active: false, origin: 'custom', status: 'staged', category: 'Custom' },
    ];
    assert.deepEqual(filterVaultCatalog(sample, { status: 'active' }).map((x) => x.id), ['a']);
    assert.deepEqual(filterVaultCatalog(sample, { status: 'inactive' }).map((x) => x.id), ['b']);
    assert.deepEqual(filterVaultCatalog(sample, { status: 'staged' }).map((x) => x.id), ['c']);
    assert.deepEqual(filterVaultCatalog(sample, { origin: 'custom', query: 'intake' }).map((x) => x.id), ['b']);

    assert.equal(validateSerialLineInput({ lineKey: 'default', padding: 4, startNumber: 1 }).ok, false);
    assert.equal(validateSerialLineInput({ lineKey: 'bad key', padding: 4, startNumber: 1 }).ok, false);
    assert.deepEqual(
      validateSerialLineInput({ lineKey: 'dr-smith', label: 'Dr. Alice Smith', prefix: 'SM-', padding: 4, startNumber: 100 }),
      {
        ok: true,
        value: { lineKey: 'DR-SMITH', label: 'Dr. Alice Smith', prefix: 'SM-', padding: 4, startNumber: 100, active: true },
      },
    );

    const policyOk = validateFormSerialPolicyInput({
      mode: 'lines',
      lines: { lineSource: 'picker', scopeLabel: 'Physician', prefixTemplate: '{value:3}-', padding: 4, startNumber: 1 },
    });
    assert.equal(policyOk.ok, true);
    assert.equal(policyOk.value.lines.allowAdHocLines, false);

    assert.equal(
      validateFormSerialPolicyInput({
        mode: 'lines',
        lines: { lineSource: 'field', scopeField: 'missing', padding: 4, startNumber: 1 },
        availableFieldNames: ['tail'],
      }).ok,
      false,
    );

    assert.deepEqual(
      validateVoidSerialInput({ scope: 'patient-intake:DR-SMITH', number: 100, reason: 'Spoiled form' }),
      { ok: true, value: { scope: 'patient-intake:DR-SMITH', number: 100, reason: 'Spoiled form' } },
    );
  });
});

for (const backend of batchBackends()) {
  describe(`Forms Vault API, DB persistence, and activation guards (${backend.name})`, () => {
    let store;
    let repo;
    let registry;
    let tmpFormsDir;
    let emptyFormsDir;
    let outDir;
    let server;
    let base;
    let adminC;
    let pilotC;
    let adminUser;
    let mechUser;

    before(async () => {
      tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-vault-forms-'));
      emptyFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-vault-empty-'));
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-vault-out-'));
      cpSync(REAL_FORMS_DIR, tmpFormsDir, { recursive: true });

      store = backend.create();
      repo = await store.open();
      const config = loadConfig({ DRY_RUN: '1', OUT_DIR: outDir, MFA_KEY: TEST_MFA_KEY, FORMS_DIR: tmpFormsDir });
      registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo });
      const authService = createAuthService({ repo, config });
      server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      base = `http://127.0.0.1:${server.address().port}`;

      adminUser = await seedMfaAdmin(repo, { email: 'vault-admin@example.com', pin: '1234' });
      await seedUser(repo, { email: 'vault-pilot@example.com', displayName: 'Vault Pilot', role: 'pilot', pin: '1234' });
      mechUser = await seedUser(repo, { email: 'vault-mech@example.com', displayName: 'Vault Mech', role: 'mechanic', pin: '1234' });

      adminC = createAuthClient(base);
      await loginAdminWithMfa(adminC, adminUser.email, 'admin-long-passphrase', adminUser.mfaSecret);
      pilotC = createAuthClient(base);
      await pilotC.login('vault-pilot@example.com', 'long-test-passphrase');
    });

    after(async () => {
      await new Promise((r) => server.close(r));
      await repo.close();
      await store.dispose();
      rmSync(tmpFormsDir, { recursive: true, force: true });
      rmSync(emptyFormsDir, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    });

    it('enforces Admin MFA, CSRF, and non-token access on /api/admin/vault*', async () => {
      const anon = createAuthClient(base);
      assert.equal((await anon.get('/api/admin/vault')).status, 401);
      assert.equal((await pilotC.get('/api/admin/vault')).status, 403);
      assert.equal((await pilotC.post('/api/admin/vault/forms/cdc-attachment-a/deactivate', {})).status, 403);
      assert.equal((await adminC.post('/api/admin/vault/forms/cdc-attachment-a/deactivate', {}, { csrf: false })).status, 403);

      const tokRes = await adminC.post('/api/admin/tokens', {
        userId: adminUser.id,
        name: 'Vault Bot',
        scopes: ['forms:read'],
      });
      const { token } = await tokRes.json();
      assert.equal((await anon.get('/api/admin/vault', { bearer: token })).status, 403);
    });

    it('ships bundled forms inactive by default, persists custom Builder forms in DB across restarts, and enforces activation gates', async () => {
      // Shipped forms start inactive by default (#58); activate them for the Vault workflow checks below
      const initialPublic = await (await pilotC.get('/api/forms')).json();
      assert.deepEqual(initialPublic.forms, []);

      for (const id of ['tech-log-form1', 'aircraft-release', 'mx-discrepancy-mel', 'cdc-attachment-a']) {
        assert.equal((await adminC.post(`/api/admin/vault/forms/${id}/activate`, {})).status, 200);
      }
      const afterAct = await (await pilotC.get('/api/forms')).json();
      assert.deepEqual(
        afterAct.forms.map((f) => f.id),
        ['aircraft-release', 'cdc-attachment-a', 'mx-discrepancy-mel', 'tech-log-form1'],
      );

      // Upload and save a custom form in Builder
      const blankPdf = await makeBlankPdf();
      const up = await adminC.req('POST', '/api/admin/forms?id=clinic-consent&title=Clinic%20Consent', {
        body: blankPdf,
        headers: { 'Content-Type': 'application/pdf' },
      });
      assert.equal(up.status, 201);
      const staged = await up.json();

      const def = structuredClone(staged.def);
      def.category = 'Healthcare';
      def.signing = { field: 'patient_sig', requirePin: true, intent: 'I consent.' };
      def.fields.push(
        { name: 'patient_name', label: 'Patient Name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 680, 200, 20], required: true },
        { name: 'patient_sig', label: 'Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [60, 120, 200, 50] },
      );
      def.serial = { stamp: { page: 0, rect: [430, 740, 140, 22] } };

      const saveRes = await adminC.put('/api/admin/forms/clinic-consent', { def });
      assert.equal(saveRes.status, 200);
      assert.equal((await saveRes.json()).active, false);

      // Inactive custom form is in Vault catalog but NOT in /api/forms, and refuses new submissions (403)
      const vaultBefore = await (await adminC.get('/api/admin/vault')).json();
      const customEntry = vaultBefore.catalog.find((f) => f.id === 'clinic-consent');
      assert.equal(customEntry.active, false);
      assert.equal(customEntry.origin, 'custom');
      assert.equal(customEntry.category, 'Healthcare');

      const pubFormsBefore = await (await pilotC.get('/api/forms')).json();
      assert.equal(pubFormsBefore.forms.some((f) => f.id === 'clinic-consent'), false);
      const blockedSub = await pilotC.post('/api/forms/clinic-consent/submit', {
        values: { patient_name: 'Jane Testpatient', patient_sig: fakeSignaturePng() },
        pin: '1234',
        intentConfirmed: true,
      });
      assert.equal(blockedSub.status, 403);
      assert.equal((await blockedSub.json()).code, 'form_inactive');

      // Activate in Vault -> appears on /api/forms
      const actRes = await adminC.post('/api/admin/vault/forms/clinic-consent/activate', {});
      assert.equal(actRes.status, 200);
      assert.ok((await (await pilotC.get('/api/forms')).json()).forms.some((f) => f.id === 'clinic-consent'));

      // Simulate container rebuild / ephemeral disk wipe: load registry from an EMPTY formsDir + hydrateFromRepo(repo)
      const freshRegistry = loadRegistry(emptyFormsDir);
      assert.deepEqual(freshRegistry.ids(), []);
      await freshRegistry.hydrateFromRepo(repo);
      assert.ok(freshRegistry.has('clinic-consent'), 'custom form hydrated purely from DB after restart');
      assert.equal(freshRegistry.isActive('clinic-consent'), true);
      assert.equal(freshRegistry.get('clinic-consent').def.fields.length, 2);

      // Deactivating a form preserves open in-progress instances and /records/ while blocking new drafts
      const mechC = createAuthClient(base);
      await mechC.login(mechUser.email, 'long-test-passphrase');
      const mxCreate = await pilotC.post('/api/forms/mx-discrepancy-mel/instances', {
        values: mxReportValues({ tail: 'N123AB' }),
        sign: true,
        pin: '1234',
        intentConfirmed: true,
      });
      assert.equal(mxCreate.status, 200);
      const mxId = (await mxCreate.json()).instance.id;

      const deactMx = await adminC.post('/api/admin/vault/forms/mx-discrepancy-mel/deactivate', {});
      assert.equal(deactMx.status, 200);

      // New draft blocked (403 form_inactive)
      const newMxBlocked = await pilotC.post('/api/forms/mx-discrepancy-mel/instances', {
        values: { tail: 'N123AB' },
      });
      assert.equal(newMxBlocked.status, 403);

      // Existing open instance can still complete signing/skipping
      const contMx = await mechC.post(`/api/forms/mx-discrepancy-mel/instances/${mxId}/stages/defer/skip`, {
        values: { notDeferred: true },
        pin: '1234',
      });
      assert.equal(contMx.status, 200);

      // Records filter with ?includeInactive=1 still includes mx-discrepancy-mel
      const recForms = await (await pilotC.get('/api/forms?includeInactive=1')).json();
      assert.ok(recForms.forms.some((f) => f.id === 'mx-discrepancy-mel' && f.active === false));
      const recList = await (await pilotC.get('/api/records?formId=mx-discrepancy-mel')).json();
      assert.equal(recList.records.length, 1);

      // Linked-form dependency guards: deactivating tech-log-form1 requires cascade while aircraft-release is active
      const deactParentBlocked = await adminC.post('/api/admin/vault/forms/tech-log-form1/deactivate', {});
      assert.equal(deactParentBlocked.status, 409);
      assert.equal((await deactParentBlocked.json()).code, 'active_linked_children');

      const deactCascade = await adminC.post('/api/admin/vault/forms/tech-log-form1/deactivate', { cascade: true });
      assert.equal(deactCascade.status, 200);
      assert.equal(registry.isActive('tech-log-form1'), false);
      assert.equal(registry.isActive('aircraft-release'), false);

      // Activating aircraft-release while tech-log-form1 is inactive requires includeParent
      const actChildBlocked = await adminC.post('/api/admin/vault/forms/aircraft-release/activate', {});
      assert.equal(actChildBlocked.status, 409);
      assert.equal((await actChildBlocked.json()).code, 'parent_form_inactive');

      const actBoth = await adminC.post('/api/admin/vault/forms/aircraft-release/activate', { includeParent: true });
      assert.equal(actBoth.status, 200);
      assert.equal(registry.isActive('tech-log-form1'), true);
      assert.equal(registry.isActive('aircraft-release'), true);

      // Audit chain remains intact
      assert.equal((await (await adminC.get('/api/audit/verify')).json()).ok, true);
    });
  });
}
