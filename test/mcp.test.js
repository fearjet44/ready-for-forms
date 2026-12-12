import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { sha256 } from '../src/storage/repository.js';
import { batchBackends } from './batch/backends.js';
import { cdcValues, form1Values } from './fixtures/values.js';
import { createAuthClient, seedUser, silentLogger } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

async function mcpCall(base, token, payload, headers = {}) {
  const res = await fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: text ? JSON.parse(text) : null,
  };
}

for (const backend of batchBackends()) {
  describe(`Read-only MCP server (/api/mcp) & enhanced records API (${backend.name})`, () => {
    const p = (i) => (backend.name === 'postgres' ? `$${i}` : '?');
    let store;
    let repo;
    let authService;
    let server;
    let base;
    let outDir;
    let admin;
    let pilot;
    let viewer;
    let fullReadToken;
    let formsOnlyToken;
    let batchOnlyToken;
    let prepareOnlyToken;
    let form1Sub;
    let form1Out;
    let cdcSub;
    let batchId;

    before(async () => {
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-mcp-'));
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      const config = { ...loadConfig({ DRY_RUN: '1' }), outDir };
      authService = createAuthService({ repo, config });
      admin = await seedUser(repo, {
        email: 'admin@example.com',
        displayName: 'Chief Pilot',
        role: 'admin',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      pilot = await seedUser(repo, {
        email: 'pilot@example.com',
        displayName: 'Line Pilot',
        role: 'pilot',
        password: 'pilot-long-passphrase',
        pin: '5678',
      });
      viewer = await seedUser(repo, {
        email: 'viewer@example.com',
        displayName: 'Inspector',
        role: 'viewer',
        password: 'viewer-long-passphrase',
      });

      fullReadToken = (
        await authService.createApiToken({
          userId: viewer.id,
          name: 'Full Read MCP',
          scopes: ['records:read', 'forms:read', 'batch:read'],
          actorUserId: admin.id,
        })
      ).token;
      formsOnlyToken = (
        await authService.createApiToken({
          userId: viewer.id,
          name: 'Forms Only MCP',
          scopes: ['forms:read'],
          actorUserId: admin.id,
        })
      ).token;
      batchOnlyToken = (
        await authService.createApiToken({
          userId: viewer.id,
          name: 'Batch Only MCP',
          scopes: ['batch:read'],
          actorUserId: admin.id,
        })
      ).token;
      prepareOnlyToken = (
        await authService.createApiToken({
          userId: pilot.id,
          name: 'Prepare Only',
          scopes: ['batch:prepare'],
          actorUserId: admin.id,
        })
      ).token;

      server = createServer({ config, registry, repo, authService, version: '0.1.22-test', logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;

      const pilotClient = createAuthClient(base);
      assert.equal((await pilotClient.login(pilot.email, 'pilot-long-passphrase')).status, 200);

      const f1Res = await pilotClient.post('/api/forms/tech-log-form1/submit', {
        values: form1Values(),
        to: 'ops@example.com',
        pin: '5678',
        intentConfirmed: true,
      });
      assert.equal(f1Res.status, 200);
      form1Out = await f1Res.json();
      form1Sub = await repo.getSubmission(form1Out.submissionId);

      const cdcRes = await pilotClient.post('/api/forms/cdc-attachment-a/submit', {
        values: cdcValues(),
        to: '',
      });
      assert.equal(cdcRes.status, 200);
      cdcSub = await repo.getSubmission((await cdcRes.json()).submissionId);

      const batch = await repo.createBatch({ serialScope: 'DA', createdBy: pilot.id });
      batchId = batch.id;
      await repo.addBatchDocument({
        batchId,
        filename: 'duty-letter-1.pdf',
        pdf: Buffer.from('%PDF-1.4\n'),
        sha256: 'a'.repeat(64),
        pageCount: 1,
        maxDocuments: 50,
        maxTotalBytes: 50_000_000,
      });
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
      rmSync(outDir, { recursive: true, force: true });
    });

    it('enforces Bearer token auth, read-only scopes, HTTP method rules, and JSON-RPC error codes on /api/mcp', async () => {
      // Unauthenticated and session-cookie requests rejected (401)
      const noAuth = await mcpCall(base, null, { jsonrpc: '2.0', id: 1, method: 'initialize' });
      assert.equal(noAuth.status, 401);
      assert.equal(noAuth.headers.get('www-authenticate'), 'Bearer');

      const pilotClient = createAuthClient(base);
      assert.equal((await pilotClient.login(pilot.email, 'pilot-long-passphrase')).status, 200);
      const cookieOnly = await pilotClient.req('POST', '/api/mcp', {
        json: { jsonrpc: '2.0', id: 1, method: 'initialize' },
      });
      assert.equal(cookieOnly.status, 401);

      // Token without read-only MCP scopes gets 403
      const noReadScope = await mcpCall(base, prepareOnlyToken, { jsonrpc: '2.0', id: 1, method: 'initialize' });
      assert.equal(noReadScope.status, 403);
      assert.equal(noReadScope.json.code, 'insufficient_scope');

      // GET / DELETE -> 405 Allow: POST
      const getRes = await fetch(`${base}/api/mcp`);
      assert.equal(getRes.status, 405);
      assert.equal(getRes.headers.get('allow'), 'POST');
      const delRes = await fetch(`${base}/api/mcp`, { method: 'DELETE' });
      assert.equal(delRes.status, 405);

      // Malformed JSON -> 400 JSON-RPC -32700 Parse error
      const badJson = await mcpCall(base, fullReadToken, '{not-json');
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json.error.code, -32700);

      // Batch array -> -32600 Invalid Request
      const batchReq = await mcpCall(base, fullReadToken, []);
      assert.equal(batchReq.status, 200);
      assert.equal(batchReq.json.error.code, -32600);
    });

    it('negotiates MCP initialize, notifications/initialized, ping, and scope-filtered tools/resources', async () => {
      const init = await mcpCall(base, fullReadToken, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0' } },
      });
      assert.equal(init.status, 200);
      assert.equal(init.headers.get('mcp-protocol-version'), '2025-06-18');
      assert.equal(init.json.result.protocolVersion, '2025-06-18');
      assert.equal(init.json.result.serverInfo.name, 'ready-for-forms');
      assert.equal(init.json.result.serverInfo.version, '0.1.22-test');

      const notif = await mcpCall(base, fullReadToken, {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });
      assert.equal(notif.status, 202);
      assert.equal(notif.text, '');

      const ping = await mcpCall(base, fullReadToken, { jsonrpc: '2.0', id: 2, method: 'ping' });
      assert.equal(ping.status, 200);
      assert.deepEqual(ping.json.result, {});

      // Tool visibility strictly follows scopes
      const fullTools = (await mcpCall(base, fullReadToken, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).json.result.tools;
      const fullNames = fullTools.map((t) => t.name);
      assert.deepEqual(
        fullNames.sort(),
        ['get_batch', 'get_form', 'get_record', 'get_record_pdf', 'list_batches', 'list_forms', 'search_records', 'verify_record_pdf', 'workspace_summary'],
      );
      for (const t of fullTools) {
        assert.equal(t.annotations.readOnlyHint, true);
        assert.equal(t.annotations.destructiveHint, false);
      }

      const formTools = (await mcpCall(base, formsOnlyToken, { jsonrpc: '2.0', id: 4, method: 'tools/list' })).json.result.tools.map((t) => t.name);
      assert.deepEqual(formTools.sort(), ['get_form', 'list_forms', 'workspace_summary']);

      const batchTools = (await mcpCall(base, batchOnlyToken, { jsonrpc: '2.0', id: 5, method: 'tools/list' })).json.result.tools.map((t) => t.name);
      assert.deepEqual(batchTools.sort(), ['get_batch', 'list_batches', 'workspace_summary']);

      // Direct call to out-of-scope tool returns isError and logs denied call
      const deniedTool = await mcpCall(base, formsOnlyToken, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'search_records', arguments: {} },
      });
      assert.equal(deniedTool.status, 200);
      assert.equal(deniedTool.json.result.isError, true);

      // Resources list & templates filtered by scope
      const resList = (await mcpCall(base, fullReadToken, { jsonrpc: '2.0', id: 7, method: 'resources/list' })).json.result.resources;
      assert.deepEqual(resList.map((r) => r.uri), ['r4f://forms', 'r4f://records', 'r4f://batches']);

      const formResRead = await mcpCall(base, formsOnlyToken, {
        jsonrpc: '2.0',
        id: 8,
        method: 'resources/read',
        params: { uri: 'r4f://forms/tech-log-form1' },
      });
      const formPayload = JSON.parse(formResRead.json.result.contents[0].text);
      assert.equal(formPayload.form.id, 'tech-log-form1');

      const deniedResRead = await mcpCall(base, formsOnlyToken, {
        jsonrpc: '2.0',
        id: 9,
        method: 'resources/read',
        params: { uri: `r4f://records/${form1Sub.id}` },
      });
      assert.equal(deniedResRead.json.error.code, -32003);
    });

    it('supports structured search filters, PDF SHA-256 verification, PDF download, and enhanced /api/records', async () => {
      // Enhanced REST search by signer, field, q, includeData
      const client = createAuthClient(base);
      const restSearch = await client.get(
        '/api/records?signer=line&field=leg1_origin&fieldValue=kteb&q=3AB&includeData=1',
        { bearer: fullReadToken },
      );
      assert.equal(restSearch.status, 200);
      const restBody = await restSearch.json();
      assert.equal(restBody.records.length, 1);
      assert.equal(restBody.records[0].id, form1Sub.id);
      assert.equal(restBody.records[0].data.leg1_origin, 'KTEB');

      // REST /api/records/:id/verify
      const restVerify = await client.get(`/api/records/${form1Sub.id}/verify`, { bearer: fullReadToken });
      assert.equal(restVerify.status, 200);
      const restVerifyBody = await restVerify.json();
      assert.equal(restVerifyBody.ok, true);
      assert.equal(restVerifyBody.pdfIntegrityOk, true);
      assert.equal(restVerifyBody.computedPdfSha256, form1Out.pdfSha256);

      // MCP search_records tool
      const searchRes = await mcpCall(base, fullReadToken, {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'search_records',
          arguments: { formId: 'tech-log-form1', tail: 'N123AB', field: 'leg1_origin', fieldValue: 'KTEB' },
        },
      });
      const found = searchRes.json.result.structuredContent;
      assert.equal(found.count, 1);
      assert.equal(found.records[0].id, form1Sub.id);
      assert.equal(found.records[0].data.leg1_origin, 'KTEB');

      // MCP get_record & get_record_pdf
      const recRes = await mcpCall(base, fullReadToken, {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'get_record', arguments: { recordId: cdcSub.id } },
      });
      assert.equal(recRes.json.result.structuredContent.record.formId, 'cdc-attachment-a');

      const pdfRes = await mcpCall(base, fullReadToken, {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'get_record_pdf', arguments: { recordId: form1Sub.id } },
      });
      const pdfObj = pdfRes.json.result.structuredContent;
      assert.equal(pdfObj.pdfSha256, form1Out.pdfSha256);
      assert.equal(sha256(Buffer.from(pdfObj.pdfBase64, 'base64')), form1Out.pdfSha256);

      // MCP list_batches & get_batch
      const batchesRes = await mcpCall(base, fullReadToken, {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'list_batches', arguments: { openOnly: true } },
      });
      assert.equal(batchesRes.json.result.structuredContent.batches[0].batchId, batchId);

      const batchDetail = await mcpCall(base, fullReadToken, {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'get_batch', arguments: { batchId } },
      });
      assert.equal(batchDetail.json.result.structuredContent.documents[0].filename, 'duty-letter-1.pdf');

      // Tamper check: corrupt stored PDF bytes -> verify_record_pdf reports failure & get_record_pdf rejects
      if (repo.dialect === 'postgres') {
        await repo._raw('ALTER TABLE submissions DISABLE TRIGGER submissions_pdf_immutable');
      } else {
        await repo._raw('DROP TRIGGER submissions_pdf_immutable');
      }
      await repo._raw(`UPDATE submissions SET signed_pdf = ${p(1)} WHERE id = ${p(2)}`, [Buffer.from('%PDF-1.4 tampered'), form1Sub.id]);
      const tamperedVerify = await mcpCall(base, fullReadToken, {
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'verify_record_pdf', arguments: { recordId: form1Sub.id } },
      });
      assert.equal(tamperedVerify.json.result.structuredContent.ok, false);
      assert.equal(tamperedVerify.json.result.structuredContent.pdfIntegrityOk, false);

      const tamperedDownload = await mcpCall(base, fullReadToken, {
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: { name: 'get_record_pdf', arguments: { recordId: form1Sub.id } },
      });
      assert.equal(tamperedDownload.json.error.code, -32002);

      // Hash-chained audit log stays intact
      const chain = await repo.verifyAuditChain();
      assert.equal(chain.ok, true);
    });

    it('throttles repeated invalid Bearer attempts on /api/mcp with 429', async () => {
      const isolatedHeaders = { 'X-Forwarded-For': '198.51.100.42' };
      for (let i = 0; i < 10; i++) {
        const res = await mcpCall(base, 'r4f_invalid_token_value', { jsonrpc: '2.0', id: i, method: 'ping' }, isolatedHeaders);
        assert.equal(res.status, 401);
      }
      const blocked = await mcpCall(base, 'r4f_invalid_token_value', { jsonrpc: '2.0', id: 99, method: 'ping' }, isolatedHeaders);
      assert.equal(blocked.status, 429);
    });
  });
}
