import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { buildNavSections } from '../public/nav.js';
import { canContinueInstance, stageSignerHint } from '../public/logic.js';
import { canVoidSerial } from '../public/configure/configure-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const pub = (rel) => readFileSync(new URL('../public/' + rel, import.meta.url), 'utf8');
const baseRegistry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

describe('Wave 2A UI & Helper Contracts (#79, #80, #81)', () => {
  it('#79 removes aviation/letter-only wording from general UI HTML pages', () => {
    const pages = [
      'login.html',
      'index.html',
      'account.html',
      'batch/index.html',
      'delivery/index.html',
      'guest-links/index.html',
      'vault/form.html',
      'builder/index.html',
      'records/index.html',
      'configure/index.html',
    ].map(pub);
    const joined = pages.join('\n');
    for (const forbidden of [
      'Crew Authentication',
      'Crew Credentials',
      'AC 120-78A Immutable Archive',
      'AC 120-78A Signature Control',
      'PIN every letter',
      'Every letter',
      'Only this letter',
      'Flight Brief Sheet',
      'flight-brief-sheet',
      'my-flight-records',
      'Part 91 contract pilot',
      'one-off Part 91 trips',
    ]) {
      assert.equal(joined.includes(forbidden), false, `Found deprecated UI text: ${forbidden}`);
    }
  });

  it('#81 keeps agent invites, API tokens, workspace labels & audit verify in Configure, and Account export & Billing stub in Account', () => {
    const adminHtml = pub('admin/index.html');
    const adminJs = pub('admin/admin.js');
    const cfgHtml = pub('configure/index.html');
    const accountHtml = pub('account.html');

    assert.equal(adminHtml.includes('id="agent-invites"'), false);
    assert.equal(adminHtml.includes('id="api-tokens"'), false);
    assert.equal(adminJs.includes("location.replace('/configure/')"), true);

    for (const id of ['workspaceLabelsCard', 'agent-invites', 'api-tokens', 'auditVerifyCard', 'lblBatchTitle']) {
      assert.equal(cfgHtml.includes(`id="${id}"`), true, `Configure missing #${id}`);
    }
    for (const id of ['dataExportCard', 'downloadDataExportBtn', 'billingCard', 'billingPlanPill']) {
      assert.equal(accountHtml.includes(`id="${id}"`), true, `Account missing #${id}`);
    }
    assert.equal(accountHtml.includes('/configure/#agent-invites'), true);
    assert.equal(accountHtml.includes('/admin/#agent-invites'), false);
  });

  it('#80 removes role gating on Solo nav and client signing helpers while keeping Team role gating', () => {
    const soloViewerSections = buildNavSections({ role: 'viewer' }, { batch: true, logbook: true }, 'solo');
    assert.deepEqual(
      soloViewerSections.map((s) => s.label),
      ['Workspace', 'Form Studio', 'Administration'],
    );
    assert.deepEqual(
      soloViewerSections.find((s) => s.label === 'Administration').items.map((i) => i.id),
      ['configure'],
    );

    const teamViewerSections = buildNavSections({ role: 'viewer' }, { batch: true, logbook: true }, 'team');
    assert.deepEqual(
      teamViewerSections.map((s) => s.label),
      ['Workspace'],
    );
    assert.deepEqual(
      teamViewerSections[0].items.map((i) => i.id),
      ['forms', 'batch', 'records', 'logbook'],
    );

    const stage = { index: 0, roles: ['mechanic'] };
    assert.equal(stageSignerHint(stage, { role: 'viewer' }, [], { soloNoRoles: true }).canSign, true);
    assert.equal(stageSignerHint(stage, { role: 'viewer' }, [], { soloNoRoles: false }).canSign, false);

    assert.equal(canContinueInstance({ role: 'viewer' }, { soloNoRoles: true }), true);
    assert.equal(canContinueInstance({ role: 'viewer' }, { soloNoRoles: false }), false);

    assert.equal(canVoidSerial({ authenticated: true, plan: 'solo', user: { role: 'viewer' }, adminMfaWaived: true }), true);
    assert.equal(canVoidSerial({ authenticated: true, plan: 'team', user: { role: 'viewer' }, adminMfaWaived: false }), false);
  });
});

