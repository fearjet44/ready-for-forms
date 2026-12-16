import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import {
  DEFAULT_WORKSPACE_ROLES,
  isSignCapableRole,
  isValidRoleSlug,
  normalizeRoleSlug,
  selfRegistrationRoleSlugs,
  signCapableRoleSlugs,
  slugifyRoleLabel,
  SYSTEM_ROLES,
  validateRoleLabel,
} from '../src/auth/roles.js';
import { createBotActions } from '../src/bot/actions.js';
import { createBotApp } from '../src/bot/routes.js';
import { createBatchService } from '../src/batch/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { buildNavSections } from '../public/nav.js';
import { canContinueInstance, stageSignerHint } from '../public/logic.js';
import { validateStageRolesInput } from '../public/configure/configure-logic.js';
import {
  slugifyRoleLabel as uiSlugifyRoleLabel,
  validateCreateRoleInput,
  validateCreateUserInput,
  validateSelfRegistrationSettingsInput,
  validateUpdateRoleInput,
} from '../public/admin/admin-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const pub = (rel) => readFileSync(new URL('../public/' + rel, import.meta.url), 'utf8');
const baseRegistry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

describe('Wave 2B pure role helpers & UI security contracts (#83)', () => {
  it('validates role slugs, labels, and capability lookups', () => {
    assert.deepEqual(SYSTEM_ROLES, ['admin', 'viewer']);
    assert.equal(DEFAULT_WORKSPACE_ROLES.length, 4);
    assert.equal(normalizeRoleSlug('  Technician  '), 'technician');
    assert.equal(isValidRoleSlug('field-tech_1'), true);
    assert.equal(isValidRoleSlug('123-bad'), false);
    assert.equal(isValidRoleSlug('has space'), false);
    assert.equal(slugifyRoleLabel('Field Technician'), 'field-technician');
    assert.equal(slugifyRoleLabel('1st Line Inspector'), 'r-1st-line-inspector');
    assert.equal(validateRoleLabel('  Project Manager  ').value, 'Project Manager');
    assert.equal(validateRoleLabel('').ok, false);
    assert.equal(validateRoleLabel('x'.repeat(61)).ok, false);
    assert.equal(validateRoleLabel('bad\nname').ok, false);

    const customRoles = [
      { slug: 'admin', label: 'Admin', canSign: true, isSystem: true },
      { slug: 'technician', label: 'Technician', canSign: true, isSystem: false },
      { slug: 'auditor', label: 'Auditor', canSign: false, isSystem: false },
      { slug: 'viewer', label: 'Viewer', canSign: false, isSystem: true },
    ];
    assert.equal(isSignCapableRole('admin', customRoles), true);
    assert.equal(isSignCapableRole('technician', customRoles), true);
    assert.equal(isSignCapableRole('auditor', customRoles), false);
    assert.equal(isSignCapableRole('viewer', customRoles), false);
    assert.equal(isSignCapableRole('unknown-role', customRoles), false);
    assert.deepEqual(signCapableRoleSlugs(customRoles), ['admin', 'technician']);
    assert.deepEqual(selfRegistrationRoleSlugs(customRoles), ['technician', 'auditor', 'viewer']);
  });

  it('supports custom role lists in public admin-logic, configure-logic, logic, and nav', () => {
    assert.equal(uiSlugifyRoleLabel('Case Attorney'), 'case-attorney');
    assert.deepEqual(
      validateCreateRoleInput({ label: 'Field Technician', slug: '', canSign: true }, ['admin', 'viewer']),
      { ok: true, value: { label: 'Field Technician', slug: 'field-technician', canSign: true } },
    );
    assert.equal(
      validateCreateRoleInput({ label: 'Admin', slug: 'admin', canSign: true }, ['admin', 'viewer']).field,
      'rSlug',
    );
    assert.equal(
      validateUpdateRoleInput(
        { label: 'Inspector', newSlug: 'technician', canSign: true, currentSlug: 'inspector' },
        ['admin', 'technician'],
      ).field,
      'modalRoleSlug',
    );

    const dynRoles = ['admin', 'technician', 'inspector', 'auditor', 'viewer'];
    assert.equal(
      validateCreateUserInput(
        { email: 'tech@example.com', displayName: 'Tech', role: 'technician', password: 'strong-passphrase' },
        dynRoles,
      ).ok,
      true,
    );
    assert.equal(
      validateSelfRegistrationSettingsInput({ enabled: true, defaultRole: 'technician' }, ['technician', 'viewer']).ok,
      true,
    );
    assert.deepEqual(validateStageRolesInput(['inspector', 'admin'], ['admin', 'technician', 'inspector']), {
      ok: true,
      value: ['admin', 'inspector'],
    });

    assert.equal(canContinueInstance({ role: 'technician', canSign: true }), true);
    assert.equal(canContinueInstance({ role: 'auditor', canSign: false }), false);

    const hint = stageSignerHint(
      { index: 0, roles: ['inspector', 'admin'] },
      { role: 'technician', canSign: true },
      [],
      { roleLabels: { technician: 'Field Tech', inspector: 'QA Inspector', admin: 'Admin' } },
    );
    assert.equal(hint.canSign, false);
    assert.match(hint.reason, /Field Tech.*QA Inspector, Admin/);

    const nullRolesHint = stageSignerHint({ index: 0, roles: null }, { role: 'auditor', canSign: false }, [], {
      roleLabels: { auditor: 'Compliance Auditor' },
    });
    assert.equal(nullRolesHint.canSign, false);
    assert.match(nullRolesHint.reason, /Compliance Auditor/);

    const auditorNav = buildNavSections({ role: 'auditor', canSign: false }, { batch: true, logbook: true }, 'team');
    assert.deepEqual(
      auditorNav[0].items.map((i) => i.id),
      ['forms', 'batch', 'records', 'logbook'],
    );
    const techNav = buildNavSections({ role: 'technician', canSign: true }, { batch: true, logbook: true }, 'team');
    assert.equal(techNav[0].items.some((i) => i.id === 'guest-links'), true);
  });

  it('hardens /admin/index.html & /admin/admin.js role controls without inline scripts or dialog fallbacks', () => {
    const html = pub('admin/index.html');
    const js = pub('admin/admin.js');

    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
    for (const id of ['rolesCard', 'rolesBody', 'createRoleForm', 'rLabel', 'rSlug', 'roleMsg', 'roleModal', 'roleModalForm']) {
      assert.equal(html.includes(`id="${id}"`), true, `Admin missing #${id}`);
    }
    assert.match(html, /<input[^>]*id="rCanSign"[^>]*\bdisabled\b/);
    assert.match(html, /<button[^>]*id="createRoleBtn"[^>]*\bdisabled\b/);
    assert.match(html, /<div[^>]*id="roleMsg"[^>]*\baria-live="assertive"/);

    assert.doesNotMatch(js, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    assert.doesNotMatch(js, /(?:^|\n)(?:(?:const|let|var)\s+[^;\n]*=\s*)?(?:await|for\s+await)\b/);
    const initCall = js.indexOf('void init();');
    for (const marker of [
      "$('createRoleForm').addEventListener('submit'",
      "$('roleModalForm').addEventListener('submit'",
      "$('roleModalCancelBtn').addEventListener('click'",
    ]) {
      const idx = js.indexOf(marker);
      assert.ok(idx !== -1 && idx < initCall, `${marker} registered before init()`);
    }
  });
});

for (const backend of batchBackends()) {
  describe(`Wave 2B User-Defined Roles E2E (${backend.name})`, () => {
    let dir;

    before(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'r4f-wave2b-'));
    });

    after(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    async function makeCustomStagedRegistry(subDirName) {
      const root = path.join(dir, subDirName);
      const fdir = path.join(root, 'custom-wo');
      mkdirSync(fdir, { recursive: true });
      const pdf = await PDFDocument.create();
      pdf.addPage([612, 792]);
      const pdfBytes = await pdf.save();
      writeFileSync(path.join(fdir, 'template.pdf'), pdfBytes);
      writeFileSync(
        path.join(fdir, 'form.json'),
        JSON.stringify({
          id: 'custom-wo',
          title: 'Custom Work Order',
          version: 1,
          template: 'template.pdf',
          retainPdf: false,
          fields: [
            { name: 'item', label: 'Item', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [50, 700, 120, 14], required: true },
            { name: 'sig1', label: 'sig1', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [50, 620, 120, 30] },
            { name: 'verdict', label: 'Verdict', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [50, 560, 200, 14], required: true },
            { name: 'sig2', label: 'sig2', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [50, 500, 120, 30] },
          ],
          stages: [
            {
              id: 'perform',
              title: 'Perform Work',
              fields: ['item', 'sig1'],
              signature: 'sig1',
              roles: ['technician', 'admin'],
              allowSameSigner: true,
            },
            {
              id: 'inspect',
              title: 'Quality Review',
              fields: ['verdict', 'sig2'],
              signature: 'sig2',
              roles: ['technician', 'admin'],
              rolesConfigurable: true,
              allowSameSigner: false,
            },
          ],
        }),
      );
      return loadRegistry(root);
    }

    it('supports custom role CRUD, capability gating, staged signing overrides, atomic slug rename, and delete reassignment', async () => {
      const store = backend.create();
      const repo = await store.open();
      const customReg = await makeCustomStagedRegistry(`team-${backend.name}`);
      for (const f of baseRegistry.list()) await repo.upsertForm(f);
      for (const f of customReg.list()) await repo.upsertForm(f);

      const config = {
        ...loadConfig({ DRY_RUN: '1', R4F_PLAN: 'team', MFA_KEY: TEST_MFA_KEY, BOT_API_ENABLED: '1' }),
        outDir: path.join(dir, `out-team-${backend.name}`),
      };
      const authService = createAuthService({ repo, config });
      const batchService = createBatchService({ repo, limits: config.batch });
      const admin = await seedMfaAdmin(repo, {
        email: 'admin@example.com',
        displayName: 'Workspace Admin',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      const server = createServer({ config, registry: customReg, repo, authService, batchService, logger: silentLogger });
      const botServer = http.createServer(
        createBotApp({
          config,
          repo,
          actions: createBotActions({ repo, service: batchService }),
          logger: silentLogger,
          verifyToken: (t) => authService.verifyBotToken(t),
        }),
      );
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      await new Promise((resolve) => botServer.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      const botBase = `http://127.0.0.1:${botServer.address().port}`;

      try {
        const cAdmin = createAuthClient(base);
        await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret, Date.now());

        // 1. Starter roles exist; system roles immutable; custom roles CRUD + audit
        const initRoles = await (await cAdmin.get('/api/admin/roles')).json();
        assert.deepEqual(
          initRoles.roles.map((r) => r.slug),
          ['admin', 'pilot', 'mechanic', 'viewer'],
        );

        assert.equal((await cAdmin.patch('/api/admin/roles/admin', { label: 'Super' })).status, 400);
        assert.equal((await cAdmin.req('DELETE', '/api/admin/roles/viewer')).status, 400);

        const rTech = await cAdmin.post('/api/admin/roles', { label: 'Field Technician', slug: 'technician', canSign: true });
        assert.equal(rTech.status, 201);
        assert.equal((await rTech.json()).role.slug, 'technician');

        const rDup = await cAdmin.post('/api/admin/roles', { label: 'Dup', slug: 'technician', canSign: true });
        assert.equal(rDup.status, 409);

        assert.equal((await cAdmin.post('/api/admin/roles', { label: 'QA Inspector', slug: 'inspector', canSign: true })).status, 201);
        assert.equal((await cAdmin.post('/api/admin/roles', { label: 'Compliance Auditor', slug: 'auditor', canSign: false })).status, 201);

        // 2. Create users with custom roles + verify /api/auth/me & capability gates
        const uTechRes = await cAdmin.post('/api/admin/users', {
          email: 'tech@example.com',
          displayName: 'Tina Tech',
          role: 'technician',
          password: 'tech-long-passphrase',
          pin: '5678',
        });
        assert.equal(uTechRes.status, 201);
        const { user: techUser } = await uTechRes.json();

        const uInspRes = await cAdmin.post('/api/admin/users', {
          email: 'insp@example.com',
          displayName: 'Ivan Inspector',
          role: 'inspector',
          password: 'insp-long-passphrase',
          pin: '4321',
        });
        assert.equal(uInspRes.status, 201);

        const uAudRes = await cAdmin.post('/api/admin/users', {
          email: 'auditor@example.com',
          displayName: 'Ada Auditor',
          role: 'auditor',
          password: 'auditor-long-passphrase',
          pin: '2468',
        });
        assert.equal(uAudRes.status, 201);
        const { user: auditorUser } = await uAudRes.json();

        const cTech = createAuthClient(base);
        assert.equal((await cTech.login('tech@example.com', 'tech-long-passphrase')).status, 200);
        const techMe = await (await cTech.get('/api/auth/me')).json();
        assert.equal(techMe.canSign, true);
        assert.equal(techMe.user.roleLabel, 'Field Technician');
        assert.ok(techMe.roles.some((r) => r.slug === 'technician' && r.label === 'Field Technician'));

        const cInsp = createAuthClient(base);
        assert.equal((await cInsp.login('insp@example.com', 'insp-long-passphrase')).status, 200);

        const cAuditor = createAuthClient(base);
        assert.equal((await cAuditor.login('auditor@example.com', 'auditor-long-passphrase')).status, 200);
        const auditorMe = await (await cAuditor.get('/api/auth/me')).json();
        assert.equal(auditorMe.canSign, false);
        assert.equal(auditorMe.user.roleLabel, 'Compliance Auditor');

        // Auditor (canSign: false) blocked on signing/edit/guest/batch/verify-batch-pin/batch:prepare invite
        assert.equal((await cAuditor.post('/api/forms/custom-wo/instances', { values: { item: 'Valve' } })).status, 403);
        assert.equal((await cAuditor.post('/api/batch/batches', { kind: 'generic' })).status, 403);
        assert.equal((await cAuditor.get('/api/guest-invites')).status, 403);
        assert.equal(
          (await cAuditor.post('/api/auth/verify-batch-pin', { pin: '2468', intentConfirmed: true })).status,
          403,
        );
        const audInviteErr = await cAdmin.post('/api/admin/agent-invites', {
          label: 'Auditor Bot',
          userId: auditorUser.id,
          scopes: ['batch:prepare'],
        });
        assert.equal(audInviteErr.status, 400);
        assert.equal((await audInviteErr.json()).code, 'invalid_target_role');

        // Technician (canSign: true) succeeds on batch, verify-batch-pin, guest-links, agent invite & Bot API batch upload
        assert.equal(
          (await cTech.post('/api/auth/verify-batch-pin', { pin: '5678', intentConfirmed: true })).status,
          200,
        );
        assert.equal((await cTech.post('/api/batch/batches', { kind: 'generic' })).status, 201);
        assert.equal((await cTech.get('/api/guest-invites')).status, 200);

        const techInvRes = await cAdmin.post('/api/admin/agent-invites', {
          label: 'Tech Agent',
          userId: techUser.id,
        });
        assert.equal(techInvRes.status, 201);
        const techTokRes = await cAdmin.post('/api/admin/tokens', {
          name: 'Tech Bot Token',
          userId: techUser.id,
          scopes: ['batch:prepare', 'batch:read'],
        });
        assert.equal(techTokRes.status, 201);
        const { token: techBotToken } = await techTokRes.json();

        const botBatchRes = await fetch(`${botBase}/api/bot/batches`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${techBotToken}` },
        });
        assert.equal(botBatchRes.status, 201);

        // 3. Self-registration with custom default role ('technician')
        assert.equal(
          (
            await cAdmin.patch('/api/admin/settings', {
              selfRegistration: { enabled: true, defaultRole: 'technician' },
            })
          ).status,
          200,
        );
        const cfgPublic = await (await fetch(`${base}/api/config`)).json();
        assert.equal(cfgPublic.selfRegistrationEnabled, true);
        assert.equal(cfgPublic.selfRegistrationPinApplicable, true);

        const cSelf = createAuthClient(base);
        const selfRegRes = await cSelf.post('/api/auth/register', {
          email: 'self-tech@example.com',
          displayName: 'Self Tech',
          password: 'self-long-passphrase',
          pin: '7777',
        });
        assert.equal(selfRegRes.status, 201);
        const selfMe = await (await cSelf.get('/api/auth/me')).json();
        assert.equal(selfMe.user.role, 'technician');
        assert.equal(selfMe.canSign, true);

        // 4. Multi-stage form with custom roles + stage-roles override + atomic slug rename
        const stageCfgRes = await cAdmin.put('/api/admin/org-settings/stage-roles', {
          formId: 'custom-wo',
          stageId: 'inspect',
          roles: ['inspector', 'technician', 'admin'],
        });
        assert.equal(stageCfgRes.status, 200);
        const stageCfgBody = await stageCfgRes.json();
        assert.equal(stageCfgBody.stageRoles.roleLabels.technician, 'Field Technician');

        const instCreate = await cTech.post('/api/forms/custom-wo/instances', { values: { item: 'Pump A' } });
        assert.equal(instCreate.status, 201);
        const { instance } = await instCreate.json();

        const sign1 = await cTech.post(`/api/forms/custom-wo/instances/${instance.id}/stages/perform/sign`, {
          values: { item: 'Pump A', sig1: fakeSignaturePng() },
        });
        assert.equal(sign1.status, 200);

        // Atomic slug rename: technician -> field-tech
        const renameRes = await cAdmin.patch('/api/admin/roles/technician', {
          label: 'Senior Field Tech',
          newSlug: 'field-tech',
          canSign: true,
        });
        assert.equal(renameRes.status, 200);

        const reloadedTech = await repo.getUser(techUser.id);
        assert.equal(reloadedTech.role, 'field-tech');

        const afterRenameCfg = await (await cAdmin.get('/api/admin/org-settings')).json();
        const inspectStage = afterRenameCfg.stageRoles.configurableStages.find(
          (s) => s.formId === 'custom-wo' && s.stageId === 'inspect',
        );
        assert.equal(inspectStage.effectiveRoles.includes('field-tech'), true);
        assert.equal(inspectStage.effectiveRoles.includes('technician'), false);

        const afterRenameSettings = await (await cAdmin.get('/api/admin/settings')).json();
        assert.equal(afterRenameSettings.selfRegistration.defaultRole, 'field-tech');

        // Self-registered user (now 'field-tech') can sign stage 2 because override was migrated!
        const sign2 = await cSelf.post(`/api/forms/custom-wo/instances/${instance.id}/stages/inspect/sign`, {
          values: { verdict: 'Pass', sig2: fakeSignaturePng() },
        });
        assert.equal(sign2.status, 200);

        // 5. Role deletion protection & reassignment
        const delInUse = await cAdmin.req('DELETE', '/api/admin/roles/field-tech');
        assert.equal(delInUse.status, 409);
        const delInUseBody = await delInUse.json();
        assert.equal(delInUseBody.code, 'role_in_use');
        assert.equal(delInUseBody.userCount, 2);

        assert.equal((await cAdmin.req('DELETE', '/api/admin/roles/field-tech', { json: { reassignTo: 'admin' } })).status, 400);

        const delOk = await cAdmin.req('DELETE', '/api/admin/roles/field-tech', { json: { reassignTo: 'inspector' } });
        assert.equal(delOk.status, 200);
        const delOkBody = await delOk.json();
        assert.equal(delOkBody.reassignedUsers, 2);
        assert.equal(delOkBody.reassignTo, 'inspector');

        assert.equal((await repo.getUser(techUser.id)).role, 'inspector');
        const afterDelSettings = await (await cAdmin.get('/api/admin/settings')).json();
        assert.equal(afterDelSettings.selfRegistration.defaultRole, 'inspector');

        // Audit chain remains valid across all role CRUD events
        const verifyRes = await cAdmin.get('/api/audit/verify');
        assert.equal(verifyRes.status, 200);
        assert.equal((await verifyRes.json()).ok, true);
      } finally {
        await new Promise((resolve) => botServer.close(resolve));
        await new Promise((resolve) => server.close(resolve));
        await repo.close();
        await store.dispose();
      }
    });

    it('hides custom roles API and role lists on Solo workspaces (#80, #81, #83)', async () => {
      const store = backend.create();
      const repo = await store.open();
      for (const f of baseRegistry.list()) await repo.upsertForm(f);
      const config = {
        ...loadConfig({ DRY_RUN: '1', R4F_PLAN: 'solo', MFA_KEY: TEST_MFA_KEY }),
        outDir: path.join(dir, `out-solo-${backend.name}`),
      };
      await seedUser(repo, { email: 'solo@example.com', displayName: 'Solo Owner', role: 'viewer', password: 'solo-long-passphrase', pin: '1234' });
      const server = createServer({ config, registry: baseRegistry, repo, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const cSolo = createAuthClient(base);
        assert.equal((await cSolo.login('solo@example.com', 'solo-long-passphrase')).status, 200);

        const me = await (await cSolo.get('/api/auth/me')).json();
        assert.equal(me.canSign, true);
        assert.equal('roles' in me, false);
        assert.equal('roleLabel' in me.user, false);

        for (const [m, p, opts] of [
          ['GET', '/api/admin/roles', undefined],
          ['POST', '/api/admin/roles', { json: {} }],
          ['PATCH', '/api/admin/roles/pilot', { json: {} }],
          ['DELETE', '/api/admin/roles/pilot', { json: {} }],
        ]) {
          const r = await cSolo.req(m, p, opts);
          assert.equal(r.status, 404);
          assert.equal((await r.json()).code, 'solo_plan_unavailable');
        }
      } finally {
        await new Promise((resolve) => server.close(resolve));
        await repo.close();
        await store.dispose();
      }
    });
  });
}
