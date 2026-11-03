import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildPostmarkPayload, resolveRecipients, sendPdfMail } from '../src/mail/postmark.js';
import { silentLogger } from './helpers.js';

const mailConfig = { postmarkToken: 'test-token-not-real', from: 'forms@example.com', messageStream: 'outbound' };
const message = { to: ['ops@example.com'], subject: 'S', textBody: 'B', filename: 'f.pdf', pdfBytes: Buffer.from('%PDF-test') };

describe('resolveRecipients', () => {
  it('adds the optional default recipient and de-duplicates', () => {
    const out = resolveRecipients({ recipients: 'ops@example.com, FLTDOCS@example.com', defaultRecipient: 'fltdocs@example.com' });
    assert.deepEqual(out, ['ops@example.com', 'FLTDOCS@example.com']);
  });

  it('lets the user opt out of the default recipient', () => {
    const out = resolveRecipients({ recipients: ['ops@example.com'], defaultRecipient: 'fltdocs@example.com', includeDefault: false });
    assert.deepEqual(out, ['ops@example.com']);
  });

  it('works with only the default recipient', () => {
    assert.deepEqual(resolveRecipients({ recipients: '', defaultRecipient: 'fltdocs@example.com' }), ['fltdocs@example.com']);
  });

  it('works with no default configured', () => {
    assert.deepEqual(resolveRecipients({ recipients: 'a@example.com;b@example.com' }), ['a@example.com', 'b@example.com']);
  });

  it('rejects empty and invalid recipients', () => {
    assert.throws(() => resolveRecipients({ recipients: '' }), (e) => e.status === 400 && /At least one/.test(e.message));
    assert.throws(() => resolveRecipients({ recipients: 'not-an-email' }), /Invalid recipient/);
  });
});

describe('sendPdfMail', () => {
  it('builds a Postmark payload with a base64 PDF attachment', () => {
    const p = buildPostmarkPayload({ ...message, from: 'forms@example.com', to: ['a@example.com', 'b@example.com'] });
    assert.equal(p.To, 'a@example.com, b@example.com');
    assert.equal(p.MessageStream, 'outbound');
    assert.deepEqual(p.Attachments, [{ Name: 'f.pdf', Content: Buffer.from('%PDF-test').toString('base64'), ContentType: 'application/pdf' }]);
  });

  it('DRY_RUN never calls fetch', async () => {
    let called = false;
    const out = await sendPdfMail(mailConfig, { dryRun: true, fetchImpl: () => (called = true), logger: silentLogger }, message);
    assert.equal(called, false);
    assert.deepEqual(out, { dryRun: true, to: ['ops@example.com'], messageId: null });
  });

  it('POSTs to Postmark with the server token header', async () => {
    let req;
    const fetchImpl = async (url, init) => {
      req = { url, init };
      return new Response(JSON.stringify({ ErrorCode: 0, MessageID: 'msg-123' }), { status: 200 });
    };
    const out = await sendPdfMail(mailConfig, { dryRun: false, fetchImpl, logger: silentLogger }, message);
    assert.equal(req.url, 'https://api.postmarkapp.com/email');
    assert.equal(req.init.headers['X-Postmark-Server-Token'], 'test-token-not-real');
    assert.equal(JSON.parse(req.init.body).From, 'forms@example.com');
    assert.deepEqual(out, { dryRun: false, to: ['ops@example.com'], messageId: 'msg-123' });
  });

  it('surfaces Postmark errors as 502', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ ErrorCode: 300, Message: 'Invalid email request' }), { status: 422 });
    await assert.rejects(
      sendPdfMail(mailConfig, { dryRun: false, fetchImpl, logger: silentLogger }, message),
      (e) => e.status === 502 && /Invalid email request/.test(e.message),
    );
  });

  it('refuses to send live without token or sender', async () => {
    const opts = { dryRun: false, fetchImpl: async () => assert.fail('no fetch'), logger: silentLogger };
    await assert.rejects(sendPdfMail({ ...mailConfig, postmarkToken: '' }, opts, message), /POSTMARK_SERVER_TOKEN/);
    await assert.rejects(sendPdfMail({ ...mailConfig, from: '' }, opts, message), /MAIL_FROM/);
  });
});
