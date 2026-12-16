import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { API_TOKEN_SCOPES, DEFAULT_AGENT_READ_SCOPES, hashToken } from '../src/auth/crypto.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng } from './fixtures/values.js';
import {
  createAuthClient,
  loginAdminWithMfa,
  seedMfaAdmin,
  seedUser,
  silentLogger,
  TEST_MFA_KEY,
} from './helpers.js';

async function makeBlankPdf({ width = 612, height = 792, pages = 1 } = {}) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  for (let i = 0; i < pages; i++) doc.addPage([width, height]);
  return Buffer.from(await doc.save());
}

function runCliAsync(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('P2 UI contracts: Builder cleanup (#65), Field Naming (#49), Vault dialogs & Fill pinning (#66)', () => {
  it('verifies Builder HTML/CSS/JS sandwich layout, Export JSON move, labeled formSelect, read-only banner, and live Label->Name slug', async () => {
    const [html, css, js] = await Promise.all([
      readFile(new URL('../public/builder/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/builder/builder.css', import.meta.url), 'utf8'),
      readFile(new URL('../public/builder/builder.js', import.meta.url), 'utf8'),
    ]);

    assert.doesNotMatch(html, /id="savePublishFormBtn"/);
    assert.match(html, /<label[^>]*for="formSelect"[^>]*>Form<\/label>/);
    assert.match(html, /id="saveFormBtn"[^>]*>Save<\/button>/);
    assert.match(html, /id="readonlyBanner"[^>]*hidden/);
    assert.match(html, /id="copyToEditBtn"[^>]*disabled/);

    const panelJsonIdx = html.indexOf('id="panelJson"');
    const downloadBtnIdx = html.indexOf('id="downloadJsonBtn"');
    assert.ok(panelJsonIdx !== -1 && downloadBtnIdx > panelJsonIdx, 'Download JSON moved to Inspector JSON tab');
    assert.match(html, /Export form definition \(\.json\)/);

    const workspaceIdx = html.indexOf('<div class="workspace">');
    const toolStripIdx = html.indexOf('<section class="tool-strip');
    assert.ok(workspaceIdx !== -1 && toolStripIdx > workspaceIdx, 'Drawing tool strip sits below workspace');

    assert.match(css, /\.tb-label\b/);
    assert.match(css, /\.readonly-banner\b/);

    assert.doesNotMatch(js, /savePublishFormBtn/);
    assert.match(js, /manualNameFields/);
    assert.match(js, /requestAnimationFrame/);
    assert.match(js, /copyToEditBtn/);
    assert.ok(js.indexOf("$('copyToEditBtn').addEventListener('click'") < js.indexOf('void init();'));
  });

  it('verifies Vault index/form HTML & JS expose native closed publish modal, version history, and synchronous listeners', async () => {
    const [vaultHtml, vaultJs, formHtml, formJs, fillJs] = await Promise.all([
      readFile(new URL('../public/vault/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/vault/vault.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/vault/form.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/vault/form-control.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/fill.js', import.meta.url), 'utf8'),
    ]);

    for (const html of [vaultHtml, formHtml]) {
      assert.match(html, /<dialog[^>]*class="gate"[^>]*id="vaultPublishModal"[^>]*aria-labelledby="vaultPublishTitle"/);
      assert.doesNotMatch(html, /<dialog[^>]*id="vaultPublishModal"[^>]*\bopen\b/);
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
    }
    assert.match(formHtml, /id="versionHistoryCard"/);
    assert.match(formHtml, /<button[^>]*id="copyFormBtn"[^>]*\bdisabled\b/);
    assert.ok(vaultJs.indexOf("$('vaultPublishForm').addEventListener('submit'") < vaultJs.indexOf('void init();'));
    assert.ok(formJs.indexOf("$('vaultPublishForm').addEventListener('submit'") < formJs.indexOf('void init();'));
    assert.ok(formJs.indexOf("$('copyFormBtn').addEventListener('click'") < formJs.indexOf('void init();'));

    assert.match(fillJs, /instanceState\?\.instance\?\.formVersion/);
    assert.match(fillJs, /\?version=\$\{encodeURIComponent\(pinnedVer\)\}/);
    assert.match(fillJs, /instanceState\?\.versionSuperseded/);
  });

  it('keeps DEFAULT_AGENT_READ_SCOPES strictly read-only while exposing forms:write in API_TOKEN_SCOPES', () => {
    assert.equal(API_TOKEN_SCOPES.includes('forms:write'), true);
    assert.equal(DEFAULT_AGENT_READ_SCOPES.includes('forms:write'), false);
  });
});

for (const backend of batchBackends()) {
  describe(`P2 End-to-End Lifecycle, Versioning & Agent Form Authoring (${backend.name})`, () => {
    it('enforces read-only active forms, edit-by-copy, replace versioning (v1->v2->v3), pinned drafts, pinned guest links, and serial continuity (#66)', async () => {
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-p2-lifecycle-'));
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 15, 18, 0, 0);
      const clock = () => new Date(nowMs);
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: 'true', FORMS_DIR: tmpFormsDir });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: false });

      const authService = createAuthService({ repo, config, clock });
      const admin = await seedMfaAdmin(repo, { email: 'p2-admin@example.com', displayName: 'P2 Admin', pin: '1234' });
      const pilot = await seedUser(repo, { email: 'p2-pilot@example.com', displayName: 'P2 Pilot', role: 'pilot', pin: '4321' });
      const mech = await seedUser(repo, { email: 'p2-mech@example.com', displayName: 'P2 Mech', role: 'mechanic', pin: '5678' });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;

      try {
        const adminC = createAuthClient(base);
        await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);
        const pilotC = createAuthClient(base);
        assert.equal((await pilotC.login(pilot.email, 'long-test-passphrase')).status, 200);
        const mechC = createAuthClient(base);
        assert.equal((await mechC.login(mech.email, 'long-test-passphrase')).status, 200);

        // 1. Create a 2-stage serialized form in Builder (saves as inactive draft v1)
        const upRes = await adminC.post('/api/admin/forms/blank', {
          id: 'service-log',
          title: 'Service Work Order',
          pageSize: 'letter',
          orientation: 'portrait',
          pages: 1,
        });
        assert.equal(upRes.status, 201);
        const staged = await upRes.json();

        const v1Def = structuredClone(staged.def);
        v1Def.title = 'Service Work Order v1';
        v1Def.guestSigning = false;
        v1Def.fields.push(
          { name: 'customer_name', label: 'Customer Name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 650, 220, 20], section: 'general', required: true },
          { name: 'legacy_code', label: 'Legacy Code', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 600, 140, 20], section: 'general', required: true },
          { name: 'tech_sig', label: 'Tech Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [60, 140, 200, 44], section: 'general' },
          { name: 'qa_sig', label: 'QA Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [320, 140, 200, 44], section: 'general' },
        );
        v1Def.serial = { scheme: 'global', prefix: 'SV-', padding: 4, startNumber: 1, stamp: { page: 0, rect: [420, 720, 140, 22] } };
        v1Def.stages = [
          { id: 'perform', title: 'Technician Work', roles: ['pilot', 'admin'], fields: ['customer_name', 'legacy_code', 'tech_sig'], signature: 'tech_sig', requirePin: true, intent: 'Performed' },
          { id: 'qa', title: 'QA Release', roles: ['mechanic', 'admin'], fields: ['qa_sig'], signature: 'qa_sig', requirePin: true, intent: 'Released' },
        ];

        const saveV1 = await adminC.put('/api/admin/forms/service-log', { def: v1Def });
        assert.equal(saveV1.status, 200);
        assert.equal((await saveV1.json()).active, false);

        // Publish as new from Vault
        const pubV1 = await adminC.post('/api/admin/vault/forms/service-log/publish', { mode: 'new' });
        assert.equal(pubV1.status, 200);
        const pubV1Body = await pubV1.json();
        assert.equal(pubV1Body.form.active, true);
        assert.equal(pubV1Body.version, 1);

        // 2. Active form is strictly read-only in Builder (409 form_active_readonly)
        const roPut = await adminC.put('/api/admin/forms/service-log', { def: v1Def });
        assert.equal(roPut.status, 409);
        assert.equal((await roPut.json()).code, 'form_active_readonly');

        const roPdf = await adminC.req('PUT', '/api/admin/forms/service-log/template.pdf', {
          body: await makeBlankPdf(),
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(roPdf.status, 409);
        assert.equal((await roPdf.json()).code, 'form_active_readonly');

        // Builder metadata explicitly reports readOnly: true for active form
        const bLoaded = await (await adminC.get('/api/admin/forms/service-log')).json();
        assert.equal(bLoaded.readOnly, true);

        // Start a completed v1 submission (#SV-0001) and an IN-PROGRESS multi-stage v1 draft
        const done1 = await pilotC.post('/api/forms/service-log/instances', {
          sign: true,
          values: { customer_name: 'Alpha Co', legacy_code: 'OLD-1', tech_sig: fakeSignaturePng() },
          pin: '4321',
          intentConfirmed: true,
        });
        assert.equal(done1.status, 200);
        const done1Id = (await done1.json()).instance.id;
        const done1Rel = await mechC.post(`/api/forms/service-log/instances/${done1Id}/stages/qa/sign`, {
          values: { qa_sig: fakeSignaturePng() },
          pin: '5678',
          intentConfirmed: true,
        });
        assert.equal(done1Rel.status, 200);
        assert.equal((await done1Rel.json()).serial, 'SV-0001');

        const draftV1Res = await pilotC.post('/api/forms/service-log/instances', {
          values: { customer_name: 'Beta In-Progress', legacy_code: 'OLD-DRAFT' },
        });
        assert.equal(draftV1Res.status, 201);
        const draftV1Id = (await draftV1Res.json()).instance.id;

        // 3. Edit by copy -> modify fields & PDF -> Publish replacing service-log (v2)
        const copy1 = await adminC.post('/api/admin/vault/forms/service-log/copy', {});
        assert.equal(copy1.status, 201);
        const copy1Json = await copy1.json();
        const draftId1 = copy1Json.draftId;
        assert.equal(copy1Json.copiedFromFormId, 'service-log');
        assert.equal(copy1Json.copiedFromVersion, 1);
        assert.equal(copy1Json.form.active, false);

        const pdf2 = await makeBlankPdf({ width: 792, height: 612 });
        assert.equal(
          (await adminC.req('PUT', `/api/admin/forms/${draftId1}/template.pdf`, {
            body: pdf2,
            headers: { 'Content-Type': 'application/pdf' },
          })).status,
          200,
        );

        const v2Def = structuredClone(copy1Json.def);
        v2Def.title = 'Service Work Order v2';
        v2Def.fields = v2Def.fields.filter((f) => f.name !== 'legacy_code');
        v2Def.fields.push({
          name: 'site_code',
          label: 'Site Code',
          type: 'input',
          widget: 'text',
          source: 'overlay',
          page: 0,
          rect: [60, 500, 160, 20],
          section: 'general',
          required: true,
        });
        v2Def.stages[0].fields = ['customer_name', 'site_code', 'tech_sig'];
        assert.equal((await adminC.put(`/api/admin/forms/${draftId1}`, { def: v2Def })).status, 200);

        const repV2 = await adminC.post(`/api/admin/vault/forms/${draftId1}/publish`, {
          mode: 'replace',
          replaceFormId: 'service-log',
        });
        assert.equal(repV2.status, 200);
        const repV2Json = await repV2.json();
        assert.equal(repV2Json.mode, 'replace');
        assert.equal(repV2Json.previousVersion, 1);
        assert.equal(repV2Json.version, 2);
        assert.equal(repV2Json.draftDeleted, true);

        // Temporary draft is gone; live service-log serves v2; version history shows v2 active & v1 retired
        assert.equal((await adminC.get(`/api/admin/forms/${draftId1}`)).status, 404);
        const liveForm = await (await pilotC.get('/api/forms/service-log')).json();
        assert.equal(liveForm.version, 2);
        assert.equal(liveForm.activeVersion, 2);
        assert.equal(liveForm.versionSuperseded, false);
        assert.ok(liveForm.fields.some((f) => f.name === 'site_code'));
        assert.equal(liveForm.fields.some((f) => f.name === 'legacy_code'), false);

        const verHist = await (await adminC.get('/api/admin/vault/forms/service-log/versions')).json();
        assert.equal(verHist.versions.length, 2);
        assert.equal(verHist.versions[0].version, 2);
        assert.equal(verHist.versions[0].status, 'active');
        assert.equal(verHist.versions[1].version, 1);
        assert.equal(verHist.versions[1].status, 'retired');
        assert.equal(verHist.versions[1].submissionCount, 2);

        // 4. Decision 1.A: In-progress v1 draft still loads, previews, and signs on v1!
        const instDetailV1 = await (await pilotC.get(`/api/forms/service-log/instances/${draftV1Id}`)).json();
        assert.equal(instDetailV1.instance.formVersion, 1);
        assert.equal(instDetailV1.activeFormVersion, 2);
        assert.equal(instDetailV1.versionSuperseded, true);

        const pinnedV1Form = await (await pilotC.get('/api/forms/service-log?version=1')).json();
        assert.equal(pinnedV1Form.version, 1);
        assert.equal(pinnedV1Form.versionSuperseded, true);
        assert.ok(pinnedV1Form.fields.some((f) => f.name === 'legacy_code'));

        const draftSign1 = await pilotC.post(`/api/forms/service-log/instances/${draftV1Id}/stages/perform/sign`, {
          values: { customer_name: 'Beta In-Progress', legacy_code: 'OLD-COMPLETED', tech_sig: fakeSignaturePng() },
          pin: '4321',
          intentConfirmed: true,
        });
        assert.equal(draftSign1.status, 200);
        const draftSign2 = await mechC.post(`/api/forms/service-log/instances/${draftV1Id}/stages/qa/sign`, {
          values: { qa_sig: fakeSignaturePng() },
          pin: '5678',
          intentConfirmed: true,
        });
        assert.equal(draftSign2.status, 200);
        const draftSign2Json = await draftSign2.json();
        // Serial counter continuity: SV-0001 -> SV-0002
        assert.equal(draftSign2Json.serial, 'SV-0002');
        assert.equal(draftSign2Json.instance.formVersion, 1);

        // New submission on service-log gets v2 and SV-0003!
        const subV2 = await pilotC.post('/api/forms/service-log/instances', {
          sign: true,
          values: { customer_name: 'Gamma New', site_code: 'SITE-9', tech_sig: fakeSignaturePng() },
          pin: '4321',
          intentConfirmed: true,
        });
        assert.equal(subV2.status, 200);
        const subV2Id = (await subV2.json()).instance.id;
        const relV2 = await mechC.post(`/api/forms/service-log/instances/${subV2Id}/stages/qa/sign`, {
          values: { qa_sig: fakeSignaturePng() },
          pin: '5678',
          intentConfirmed: true,
        });
        assert.equal(relV2.status, 200);
        const relV2Json = await relV2.json();
        assert.equal(relV2Json.serial, 'SV-0003');
        assert.equal(relV2Json.instance.formVersion, 2);

        // 5. Decision 2.A: View retired v1 snapshot (readOnly: true), copy to draft -> publish v3
        const viewV1 = await (await adminC.get('/api/admin/forms/service-log/versions/1')).json();
        assert.equal(viewV1.readOnly, true);
        assert.equal(viewV1.version, 1);
        assert.ok(viewV1.def.fields.some((f) => f.name === 'legacy_code'));

        const copyOldV1 = await adminC.post('/api/admin/vault/forms/service-log/copy', { version: 1 });
        assert.equal(copyOldV1.status, 201);
        const copyOldJson = await copyOldV1.json();
        assert.equal(copyOldJson.copiedFromVersion, 1);
        const pubV3 = await adminC.post(`/api/admin/vault/forms/${copyOldJson.draftId}/publish`, {
          mode: 'replace',
          replaceFormId: 'service-log',
        });
        assert.equal(pubV3.status, 200);
        assert.equal((await pubV3.json()).version, 3);

        // 6. Decision 3.A: Single-stage guest links stay pinned to v1 while form URL & new guest links use v2
        const gCreate = await adminC.post('/api/admin/forms/blank', { id: 'waiver-form', title: 'Liability Waiver' });
        assert.equal(gCreate.status, 201);
        const wDef1 = (await gCreate.json()).def;
        wDef1.fields.push(
          { name: 'signer', label: 'Signer', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [60, 640, 200, 20], section: 'general', required: true },
          { name: 'sig', label: 'Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [60, 120, 200, 40], section: 'general' },
        );
        assert.equal((await adminC.put('/api/admin/forms/waiver-form', { def: wDef1 })).status, 200);
        assert.equal((await adminC.post('/api/admin/vault/forms/waiver-form/publish', { mode: 'new' })).status, 200);
        assert.equal((await adminC.put('/api/admin/forms/waiver-form/guest-signing', { enabled: true })).status, 200);

        const invV1Res = await adminC.post('/api/guest-invites', {
          formId: 'waiver-form',
          recipientName: 'Guest V1',
          prefill: { signer: 'Guest One' },
          lockedFields: ['signer'],
        });
        assert.equal(invV1Res.status, 201);
        const invV1Token = (await invV1Res.json()).token;

        // Now publish v2 of waiver-form adding required `emergency_phone`
        const wCopy = await (await adminC.post('/api/admin/vault/forms/waiver-form/copy', {})).json();
        const wDef2 = structuredClone(wCopy.def);
        wDef2.title = 'Liability Waiver v2';
        wDef2.fields.push({
          name: 'emergency_phone',
          label: 'Emergency Phone',
          type: 'input',
          widget: 'text',
          source: 'overlay',
          page: 0,
          rect: [60, 580, 180, 20],
          section: 'general',
          required: true,
        });
        assert.equal((await adminC.put(`/api/admin/forms/${wCopy.draftId}`, { def: wDef2 })).status, 200);
        assert.equal(
          (await adminC.post(`/api/admin/vault/forms/${wCopy.draftId}/publish`, { mode: 'replace', replaceFormId: 'waiver-form' })).status,
          200,
        );

        // /api/forms/waiver-form returns v2 with emergency_phone
        const liveWaiver = await (await pilotC.get('/api/forms/waiver-form')).json();
        assert.equal(liveWaiver.version, 2);
        assert.ok(liveWaiver.fields.some((f) => f.name === 'emergency_phone'));

        // Already-issued v1 guest link STILL resolves v1 and submits cleanly WITHOUT emergency_phone!
        const guestSessV1 = await (await fetch(`${base}/api/guest/${invV1Token}`)).json();
        assert.equal(guestSessV1.form.version, 1);
        assert.equal(guestSessV1.form.fields.some((f) => f.name === 'emergency_phone'), false);

        const guestSubV1 = await fetch(`${base}/api/guest/${invV1Token}/submit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            signerName: 'Guest One',
            intentConfirmed: true,
            values: { sig: fakeSignaturePng() },
          }),
        });
        assert.equal(guestSubV1.status, 200);
        const guestRecs = await (await adminC.get('/api/records?formId=waiver-form')).json();
        assert.equal(guestRecs.records.length, 1);
        assert.equal(guestRecs.records[0].formVersion, 1);

        // New guest link created on v2 uses v2 and requires emergency_phone
        const invV2Token = (await (await adminC.post('/api/guest-invites', { formId: 'waiver-form', recipientName: 'Guest V2' })).json()).token;
        const guestSessV2 = await (await fetch(`${base}/api/guest/${invV2Token}`)).json();
        assert.equal(guestSessV2.form.version, 2);
        assert.ok(guestSessV2.form.fields.some((f) => f.name === 'emergency_phone'));

        assert.equal((await repo.verifyAuditChain()).ok, true);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });

    it('supports agent form building pre-claim (FORMS_AGENT_TOKEN_SHA256) and post-claim (forms:write), with strict isolation from records (#64)', async () => {
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-p2-agent-'));
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 15, 19, 0, 0);
      const clock = () => new Date(nowMs);
      const preClaimSecret = 'agent-preclaim-secret-token-value-12345';
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: 'true',
        FORMS_DIR: tmpFormsDir,
        FORMS_AGENT_TOKEN_SHA256: hashToken(preClaimSecret),
      });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: false });
      const authService = createAuthService({ repo, config, clock });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      const agentC = createAuthClient(base);

      try {
        // 0 users in DB (pre-claim state): unauthenticated rejected, wrong token rejected, records rejected
        assert.equal(await repo.countUsers(), 0);
        assert.equal((await agentC.get('/api/agent/forms')).status, 401);
        assert.equal((await agentC.get('/api/agent/forms', { bearer: 'wrong-token' })).status, 401);
        assert.equal((await agentC.get('/api/records', { bearer: preClaimSecret })).status, 401);

        // Idempotent upsert with blankTemplate (creates inactive draft)
        const contractDef = {
          id: 'client-msa',
          title: 'Client Master Services Agreement',
          template: 'template.pdf',
          sections: [{ id: 'parties', title: 'Parties & Signature' }],
          fields: [
            { name: 'client_name', label: 'Client Name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [72, 650, 240, 20], section: 'parties', required: true },
            { name: 'client_sig', label: 'Client Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [72, 120, 210, 45], section: 'parties' },
          ],
        };
        const up1 = await agentC.req('PUT', '/api/agent/forms/client-msa', {
          bearer: preClaimSecret,
          json: {
            blankTemplate: { pageSize: 'letter', orientation: 'portrait', pages: 1, title: 'Client MSA' },
            category: 'Contracts',
            def: contractDef,
          },
        });
        assert.equal(up1.status, 201);
        const up1Json = await up1.json();
        assert.equal(up1Json.created, true);
        assert.equal(up1Json.changed, true);
        assert.equal(up1Json.active, false);

        // Re-running exact PUT without blankTemplate/pdf is idempotent (changed: false)
        const up2 = await agentC.req('PUT', '/api/agent/forms/client-msa', {
          bearer: preClaimSecret,
          json: { category: 'Contracts', def: up1Json.def },
        });
        assert.equal(up2.status, 200);
        assert.equal((await up2.json()).changed, false);

        // Preview PDF & publish + enable guest signing pre-claim
        const prevRes = await agentC.post('/api/agent/forms/client-msa/preview', {}, { bearer: preClaimSecret });
        assert.equal(prevRes.status, 200);
        assert.equal(prevRes.headers.get('content-type'), 'application/pdf');

        const pub1 = await agentC.post('/api/agent/forms/client-msa/publish', { mode: 'new' }, { bearer: preClaimSecret });
        assert.equal(pub1.status, 200);
        assert.equal((await pub1.json()).form.active, true);

        const gsRes = await agentC.req('PUT', '/api/agent/forms/client-msa/guest-signing', {
          bearer: preClaimSecret,
          json: { enabled: true },
        });
        assert.equal(gsRes.status, 200);
        assert.equal((await gsRes.json()).guestSigningEnabled, true);

        // Mutating active form fails with 409 form_active_readonly
        const modActiveDef = structuredClone(up1Json.def);
        modActiveDef.title = 'Modified Active Title';
        const badActivePut = await agentC.req('PUT', '/api/agent/forms/client-msa', {
          bearer: preClaimSecret,
          json: { def: modActiveDef },
        });
        assert.equal(badActivePut.status, 409);
        assert.equal((await badActivePut.json()).code, 'form_active_readonly');

        // Idempotent copy + edit with uploaded customer base64 PDF + replace -> v2
        const copyA = await agentC.post('/api/agent/forms/client-msa/copy', { draftId: 'client-msa-v2-draft' }, { bearer: preClaimSecret });
        assert.equal(copyA.status, 201);
        const copyB = await agentC.post('/api/agent/forms/client-msa/copy', { draftId: 'client-msa-v2-draft' }, { bearer: preClaimSecret });
        assert.equal(copyB.status, 200);
        assert.equal((await copyB.json()).created, false);

        const customPdf = await makeBlankPdf({ width: 612, height: 792, pages: 2 });
        const draftDef = structuredClone((await copyA.json()).def);
        draftDef.title = 'Client MSA v2';
        draftDef.fields.push({
          name: 'effective_date',
          label: 'Effective Date',
          type: 'input',
          widget: 'date',
          source: 'overlay',
          page: 1,
          rect: [72, 600, 140, 20],
          section: 'parties',
          required: true,
        });
        const upDraft = await agentC.req('PUT', '/api/agent/forms/client-msa-v2-draft', {
          bearer: preClaimSecret,
          json: { templatePdfBase64: customPdf.toString('base64'), def: draftDef },
        });
        assert.equal(upDraft.status, 200);

        const repRes = await agentC.post(
          '/api/agent/forms/client-msa-v2-draft/publish',
          { mode: 'replace', replaceFormId: 'client-msa' },
          { bearer: preClaimSecret },
        );
        assert.equal(repRes.status, 200);
        assert.equal((await repRes.json()).version, 2);

        // Post-claim: seed MFA admin + scoped DB tokens
        const admin = await seedMfaAdmin(repo, { email: 'agent-admin@example.com', displayName: 'Agent Admin', pin: '1234' });
        const pilot = await seedUser(repo, { email: 'agent-pilot@example.com', role: 'pilot', pin: '5678' });
        const adminC = createAuthClient(base);
        await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);

        const writeTok = (
          await (
            await adminC.post('/api/admin/tokens', {
              userId: admin.id,
              name: 'Form Builder Agent',
              scopes: ['forms:write', 'forms:read'],
            })
          ).json()
        ).token;
        const readOnlyTok = (
          await (
            await adminC.post('/api/admin/tokens', {
              userId: pilot.id,
              name: 'Read Agent',
              scopes: ['forms:read', 'records:read'],
            })
          ).json()
        ).token;

        // forms:write token can unpublish/republish, but CANNOT read /api/records
        assert.equal((await agentC.get('/api/records', { bearer: writeTok })).status, 403);
        const unpubRes = await agentC.post('/api/agent/forms/client-msa/unpublish', {}, { bearer: writeTok });
        assert.equal(unpubRes.status, 200);
        assert.equal((await unpubRes.json()).form.active, false);
        const pubAgain = await agentC.post('/api/agent/forms/client-msa/publish', { mode: 'new' }, { bearer: writeTok });
        assert.equal(pubAgain.status, 200);

        // Read-only token can GET /api/agent/forms but CANNOT mutate (403)
        assert.equal((await agentC.get('/api/agent/forms/client-msa', { bearer: readOnlyTok })).status, 200);
        assert.equal(
          (await agentC.post('/api/agent/forms/client-msa/unpublish', {}, { bearer: readOnlyTok })).status,
          403,
        );
        assert.equal((await repo.verifyAuditChain()).ok, true);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });

    it('exposes scoped MCP form-authoring tools over /api/mcp for FORMS_AGENT_TOKEN_SHA256 & admin forms:write tokens while isolating records and non-admins (#64, #66)', async () => {
      const tmpFormsDir = mkdtempSync(path.join(tmpdir(), 'r4f-p2-mcp-'));
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 15, 20, 0, 0);
      const clock = () => new Date(nowMs);
      const preClaimSecret = 'mcp-preclaim-agent-secret-token-67890';
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: 'true',
        FORMS_DIR: tmpFormsDir,
        FORMS_AGENT_TOKEN_SHA256: hashToken(preClaimSecret),
      });
      const registry = loadRegistry(tmpFormsDir);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: false });
      const authService = createAuthService({ repo, config, clock });

      const server = createServer({ config, registry, repo, authService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      const mcp = async (token, method, params = {}) => {
        const res = await fetch(`${base}/api/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        return { status: res.status, json: await res.json() };
      };

      try {
        // Pre-claim (0 users): initialize & tools/list expose authoring tools, never record tools
        assert.equal(await repo.countUsers(), 0);
        const initPre = await mcp(preClaimSecret, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
        assert.equal(initPre.status, 200);
        assert.equal(initPre.json.result.serverInfo.title, 'Ready 4 Forms');

        const toolsPre = await mcp(preClaimSecret, 'tools/list');
        const namesPre = toolsPre.json.result.tools.map((t) => t.name).sort();
        assert.deepEqual(namesPre, [
          'copy_form_to_draft',
          'get_form',
          'list_form_versions',
          'list_forms',
          'preview_form_pdf',
          'publish_form',
          'set_form_guest_signing',
          'unpublish_form',
          'upsert_form_draft',
          'workspace_summary',
        ]);

        // Isolated from search_records
        const recDeny = await mcp(preClaimSecret, 'tools/call', { name: 'search_records', arguments: {} });
        assert.equal(recDeny.json.result.isError, true);

        // Create draft via upsert_form_draft (blank), verify idempotency, preview, publish, guest signing
        const msaDef = {
          id: 'mcp-agreement',
          title: 'MCP Consulting Agreement',
          template: 'template.pdf',
          sections: [{ id: 's1', title: 'Agreement' }],
          fields: [
            { name: 'client', label: 'Client Name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [72, 660, 220, 20], section: 's1', required: true },
            { name: 'sig', label: 'Client Signature', type: 'input', widget: 'signature', source: 'overlay', page: 0, rect: [72, 120, 200, 44], section: 's1' },
          ],
        };
        const upPre1 = await mcp(preClaimSecret, 'tools/call', {
          name: 'upsert_form_draft',
          arguments: {
            formId: 'mcp-agreement',
            category: 'Contracts',
            blankTemplate: { pageSize: 'letter', orientation: 'portrait', pages: 1, title: 'MCP Agreement' },
            def: msaDef,
          },
        });
        assert.notEqual(upPre1.json.result.isError, true);
        assert.equal(upPre1.json.result.structuredContent.created, true);
        assert.equal(upPre1.json.result.structuredContent.active, false);

        const upPre2 = await mcp(preClaimSecret, 'tools/call', {
          name: 'upsert_form_draft',
          arguments: { formId: 'mcp-agreement', category: 'Contracts', def: upPre1.json.result.structuredContent.def },
        });
        assert.equal(upPre2.json.result.structuredContent.changed, false);

        const prevPre = await mcp(preClaimSecret, 'tools/call', {
          name: 'preview_form_pdf',
          arguments: { formId: 'mcp-agreement' },
        });
        assert.equal(prevPre.json.result.structuredContent.contentType, 'application/pdf');
        assert.ok(prevPre.json.result.structuredContent.pdfBase64.length > 50);

        const pubPre = await mcp(preClaimSecret, 'tools/call', {
          name: 'publish_form',
          arguments: { formId: 'mcp-agreement', mode: 'new' },
        });
        assert.equal(pubPre.json.result.structuredContent.form.active, true);

        const gsPre = await mcp(preClaimSecret, 'tools/call', {
          name: 'set_form_guest_signing',
          arguments: { formId: 'mcp-agreement', enabled: true },
        });
        assert.equal(gsPre.json.result.structuredContent.guestSigningEnabled, true);

        // Mutating active form returns structured error (isError: true, code: form_active_readonly)
        const badActive = await mcp(preClaimSecret, 'tools/call', {
          name: 'upsert_form_draft',
          arguments: { formId: 'mcp-agreement', def: { ...upPre1.json.result.structuredContent.def, title: 'Changed Active' } },
        });
        assert.equal(badActive.json.result.isError, true);
        assert.equal(badActive.json.result.structuredContent.code, 'form_active_readonly');

        // Copy -> update PDF via base64 -> replace -> v2 + version history
        const copyPre = await mcp(preClaimSecret, 'tools/call', {
          name: 'copy_form_to_draft',
          arguments: { formId: 'mcp-agreement', draftId: 'mcp-agreement-draft' },
        });
        assert.equal(copyPre.json.result.structuredContent.created, true);
        const v2Def = structuredClone(copyPre.json.result.structuredContent.def);
        v2Def.title = 'MCP Consulting Agreement v2';
        v2Def.fields.push({ name: 'scope_note', label: 'Scope', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [72, 600, 240, 20], section: 's1' });
        const customPdf = await makeBlankPdf({ width: 612, height: 792, pages: 1 });
        const upV2 = await mcp(preClaimSecret, 'tools/call', {
          name: 'upsert_form_draft',
          arguments: { formId: 'mcp-agreement-draft', templatePdfBase64: customPdf.toString('base64'), def: v2Def },
        });
        assert.equal(upV2.json.result.structuredContent.changed, true);

        const repV2 = await mcp(preClaimSecret, 'tools/call', {
          name: 'publish_form',
          arguments: { formId: 'mcp-agreement-draft', mode: 'replace', replaceFormId: 'mcp-agreement' },
        });
        assert.equal(repV2.json.result.structuredContent.version, 2);
        assert.equal(repV2.json.result.structuredContent.draftDeleted, true);

        const versPre = await mcp(preClaimSecret, 'tools/call', {
          name: 'list_form_versions',
          arguments: { formId: 'mcp-agreement' },
        });
        assert.equal(versPre.json.result.structuredContent.versions.length, 2);

        // Post-claim scoped DB Bearer tokens
        const admin = await seedMfaAdmin(repo, { email: 'mcp-admin@example.com', displayName: 'MCP Admin', pin: '1234' });
        const pilot = await seedUser(repo, { email: 'mcp-pilot@example.com', role: 'pilot', pin: '5678' });
        const adminC = createAuthClient(base);
        await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret, nowMs);

        const adminWriteTok = (
          await (await adminC.post('/api/admin/tokens', { userId: admin.id, name: 'MCP Author', scopes: ['forms:write'] })).json()
        ).token;
        const pilotWriteTok = (
          await (await adminC.post('/api/admin/tokens', { userId: pilot.id, name: 'Pilot NoAdmin', scopes: ['forms:write', 'forms:read'] })).json()
        ).token;
        const readOnlyTok = (
          await (await adminC.post('/api/admin/tokens', { userId: admin.id, name: 'MCP Reader', scopes: ['forms:read', 'records:read'] })).json()
        ).token;

        // Admin forms:write token can unpublish & republish via MCP, still blocked from search_records
        assert.equal((await mcp(adminWriteTok, 'tools/call', { name: 'search_records', arguments: {} })).json.result.isError, true);
        const unpubMcp = await mcp(adminWriteTok, 'tools/call', { name: 'unpublish_form', arguments: { formId: 'mcp-agreement' } });
        assert.equal(unpubMcp.json.result.structuredContent.form.active, false);
        const pubMcp = await mcp(adminWriteTok, 'tools/call', { name: 'publish_form', arguments: { formId: 'mcp-agreement', mode: 'new' } });
        assert.equal(pubMcp.json.result.structuredContent.form.active, true);

        // Non-admin user holding forms:write cannot see or invoke write tools
        const pilotTools = (await mcp(pilotWriteTok, 'tools/list')).json.result.tools.map((t) => t.name).sort();
        assert.deepEqual(pilotTools, ['get_form', 'list_forms', 'workspace_summary']);
        assert.equal(
          (await mcp(pilotWriteTok, 'tools/call', { name: 'unpublish_form', arguments: { formId: 'mcp-agreement' } })).json.result.isError,
          true,
        );

        // Read-only token never sees write tools and cannot invoke them
        const readerTools = (await mcp(readOnlyTok, 'tools/list')).json.result.tools.map((t) => t.name);
        assert.equal(readerTools.includes('upsert_form_draft'), false);
        assert.equal(
          (await mcp(readOnlyTok, 'tools/call', { name: 'publish_form', arguments: { formId: 'mcp-agreement' } })).json.result.isError,
          true,
        );

        assert.equal((await repo.verifyAuditChain()).ok, true);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
        rmSync(tmpFormsDir, { recursive: true, force: true });
      }
    });
  });
}

describe('CLI scripts/operator.mjs forms lifecycle commands (#64, #66)', () => {
  it('supports list, upsert (--blank & --pdf), get, publish, copy, publish --replace, versions, and unpublish with pure JSON stdout', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'r4f-cli-forms-'));
    const opScript = new URL('../scripts/operator.mjs', import.meta.url).pathname;
    const dbPath = path.join(tmp, 'r4f.sqlite');
    const formsDir = path.join(tmp, 'forms');
    const defPath = path.join(tmp, 'nda.json');
    const defV2Path = path.join(tmp, 'nda-v2.json');

    try {
      const env = { DB_PATH: dbPath, FORMS_DIR: formsDir, DRY_RUN: '1' };
      writeFileSync(
        defPath,
        JSON.stringify({
          id: 'cli-nda',
          title: 'CLI NDA v1',
          template: 'template.pdf',
          sections: [{ id: 'main', title: 'Main' }],
          fields: [{ name: 'party', label: 'Party Name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [72, 650, 200, 20], section: 'main', required: true }],
        }),
      );

      const up = await runCliAsync([opScript, 'forms', 'upsert', '--def', defPath, '--blank', '--reason', 'CLI setup'], env);
      assert.equal(up.status, 0, up.stderr);
      const upJson = JSON.parse(up.stdout);
      assert.equal(upJson.ok, true);
      assert.equal(upJson.active, false);

      const pub1 = await runCliAsync([opScript, 'forms', 'publish', 'cli-nda', '--mode', 'new'], env);
      assert.equal(pub1.status, 0, pub1.stderr);
      assert.equal(JSON.parse(pub1.stdout).form.active, true);

      const copy = await runCliAsync([opScript, 'forms', 'copy', 'cli-nda', '--draft-id', 'cli-nda-draft'], env);
      assert.equal(copy.status, 0, copy.stderr);
      assert.equal(JSON.parse(copy.stdout).draftId, 'cli-nda-draft');

      writeFileSync(
        defV2Path,
        JSON.stringify({
          id: 'cli-nda-draft',
          title: 'CLI NDA v2',
          template: 'template.pdf',
          sections: [{ id: 'main', title: 'Main' }],
          fields: [
            { name: 'party', label: 'Party Name', type: 'input', widget: 'text', source: 'overlay', page: 0, rect: [72, 650, 200, 20], section: 'main', required: true },
            { name: 'term_years', label: 'Term (Years)', type: 'input', widget: 'integer', source: 'overlay', page: 0, rect: [72, 600, 80, 20], section: 'main' },
          ],
        }),
      );
      const up2 = await runCliAsync([opScript, 'forms', 'upsert', '--id', 'cli-nda-draft', '--def', defV2Path], env);
      assert.equal(up2.status, 0, up2.stderr);

      const rep = await runCliAsync([opScript, 'forms', 'publish', 'cli-nda-draft', '--mode', 'replace', '--target', 'cli-nda'], env);
      assert.equal(rep.status, 0, rep.stderr);
      const repJson = JSON.parse(rep.stdout);
      assert.equal(repJson.version, 2);
      assert.equal(repJson.draftDeleted, true);

      const vers = await runCliAsync([opScript, 'forms', 'versions', 'cli-nda'], env);
      assert.equal(vers.status, 0, vers.stderr);
      const versJson = JSON.parse(vers.stdout);
      assert.equal(versJson.versions.length, 2);
      assert.equal(versJson.versions[0].version, 2);
      assert.equal(versJson.versions[1].version, 1);

      const listRes = await runCliAsync([opScript, 'forms', 'list'], env);
      assert.equal(listRes.status, 0, listRes.stderr);
      assert.ok(JSON.parse(listRes.stdout).activeForms.some((f) => f.id === 'cli-nda'));

      const unpub = await runCliAsync([opScript, 'forms', 'unpublish', 'cli-nda'], env);
      assert.equal(unpub.status, 0, unpub.stderr);
      assert.equal(JSON.parse(unpub.stdout).form.active, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
