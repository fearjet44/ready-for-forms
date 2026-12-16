import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { totpAt } from '../src/auth/mfa.js';
import { loadConfig } from '../src/config.js';
import { generateBlankTemplatePdf, importOperatorForm } from '../src/forms/builder-service.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import { isGenericFieldName, slugifyFormIdFromTitle } from '../public/builder/builder-logic.js';
import { batchBackends } from './batch/backends.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';
import { fakeSignaturePng } from './fixtures/values.js';

async function makeBlankPdf() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([612, 792]);
  return Buffer.from(await doc.save());
}

describe('Wave B pure helpers & Builder UI contracts (#49)', () => {
  it('generateBlankTemplatePdf builds Letter, Legal landscape, and multi-page A4 templates and rejects invalid inputs', async () => {
    const letter = await generateBlankTemplatePdf({ pageSize: 'letter', orientation: 'portrait', pages: 1, title: 'Inspection Sheet' });
    const d1 = await PDFDocument.load(letter);
    assert.equal(d1.getPageCount(), 1);
    assert.deepEqual(Object.values(d1.getPage(0).getSize()), [612, 792]);

    const legalLand = await generateBlankTemplatePdf({ pageSize: 'legal', orientation: 'landscape', pages: 1, includeHeader: false });
    const d2 = await PDFDocument.load(legalLand);
    assert.equal(d2.getPageCount(), 1);
    assert.deepEqual(Object.values(d2.getPage(0).getSize()), [1008, 612]);

    const a4Multi = await generateBlankTemplatePdf({ pageSize: 'a4', orientation: 'portrait', pages: 3, title: 'Multi-Page Form' });
    const d3 = await PDFDocument.load(a4Multi);
    assert.equal(d3.getPageCount(), 3);
    assert.ok(Math.abs(d3.getPage(0).getSize().width - 595.28) < 0.1);

    await assert.rejects(() => generateBlankTemplatePdf({ pageSize: 'tabloid' }), /Page size/);
    await assert.rejects(() => generateBlankTemplatePdf({ orientation: 'diagonal' }), /Orientation/);
    await assert.rejects(() => generateBlankTemplatePdf({ pages: 11 }), /Page count/);
  });

  it('slugifyFormIdFromTitle and isGenericFieldName work cleanly', () => {
    assert.equal(slugifyFormIdFromTitle('Equipment Sign-Off (v2)!'), 'equipment-sign-off-v2');
    assert.equal(slugifyFormIdFromTitle('  Operating Agreement  '), 'operating-agreement');
    assert.equal(isGenericFieldName('text'), true);
    assert.equal(isGenericFieldName('date_2'), true);
    assert.equal(isGenericFieldName('signature'), true);
    assert.equal(isGenericFieldName('data_field_3'), true);
    assert.equal(isGenericFieldName('company_name'), false);
    assert.equal(isGenericFieldName('leg1_dep'), false);
  });

  it('Builder HTML and JS expose New Blank Form, label focus/auto-slug, single Save, and moved Export JSON (#49, #65)', async () => {
    const html = await readFile(new URL('../public/builder/index.html', import.meta.url), 'utf8');
    const js = await readFile(new URL('../public/builder/builder.js', import.meta.url), 'utf8');
    assert.match(html, /id="newBlankFormBtn"/);
    assert.match(html, /<dialog[^>]*id="blankFormModal"[^>]*aria-labelledby="blankModalTitle"/);
    assert.doesNotMatch(html, /<dialog[^>]*id="blankFormModal"[^>]*\bopen\b/);
    assert.doesNotMatch(html, /id="savePublishFormBtn"/);
    assert.match(html, /id="saveFormBtn"[^>]*>Save</);
    assert.match(js, /focusInspectorLabel\(\)/);
    assert.match(js, /isGenericFieldName\(/);
    assert.match(js, /\/api\/admin\/forms\/blank/);
    assert.match(js, /saveCurrentForm\(\)/);
  });
});

describe('CLI scripts/operator.mjs import-form + audit verification (#43)', () => {
  it('imports pre-claim DFY form via CLI, refuses duplicate without --replace, supports --replace --activate, and keeps audit chain valid', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'r4f-op-import-'));
    try {
      const dbPath = path.join(tmp, 'r4f.sqlite');
      const formsDir = path.join(tmp, 'forms');
      const pdfPath = path.join(tmp, 'dfy-template.pdf');
      const defPath = path.join(tmp, 'dfy-form.json');

      const pdfBytes = await makeBlankPdf();
      writeFileSync(pdfPath, pdfBytes);
      writeFileSync(
        defPath,
        JSON.stringify({
          id: 'dfy-operating-agreement',
          title: 'Operating Agreement',
          version: 1,
          template: 'template.pdf',
          sections: [{ id: 'main', title: 'Agreement' }],
          fields: [
            { name: 'member_name', label: 'Member Name', type: 'input', widget: 'text', source: 'overlay', section: 'main', page: 0, rect: [60, 680, 220, 20], required: true },
            { name: 'member_sig', label: 'Member Signature', type: 'input', widget: 'signature', source: 'overlay', section: 'main', page: 0, rect: [60, 120, 200, 50] },
          ],
        }),
      );

      const env = { ...process.env, DATABASE_URL: '', DB_PATH: dbPath, FORMS_DIR: formsDir };
      const opScript = new URL('../scripts/operator.mjs', import.meta.url).pathname;
      const verifyScript = new URL('../scripts/verify-audit.mjs', import.meta.url).pathname;

      // 1. Pre-claim import succeeds as inactive by default
      const run1 = spawnSync(
        process.execPath,
        [opScript, 'import-form', '--def', defPath, '--pdf', pdfPath, '--category', 'Legal', '--reason', 'DFY initial onboarding'],
        { env, encoding: 'utf8' },
      );
      assert.equal(run1.status, 0, run1.stderr);
      const out1 = JSON.parse(run1.stdout);
      assert.equal(out1.ok, true);
      assert.equal(out1.command, 'import-form');
      assert.equal(out1.form.id, 'dfy-operating-agreement');
      assert.equal(out1.form.active, false);
      assert.equal(out1.form.category, 'Legal');
      assert.equal(out1.form.signing?.field, 'member_sig');

      // 2. Duplicate import without --replace is refused
      const runDup = spawnSync(process.execPath, [opScript, 'import-form', '--def', defPath, '--pdf', pdfPath], {
        env,
        encoding: 'utf8',
      });
      assert.notEqual(runDup.status, 0);
      assert.match(runDup.stderr, /already exists/);

      // 3. Import with --replace --activate succeeds and activates
      const runReplace = spawnSync(
        process.execPath,
        [opScript, 'import-form', '--def', defPath, '--pdf', pdfPath, '--replace', '--activate'],
        { env, encoding: 'utf8' },
      );
      assert.equal(runReplace.status, 0, runReplace.stderr);
      const outReplace = JSON.parse(runReplace.stdout);
      assert.equal(outReplace.form.replaced, true);
      assert.equal(outReplace.form.active, true);

      // 4. Audit chain verifies cleanly via scripts/verify-audit.mjs
      const runVerify = spawnSync(process.execPath, [verifyScript], { env, encoding: 'utf8' });
      assert.equal(runVerify.status, 0, runVerify.stderr || runVerify.stdout);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

for (const backend of batchBackends()) {
  describe(`Wave B end-to-end API behavior (${backend.name})`, () => {
    it('supports pre-claim operator import, admin claim, live pickup without restart, and publish (#43)', async () => {
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-waveb-import-'));
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 14, 16, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: 'true', FORMS_DIR: tmpFormsDir });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: true });
      const authService = createAuthService({ repo, config, clock });

      // Start the live HTTP server BEFORE the operator imports any DFY form
      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        // 1. Out-of-band operator imports a DFY form while 0 users exist and server is already running
        const pdfBytes = await makeBlankPdf();
        const imported = await importOperatorForm({
          repo,
          formsDir: tmpFormsDir,
          templateBytes: pdfBytes,
          category: 'Legal',
          def: {
            id: 'dfy-nda',
            title: 'Mutual NDA',
            version: 1,
            template: 'template.pdf',
            sections: [{ id: 'general', title: 'Parties' }],
            fields: [
              { name: 'party_name', label: 'Party Name', type: 'input', widget: 'text', source: 'overlay', section: 'general', page: 0, rect: [60, 680, 220, 20], required: true },
              { name: 'party_sig', label: 'Signature', type: 'input', widget: 'signature', source: 'overlay', section: 'general', page: 0, rect: [60, 120, 200, 50] },
            ],
          },
        });
        assert.equal(imported.active, false);

        // Duplicate import without replace fails with 409
        await assert.rejects(
          () =>
            importOperatorForm({
              repo,
              formsDir: tmpFormsDir,
              templateBytes: pdfBytes,
              def: { id: 'dfy-nda', title: 'Mutual NDA', version: 1, template: 'template.pdf', fields: [] },
            }),
          (err) => err.status === 409 && err.code === 'form_exists',
        );

        // 2. Workspace is STILL unclaimed (0 users) -> admin claims initial seat & enrolls MFA
        const adminC = createAuthClient(base);
        const me0 = await (await adminC.get('/api/auth/me')).json();
        assert.equal(me0.setupRequired, true);

        const claimRes = await adminC.post('/api/auth/claim-admin', {
          email: 'owner@example.com',
          displayName: 'Workspace Owner',
          password: 'very-long-owner-password',
          pin: '2468',
        });
        assert.equal(claimRes.status, 201);

        const started = await (await adminC.post('/api/auth/mfa/enroll/start', { currentPassword: 'very-long-owner-password' })).json();
        const totp = totpAt(started.secret, Math.floor(nowMs / 30_000));
        assert.equal((await adminC.post('/api/auth/mfa/enroll/confirm', { code: totp })).status, 200);

        // Create a pilot user to verify inactive DFY forms stay hidden from non-admins
        const pilot = await seedUser(repo, { email: 'pilot-dfy@example.com', displayName: 'Crew Pilot', role: 'pilot', pin: '1357' });
        const pilotC = createAuthClient(base);
        assert.equal((await pilotC.login(pilot.email, 'long-test-passphrase')).status, 200);

        // 3. WITHOUT restarting the server, Vault & Builder immediately pick up the imported form as INACTIVE
        const vaultBefore = await (await adminC.get('/api/admin/vault')).json();
        const ndaVault = vaultBefore.catalog.find((f) => f.id === 'dfy-nda');
        assert.ok(ndaVault, 'imported form appears in Vault without restart');
        assert.equal(ndaVault.active, false);
        assert.equal(ndaVault.category, 'Legal');

        const builderForms = await (await adminC.get('/api/admin/forms')).json();
        assert.ok(builderForms.forms.some((f) => f.id === 'dfy-nda'), 'imported form appears in Builder without restart');

        // Hidden from pilot's /api/forms while inactive
        const pilotFormsBefore = await (await pilotC.get('/api/forms')).json();
        assert.equal(pilotFormsBefore.forms.some((f) => f.id === 'dfy-nda'), false);

        // 4. Publishing makes it visible and signable right away
        assert.equal((await adminC.post('/api/admin/vault/forms/dfy-nda/activate', {})).status, 200);
        const pilotFormsAfter = await (await pilotC.get('/api/forms')).json();
        assert.equal(pilotFormsAfter.forms.some((f) => f.id === 'dfy-nda'), true);

        const subRes = await pilotC.post('/api/forms/dfy-nda/submit', {
          values: { party_name: 'Acme Aviation', party_sig: fakeSignaturePng() },
          intentConfirmed: true,
          pin: '1357',
        });
        assert.equal(subRes.status, 200);

        // 5. Out-of-band import with activate: true is picked up live by /api/forms with no restart
        await importOperatorForm({
          repo,
          formsDir: tmpFormsDir,
          templateBytes: pdfBytes,
          activate: true,
          def: {
            id: 'dfy-live-approved',
            title: 'Approved Checklist',
            version: 1,
            template: 'template.pdf',
            fields: [{ name: 'item', label: 'Item', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 680, 200, 20] }],
          },
        });
        const liveForms = await (await pilotC.get('/api/forms')).json();
        assert.equal(liveForms.forms.some((f) => f.id === 'dfy-live-approved'), true);

        // Audit chain remains valid with form.imported entries
        const chain = await repo.verifyAuditChain();
        assert.equal(chain.ok, true);
        const audits = await repo.listAudit({ entityType: 'form', limit: 20 });
        assert.ok(audits.some((a) => a.action === 'form.imported' && a.entityId === 'dfy-nda' && a.actorUserId === null));
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });

    it('creates a blank PDF form from scratch, saves as inactive draft, and publishes from Vault (#49, #66)', async () => {
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-waveb-blank-'));
      const store = backend.create();
      const repo = await store.open();
      const nowMs = Date.UTC(2026, 11, 14, 16, 30, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: 'true', FORMS_DIR: tmpFormsDir });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: true });
      const authService = createAuthService({ repo, config, clock });
      const admin = await seedMfaAdmin(repo, { email: 'blank-admin@example.com', displayName: 'Blank Admin', pin: '1234' });
      const pilot = await seedUser(repo, { email: 'blank-pilot@example.com', displayName: 'Blank Signer', role: 'pilot', pin: '4321' });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const adminC = createAuthClient(base);
        await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);
        const pilotC = createAuthClient(base);
        assert.equal((await pilotC.login(pilot.email, 'long-test-passphrase')).status, 200);

        // Create blank 2-page form without uploading a PDF
        const createRes = await adminC.post('/api/admin/forms/blank', {
          id: 'equipment-signoff',
          title: 'Equipment Sign-Off',
          pageSize: 'letter',
          orientation: 'portrait',
          pages: 2,
          includeHeader: true,
        });
        assert.equal(createRes.status, 201);
        const staged = await createRes.json();
        assert.equal(staged.templateInfo.pageCount, 2);
        assert.equal(staged.def.title, 'Equipment Sign-Off');
        assert.equal(staged.status, 'staged');

        // Place fields and Save (inactive draft) then publish from Vault
        const def = structuredClone(staged.def);
        def.fields.push(
          { name: 'equipment_id', label: 'Equipment ID', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 680, 220, 20], required: true },
          { name: 'inspector_sig', label: 'Inspector Signature', type: 'input', widget: 'signature', source: 'overlay', page: 1, rect: [60, 120, 200, 50] },
        );
        const saveRes = await adminC.put('/api/admin/forms/equipment-signoff', { def });
        assert.equal(saveRes.status, 200);
        const saveJson = await saveRes.json();
        assert.equal(saveJson.saved, true);
        assert.equal(saveJson.active, false);
        assert.equal(saveJson.def.signing?.field, 'inspector_sig');

        const pubRes = await adminC.post('/api/admin/vault/forms/equipment-signoff/publish', { mode: 'new' });
        assert.equal(pubRes.status, 200);
        const pubJson = await pubRes.json();
        assert.equal(pubJson.form.active, true);

        // Immediately live for pilots on /api/forms and signable with PIN
        const formsRes = await (await pilotC.get('/api/forms')).json();
        assert.equal(formsRes.forms.some((f) => f.id === 'equipment-signoff'), true);

        const subRes = await pilotC.post('/api/forms/equipment-signoff/submit', {
          values: { equipment_id: 'GPU-07', inspector_sig: fakeSignaturePng() },
          intentConfirmed: true,
          pin: '4321',
        });
        assert.equal(subRes.status, 200);
        const subJson = await subRes.json();
        const { record } = await (await pilotC.get(`/api/records/${subJson.submissionId}`)).json();
        assert.equal(record.signerName, 'Blank Signer');
        assert.match(record.signatureSha256 || '', /^[0-9a-f]{64}$/);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });
  });
}
