import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { bootstrapAdminIfEmpty } from '../src/auth/bootstrap.js';
import { createAuthService } from '../src/auth/service.js';
import { buildWelcomeEmail } from '../src/auth/welcome.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { tidySubject } from '../src/forms/generic.js';
import { appendSignatureCertificate } from '../src/pdf/evidence.js';
import { jobStatusLabel, adapterLabel } from '../public/delivery/delivery-logic.js';
import { batchBackends } from './batch/backends.js';
import { createAuthClient, silentLogger, TEST_MFA_KEY, pageContent, hexText } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);
const pub = (rel) => readFileSync(new URL('../public/' + rel, import.meta.url), 'utf8');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

function extractSixDigitCode(text) {
  const m = String(text || '').match(/^\s*(\d{6})\s*$/m) || String(text || '').match(/\b(\d{6})\b/);
  return m ? m[1] : null;
}
function extractClaimToken(text) {
  const m = String(text || '').match(/[?&]claim=([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}
function makeFakeMailer() {
  const sent = [];
  const send = async (_cfg, msg) => {
    sent.push(msg);
    return { ok: true, id: 'fake-' + sent.length };
  };
  return { sent, send };
}

describe('Walkthrough 12/16 polish (#68, #69, #70, #71)', () => {
  it('#68 Delivery queue filters and Configure serial list use human labels, keeping raw values', () => {
    const delivery = pub('delivery/index.html');
    for (const [value, label] of [
      ['pending', 'Pending'],
      ['processing', 'Processing'],
      ['succeeded', 'Succeeded'],
      ['failed', 'Failed (will retry)'],
      ['dead', 'Dead (gave up)'],
      ['email', 'Email'],
      ['webhook', 'Signed Webhook'],
      ['s3', 'S3-Compatible Storage'],
      ['dropbox', 'Dropbox'],
    ]) {
      assert.ok(delivery.includes('<option value="' + value + '">' + label + '</option>'), value + ' -> ' + label);
      assert.ok(!delivery.includes('<option value="' + value + '">' + value + '</option>'), 'raw ' + value);
    }
    const configure = pub('configure/index.html');
    assert.ok(configure.includes('<option value="issued">Issued</option>'));
    assert.ok(configure.includes('<option value="void">Void</option>'));
    assert.ok(pub('configure/configure.js').includes('serialStatusLabel(s.status)'));
    assert.equal(jobStatusLabel('dead'), 'Dead (gave up)');
    assert.equal(jobStatusLabel('weird'), 'weird');
    assert.equal(adapterLabel('s3'), 'S3-Compatible Storage');
  });

  it('#69 certificate labels the pre-certificate hash and tells readers to compare the downloaded file with Records', async () => {
    const base = await PDFDocument.create();
    base.addPage([612, 792]);
    const bytes = Buffer.from(await base.save());
    const contentSha = sha256(bytes);
    const out = await appendSignatureCertificate(bytes, {
      formTitle: 'Multi Page Agreement',
      formId: 'multi-page',
      recordId: 2,
      contentSha256: contentSha,
      entries: [{ signerName: 'Test Signer', signedAt: '2026-12-16T14:00:00Z', signatureSha256: 'a'.repeat(64) }],
    });
    const doc = await PDFDocument.load(out);
    const text = await pageContent(out, doc.getPageCount() - 1);
    assert.ok(text.includes(hexText('Signed Form SHA-256')));
    assert.ok(!text.includes(hexText('Document SHA-256')));
    assert.ok(text.includes(hexText(contentSha)), 'pre-certificate hash printed');
    assert.ok(text.includes(hexText('To verify this file').slice(1, -1)));
    assert.ok(!text.includes(hexText('Compare the downloaded PDF SHA-256 against the immutable record in Records.')));
    assert.notEqual(sha256(out), contentSha, 'final file hash differs from the printed form-pages hash');
    assert.ok(pub('records/records.js').includes("['PDF SHA-256 (downloaded file)'"));
  });

  it('#70 welcome email describes email-code 2FA by default instead of a required authenticator app', () => {
    const text = buildWelcomeEmail({ recipientName: 'Sam', claimUrl: 'https://x.example/login.html?claim=abc', expiresAt: 'soon' });
    assert.ok(!/Authenticator app required/i.test(text));
    assert.match(text, /turns on Email 2FA \(the default\)/);
    assert.match(text, /passkey or an authenticator app/);
    const solo = buildWelcomeEmail({ claimUrl: 'https://x.example/c', expiresAt: 'soon', mfaOptional: true });
    assert.match(solo, /confirm your email address with a 6-digit code/);
    assert.match(solo, /On Solo plans, 2FA is optional/);
    for (const f of ['login.html', 'vault/vault.js', 'delivery/delivery.js', 'configure/configure.js']) {
      assert.ok(!pub(f).includes('enroll TOTP MFA'), f);
    }
  });

  it('#71 tidySubject drops a dangling separator when the serial is empty', () => {
    assert.equal(tidySubject('Multi Page Agreement 1216 - ', 'Multi Page Agreement 1216'), 'Multi Page Agreement 1216');
    assert.equal(tidySubject('Multi Page Agreement 1216 - MP-0007', 'x'), 'Multi Page Agreement 1216 - MP-0007');
    assert.equal(tidySubject(' - ', 'Fallback Title'), 'Fallback Title');
  });

  it('#71 multi-page fill groups fields by page and Guest Links checkboxes span the full row', () => {
    const fill = pub('fill.js');
    assert.ok(fill.includes('multiPageFieldGroups(def, fields)'));
    assert.ok(fill.includes('Page ' + '$' + '{group.page + 1}'));
    const guest = pub('guest-links/index.html');
    const i = guest.indexOf('for="guestRequireCode"');
    const wrap = guest.lastIndexOf('<div class="field', i);
    assert.equal(guest.slice(wrap, wrap + 24), '<div class="field full">');
  });
});

for (const backend of batchBackends()) {
  describe('Solo plan optional admin 2FA (#72) (' + backend.name + ')', () => {
    async function boot(plan) {
      const store = backend.create();
      const repo = await store.open();
      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: '0',
        MAIL_PROVIDER: 'smtp',
        SMTP_HOST: 'smtp.example.com',
        MAIL_FROM: 'forms@acme.example',
        PUBLIC_URL: 'https://tenant.acme.example',
        ADMIN_EMAIL: 'founder@acme.example',
        ADMIN_NAME: 'Founder Admin',
        ...(plan ? { R4F_PLAN: plan } : {}),
      });
      const authService = createAuthService({ repo, config });
      const { sent, send } = makeFakeMailer();
      const server = createServer({ config, registry, repo, authService, send, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = 'http://127.0.0.1:' + server.address().port;
      await bootstrapAdminIfEmpty({ repo, authService, config, logger: silentLogger, send });
      return { repo, config, sent, server, base, store };
    }

    async function claimWithEmailCode(ctx) {
      const claimToken = extractClaimToken(ctx.sent[0].text);
      assert.ok(claimToken);
      const c = createAuthClient(ctx.base);
      assert.equal((await c.post('/api/auth/claim-admin/verify-code', { claimToken })).status, 200);
      assert.equal(
        (await c.post('/api/auth/claim-admin/send-email-code', { claimToken, email: 'founder@acme.example' })).status,
        200,
      );
      const otp = extractSixDigitCode(ctx.sent[ctx.sent.length - 1].text);
      const v = await c.post('/api/auth/claim-admin/verify-email-code', { claimToken, email: 'founder@acme.example', code: otp });
      assert.equal(v.status, 200);
      const { emailVerifiedProof } = await v.json();
      return { c, claimToken, emailVerifiedProof };
    }

    it('Solo: email code still verifies the email at claim, 2FA stays off, admin pages unlock, and enabling 2FA later is enforced', async () => {
      const ctx = await boot('solo');
      try {
        assert.equal(ctx.config.auth.adminMfaOptional, true);
        assert.match(ctx.sent[0].text, /On Solo plans, 2FA is optional/);
        const anon = await (await fetch(ctx.base + '/api/auth/me')).json();
        assert.equal(anon.adminMfaOptional, true);
        assert.equal(anon.plan, 'solo');

        const { c, claimToken, emailVerifiedProof } = await claimWithEmailCode(ctx);
        const bad = await c.post('/api/auth/claim-admin', {
          claimToken,
          email: 'other@acme.example',
          displayName: 'Founder Admin',
          password: 'very-strong-founder-password',
          emailVerifiedProof,
        });
        assert.equal(bad.status, 400);

        const claimRes = await c.post('/api/auth/claim-admin', {
          claimToken,
          email: 'founder@acme.example',
          displayName: 'Founder Admin',
          password: 'very-strong-founder-password',
          emailVerifiedProof,
        });
        assert.equal(claimRes.status, 201);
        const claimBody = await claimRes.json();
        assert.equal(claimBody.adminMfaOptional, true);
        assert.equal(claimBody.emailVerified, true);
        assert.equal(claimBody.mfaEnrollmentRequired, false);
        assert.equal(claimBody.user.mfaEnabled, false, 'email verification does not switch on Email 2FA on Solo');

        const me = await (await c.get('/api/auth/me')).json();
        assert.equal(me.adminMfaWaived, true);
        assert.equal(me.mfaEnrollmentRequired, false);
        assert.equal((await c.get('/api/admin/users')).status, 404);
        assert.equal((await c.get('/api/admin/tokens')).status, 200);
        assert.equal((await c.get('/api/admin/org-settings')).status, 200);
        assert.equal((await c.get('/api/audit/verify')).status, 200);

        const c2 = createAuthClient(ctx.base);
        const login = await c2.login('founder@acme.example', 'very-strong-founder-password');
        assert.equal(login.status, 200);
        assert.notEqual((await login.json()).mfaRequired, true);
        assert.equal((await c2.get('/api/admin/tokens')).status, 200);
        assert.equal((await c2.get('/api/admin/org-settings')).status, 200);

        const start = await c2.post('/api/auth/mfa/email/enroll/start', { currentPassword: 'very-strong-founder-password' });
        assert.equal(start.status, 200, await start.clone().text());
        const code = extractSixDigitCode(ctx.sent[ctx.sent.length - 1].text);
        const confirm = await c2.post('/api/auth/mfa/email/enroll/confirm', { code });
        assert.equal(confirm.status, 200, await confirm.clone().text());
        const meOn = await (await c2.get('/api/auth/me')).json();
        assert.equal(meOn.adminMfaWaived, false);

        const c3 = createAuthClient(ctx.base);
        const login2 = await c3.login('founder@acme.example', 'very-strong-founder-password');
        assert.equal((await login2.json()).mfaRequired, true);
        assert.equal((await c3.get('/api/admin/tokens')).status, 401);
        assert.equal((await c3.get('/api/admin/org-settings')).status, 401);
      } finally {
        ctx.server.close();
        await ctx.repo.close?.();
        await ctx.store.dispose?.();
      }
    });

    for (const plan of [undefined, 'team', 'demo', 'bogus']) {
      it('Non-Solo (' + (plan ?? 'unset') + '): admin without 2FA stays locked out of admin pages', async () => {
        const ctx = await boot(plan);
        try {
          assert.equal(ctx.config.auth.adminMfaOptional, false);
          assert.ok(!/Solo plans/.test(ctx.sent[0].text));
          const c = createAuthClient(ctx.base);
          const claimRes = await c.post('/api/auth/claim-admin', {
            claimToken: extractClaimToken(ctx.sent[0].text),
            email: 'founder@acme.example',
            displayName: 'Founder Admin',
            password: 'very-strong-founder-password',
          });
          assert.equal(claimRes.status, 201, await claimRes.clone().text());
          const body = await claimRes.json();
          assert.equal(body.mfaEnrollmentRequired, true);
          const me = await (await c.get('/api/auth/me')).json();
          assert.equal(me.mfaEnrollmentRequired, true);
          assert.equal(me.adminMfaWaived, false);
          assert.equal((await c.get('/api/admin/users')).status, 403);
        } finally {
          ctx.server.close();
          await ctx.repo.close?.();
          await ctx.store.dispose?.();
        }
      });
    }
  });
}