for (const backend of batchBackends()) {
  describe(`Wave 2A API & E2E (${backend.name})`, () => {
    let dir;

    before(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'r4f-wave2a-'));
    });

    after(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    async function makeStagedForm(subDirName) {
      const fdir = path.join(dir, subDirName, 'staged-wo');
      mkdirSync(fdir, { recursive: true });
      const pdf = await PDFDocument.create();
      pdf.addPage([612, 792]);
      writeFileSync(path.join(fdir, 'template.pdf'), await pdf.save());
      writeFileSync(
        path.join(fdir, 'form.json'),
        JSON.stringify({
          id: 'staged-wo',
          title: 'Staged Work Order',
          version: 1,
          template: 'template.pdf',
          retainPdf: false,
          fields: [
            { name: 'unit', label: 'Unit', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [50, 700, 120, 14], required: true },
            { name: 'sig1', label: 'sig1', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [50, 620, 120, 30] },
            { name: 'note', label: 'Note', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [50, 560, 200, 14], required: true },
            { name: 'sig2', label: 'sig2', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [50, 500, 120, 30] },
          ],
          stages: [
            { id: 'draft', title: 'Initial Intake', fields: ['unit', 'sig1'], signature: 'sig1', roles: ['pilot'], allowSameSigner: true },
            { id: 'close', title: 'Final Sign-Off', fields: ['note', 'sig2'], signature: 'sig2', roles: ['admin', 'mechanic'], allowSameSigner: true },
          ],
        }),
      );
      return loadRegistry(path.join(dir, subDirName));
    }

    it('Solo plan redirects /admin/, disables user/seat APIs, bypasses role gating, customizes labels, and exports data', async () => {
      const store = backend.create();
      const repo = await store.open();
      const customReg = await makeStagedForm(`solo-${backend.name}`);
      for (const f of baseRegistry.list()) await repo.upsertForm(f);
      for (const f of customReg.list()) await repo.upsertForm(f);

      const config = { ...loadConfig({ DRY_RUN: '1', R4F_PLAN: 'solo', MFA_KEY: TEST_MFA_KEY }), outDir: path.join(dir, `out-solo-${backend.name}`) };
      // Seed Solo user with role='viewer' to prove all role checks are ignored on Solo.
      await seedUser(repo, { email: 'solo@example.com', displayName: 'Solo Owner', role: 'viewer', password: 'solo-long-passphrase', pin: '1234' });
      const server = createServer({ config, registry: customReg, repo, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        for (const p of ['/admin', '/admin/', '/admin/index.html']) {
          const r = await fetch(`${base}${p}`, { redirect: 'manual' });
          assert.equal(r.status, 302, p);
          assert.equal(r.headers.get('location'), '/configure/', p);
        }
        const logicAsset = await fetch(`${base}/admin/admin-logic.js`);
        assert.equal(logicAsset.status, 200);
        await logicAsset.text();

        const c = createAuthClient(base);
        assert.equal((await c.login('solo@example.com', 'solo-long-passphrase')).status, 200);

        // Team-only user/seat endpoints return 404 solo_plan_unavailable
        const usersRes = await c.get('/api/admin/users');
        assert.equal(usersRes.status, 404);
        assert.equal((await usersRes.json()).code, 'solo_plan_unavailable');
        assert.equal((await c.get('/api/admin/settings')).status, 404);

        // Non-admin role on Solo still accesses Configure, Vault, Invites, Tokens, Audit Verify
        assert.equal((await c.get('/api/admin/org-settings')).status, 200);
        assert.equal((await c.get('/api/admin/agent-invites')).status, 200);
        assert.equal((await c.get('/api/admin/vault')).status, 200);
        assert.equal((await c.get('/api/audit/verify')).status, 200);

        // #79 custom workspace labels round-trip through org-settings & /api/auth/me
        const lblPut = await c.put('/api/admin/org-settings/labels', {
          batchEyebrow: 'Work Orders',
          batchTitle: 'Field Work Orders',
          batchDescription: 'Approve and bundle field service packets.',
        });
        assert.equal(lblPut.status, 200);
        const me = await (await c.get('/api/auth/me')).json();
        assert.equal(me.plan, 'solo');
        assert.equal(me.labels.batchEyebrow, 'Work Orders');
        assert.equal(me.labels.batchTitle, 'Field Work Orders');
        assert.equal(me.labels.batchDescription, 'Approve and bundle field service packets.');

        const lblClear = await c.put('/api/admin/org-settings/labels', { batchEyebrow: '', batchTitle: '', batchDescription: '' });
        assert.equal(lblClear.status, 200);
        const meDefault = await (await c.get('/api/auth/me')).json();
        assert.equal(meDefault.labels.batchTitle, 'Batch signing');

        // #80 multi-stage signing succeeds for role='viewer' on Solo even on roles=['admin','mechanic']
        const instRes = await c.post('/api/forms/staged-wo/instances', { values: { unit: 'UNIT-9', sig1: fakeSignaturePng() } });
        assert.equal(instRes.status, 201, await instRes.clone().text());
        const inst = (await instRes.json()).instance;
        const s1 = await c.post(`/api/forms/staged-wo/instances/${inst.id}/stages/draft/sign`, {
          values: { unit: 'UNIT-9', sig1: fakeSignaturePng() },
        });
        assert.equal(s1.status, 200, await s1.clone().text());
        const s2 = await c.post(`/api/forms/staged-wo/instances/${inst.id}/stages/close/sign`, {
          values: { note: 'Completed', sig2: fakeSignaturePng() },
        });
        assert.equal(s2.status, 200, await s2.clone().text());

        // #81 Account JSON export works for Solo human session and rejects bearer tokens
        const exportRes = await c.get('/api/account/export');
        assert.equal(exportRes.status, 200);
        assert.match(exportRes.headers.get('content-disposition'), /attachment; filename="r4f-data-export-.*\.json"/);
        const exportBody = await exportRes.json();
        assert.equal(exportBody.plan, 'solo');
        assert.equal(exportBody.account.email, 'solo@example.com');
        assert.equal('role' in exportBody.account, false);
        assert.ok(Array.isArray(exportBody.submissions) && exportBody.submissions.length >= 1);
        assert.equal(exportBody.auditChain.ok, true);

        const tokRes = await c.post('/api/admin/tokens', { name: 'Bot', userId: me.user.id, scopes: ['records:read'] });
        assert.equal(tokRes.status, 201);
        const { token } = await tokRes.json();
        const botExport = await createAuthClient(base).get('/api/account/export', { bearer: token });
        assert.equal(botExport.status, 403);
      } finally {
        await new Promise((resolve) => server.close(resolve));
        await repo.close();
        await store.dispose();
      }
    });

    it('Team plan keeps /admin/ active, enforces stage/route roles, and limits /api/account/export to admins', async () => {
      const store = backend.create();
      const repo = await store.open();
      const customReg = await makeStagedForm(`team-${backend.name}`);
      for (const f of baseRegistry.list()) await repo.upsertForm(f);
      for (const f of customReg.list()) await repo.upsertForm(f);

      const config = { ...loadConfig({ DRY_RUN: '1', R4F_PLAN: 'team', MFA_KEY: TEST_MFA_KEY }), outDir: path.join(dir, `out-team-${backend.name}`) };
      const admin = await seedMfaAdmin(repo, { email: 'team-admin@example.com', password: 'admin-long-passphrase', pin: '1234' });
      await seedUser(repo, { email: 'team-viewer@example.com', displayName: 'Team Viewer', role: 'viewer', password: 'viewer-long-passphrase' });
      const server = createServer({ config, registry: customReg, repo, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        const adminPage = await fetch(`${base}/admin/`, { redirect: 'manual' });
        assert.equal(adminPage.status, 200);
        await adminPage.text();

        const cViewer = createAuthClient(base);
        assert.equal((await cViewer.login('team-viewer@example.com', 'viewer-long-passphrase')).status, 200);
        const viewerExport = await cViewer.get('/api/account/export');
        assert.equal(viewerExport.status, 200);
        const viewerExportBody = await viewerExport.json();
        assert.equal('forms' in viewerExportBody, false);
        assert.equal('batches' in viewerExportBody, false);
        assert.equal('auditChain' in viewerExportBody, false);
        assert.equal(viewerExportBody.account.role, 'viewer');
        const viewerInst = await cViewer.post('/api/forms/staged-wo/instances', { values: { unit: 'UNIT-9' } });
        assert.equal(viewerInst.status, 403);

        const cAdmin = createAuthClient(base);
        await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret);
        assert.equal((await cAdmin.get('/api/admin/users')).status, 200);
        const adminExport = await cAdmin.get('/api/account/export');
        assert.equal(adminExport.status, 200);
        const adminExportBody = await adminExport.json();
        assert.equal(adminExportBody.plan, 'team');
        assert.equal(adminExportBody.auditChain.ok, true);
      } finally {
        await new Promise((resolve) => server.close(resolve));
        await repo.close();
        await store.dispose();
      }
    });
  });
}
