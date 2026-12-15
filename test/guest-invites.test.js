import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from '../src/app.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';
import { createDeliveryService } from '../src/delivery/service.js';
import { loadRegistry } from '../src/forms/registry.js';
import { syncBundledFormsToRepo } from '../src/forms/vault-service.js';
import { createGuestService } from '../src/guest/service.js';
import {
  describeGuestTerminalState,
  extractGuestToken,
  validateGuestSignSubmission,
} from '../public/guest-logic.js';
import {
  guestStatusLabel,
  guestStatusPillKind,
  validateGuestInviteForm,
} from '../public/guest-links/guest-links-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

describe('Guest signing UI hardening, route isolation & pure logic helpers', () => {
  it('enforces CSP/hardening and strict workspace isolation on guest.html and guest-links UI', async () => {
    const [guestHtml, guestJs, opHtml, opJs, vaultFormHtml, vaultFormJs] = await Promise.all([
      readFile(new URL('../public/guest.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/guest.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/guest-links/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/guest-links/guest-links.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/vault/form.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/vault/form-control.js', import.meta.url), 'utf8'),
    ]);

    for (const html of [guestHtml, opHtml, vaultFormHtml]) {
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
    }
    for (const js of [guestJs, opJs, vaultFormJs]) {
      assert.doesNotMatch(js, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    }

    // Strict isolation: guest.html & guest.js must never load auth.js or link to workspace routes
    assert.doesNotMatch(guestHtml, /auth\.js|\/records\/|\/vault\/|\/admin\/|\/delivery\/|\/builder\/|\/login\.html/);
    assert.doesNotMatch(guestJs, /auth\.js|\/records\/|\/vault\/|\/admin\/|\/delivery\/|\/builder\/|\/login\.html/);

    // Operator page controls start disabled until init() finishes, and handlers bind synchronously
    for (const id of ['guestFormSelect', 'guestRecipientName', 'guestRecipientEmail', 'guestTtlHours', 'createGuestBtn']) {
      assert.match(opHtml, new RegExp(`<(?:input|select|button)[^>]*id="${id}"[^>]*\\bdisabled\\b`));
    }
    assert.ok(opJs.indexOf("$('createGuestForm').addEventListener('submit'") < opJs.indexOf('void init();'));
    assert.ok(vaultFormJs.indexOf("$('guestSigningForm').addEventListener('submit'") < vaultFormJs.indexOf('void init();'));
    assert.match(vaultFormHtml, /id="guestSigningToggle"[^>]*\bdisabled\b/);
    assert.match(vaultFormHtml, /id="saveGuestSigningBtn"[^>]*\bdisabled\b/);
  });

  it('validates guest-logic and guest-links-logic helpers', () => {
    assert.equal(extractGuestToken('/guest/r4fg_abc123'), 'r4fg_abc123');
    assert.equal(extractGuestToken('/guest/r4fg_abc123/'), 'r4fg_abc123');
    assert.equal(extractGuestToken('/records/'), '');

    assert.equal(describeGuestTerminalState(409, { code: 'invite_consumed' }).kind, 'completed');
    assert.equal(describeGuestTerminalState(410, { code: 'invite_revoked' }).kind, 'revoked');
    assert.equal(describeGuestTerminalState(410, { code: 'invite_expired' }).kind, 'expired');
    assert.equal(describeGuestTerminalState(403, { code: 'guest_signing_disabled' }).kind, 'disabled');
    assert.equal(describeGuestTerminalState(404, { code: 'invalid_invite' }).kind, 'invalid');

    assert.equal(validateGuestSignSubmission({ signerName: 'A', intentConfirmed: true }).ok, false);
    assert.equal(validateGuestSignSubmission({ signerName: 'Jane Doe', intentConfirmed: false }).ok, false);
    assert.equal(
      validateGuestSignSubmission({ signerName: 'Jane Doe', intentConfirmed: true, requireEmailCode: true, emailCode: '123' }).ok,
      false,
    );
    assert.equal(
      validateGuestSignSubmission({
        signerName: 'Jane Doe',
        intentConfirmed: true,
        signatureField: 'sig',
        values: {},
      }).ok,
      false,
    );
    assert.deepEqual(
      validateGuestSignSubmission({
        signerName: '  Jane Doe  ',
        intentConfirmed: true,
        requireEmailCode: true,
        emailCode: '482910',
        signatureField: 'sig',
        values: { sig: 'data:image/png;base64,abc' },
      }),
      { ok: true, signerName: 'Jane Doe', emailCode: '482910' },
    );

    assert.equal(guestStatusPillKind('pending'), 'amber');
    assert.equal(guestStatusPillKind('consumed'), 'green');
    assert.equal(guestStatusPillKind('revoked'), 'red');
    assert.equal(guestStatusLabel('consumed'), 'Completed');

    assert.equal(validateGuestInviteForm({ formId: '' }).ok, false);
    assert.equal(validateGuestInviteForm({ formId: 'tech-log-form1', requireEmailCode: true }).ok, false);
    assert.equal(validateGuestInviteForm({ formId: 'tech-log-form1', sendEmail: true, recipientEmail: 'bad-email' }).ok, false);
    const valid = validateGuestInviteForm({
      formId: 'tech-log-form1',
      recipientName: 'Contract Pilot',
      recipientEmail: 'pilot@example.com',
      requireEmailCode: true,
      sendEmail: true,
      ttlHours: 48,
      prefill: { tail: 'N940CL', blankField: '   ' },
      lockedFields: ['tail', 'tail'],
    });
    assert.equal(valid.ok, true);
    assert.deepEqual(valid.value.prefill, { tail: 'N940CL' });
    assert.deepEqual(valid.value.lockedFields, ['tail']);
  });
});

for (const backend of batchBackends()) {
  describe(`One-time guest / external signer form links (${backend.name})`, () => {
    let store;
    let repo;
    let registry;
    let clockMs;
    let authService;
    let deliveryService;
    let guestService;
    let server;
    let base;
    let sentEmails;
    let admin;
    let pilot;
    let mechanic;
    let viewer;
    let cAdmin;
    let cPilot;
    let cMechanic;
    let cViewer;

    before(async () => {
      clockMs = Date.parse('2026-12-14T12:00:00.000Z');
      sentEmails = [];
      store = backend.create();
      repo = await store.open();
      registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);
      await syncBundledFormsToRepo({ registry, repo, defaultActive: true });

      const config = loadConfig({ DRY_RUN: '0', MFA_KEY: TEST_MFA_KEY, MAIL_FROM: 'noreply@example.com' });
      const sendSpy = async (_cfg, msg) => {
        sentEmails.push(msg);
        return { id: `msg-${sentEmails.length}` };
      };

      authService = createAuthService({ repo, config });
      deliveryService = createDeliveryService({ repo, registry, config, send: sendSpy, logger: silentLogger });
      guestService = createGuestService({
        repo,
        registry,
        config,
        send: sendSpy,
        logger: silentLogger,
        clock: () => new Date(clockMs),
      });

      admin = await seedMfaAdmin(repo, {
        email: 'admin@example.com',
        displayName: 'Chief Admin',
        password: 'admin-long-passphrase',
        pin: '1234',
      });
      pilot = await seedUser(repo, {
        email: 'pilot@example.com',
        displayName: 'Line Pilot',
        role: 'pilot',
        password: 'pilot-long-passphrase',
        pin: '2222',
      });
      mechanic = await seedUser(repo, {
        email: 'mech@example.com',
        displayName: 'Lead Mechanic',
        role: 'mechanic',
        password: 'mech-long-passphrase',
        pin: '3333',
      });
      viewer = await seedUser(repo, {
        email: 'viewer@example.com',
        displayName: 'Read Viewer',
        role: 'viewer',
        password: 'viewer-long-passphrase',
      });

      server = createServer({
        config,
        registry,
        repo,
        send: sendSpy,
        authService,
        deliveryService,
        guestService,
        logger: silentLogger,
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;

      cAdmin = createAuthClient(base);
      await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret);

      cPilot = createAuthClient(base);
      assert.equal((await cPilot.login(pilot.email, 'pilot-long-passphrase')).status, 200);

      cMechanic = createAuthClient(base);
      assert.equal((await cMechanic.login(mechanic.email, 'mech-long-passphrase')).status, 200);

      cViewer = createAuthClient(base);
      assert.equal((await cViewer.login(viewer.email, 'viewer-long-passphrase')).status, 200);
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      await repo.close();
      await store.dispose();
    });

    it('defaults guest signing OFF on all forms, blocks multi-stage forms, and enforces MFA admin + Human-Locked Signing Boundary', async () => {
      // Every bundled form starts with guestSigningEnabled = false (Part 135 / A025 safe default)
      const formsRes = await cAdmin.get('/api/forms');
      assert.equal(formsRes.status, 200);
      const { forms } = await formsRes.json();
      assert.ok(forms.length >= 4);
      for (const f of forms) {
        assert.equal(f.guestSigningEnabled, false, `${f.id} must default to guestSigningEnabled=false`);
      }

      // Creating a guest link before opting in returns 403 guest_signing_disabled
      const disabledRes = await cAdmin.post('/api/guest-invites', { formId: 'tech-log-form1' });
      assert.equal(disabledRes.status, 403);
      assert.equal((await disabledRes.json()).code, 'guest_signing_disabled');

      // Multi-stage forms cannot opt into guest signing
      const stagedRes = await cAdmin.put('/api/admin/forms/mx-discrepancy-mel/guest-signing', { enabled: true });
      assert.equal(stagedRes.status, 400);
      assert.equal((await stagedRes.json()).code, 'staged_form_unsupported');

      // Non-admins, viewers, unauthenticated, and Bearer tokens cannot toggle guest signing or create invites
      const anon = createAuthClient(base);
      assert.equal((await anon.put('/api/admin/forms/tech-log-form1/guest-signing', { enabled: true })).status, 401);
      assert.equal((await cPilot.put('/api/admin/forms/tech-log-form1/guest-signing', { enabled: true })).status, 403);
      assert.equal((await cViewer.get('/api/guest-invites')).status, 403);
      assert.equal((await cViewer.post('/api/guest-invites', { formId: 'tech-log-form1' })).status, 403);

      const adminToken = (
        await authService.createApiToken({
          userId: admin.id,
          name: 'Full Read Token',
          scopes: ['records:read', 'forms:read', 'batch:read', 'batch:prepare', 'batch:download', 'bot:read'],
          actorUserId: admin.id,
        })
      ).token;
      assert.equal(
        (await anon.put('/api/admin/forms/tech-log-form1/guest-signing', { enabled: true }, { bearer: adminToken })).status,
        403,
      );
      assert.equal((await anon.get('/api/guest-invites', { bearer: adminToken })).status, 403);
      assert.equal((await anon.post('/api/guest-invites', { formId: 'tech-log-form1' }, { bearer: adminToken })).status, 403);

      // Admin without MFA is rejected on Vault toggle
      const plainAdmin = await seedUser(repo, {
        email: 'nomfa@example.com',
        displayName: 'No MFA Admin',
        role: 'admin',
        password: 'admin-long-passphrase',
      });
      const cNoMfa = createAuthClient(base);
      assert.equal((await cNoMfa.login(plainAdmin.email, 'admin-long-passphrase')).status, 200);
      const noMfaToggle = await cNoMfa.put('/api/admin/forms/tech-log-form1/guest-signing', { enabled: true });
      assert.equal(noMfaToggle.status, 403);
      assert.equal((await noMfaToggle.json()).code, 'mfa_enrollment_required');

      // MFA-verified admin enables guest signing on tech-log-form1 and cdc-attachment-a
      const enableRes = await cAdmin.put('/api/admin/forms/tech-log-form1/guest-signing', { enabled: true });
      assert.equal(enableRes.status, 200);
      const enableBody = await enableRes.json();
      assert.equal(enableBody.guestSigningEnabled, true);
      assert.equal(enableBody.form.guestSigningEnabled, true);

      const enableCdc = await cAdmin.put('/api/admin/forms/cdc-attachment-a/guest-signing', { enabled: true });
      assert.equal(enableCdc.status, 200);

      // Confirm /api/forms/:id and /api/admin/vault reflect opt-in state
      const fDetail = await (await cPilot.get('/api/forms/tech-log-form1')).json();
      assert.equal(fDetail.guestSigningEnabled, true);
      const vault = await (await cAdmin.get('/api/admin/vault')).json();
      const tlVault = vault.catalog.find((f) => f.id === 'tech-log-form1');
      const mxVault = vault.catalog.find((f) => f.id === 'mx-discrepancy-mel');
      assert.equal(tlVault.guestSigningEnabled, true);
      assert.equal(mxVault.guestSigningEnabled, false);
    });

    it('completes end-to-end guest link creation, locked prefill enforcement, preview, atomic signing, serial allocation, PDF retention, delivery outbox, and audit attribution', async () => {
      // Configure an email Delivery Destination for tech-log-form1 so guest signing enqueues delivery
      const destRes = await cAdmin.post('/api/admin/delivery/destinations', {
        name: 'Ops Records Inbox',
        adapter: 'email',
        scopeType: 'form',
        formId: 'tech-log-form1',
        config: { to: ['ops-records@example.com'] },
      });
      assert.equal(destRes.status, 201);

      const emailsBefore = sentEmails.length;
      const createRes = await cPilot.post('/api/guest-invites', {
        formId: 'tech-log-form1',
        recipientName: 'Alex Contractpilot',
        recipientEmail: 'contract@example.com',
        sendEmail: true,
        ttlHours: 24,
        prefill: { tail: 'N940CL', leg1_origin: 'KTEB' },
        lockedFields: ['tail'],
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.match(created.token, /^r4fg_/);
      assert.equal(created.guestUrl, `${base}/guest/${created.token}`);
      assert.equal(created.invite.status, 'pending');
      assert.deepEqual(created.invite.lockedFields, ['tail']);
      assert.equal(created.emailDelivery.sent, true);
      assert.equal(sentEmails.length, emailsBefore + 1);
      assert.ok(sentEmails[sentEmails.length - 1].text.includes(created.guestUrl));

      // Verify raw token is NOT stored in DB — only token_sha256
      const p = (n) => (repo.dialect === 'postgres' ? `$${n}` : '?');
      const rawRows = await repo._raw(`SELECT token_sha256, token_prefix FROM guest_invites WHERE id = ${p(1)}`, [created.invite.id]);
      assert.equal(rawRows.length, 1);
      assert.equal(rawRows[0].token_sha256, sha256(created.token));
      assert.notEqual(rawRows[0].token_sha256, created.token);

      // Mechanic cannot see or revoke pilot's invite; admin can see all
      const mechList = await (await cMechanic.get('/api/guest-invites')).json();
      assert.equal(mechList.invites.some((i) => i.id === created.invite.id), false);
      assert.equal((await cMechanic.req('DELETE', `/api/guest-invites/${created.invite.id}`)).status, 403);
      const adminList = await (await cAdmin.get('/api/guest-invites')).json();
      assert.equal(adminList.invites.some((i) => i.id === created.invite.id), true);

      // Isolated guest HTML page serves with CSP & no-store, no auth required
      const htmlRes = await fetch(`${base}/guest/${created.token}`);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
      assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
      assert.match(htmlRes.headers.get('content-security-policy') || '', /script-src 'self'/);
      await htmlRes.text();

      // Strict cross-route isolation: guest token grants ZERO access to workspace APIs
      const anon = createAuthClient(base);
      for (const p of [
        '/api/records',
        '/api/forms',
        '/api/admin/vault',
        '/api/admin/users',
        '/api/admin/delivery/destinations',
        '/api/batch/batches',
        '/api/guest-invites',
      ]) {
        assert.equal((await anon.get(p, { bearer: created.token })).status, 401, `Bearer guest token blocked on ${p}`);
        assert.equal(
          (await anon.get(p, { headers: { Cookie: `r4f_session=${created.token}` } })).status,
          401,
          `Cookie guest token blocked on ${p}`,
        );
      }

      // Guest fetches their single form session
      const sessionRes = await fetch(`${base}/api/guest/${created.token}`);
      assert.equal(sessionRes.status, 200);
      const session = await sessionRes.json();
      assert.equal(session.status, 'pending');
      assert.equal(session.form.id, 'tech-log-form1');
      assert.deepEqual(session.prefill, { tail: 'N940CL', leg1_origin: 'KTEB' });
      assert.deepEqual(session.lockedFields, ['tail']);
      assert.equal(session.recipientName, 'Alex Contractpilot');
      assert.equal(session.tokenSha256, undefined);

      // Preview PDF works without consuming invite or issuing a serial
      const vals = { ...form1Values(), tail: 'N940CL', leg1_origin: 'KTEB' };
      const prevRes = await fetch(`${base}/api/guest/${created.token}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: vals }),
      });
      assert.equal(prevRes.status, 200);
      assert.match(prevRes.headers.get('content-type') || '', /application\/pdf/);
      const prevBuf = Buffer.from(await prevRes.arrayBuffer());
      assert.ok(prevBuf.subarray(0, 5).toString('ascii') === '%PDF-');

      // Tampering with locked prefill field is rejected (400 locked_field) and does NOT consume invite
      const tamperRes = await fetch(`${base}/api/guest/${created.token}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signerName: 'Alex Contractpilot',
          intentConfirmed: true,
          values: { ...vals, tail: 'N999XX' },
        }),
      });
      assert.equal(tamperRes.status, 400);
      assert.equal((await tamperRes.json()).code, 'locked_field');

      // Missing intent confirmation is rejected (400) and does NOT consume invite
      const noIntentRes = await fetch(`${base}/api/guest/${created.token}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signerName: 'Alex Contractpilot',
          intentConfirmed: false,
          values: vals,
        }),
      });
      assert.equal(noIntentRes.status, 400);
      assert.equal((await noIntentRes.json()).code, 'intent_required');

      // Valid guest submission (NO workspace login, NO PIN!)
      const { tail: _omitLocked, ...guestSubmittedVals } = vals;
      const subRes = await fetch(`${base}/api/guest/${created.token}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signerName: 'Alex Contractpilot',
          intentConfirmed: true,
          values: guestSubmittedVals,
        }),
      });
      assert.equal(subRes.status, 200);
      const sub = await subRes.json();
      assert.equal(sub.ok, true);
      assert.equal(sub.signerName, 'Alex Contractpilot');
      assert.match(sub.serial, /^0CL 000001$/);
      assert.match(sub.pdfSha256, /^[0-9a-f]{64}$/);
      const signedPdf = Buffer.from(sub.pdfBase64, 'base64');
      assert.equal(sha256(signedPdf), sub.pdfSha256);

      // Re-opening or re-submitting returns 409 invite_consumed with ZERO record data exposure
      const reopenRes = await fetch(`${base}/api/guest/${created.token}`);
      assert.equal(reopenRes.status, 409);
      const reopenBody = await reopenRes.json();
      assert.equal(reopenBody.code, 'invite_consumed');
      assert.ok(reopenBody.completedAt);
      assert.equal(reopenBody.form, undefined);
      assert.equal(reopenBody.prefill, undefined);
      assert.equal(reopenBody.submissionId, undefined);
      assert.equal(reopenBody.pdfBase64, undefined);

      const reuseRes = await fetch(`${base}/api/guest/${created.token}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signerName: 'Alex Contractpilot', intentConfirmed: true, values: guestSubmittedVals }),
      });
      assert.equal(reuseRes.status, 409);
      assert.equal((await reuseRes.json()).code, 'invite_consumed');

      // Verify retained submission, PDF hash, invite linkage, delivery outbox job, and audit attribution + chain
      const updatedInvite = await repo.getGuestInvite(created.invite.id);
      assert.ok(updatedInvite.submissionId > 0);
      assert.equal(updatedInvite.signerName, 'Alex Contractpilot');

      const record = await repo.getSubmission(updatedInvite.submissionId);
      assert.equal(record.userId, null);
      assert.equal(record.signerName, 'Alex Contractpilot');
      assert.equal(record.serial, '0CL 000001');
      assert.equal(record.pdfSha256, sub.pdfSha256);
      const retainedPdf = await repo.getSubmissionPdf(record.id);
      assert.equal(sha256(retainedPdf), sub.pdfSha256);

      const jobs = await repo.listDeliveryJobs({ limit: 20 });
      assert.ok(jobs.some((j) => j.entityId === record.id && j.eventType === 'form.signed'));

      const audits = await repo.listAudit({ entityType: 'submission', entityId: String(record.id) });
      const guestAudit = audits.find((a) => a.action === 'submission.guest_signed');
      assert.ok(guestAudit, 'submission.guest_signed audit entry must exist');
      assert.equal(guestAudit.actorUserId, null);
      assert.equal(guestAudit.details.via, 'guest-link');
      assert.equal(guestAudit.details.guest_invite_id, created.invite.id);
      assert.equal(guestAudit.details.created_by_user_id, pilot.id);
      assert.equal(guestAudit.details.signerName, 'Alex Contractpilot');
      assert.equal(guestAudit.details.serial, '0CL 000001');
      assert.equal(guestAudit.details.pdfSha256, sub.pdfSha256);

      const chain = await repo.verifyAuditChain();
      assert.equal(chain.ok, true);
    });

    it('enforces atomic single-use consumption under concurrent submissions (no duplicate records or serials)', async () => {
      const createRes = await cAdmin.post('/api/guest-invites', {
        formId: 'tech-log-form1',
        prefill: { tail: 'N777ZZ' },
        lockedFields: ['tail'],
      });
      assert.equal(createRes.status, 201);
      const { token } = await createRes.json();

      const vals = { ...form1Values(), tail: 'N777ZZ' };
      const { tail: _locked, ...submitVals } = vals;

      const results = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          fetch(`${base}/api/guest/${token}/submit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              signerName: `Concurrent Signer ${idx}`,
              intentConfirmed: true,
              values: submitVals,
            }),
          }).then(async (r) => ({ status: r.status, body: await r.json() })),
        ),
      );

      const winners = results.filter((r) => r.status === 200);
      const losers = results.filter((r) => r.status === 409 && r.body.code === 'invite_consumed');
      assert.equal(winners.length, 1, `expected exactly 1 winner, got ${winners.length}`);
      assert.equal(losers.length, 4, `expected 4 conflict losers, got ${losers.length}`);

      const serials = await repo.listSerials({ scope: 'N777ZZ' });
      assert.equal(serials.length, 1);
    });

    it('enforces optional 6-digit email verification code, lockout, and verified email audit attribution', async () => {
      const createRes = await cAdmin.post('/api/guest-invites', {
        formId: 'cdc-attachment-a',
        recipientName: 'Traveler Guest',
        recipientEmail: 'traveler@example.com',
        requireEmailCode: true,
      });
      assert.equal(createRes.status, 201);
      const { token, invite } = await createRes.json();

      const cdcVals = {
        printedName: 'Traveler Guest',
        option: 'self',
        affirm: true,
        signature: fakeSignaturePng(),
        signDate: '2026-12-14',
      };

      // Submitting without verification code fails (401)
      const noCodeRes = await fetch(`${base}/api/guest/${token}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signerName: 'Traveler Guest', intentConfirmed: true, values: cdcVals }),
      });
      assert.equal(noCodeRes.status, 401);
      assert.equal((await noCodeRes.json()).code, 'email_code_required');

      // Request email verification code
      const beforeEmails = sentEmails.length;
      const otpReq = await fetch(`${base}/api/guest/${token}/email-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(otpReq.status, 200);
      const otpBody = await otpReq.json();
      assert.equal(otpBody.ok, true);
      assert.equal(otpBody.maskedEmail, 't***r@example.com');
      assert.equal(sentEmails.length, beforeEmails + 1);
      const codeMatch = sentEmails[sentEmails.length - 1].text.match(/\b(\d{6})\b/);
      assert.ok(codeMatch, '6-digit verification code must be emailed');
      const realCode = codeMatch[1];

      // Wrong code fails (401) with attemptsRemaining, without consuming invite
      const wrongCode = realCode === '000000' ? '111111' : '000000';
      const badOtpRes = await fetch(`${base}/api/guest/${token}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signerName: 'Traveler Guest',
          intentConfirmed: true,
          emailCode: wrongCode,
          values: cdcVals,
        }),
      });
      assert.equal(badOtpRes.status, 401);
      const badOtpBody = await badOtpRes.json();
      assert.equal(badOtpBody.code, 'invalid_email_code');
      assert.equal(badOtpBody.attemptsRemaining, 4);

      // Correct code succeeds and records verifiedEmail in audit_log
      const okRes = await fetch(`${base}/api/guest/${token}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signerName: 'Traveler Guest',
          intentConfirmed: true,
          emailCode: realCode,
          values: cdcVals,
        }),
      });
      assert.equal(okRes.status, 200);
      const updated = await repo.getGuestInvite(invite.id);
      assert.ok(updated.emailVerifiedAt);
      assert.ok(updated.submissionId > 0);

      const audits = await repo.listAudit({ entityType: 'submission', entityId: String(updated.submissionId) });
      const guestAudit = audits.find((a) => a.action === 'submission.guest_signed');
      assert.equal(guestAudit.details.verifiedEmail, 'traveler@example.com');
      assert.ok(guestAudit.details.emailVerifiedAt);
      assert.equal((await repo.verifyAuditChain()).ok, true);
    });

    it('rejects revoked, expired, unknown, and mid-flight disabled tokens cleanly', async () => {
      // Unknown token
      const unknownRes = await fetch(`${base}/api/guest/r4fg_doesnotexist123456`);
      assert.equal(unknownRes.status, 404);
      assert.equal((await unknownRes.json()).code, 'invalid_invite');

      // Revoked invite
      const revCreate = await (await cPilot.post('/api/guest-invites', { formId: 'cdc-attachment-a', ttlMinutes: 30 })).json();
      const delRes = await cPilot.req('DELETE', `/api/guest-invites/${revCreate.invite.id}`);
      assert.equal(delRes.status, 200);
      assert.equal((await delRes.json()).invite.status, 'revoked');

      const revGet = await fetch(`${base}/api/guest/${revCreate.token}`);
      assert.equal(revGet.status, 410);
      assert.equal((await revGet.json()).code, 'invite_revoked');

      const revSub = await fetch(`${base}/api/guest/${revCreate.token}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signerName: 'Late Signer', intentConfirmed: true, values: {} }),
      });
      assert.equal(revSub.status, 410);
      assert.equal((await revSub.json()).code, 'invite_revoked');

      // Expired invite (advance clock past ttlMinutes)
      const expCreate = await (await cAdmin.post('/api/guest-invites', { formId: 'cdc-attachment-a', ttlMinutes: 10 })).json();
      clockMs += 11 * 60_000;
      const expGet = await fetch(`${base}/api/guest/${expCreate.token}`);
      assert.equal(expGet.status, 410);
      assert.equal((await expGet.json()).code, 'invite_expired');

      // Mid-flight Vault opt-out immediately blocks pending invites
      const midCreate = await (await cAdmin.post('/api/guest-invites', { formId: 'cdc-attachment-a', ttlMinutes: 60 })).json();
      assert.equal((await cAdmin.put('/api/admin/forms/cdc-attachment-a/guest-signing', { enabled: false })).status, 200);
      const blockedGet = await fetch(`${base}/api/guest/${midCreate.token}`);
      assert.equal(blockedGet.status, 403);
      assert.equal((await blockedGet.json()).code, 'guest_signing_disabled');

      // Audit chain remains intact across every create/revoke/toggle/sign event
      const chain = await repo.verifyAuditChain();
      assert.equal(chain.ok, true);
    });
  });
}
