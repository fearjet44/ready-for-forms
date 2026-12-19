import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { createBatchService } from '../src/batch/service.js';
import { createBotActions } from '../src/bot/actions.js';
import { createBotApp } from '../src/bot/routes.js';
import { loadBatchConfig, loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import {
  canStartBatchSigning,
  formatBatchDatePreview,
  formatBatchTimeZoneHint,
} from '../public/batch/logic.js';
import { validateWorkspaceTimeZoneInput } from '../public/configure/configure-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeLetterPdf } from './batch/fixtures.js';
import { fakeSignaturePng } from './fixtures/values.js';
import { createAuthClient, hexText, loginAdminWithMfa, pageContent, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const pub = (rel) => readFileSync(new URL(`../public/${rel}`, import.meta.url), 'utf8');
const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

describe('Walkthrough v0.9.0 pure unit checks (#93, #94)', () => {
  describe('#93 Batch Step 2 Place and sign guard', () => {
    it('disables Place and sign when <New Signature> mode is selected even if a prior signature is attached', () => {
      const docs = [{ id: 1, status: 'pending' }];
      const attachedBatch = { id: 1, hasSignature: true, completedAt: null };

      assert.equal(canStartBatchSigning({ batch: attachedBatch, documents: docs, signatureMode: 'new' }), false);
      assert.equal(canStartBatchSigning({ batch: attachedBatch, documents: docs, signatureMode: 'saved' }), true);
      assert.equal(canStartBatchSigning({ batch: attachedBatch, documents: docs, signatureMode: 'current' }), true);
      assert.equal(canStartBatchSigning({ batch: attachedBatch, documents: docs, signatureMode: null }), true);

      assert.equal(canStartBatchSigning({ batch: { id: 1, hasSignature: false, completedAt: null }, documents: docs, signatureMode: 'saved' }), false);
      assert.equal(canStartBatchSigning({ batch: attachedBatch, documents: [], signatureMode: 'saved' }), false);
      assert.equal(canStartBatchSigning({ batch: { ...attachedBatch, completedAt: '2026-12-18T12:00:00Z' }, documents: docs, signatureMode: 'saved' }), false);
      assert.equal(canStartBatchSigning({ batch: null, documents: docs, signatureMode: 'saved' }), false);
    });

    it('wires step2SigMode, canStartBatchSigning, date preview, and timezone hint in batch UI', () => {
      const batchHtml = pub('batch/index.html');
      const batchJs = pub('batch/batch.js');

      assert.match(batchHtml, /id="setupTimezoneHint"/);
      assert.doesNotMatch(batchHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
      assert.doesNotMatch(batchJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
      assert.match(batchJs, /step2SigMode:\s*null/);
      assert.match(batchJs, /state\.step2SigMode\s*=\s*mode;/);
      assert.match(batchJs, /canStartBatchSigning\(/);
      assert.match(batchJs, /formatBatchDatePreview\(/);
      assert.match(batchJs, /formatBatchTimeZoneHint\(/);
    });
  });

  describe('#94 DEFAULT_TIMEZONE config, preview formatting, and Configure UI invariants', () => {
    it('validates DEFAULT_TIMEZONE in loadBatchConfig and validateWorkspaceTimeZoneInput', () => {
      const empty = loadBatchConfig({});
      assert.equal(empty.defaultTimeZone, null);
      assert.equal(empty.defaultTimeZoneInvalid, false);

      const valid = loadBatchConfig({ DEFAULT_TIMEZONE: ' America/Chicago ' });
      assert.equal(valid.defaultTimeZone, 'America/Chicago');
      assert.equal(valid.defaultTimeZoneInvalid, false);

      const invalid = loadBatchConfig({ DEFAULT_TIMEZONE: 'Mars/Olympus' });
      assert.equal(invalid.defaultTimeZone, null);
      assert.equal(invalid.defaultTimeZoneInvalid, true);

      assert.deepEqual(validateWorkspaceTimeZoneInput(''), { ok: true, value: { timeZone: null } });
      assert.deepEqual(validateWorkspaceTimeZoneInput('   '), { ok: true, value: { timeZone: null } });
      assert.deepEqual(validateWorkspaceTimeZoneInput(' America/Chicago '), {
        ok: true,
        value: { timeZone: 'America/Chicago' },
      });
      const bad = validateWorkspaceTimeZoneInput('Not/A_Zone');
      assert.equal(bad.ok, false);
      assert.equal(bad.field, 'workspaceTimeZone');
    });

    it('formats near-midnight date preview in batch time zone and surfaces UTC vs browser difference', () => {
      // 2026-12-19T02:30:00Z is still 2026-12-18 in America/Chicago (UTC-6).
      const nearMidnight = new Date('2026-12-19T02:30:00Z');
      assert.equal(formatBatchDatePreview(nearMidnight, 'UTC'), '2026-12-19');
      assert.equal(formatBatchDatePreview(nearMidnight, 'America/Chicago'), '2026-12-18');
      assert.match(formatBatchDatePreview(nearMidnight, 'Invalid/Zone'), /^\d{4}-\d{2}-\d{2}$/);

      assert.equal(formatBatchTimeZoneHint(''), '');
      assert.equal(formatBatchTimeZoneHint('America/Chicago', 'America/Chicago'), 'Signed date time zone: America/Chicago.');
      assert.equal(formatBatchTimeZoneHint('UTC', 'UTC'), 'Signed date time zone: UTC.');
      const mismatch = formatBatchTimeZoneHint('UTC', 'America/Chicago');
      assert.match(mismatch, /UTC/);
      assert.match(mismatch, /America\/Chicago/);
      assert.match(mismatch, /Org Configure/);
    });

    it('hardens #workspaceTimeZoneCard controls disabled initially and binds submit synchronously', () => {
      const cfgHtml = pub('configure/index.html');
      const cfgJs = pub('configure/configure.js');

      assert.match(cfgHtml, /id="workspaceTimeZoneCard"/);
      for (const id of ['workspaceTimeZone', 'useBrowserTimeZoneBtn', 'saveWorkspaceTimeZoneBtn']) {
        assert.match(cfgHtml, new RegExp(`<(?:input|button)[^>]*id="${id}"[^>]*\\bdisabled\\b`), `#${id} starts disabled`);
      }
      assert.doesNotMatch(cfgHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
      assert.doesNotMatch(cfgJs, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);

      const initCall = cfgJs.indexOf('void init();');
      const bindIdx = cfgJs.indexOf("$('workspaceTimeZoneForm')?.addEventListener('submit'");
      assert.ok(initCall !== -1 && bindIdx !== -1 && bindIdx < initCall, 'workspaceTimeZoneForm submit bound before init()');
    });
  });
});

for (const backend of batchBackends()) {
  describe(`Walkthrough v0.9.0 #94 workspace default timezone E2E (${backend.name})`, () => {
    let store;
    let repo;
    let server;
    let base;
    let botServer;
    let botBase;
    let admin;
    let pilot;
    let adminC;
    let pilotC;
    let prepToken;
    let readToken;

    const nearMidnight = new Date('2026-12-19T02:30:00Z'); // 2026-12-18 20:30 CST in America/Chicago

    before(async () => {
      store = backend.create();
      repo = await store.open();
      const config = loadConfig({
        DRY_RUN: '1',
        R4F_PLAN: 'team',
        MFA_KEY: TEST_MFA_KEY,
        BOT_API_ENABLED: '1',
      });
      const authService = createAuthService({ repo, config });
      const batchService = createBatchService({
        repo,
        limits: config.batch,
        clock: () => nearMidnight,
      });

      admin = await seedMfaAdmin(repo, {
        email: 'v090-admin@example.com',
        displayName: 'V090 Admin',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      pilot = await seedUser(repo, {
        email: 'v090-pilot@example.com',
        displayName: 'V090 Pilot',
        role: 'pilot',
        password: 'pilot-long-passphrase',
        pin: '5678',
      });

      prepToken = (await authService.createApiToken({ userId: admin.id, name: 'Prep Agent', scopes: ['batch:prepare'], actorUserId: admin.id })).token;
      readToken = (await authService.createApiToken({ userId: admin.id, name: 'Read Agent', scopes: ['batch:read'], actorUserId: admin.id })).token;

      server = createServer({ config, registry, repo, authService, batchService, logger: silentLogger });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${server.address().port}`;

      const botActions = createBotActions({ repo, service: batchService });
      botServer = http.createServer(createBotApp({ config, repo, actions: botActions, logger: silentLogger, verifyToken: (t) => authService.verifyBotToken(t) }));
      await new Promise((r) => botServer.listen(0, '127.0.0.1', r));
      botBase = `http://127.0.0.1:${botServer.address().port}`;

      adminC = createAuthClient(base);
      await loginAdminWithMfa(adminC, admin.email, 'admin-long-passphrase', admin.mfaSecret);
      pilotC = createAuthClient(base);
      assert.equal((await pilotC.login(pilot.email, 'pilot-long-passphrase')).status, 200);
    });

    after(async () => {
      await new Promise((r) => botServer.close(r));
      await new Promise((r) => server.close(r));
      await repo.close();
      await store.dispose();
    });

    it('falls back UTC -> DEFAULT_TIMEZONE env -> org.timezone setting, supports explicit override, and exposes timezone on Bot/MCP/audit', async () => {
      // 1. Default without org setting or env fallback is UTC
      const initialCfg = await (await adminC.get('/api/admin/org-settings')).json();
      assert.equal(initialCfg.timezone.timeZone, null);
      assert.equal(initialCfg.timezone.effectiveTimeZone, 'UTC');
      assert.equal(initialCfg.timezone.source, 'default');

      const utcRes = await fetch(`${base}/api/batch/batches`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${prepToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Default UTC Batch' }),
      });
      assert.equal(utcRes.status, 201);
      const { batch: utcBatch } = await utcRes.json();
      assert.equal(utcBatch.timezone, 'UTC');

      // 2. Non-admin and bearer tokens cannot modify org timezone
      assert.equal((await pilotC.put('/api/admin/org-settings/timezone', { timeZone: 'America/Chicago' })).status, 403);
      const tokPut = await fetch(`${base}/api/admin/org-settings/timezone`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${prepToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeZone: 'America/Chicago' }),
      });
      assert.equal(tokPut.status, 403);

      // 3. Invalid IANA timezone returns 400 invalid_timezone
      const badRes = await adminC.put('/api/admin/org-settings/timezone', { timeZone: 'Invalid/Nowhere' });
      assert.equal(badRes.status, 400);
      assert.equal((await badRes.json()).code, 'invalid_timezone');

      // 4. DEFAULT_TIMEZONE env fallback applies when no DB org setting is configured
      const envConfig = loadConfig({ DRY_RUN: '1', DEFAULT_TIMEZONE: 'America/Denver' });
      const envBatchSvc = createBatchService({ repo, limits: envConfig.batch, clock: () => nearMidnight });
      const envBatch = await envBatchSvc.createBatch({ name: 'Env Fallback Batch', actorUserId: admin.id });
      assert.equal(envBatch.timezone, 'America/Denver');

      // 5. Admin sets workspace default timezone -> overrides env fallback and stamps local date near midnight
      const saveRes = await adminC.put('/api/admin/org-settings/timezone', { timeZone: 'America/Chicago' });
      assert.equal(saveRes.status, 200);
      const savedPayload = await saveRes.json();
      assert.equal(savedPayload.timezone.timeZone, 'America/Chicago');
      assert.equal(savedPayload.timezone.effectiveTimeZone, 'America/Chicago');
      assert.equal(savedPayload.timezone.source, 'admin');

      const overriddenEnvBatch = await envBatchSvc.createBatch({ name: 'Admin Overrides Env', actorUserId: admin.id });
      assert.equal(overriddenEnvBatch.timezone, 'America/Chicago');

      const apiRes = await fetch(`${base}/api/batch/batches`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${prepToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent Chicago Batch' }),
      });
      assert.equal(apiRes.status, 201);
      const { batch: chicagoBatch } = await apiRes.json();
      assert.equal(chicagoBatch.timezone, 'America/Chicago');

      // Bot API create with omitted timezone also inherits workspace default and includes timezone in summary
      const botCreate = await fetch(`${botBase}/api/bot/batches`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${prepToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Bot Chicago Batch' }),
      });
      assert.equal(botCreate.status, 201);
      const { batch: botBatch } = await botCreate.json();
      assert.equal(botBatch.timezone, 'America/Chicago');

      // Upload + sign near midnight UTC -> stamps 2026-12-18 (CST), not 2026-12-19 (UTC)
      const pdfBytes = await fakeLetterPdf({ pilot: 'Timezone Tester' });
      const upRes = await fetch(`${base}/api/batch/batches/${chicagoBatch.id}/documents?name=near-midnight.pdf`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${prepToken}`, 'Content-Type': 'application/pdf' },
        body: pdfBytes,
      });
      assert.equal(upRes.status, 201);
      const { document: doc } = await upRes.json();

      assert.equal(
        (await adminC.put(`/api/batch/batches/${chicagoBatch.id}/signature`, { signerName: 'V090 Admin', signature: fakeSignaturePng() })).status,
        200,
      );
      assert.equal(
        (await adminC.put(`/api/batch/batches/${chicagoBatch.id}/placement`, { placement: { page: 0, anchor: 'end', x: 0.12, y: 0.72, w: 0.3, h: 0.07 } })).status,
        200,
      );
      assert.equal((await adminC.post('/api/auth/verify-batch-pin', { pin: '1234', intentConfirmed: true })).status, 200);
      const signRes = await adminC.post(`/api/batch/batches/${chicagoBatch.id}/documents/${doc.id}/sign`, {});
      assert.equal(signRes.status, 200);

      const signedPdfBytes = Buffer.from(
        await (await adminC.get(`/api/batch/batches/${chicagoBatch.id}/documents/${doc.id}/signed.pdf`)).arrayBuffer(),
      );
      const content = await pageContent(signedPdfBytes, 0);
      assert.ok(content.includes(hexText('2026-12-18')), 'expected CST date 2026-12-18 stamped in signed PDF');
      assert.ok(!content.includes(hexText('2026-12-19')), 'did not expect UTC next-day date 2026-12-19 in signed PDF');

      // 6. Explicit timezone overrides workspace default
      const explicitRes = await fetch(`${base}/api/batch/batches`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${prepToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Explicit NY Batch', timezone: 'America/New_York' }),
      });
      assert.equal(explicitRes.status, 201);
      assert.equal((await explicitRes.json()).batch.timezone, 'America/New_York');

      // 7. MCP workspace_summary exposes defaultTimeZone and list_batches includes timezone
      const mcpInit = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workspace_summary', arguments: {} } }),
      });
      assert.equal(mcpInit.status, 200);
      const mcpSummary = JSON.parse((await mcpInit.json()).result.content[0].text);
      assert.equal(mcpSummary.defaultTimeZone, 'America/Chicago');

      const mcpBatchesRes = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${readToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_batches', arguments: {} } }),
      });
      const mcpBatches = JSON.parse((await mcpBatchesRes.json()).result.content[0].text).batches;
      assert.equal(mcpBatches.find((b) => b.batchId === chicagoBatch.id)?.timezone, 'America/Chicago');

      // 8. Clearing org timezone reverts effective default back to UTC (or env) and audits both changes
      const clearRes = await adminC.put('/api/admin/org-settings/timezone', { timeZone: null });
      assert.equal(clearRes.status, 200);
      const cleared = await clearRes.json();
      assert.equal(cleared.timezone.timeZone, null);
      assert.equal(cleared.timezone.effectiveTimeZone, 'UTC');

      const createAudits = await repo.listAudit({ action: 'batch.create', entityType: 'batch', entityId: chicagoBatch.id });
      assert.equal(createAudits[0]?.details?.timezone, 'America/Chicago');

      const tzAudits = await repo.listAudit({ action: 'settings.org_timezone' });
      assert.ok(tzAudits.length >= 2);
      assert.ok(tzAudits.some((a) => a.details.timeZone === 'America/Chicago'));
      assert.ok(tzAudits.some((a) => a.details.timeZone === null && a.details.previousTimeZone === 'America/Chicago'));
    });
  });
}
