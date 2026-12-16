import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { createServer } from '../src/app.js';
import { bootstrapAdminIfEmpty } from '../src/auth/bootstrap.js';
import { createAuthService } from '../src/auth/service.js';
import { sendAdminWelcomeEmail } from '../src/auth/welcome.js';
import { BATCH_SIGNING_INTENT, createBatchService, resolveBatchSerialConfig } from '../src/batch/service.js';
import { loadBatchConfig, loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { displayRecordStatus, isRecordSigned } from '../public/logic.js';
import { batchBackends } from './batch/backends.js';
import { readZip } from './batch/fixtures.js';
import { createAuthClient, seedMfaAdmin, silentLogger, TEST_MFA_KEY, loginAdminWithMfa } from './helpers.js';
import { fakeSignaturePng } from './fixtures/values.js';

const ALL_HTML_PAGES = [
  '../public/index.html',
  '../public/login.html',
  '../public/reset-password.html',
  '../public/mfa.html',
  '../public/account.html',
  '../public/fill.html',
  '../public/forms/cdc-attachment-a/index.html',
  '../public/batch/index.html',
  '../public/configure/index.html',
  '../public/vault/index.html',
  '../public/vault/form.html',
  '../public/delivery/index.html',
  '../public/builder/index.html',
  '../public/admin/index.html',
  '../public/records/index.html',
  '../public/logbook/index.html',
  '../public/guest.html',
  '../public/guest-links/index.html',
];

async function makeBlankPdf() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.addPage([612, 792]);
  return Buffer.from(await doc.save());
}

