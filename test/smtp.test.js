import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { loadConfig } from '../src/config.js';
import { deliver } from '../src/mail/deliver.js';

const pdf = Buffer.from('%PDF-1.7 fake-smtp-pdf');
const msg = {
  to: ['ops@example.com', 'chief@example.com'],
  subject: 'Tech Log Form 1 – N999ZZ – 2026-11-29',
  text: 'Signed PDF attached.',
  filename: 'TechLog_N999ZZ_2026-11-29.pdf',
};

/**
 * Tiny loopback SMTP server for tests (zero network access).
 * Supports EHLO, AUTH PLAIN, MAIL FROM, RCPT TO, DATA, QUIT, and scripted failures.
 */
async function startMockSmtp({ requireAuth = false, rejectAuth = false, rejectRcpt = null } = {}) {
  const received = [];
  const server = net.createServer((socket) => {
    let buf = '';
    let inData = false;
    let current = { from: '', rcpts: [], auth: '', data: '' };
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
          current = { from: '', rcpts: [], auth: current.auth, data: '' };
          socket.write('250 2.0.0 OK queued\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const upper = line.toUpperCase();

        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-mock.local\r\n');
          if (requireAuth) socket.write('250 AUTH PLAIN\r\n');
          else socket.write('250 SIZE 10485760\r\n');
        } else if (upper.startsWith('AUTH PLAIN ')) {
          current.auth = Buffer.from(line.slice(11).trim(), 'base64').toString('utf8');
          if (rejectAuth) socket.write('535 5.7.8 Authentication failed for ops@example.com\r\n');
          else socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          current.from = line.slice(10).trim();
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          if (rejectRcpt) {
            socket.write(`${rejectRcpt}\r\n`);
          } else {
            current.rcpts.push(line.slice(8).trim());
            socket.write('250 2.1.5 OK\r\n');
          }
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else if (upper === 'RSET' || upper === 'NOOP') {
          socket.write('250 OK\r\n');
        } else {
          socket.write('500 Unrecognized command\r\n');
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    received,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('smtp mail provider', () => {
  it('validates SMTP config in live mode and defaults secure by port', () => {
    const missing = loadConfig({ DRY_RUN: '0', MAIL_PROVIDER: 'smtp' });
    assert.deepEqual(missing.missing, ['MAIL_FROM', 'SMTP_HOST']);

    const halfAuth1 = loadConfig({ DRY_RUN: '0', MAIL_PROVIDER: 'smtp', MAIL_FROM: 'forms@example.com', SMTP_HOST: 'mail.local', SMTP_USER: 'u' });
    assert.deepEqual(halfAuth1.missing, ['SMTP_PASS']);

    const halfAuth2 = loadConfig({ DRY_RUN: '0', MAIL_PROVIDER: 'smtp', MAIL_FROM: 'forms@example.com', SMTP_HOST: 'mail.local', SMTP_PASS: 'p' });
    assert.deepEqual(halfAuth2.missing, ['SMTP_USER']);

    const relay = loadConfig({ DRY_RUN: '0', MAIL_PROVIDER: 'smtp', MAIL_FROM: 'forms@example.com', SMTP_HOST: 'mail.local' });
    assert.deepEqual(relay.missing, []);
    assert.equal(relay.smtp.port, 587);
    assert.equal(relay.smtp.secure, false);
    assert.equal(relay.smtp.rejectUnauthorized, true);

    const implicitTls = loadConfig({ DRY_RUN: '0', MAIL_PROVIDER: 'smtp', MAIL_FROM: 'forms@example.com', SMTP_HOST: 'mail.local', SMTP_PORT: '465', SMTP_TLS_REJECT_UNAUTHORIZED: 'false' });
    assert.equal(implicitTls.smtp.port, 465);
    assert.equal(implicitTls.smtp.secure, true);
    assert.equal(implicitTls.smtp.rejectUnauthorized, false);
  });

  it('delivers PDF attachment and BCC via unauthenticated internal SMTP relay', async () => {
    const mock = await startMockSmtp();
    try {
      const cfg = loadConfig({
        DRY_RUN: '0',
        MAIL_PROVIDER: 'smtp',
        MAIL_FROM: 'forms@example.com',
        MAIL_BCC: 'archive@example.com',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(mock.port),
        SMTP_SECURE: 'false',
      });
      const r = await deliver(cfg, msg, pdf);
      assert.deepEqual(r.emailed, ['ops@example.com', 'chief@example.com']);
      assert.equal(r.error, undefined);
      assert.equal(mock.received.length, 1);

      const sent = mock.received[0];
      assert.equal(sent.from, '<forms@example.com>');
      assert.deepEqual(sent.rcpts, ['<ops@example.com>', '<chief@example.com>', '<archive@example.com>']);
      assert.match(sent.data, /Content-Type: application\/pdf/i);
      assert.match(sent.data, /TechLog_N999ZZ_2026-11-29\.pdf/);
      assert.ok(sent.data.includes(pdf.toString('base64')));
      assert.match(sent.data, /Signed PDF attached\./);
    } finally {
      await mock.close();
    }
  });

  it('authenticates when SMTP_USER and SMTP_PASS are set', async () => {
    const mock = await startMockSmtp({ requireAuth: true });
    try {
      const cfg = loadConfig({
        DRY_RUN: '0',
        MAIL_PROVIDER: 'smtp',
        MAIL_FROM: 'forms@example.com',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(mock.port),
        SMTP_SECURE: 'false',
        SMTP_USER: 'mailer',
        SMTP_PASS: 'secret-pass',
      });
      const r = await deliver(cfg, msg, pdf);
      assert.deepEqual(r.emailed, ['ops@example.com', 'chief@example.com']);
      assert.equal(mock.received.length, 1);
      assert.equal(mock.received[0].auth, '\0mailer\0secret-pass');
    } finally {
      await mock.close();
    }
  });

  it('maps auth and recipient rejections to non-PII messages', async () => {
    const origError = console.error;
    const logged = [];
    console.error = (...args) => logged.push(args.join(' '));
    try {
      const authMock = await startMockSmtp({ requireAuth: true, rejectAuth: true });
      try {
        const cfg = loadConfig({
          DRY_RUN: '0',
          MAIL_PROVIDER: 'smtp',
          MAIL_FROM: 'forms@example.com',
          SMTP_HOST: '127.0.0.1',
          SMTP_PORT: String(authMock.port),
          SMTP_USER: 'mailer',
          SMTP_PASS: 'wrong',
        });
        const r = await deliver(cfg, msg, pdf);
        assert.match(r.error, /SMTP authentication failed/);
        assert.doesNotMatch(r.error, /@|wrong/);
      } finally {
        await authMock.close();
      }

      const rcptMock = await startMockSmtp({ rejectRcpt: '550 5.1.1 User ops@example.com unknown' });
      try {
        const cfg = loadConfig({
          DRY_RUN: '0',
          MAIL_PROVIDER: 'smtp',
          MAIL_FROM: 'forms@example.com',
          SMTP_HOST: '127.0.0.1',
          SMTP_PORT: String(rcptMock.port),
        });
        const r = await deliver(cfg, msg, pdf);
        assert.match(r.error, /SMTP server rejected the message \(code 550\)/);
        assert.doesNotMatch(r.error, /@|ops/);
      } finally {
        await rcptMock.close();
      }

      assert.ok(logged.every((line) => !line.includes('@') && !line.includes('wrong')));
    } finally {
      console.error = origError;
    }
  });

  it('sends nothing in dry run', async () => {
    const mock = await startMockSmtp();
    try {
      const outDir = fs.mkdtempSync('/tmp/r4f-smtp-dry-');
      const cfg = loadConfig({
        DRY_RUN: '1',
        OUT_DIR: outDir,
        MAIL_PROVIDER: 'smtp',
        MAIL_FROM: 'forms@example.com',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(mock.port),
      });
      const r = await deliver(cfg, msg, pdf);
      assert.equal(r.dryRun, true);
      assert.equal(mock.received.length, 0);
      assert.ok(fs.existsSync(r.file));
    } finally {
      await mock.close();
    }
  });
});
