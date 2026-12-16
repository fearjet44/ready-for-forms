import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/app.js';
import { createAgentService } from '../src/agent/service.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { batchBackends } from './batch/backends.js';
import { form1Values } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

for (const backend of batchBackends()) {
  describe(`One-time agent invite registration & onboarding (${backend.name})`, () => {
    let store;
    let repo;
    let clockMs;
    let authService;
    let agentService;
    let server;
    let base;
    let admin;
    let cAdmin;
    let pilot;
    let viewer;

    before(async () => {
      clockMs = Date.parse('2026-12-12T10:00:00.000Z');
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      const config = loadConfig({ DRY_RUN: '1', MFA_KEY: TEST_MFA_KEY });
      authService = createAuthService({ repo, config });
      agentService = createAgentService({ repo, clock: () => new Date(clockMs) });
      admin = await seedMfaAdmin(repo, {
        email: 'owner@example.com',
        displayName: 'Owner Admin',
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
        displayName: 'Read Viewer',
        role: 'viewer',
        password: 'viewer-long-passphrase',
      });

      server = createServer({ config, registry, repo, authService, agentService, logger: silentLogger });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;

      cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret);
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
    });

    it('requires MFA-verified admin session on /api/admin/agent-invites and blocks Bearer tokens', async () => {
      const anon = createAuthClient(base);
      assert.equal((await anon.get('/api/admin/agent-invites')).status, 401);
      assert.equal((await anon.post('/api/admin/agent-invites', { label: 'X' })).status, 401);

      const pilotClient = createAuthClient(base);
      assert.equal((await pilotClient.login(pilot.email, 'pilot-long-passphrase')).status, 200);
      assert.equal((await pilotClient.get('/api/admin/agent-invites')).status, 403);
      assert.equal((await pilotClient.post('/api/admin/agent-invites', { label: 'X' })).status, 403);

      const plainAdmin = await seedUser(repo, {
        email: 'nomfa-admin@example.com',
        displayName: 'NoMFA Admin',
        role: 'admin',
        password: 'admin-long-passphrase',
      });
      const noMfaClient = createAuthClient(base);
      assert.equal((await noMfaClient.login(plainAdmin.email, 'admin-long-passphrase')).status, 200);
      const noMfaRes = await noMfaClient.post('/api/admin/agent-invites', { label: 'X' });
      assert.equal(noMfaRes.status, 403);
      assert.equal((await noMfaRes.json()).code, 'mfa_enrollment_required');

      const adminToken = (
        await authService.createApiToken({
          userId: admin.id,
          name: 'Admin Token',
          scopes: ['records:read'],
          actorUserId: admin.id,
        })
      ).token;
      assert.equal((await anon.get('/api/admin/agent-invites', { bearer: adminToken })).status, 403);
    });

    it('completes end-to-end single-use invite redemption -> MCP/REST queries -> enforces Human-Locked Signing Boundary', async () => {
      // Refuses batch:prepare invite for viewer role
      const badScope = await cAdmin.post('/api/admin/agent-invites', {
        label: 'Viewer Prep',
        userId: viewer.id,
        scopes: ['batch:prepare'],
      });
      assert.equal(badScope.status, 400);

      // Generate one-click agent invite (defaults to max non-signing privilege for the user's role)
      const createRes = await cAdmin.post('/api/admin/agent-invites', {
        label: 'Owner Claude Code',
        ttlMinutes: 15,
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.match(created.code, /^r4fi_/);
      assert.equal(created.invite.scopes.includes('batch:prepare'), true);
      assert.equal(created.invite.scopes.includes('forms:write'), true);
      assert.equal(created.register_url, `${base}/api/agent/register`);
      assert.equal(created.mcp_url, `${base}/api/mcp`);
      assert.ok(created.curl_example.includes(created.code));
      assert.ok(created.agent_prompt.includes(created.code));
      assert.ok(created.agent_prompt.includes('/api/mcp'));

      // Explicit read-only invite for viewer works (omits batch:prepare) and blocks batch preparation
      const roCreate = await cAdmin.post('/api/admin/agent-invites', {
        label: 'Read Only Viewer',
        userId: viewer.id,
        ttlMinutes: 15,
      });
      assert.equal(roCreate.status, 201);
      const roInvite = await roCreate.json();
      assert.equal(roInvite.invite.scopes.includes('batch:prepare'), false);
      const roRedeem = await fetch(`${base}/api/agent/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: roInvite.code, agent_name: 'Viewer Bot' }),
      });
      assert.equal(roRedeem.status, 201);
      const roToken = (await roRedeem.json()).token;
      assert.equal(
        (
          await fetch(`${base}/api/batch/batches`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${roToken}` },
            body: JSON.stringify({}),
          })
        ).status,
        403,
      );

      // GET /api/admin/agent-invites never leaks plaintext code or codeSha256
      const listRes = await cAdmin.get('/api/admin/agent-invites');
      assert.equal(listRes.status, 200);
      const listText = await listRes.text();
      assert.equal(listText.includes(created.code), false);
      assert.equal(listText.includes('codeSha256'), false);

      // Agent redeems one-time invite without CSRF or cookie
      const regRes = await fetch(`${base}/api/agent/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: created.code, agent_name: 'Claude Code CLI' }),
      });
      assert.equal(regRes.status, 201);
      const reg = await regRes.json();
      assert.match(reg.token, /^r4f_/);
      assert.equal(reg.agent_name, 'Claude Code CLI');
      assert.equal(reg.workspace.mcp_url, `${base}/api/mcp`);
      assert.equal(reg.workspace.signing_authority, false);
      assert.equal(reg.capabilities.read_records, true);
      assert.equal(reg.capabilities.verify_pdfs, true);
      assert.equal(reg.capabilities.can_sign, false);
      assert.equal(reg.capabilities.can_approve, false);
      assert.equal(reg.capabilities.can_void, false);

      // Replay fails (code burned on first use)
      const replayRes = await fetch(`${base}/api/agent/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: created.code, agent_name: 'Second Agent' }),
      });
      assert.equal(replayRes.status, 409);
      assert.equal((await replayRes.json()).code, 'invite_consumed');

      // Newly minted token works immediately on GET /api/records AND POST /api/mcp
      const recRes = await fetch(`${base}/api/records?limit=1`, {
        headers: { Authorization: `Bearer ${reg.token}` },
      });
      assert.equal(recRes.status, 200);

      const mcpInit = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });
      assert.equal(mcpInit.status, 200);

      const mcpTools = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_forms', arguments: {} } }),
      });
      const mcpToolsBody = await mcpTools.json();
      assert.ok(mcpToolsBody.result.structuredContent.forms.some((f) => f.id === 'tech-log-form1'));

      // Human-Locked Signing Boundary: token refused on signing & admin routes
      const signAttempt = await fetch(`${base}/api/forms/tech-log-form1/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
        body: JSON.stringify({ values: form1Values(), pin: '1234', intentConfirmed: true }),
      });
      assert.equal(signAttempt.status, 403);

      const adminAttempt = await fetch(`${base}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
        body: JSON.stringify({ email: 'rogue@example.com' }),
      });
      assert.equal(adminAttempt.status, 403);

      // Admin default invite includes batch:prepare (and rename/placement), while signing & admin stay strictly locked
      const batchPrepAttempt = await fetch(`${base}/api/batch/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` },
        body: JSON.stringify({ name: 'Agent Staged Batch' }),
      });
      assert.equal(batchPrepAttempt.status, 201);
    });

    it('guarantees atomic single-use redemption under parallel race conditions', async () => {
      const createRes = await cAdmin.post('/api/admin/agent-invites', { label: 'Race Test', ttlMinutes: 15 });
      assert.equal(createRes.status, 201);
      const { code, invite } = await createRes.json();

      const responses = await Promise.all(
        [1, 2, 3, 4, 5].map((i) =>
          fetch(`${base}/api/agent/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code, agent_name: `Racer-${i}` }),
          }).then(async (r) => ({ status: r.status, body: await r.json() })),
        ),
      );

      const winners = responses.filter((r) => r.status === 201);
      const losers = responses.filter((r) => r.status === 409);
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 4);
      for (const l of losers) assert.equal(l.body.code, 'invite_consumed');

      const tokens = (await repo.listApiTokens()).filter((t) => t.id === winners[0].body.token_id);
      assert.equal(tokens.length, 1);
      assert.equal((await repo.getAgentInvite(invite.id)).issuedTokenId, tokens[0].id);
    });

    it('enforces expiry, revocation, rate-limiting, and audit hash chain integrity', async () => {
      // Expiry test via injectable clock
      const expCreate = await cAdmin.post('/api/admin/agent-invites', { label: 'Short TTL', ttlMinutes: 5 });
      const expInvite = await expCreate.json();
      clockMs += 6 * 60_000;
      const expRedeem = await fetch(`${base}/api/agent/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: expInvite.code, agent_name: 'Late Agent' }),
      });
      assert.equal(expRedeem.status, 410);
      assert.equal((await expRedeem.json()).code, 'invite_expired');

      // Revocation test
      const revCreate = await cAdmin.post('/api/admin/agent-invites', { label: 'Revokable', ttlMinutes: 15 });
      const revInvite = await revCreate.json();
      const delRes = await cAdmin.req('DELETE', `/api/admin/agent-invites/${revInvite.invite.id}`);
      assert.equal(delRes.status, 200);
      assert.equal((await delRes.json()).invite.status, 'revoked');

      const revRedeem = await fetch(`${base}/api/agent/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: revInvite.code, agent_name: 'Blocked Agent' }),
      });
      assert.equal(revRedeem.status, 410);
      assert.equal((await revRedeem.json()).code, 'invite_revoked');

      // Consumed invite cannot be revoked (409)
      const okCreate = await cAdmin.post('/api/admin/agent-invites', { label: 'Consume Then Delete', ttlMinutes: 15 });
      const okInvite = await okCreate.json();
      assert.equal(
        (
          await fetch(`${base}/api/agent/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: okInvite.code }),
          })
        ).status,
        201,
      );
      const delConsumed = await cAdmin.req('DELETE', `/api/admin/agent-invites/${okInvite.invite.id}`);
      assert.equal(delConsumed.status, 409);

      // Rate-limit bad codes -> 429 after window threshold
      let hit429 = false;
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`${base}/api/agent/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: 'r4fi_wrong_code_' + i }),
        });
        if (res.status === 429) {
          hit429 = true;
          break;
        }
      }
      assert.equal(hit429, true);

      // Audit chain integrity intact across all invite/redemption/rejection events
      const auditVerify = await cAdmin.get('/api/audit/verify');
      assert.equal(auditVerify.status, 200);
      assert.equal((await auditVerify.json()).ok, true);
    });
  });
}