async function startMockSmtp() {
  const received = [];
  const server = net.createServer((socket) => {
    let buf = '';
    let inData = false;
    let current = { from: '', rcpts: [], data: '' };
    socket.write('220 mock.local ESMTP ready\r\n');
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (true) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end === -1) break;
          current.data = buf.slice(0, end);
          buf = buf.slice(end + 5);
          inData = false;
          received.push(current);
          current = { from: '', rcpts: [], data: '' };
          socket.write('250 2.0.0 OK queued\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-mock.local\r\n250 SIZE 10485760\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          current.from = line.slice(10).trim();
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          current.rcpts.push(line.slice(8).trim());
          socket.write('250 2.1.5 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    received,
    close: () => new Promise((r) => server.close(r)),
  };
}

function decodeQuotedPrintable(raw) {
  return String(raw || '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function extractClaimToken(text) {
  const source = /Content-Transfer-Encoding:\s*quoted-printable/i.test(String(text || ''))
    ? decodeQuotedPrintable(text)
    : String(text || '');
  const m = /https?:\/\/[^\s"'<>]+\/login\.html\?claim=([A-Za-z0-9_-]+)/.exec(source);
  return m ? decodeURIComponent(m[1]) : null;
}

describe('P1 UI logic & accessibility contracts (#53, #57, #61, #62)', () => {
  it('maps PIN-signed submitted records to Signed while preserving unsigned status labels (#57)', () => {
    assert.equal(isRecordSigned({ status: 'submitted', signerName: 'Justin', signedAt: '2026-12-15T00:00:00Z' }), true);
    assert.equal(isRecordSigned({ status: 'submitted', signerName: null, signedAt: null }), false);

    assert.equal(displayRecordStatus({ status: 'submitted', signerName: 'Justin', signedAt: '2026-12-15T00:00:00Z' }), 'Signed');
    assert.equal(displayRecordStatus({ status: 'submitted', signerName: null, signedAt: null }), 'Submitted');
    assert.equal(displayRecordStatus({ status: 'emailed', signerName: 'Justin', signedAt: '2026-12-15T00:00:00Z' }), 'Signed & emailed');
    assert.equal(displayRecordStatus({ status: 'emailed' }), 'Emailed');
    assert.equal(displayRecordStatus({ status: 'in_progress', signerName: 'Stage 1', signedAt: '2026-12-15T00:00:00Z' }), 'In progress');
    assert.equal(displayRecordStatus({ status: 'draft' }), 'Draft');
    assert.equal(displayRecordStatus({ status: 'void' }), 'Void');
    assert.equal(displayRecordStatus('submitted'), 'Submitted');
  });

  it('Records status filter uses friendly labels with raw query values & Admin role select sets aria-label (#57, #62)', async () => {
    const [recordsHtml, recordsJs, adminJs] = await Promise.all([
      readFile(new URL('../public/records/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/records/records.js', import.meta.url), 'utf8'),
      readFile(new URL('../public/admin/admin.js', import.meta.url), 'utf8'),
    ]);

    assert.match(recordsHtml, /<option value="in_progress">In progress<\/option>/);
    assert.match(recordsHtml, /<option value="submitted">Signed \/ Submitted<\/option>/);
    assert.match(recordsHtml, /<option value="emailed">Emailed<\/option>/);
    assert.match(recordsHtml, /<option value="void">Void<\/option>/);
    assert.match(recordsHtml, /<option value="draft">Draft<\/option>/);

    assert.match(recordsJs, /displayRecordStatus\(/);
    assert.match(adminJs, /roleSelect\.setAttribute\('aria-label', `Role for \$\{u\.displayName \|\| u\.email\}`\)/);
  });

  it('Batch page removes misleading notice, clarifies Signature Certificate difference, and exposes configurable serial prefix (#61)', async () => {
    const [batchHtml, batchJs] = await Promise.all([
      readFile(new URL('../public/batch/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/batch/batch.js', import.meta.url), 'utf8'),
    ]);

    assert.doesNotMatch(batchHtml, /Nothing is cryptographically signed/i);
    assert.doesNotMatch(batchJs, /duty assignment letters/i);
    assert.match(batchHtml, /Signature Certificate/i);
    assert.match(batchHtml, /id="batchSerialPrefix"/);
    assert.match(batchJs, /serialPrefix/);

    assert.equal(loadBatchConfig({}).serialScope, 'DA');
    assert.equal(loadBatchConfig({}).serialPrefix, 'DA-');
    assert.equal(loadBatchConfig({}).serialPadding, 4);

    const custom = loadBatchConfig({ BATCH_SERIAL_SCOPE: 'ops', BATCH_SERIAL_PREFIX: 'OPS-', BATCH_SERIAL_PADDING: '5' });
    assert.equal(custom.serialScope, 'OPS');
    assert.equal(custom.serialPrefix, 'OPS-');
    assert.equal(custom.serialPadding, 5);

    assert.deepEqual(resolveBatchSerialConfig({ serialPrefix: 'DOC-' }), {
      scope: 'DOC',
      prefix: 'DOC-',
      padding: 4,
      startNumber: 1,
    });
  });

  it('every HTML page uses closed native <dialog> elements instead of hidden role="dialog" div overlays (#53)', async () => {
    for (const rel of ALL_HTML_PAGES) {
      const html = await readFile(new URL(rel, import.meta.url), 'utf8');
      assert.doesNotMatch(html, /<div[^>]*\brole="dialog"/i, `${rel} must not use <div role="dialog">`);
      const dialogs = [...html.matchAll(/<dialog\b([^>]*)>/gi)];
      for (const [, attrs] of dialogs) {
        assert.match(attrs, /\baria-labelledby="[^"]+"/i, `${rel} <dialog> requires aria-labelledby`);
        assert.doesNotMatch(attrs, /\bopen\b/i, `${rel} <dialog> must start closed`);
      }
    }
  });
});

for (const backend of batchBackends()) {
  describe(`P1 end-to-end flows (${backend.name})`, () => {
    it('sends one first-boot welcome email with claim link, rejects reuse/expiry, and stays idempotent across restarts (#55)', async () => {
      const store = backend.create();
      const repo = await store.open();
      let nowMs = Date.UTC(2026, 11, 15, 18, 0, 0);
      const clock = () => new Date(nowMs);
      const sentMails = [];
      const capturedLogs = [];
      const spyLogger = {
        log: (...args) => capturedLogs.push(args.join(' ')),
        warn: (...args) => capturedLogs.push(args.join(' ')),
        error: (...args) => capturedLogs.push(args.join(' ')),
      };
      const fakeSend = async (_cfg, msg) => {
        sentMails.push(msg);
      };

      const config = loadConfig({
        MFA_KEY: TEST_MFA_KEY,
        DRY_RUN: 'false',
        MAIL_PROVIDER: 'postmark',
        MAIL_FROM: 'forms@example.com',
        MAIL_BCC: 'archive@example.com',
        POSTMARK_SERVER_TOKEN: 'pm-test-token',
        PUBLIC_URL: 'https://tenant.example.com',
        ADMIN_EMAIL: 'founder@example.com',
        ADMIN_NAME: 'Alex Founder',
        ADMIN_CLAIM_LINK_HOURS: '48',
      });

      const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);
      const authService = createAuthService({ repo, config, clock });
      const server = createServer({ config, registry, repo, authService, logger: spyLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        // First boot with ADMIN_EMAIL & no password -> sends 1 welcome email
        const boot1 = await bootstrapAdminIfEmpty({ repo, authService, config, logger: spyLogger, send: fakeSend, clock });
        assert.equal(boot1.welcomeSent, true);
        assert.equal(sentMails.length, 1);
        assert.equal(sentMails[0].skipBcc, true);
        assert.deepEqual(sentMails[0].to, ['founder@example.com']);
        assert.match(sentMails[0].text, /^Hi Alex Founder,/);
        assert.doesNotMatch(sentMails[0].text, /Hi there/);
        assert.match(sentMails[0].text, /authenticator app \(TOTP/i);
        assert.match(sentMails[0].text, /can be set later on your Account page, required before signing/i);

        const token1 = extractClaimToken(sentMails[0].text);
        assert.ok(token1 && token1.length >= 20, 'welcome email contains setup link token');

        // Restart / second boot -> sends nothing more (idempotent)
        const boot2 = await bootstrapAdminIfEmpty({ repo, authService, config, logger: spyLogger, send: fakeSend, clock });
        assert.equal(boot2.alreadySent, true);
        assert.equal(sentMails.length, 1);

        // Logs & audit never contain the raw token or full URL
        const auditJson = JSON.stringify(await repo.listAudit({}));
        const logText = capturedLogs.join('\n');
        assert.equal(logText.includes(token1), false);
        assert.equal(logText.includes('/login.html?claim='), false);
        assert.equal(auditJson.includes(token1), false);
        assert.equal(auditJson.includes('/login.html?claim='), false);

        // Unauthenticated GET /api/auth/me keeps exact shape and requires claim token
        const anon = createAuthClient(base);
        const me = await (await anon.get('/api/auth/me')).json();
        assert.deepEqual(me, {
          authenticated: false,
          setupRequired: true,
          mfaConfigured: true,
          email2faAvailable: true,
          claimTokenRequired: true,
          adminMfaOptional: false,
          plan: null,
          selfRegistrationEnabled: false,
          selfRegistrationPinApplicable: false,
          branding: { orgName: null, hasLogo: false, logoUrl: null },
        });

        // Invalid token is rejected, valid token verifies & returns pre-fill email/name
        const badVerify = await anon.post('/api/auth/claim-admin/verify-code', { claimToken: 'wrong-link-token' });
        assert.equal(badVerify.status, 403);

        const goodVerify = await anon.post('/api/auth/claim-admin/verify-code', { claimToken: token1 });
        assert.equal(goodVerify.status, 200);
        assert.deepEqual(await goodVerify.json(), { ok: true, email: 'founder@example.com', displayName: 'Alex Founder', email2faAvailable: true });

        // Resend via helper invalidates token1 and issues fresh token2
        const resent = await sendAdminWelcomeEmail({
          repo,
          config,
          email: 'founder@example.com',
          displayName: '',
          reason: 'support_resend',
          isResend: true,
          send: fakeSend,
          clock,
          logger: spyLogger,
        });
        assert.equal(resent.sent, true);
        assert.equal(sentMails.length, 2);
        // When name is omitted on resend, greeting falls back to 'Hello,' (never 'Hi there')
        assert.match(sentMails[1].text, /^Hello,/);
        assert.doesNotMatch(sentMails[1].text, /Hi there/);

        const token2 = extractClaimToken(sentMails[1].text);
        assert.ok(token2 && token2 !== token1);

        // Old link is invalidated
        const staleVerify = await anon.post('/api/auth/claim-admin/verify-code', { claimToken: token1 });
        assert.equal(staleVerify.status, 403);
        const staleClaim = await anon.post('/api/auth/claim-admin', {
          email: 'founder@example.com',
          displayName: 'Alex Founder',
          password: 'very-strong-admin-password',
          claimToken: token1,
        });
        assert.equal(staleClaim.status, 403);

        // Fresh link claims the admin seat cleanly, once
        const claimOk = await anon.post('/api/auth/claim-admin', {
          email: 'founder@example.com',
          displayName: 'Alex Founder',
          password: 'very-strong-admin-password',
          pin: '2468',
          claimToken: token2,
        });
        assert.equal(claimOk.status, 201);

        // Reuse or subsequent resend refused once claimed
        const reuseClaim = await anon.post('/api/auth/claim-admin', {
          email: 'other@example.com',
          displayName: 'Other',
          password: 'very-strong-admin-password',
          claimToken: token2,
        });
        assert.equal(reuseClaim.status, 409);

        await assert.rejects(
          sendAdminWelcomeEmail({
            repo,
            config,
            email: 'founder@example.com',
            isResend: true,
            send: fakeSend,
            clock,
            logger: spyLogger,
          }),
          (e) => e.code === 'already_claimed' && e.status === 409,
        );

        assert.equal((await repo.verifyAuditChain()).ok, true);
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });

    it('treats ADMIN_EMAIL without live mail/PUBLIC_URL as a first-boot no-op (#55)', async () => {
      const store = backend.create();
      const repo = await store.open();
      try {
        const config = loadConfig({ DRY_RUN: 'true', ADMIN_EMAIL: 'dry@example.com', PUBLIC_URL: 'https://tenant.example.com' });
        const authService = createAuthService({ repo, config });
        const res = await bootstrapAdminIfEmpty({ repo, authService, config, logger: silentLogger });
        assert.equal(res, null);
        assert.equal(await repo.hasSentAdminClaimToken(), false);
        assert.equal(await authService.isClaimTokenRequired(), false);
      } finally {
        await repo.close();
        await store.dispose();
      }
    });

    it('supports configurable Batch serial prefixes and names PDF/ZIP outputs using the batch scope (#61)', async () => {
      const store = backend.create();
      const repo = await store.open();
      const config = loadConfig({ MFA_KEY: TEST_MFA_KEY, DRY_RUN: 'true' });
      const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);
      const authService = createAuthService({ repo, config });
      const batchService = createBatchService({ repo, limits: config.batch });
      const admin = await seedMfaAdmin(repo, { email: 'batch-p1@example.com', displayName: 'Batch P1', pin: '1234' });
      const server = createServer({ config, registry, repo, authService, batchService, logger: silentLogger }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const c = createAuthClient(base);
        await loginAdminWithMfa(c, admin.email, 'admin-long-passphrase', admin.mfaSecret);

        // Authenticated /api/batch/session returns defaultSerialScope + defaultSerialPrefix
        const sess = await (await c.get('/api/batch/session')).json();
        assert.equal(sess.defaultSerialScope, 'DA');
        assert.equal(sess.defaultSerialPrefix, 'DA-');
        assert.equal(sess.signingIntent, BATCH_SIGNING_INTENT);

        // Create a batch with custom DOC- serial prefix
        const created = await c.post('/api/batch/batches', { timezone: 'UTC', serialPrefix: 'DOC-' });
        assert.equal(created.status, 201);
        const { batch } = await created.json();
        assert.equal(batch.serialScope, 'DOC');

        const pdfBytes = await makeBlankPdf();
        const upRes = await c.req('POST', `/api/batch/batches/${batch.id}/documents?name=Agreement.pdf`, {
          body: pdfBytes,
          headers: { 'Content-Type': 'application/pdf' },
        });
        assert.equal(upRes.status, 201);
        const { document } = await upRes.json();

        const sigRes = await c.put(`/api/batch/batches/${batch.id}/signature`, {
          signerName: 'Batch P1',
          signature: fakeSignaturePng(),
        });
        assert.equal(sigRes.status, 200);

        const placeRes = await c.put(`/api/batch/batches/${batch.id}/placement`, {
          placement: { page: 0, anchor: 'start', x: 0.1, y: 0.8, w: 0.25, h: 0.08 },
        });
        assert.equal(placeRes.status, 200);

        const signRes = await c.post(`/api/batch/batches/${batch.id}/documents/${document.id}/sign`, {
          requirePin: true,
          pin: '1234',
          intentConfirmed: true,
        });
        assert.equal(signRes.status, 200);
        const { document: signedDoc } = await signRes.json();
        assert.equal(signedDoc.serial, 'DOC-0001');

        const zipRes = await c.get(`/api/batch/batches/${batch.id}/download.zip`);
        assert.equal(zipRes.status, 200);
        assert.match(
          zipRes.headers.get('content-disposition'),
          new RegExp(`^attachment; filename="DOC-batch-${batch.id}-\\d{4}-\\d{2}-\\d{2}\\.zip"`),
        );
        const entries = readZip(Buffer.from(await zipRes.arrayBuffer()));
        assert.deepEqual(
          entries.map((e) => e.name),
          ['DOC-0001_Agreement.pdf', 'manifest.csv'],
        );
      } finally {
        await new Promise((r) => server.close(r));
        await repo.close();
        await store.dispose();
      }
    });
  });
}

describe('CLI scripts/operator.mjs resend-welcome (#55)', () => {
  it('issues a fresh welcome link over live SMTP without leaking the token to stdout, stderr, or audit', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'r4f-op-welcome-'));
    const smtp = await startMockSmtp();
    const dbPath = path.join(tmp, 'test.sqlite');
    const opScript = new URL('../scripts/operator.mjs', import.meta.url).pathname;

    const runResend = (extraArgs = []) =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          ['--disable-warning=ExperimentalWarning', opScript, 'resend-welcome', '--email', 'ceo@example.com', '--name', 'Jordan CEO', '--reason', 'link_expired', ...extraArgs],
          {
            env: {
              ...process.env,
              DATABASE_URL: '',
              DB_PATH: dbPath,
              MFA_KEY: TEST_MFA_KEY,
              DRY_RUN: 'false',
              MAIL_PROVIDER: 'smtp',
              MAIL_FROM: 'forms@example.com',
              SMTP_HOST: '127.0.0.1',
              SMTP_PORT: String(smtp.port),
              SMTP_SECURE: 'false',
              SMTP_TLS_REJECT_UNAUTHORIZED: 'false',
              PUBLIC_URL: 'https://ops-tenant.example.com',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString('utf8');
        });
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      });

    try {
      const r1 = await runResend();
      assert.equal(r1.code, 0, r1.stderr);
      const out1 = JSON.parse(r1.stdout);
      assert.equal(out1.ok, true);
      assert.equal(out1.command, 'resend-welcome');
      assert.equal(out1.recipient, 'ceo@example.com');
      assert.equal(smtp.received.length, 1);
      const token1 = extractClaimToken(smtp.received[0].data);
      assert.ok(token1);
      assert.equal(r1.stdout.includes(token1), false);
      assert.equal(r1.stderr.includes(token1), false);

      const r2 = await runResend();
      assert.equal(r2.code, 0, r2.stderr);
      assert.equal(smtp.received.length, 2);
      const token2 = extractClaimToken(smtp.received[1].data);
      assert.ok(token2 && token2 !== token1);
      assert.equal(r2.stdout.includes(token2), false);

      // Verify token1 is revoked while token2 activates in the DB
      const { createRepository } = await import('../src/storage/index.js');
      const repo = await createRepository({ dbPath });
      try {
        const authService = createAuthService({ repo, config: loadConfig({}) });
        await assert.rejects(authService.verifyClaimToken(token1), (e) => e.code === 'invalid_claim_token');
        const verified = await authService.verifyClaimToken(token2);
        assert.deepEqual(verified, { ok: true, email: 'ceo@example.com', displayName: 'Jordan CEO' });
        assert.equal((await repo.verifyAuditChain()).ok, true);
      } finally {
        await repo.close();
      }
    } finally {
      await smtp.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
