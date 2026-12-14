import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createServer } from '../src/app.js';
import { createAgentService } from '../src/agent/service.js';
import { buildAgentSetupPrompt, PROMPT_TEMPLATE_VERSION } from '../src/agent/prompt.js';
import { createAuthService } from '../src/auth/service.js';
import { createBatchService } from '../src/batch/service.js';
import { createBotActions } from '../src/bot/actions.js';
import { createBotApp } from '../src/bot/routes.js';
import { EXIT_OK, EXIT_RUNTIME, EXIT_USAGE, runCli } from '../src/cli/index.js';
import { redactSecrets } from '../src/cli/errors.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { sha256 } from '../src/storage/repository.js';
import { batchBackends } from './batch/backends.js';
import { fakeLetterPdf } from './batch/fixtures.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const execFileAsync = promisify(execFile);
const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);
const LAST_PAGE_BOX = { page: 0, anchor: 'end', x: 0.12, y: 0.74, w: 0.3, h: 0.07 };

async function invokeCli(argv, opts = {}) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(argv, {
    env: {},
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    ...opts,
  });
  return {
    exitCode,
    stdout,
    stderr,
    json: stdout.trim().startsWith('{') ? JSON.parse(stdout) : null,
    errJson: stderr.trim().startsWith('{') ? JSON.parse(stderr) : null,
  };
}

function makeMemoryKeyring() {
  const store = new Map();
  return {
    supported: true,
    store,
    get(account) {
      return store.get(account) ?? null;
    },
    set(account, secret) {
      store.set(account, secret);
    },
    clear(account) {
      return store.delete(account);
    },
  };
}

async function dropOrDisableAuditTriggers(repo) {
  if (repo.dialect === 'sqlite') {
    await repo._raw('DROP TRIGGER IF EXISTS audit_log_no_update');
    await repo._raw('DROP TRIGGER IF EXISTS audit_log_no_delete');
  } else {
    await repo._raw('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update');
    await repo._raw('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_delete');
  }
}

describe('r4f CLI unit tests (args, secret hygiene, config permissions, keyring, prompt)', () => {
  let tmpDir;

  before(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'r4f-cli-unit-'));
  });

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects --token and -t flags for secret hygiene with exit code 2', async () => {
    const r1 = await invokeCli(['forms', 'list', '--url', 'http://127.0.0.1:3000', '--token', 'r4f_supersecretvalue1234']);
    assert.equal(r1.exitCode, EXIT_USAGE);
    assert.equal(r1.stdout, '');
    assert.equal(r1.errJson.error.code, 'disallowed_secret_flag');
    assert.equal(r1.stderr.includes('r4f_supersecretvalue1234'), false);

    const r2 = await invokeCli(['forms', 'list', '-t', 'r4f_supersecretvalue1234']);
    assert.equal(r2.exitCode, EXIT_USAGE);
    assert.equal(r2.errJson.error.code, 'disallowed_secret_flag');
    assert.equal(r2.stderr.includes('r4f_supersecretvalue1234'), false);
  });

  it('redacts raw Bearer and r4f_ tokens from error messages', () => {
    const scrubbed = redactSecrets('Failed with Authorization: Bearer r4f_1234567890abcdef and r4f_abcdef1234567890');
    assert.equal(scrubbed.includes('1234567890abcdef'), false);
    assert.equal(scrubbed.includes('abcdef1234567890'), false);
    assert.ok(scrubbed.includes('Bearer [REDACTED]'));
    assert.ok(scrubbed.includes('r4f_[REDACTED]'));
  });

  it('enforces 0600 permissions when reading a config file containing a token', async () => {
    const cfgPath = path.join(tmpDir, 'loose-config.json');
    const secret = 'r4f_testsecret1234567890abcdef';
    writeFileSync(cfgPath, JSON.stringify({ url: 'http://127.0.0.1:3000', token: secret }), 'utf8');
    chmodSync(cfgPath, 0o644);

    const bad = await invokeCli(['auth', 'status', '--config', cfgPath], { platform: 'linux' });
    assert.equal(bad.exitCode, EXIT_USAGE);
    assert.equal(bad.errJson.error.code, 'insecure_config_permissions');
    assert.equal(bad.stderr.includes(secret), false);

    chmodSync(cfgPath, 0o600);
    const ok = await invokeCli(['auth', 'status', '--config', cfgPath], { platform: 'linux' });
    assert.equal(ok.exitCode, EXIT_OK);
    assert.equal(ok.json.tokenConfigured, true);
    assert.equal(ok.json.tokenSource, 'config');
    assert.equal(ok.json.tokenPrefix, secret.slice(0, 12));
    assert.equal(ok.stdout.includes(secret), false);
  });

  it('saves tokens with 0600 permissions or OS keyring without echoing secrets', async () => {
    const cfgPath = path.join(tmpDir, 'sub', 'config.json');
    const secret = 'r4f_savedsecret9876543210abcdef';

    const saved = await invokeCli(['auth', 'save', '--config', cfgPath, '--url', 'https://forms.example.com/', '--token-stdin'], {
      platform: 'linux',
      readStdin: async () => `${secret}\n`,
    });
    assert.equal(saved.exitCode, EXIT_OK);
    assert.equal(saved.json.url, 'https://forms.example.com');
    assert.equal(saved.json.tokenSaved, true);
    assert.equal(saved.json.tokenStorage, 'config');
    assert.equal(saved.stdout.includes(secret), false);
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600);

    // Now move secret into OS keyring
    const kr = makeMemoryKeyring();
    const krSaved = await invokeCli(['auth', 'save', '--config', cfgPath, '--keyring', '--token-stdin'], {
      platform: 'linux',
      keyring: kr,
      readStdin: async () => `${secret}\n`,
    });
    assert.equal(krSaved.exitCode, EXIT_OK);
    assert.equal(krSaved.json.tokenStorage, 'keyring');
    assert.equal(krSaved.stdout.includes(secret), false);

    const diskCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(diskCfg.token, undefined);
    assert.equal(diskCfg.tokenStorage, 'keyring');
    assert.equal(kr.get('https://forms.example.com'), secret);

    const status = await invokeCli(['auth', 'status', '--config', cfgPath], { platform: 'linux', keyring: kr });
    assert.equal(status.exitCode, EXIT_OK);
    assert.equal(status.json.tokenConfigured, true);
    assert.equal(status.json.tokenSource, 'keyring');
    assert.equal(status.json.tokenPrefix, secret.slice(0, 12));
    assert.equal(status.stdout.includes(secret), false);

    const cleared = await invokeCli(['auth', 'clear', '--config', cfgPath, '--keyring'], { platform: 'linux', keyring: kr });
    assert.equal(cleared.exitCode, EXIT_OK);
    assert.equal(cleared.json.clearedKeyring, true);
    assert.equal(kr.get('https://forms.example.com'), null);
  });

  it('renders agent-prompt from the shared src/agent/prompt.js single source of truth without leaking R4F_TOKEN', async () => {
    const liveSecret = 'r4f_never_leak_into_prompt_123456';
    const res = await invokeCli(['agent-prompt', '--url', 'https://forms.example.com'], {
      env: { R4F_TOKEN: liveSecret },
    });
    assert.equal(res.exitCode, EXIT_OK);
    assert.equal(res.json.promptVersion, PROMPT_TEMPLATE_VERSION);
    assert.equal(res.json.baseUrl, 'https://forms.example.com');
    assert.equal(res.json.mcpUrl, 'https://forms.example.com/api/mcp');
    assert.equal(res.json.hasInviteCode, false);
    assert.equal(res.stdout.includes(liveSecret), false);
    assert.equal(res.json.prompt, buildAgentSetupPrompt({ baseUrl: 'https://forms.example.com' }));

    const rawInvite = await invokeCli([
      'agent-prompt',
      '--url',
      'https://forms.example.com',
      '--code',
      'r4fi_samplecode123456',
      '--scopes',
      'records:read,forms:read',
      '--raw',
    ]);
    assert.equal(rawInvite.exitCode, EXIT_OK);
    assert.ok(rawInvite.stdout.includes('r4fi_samplecode123456'));
    assert.ok(rawInvite.stdout.includes('/api/mcp'));
    assert.ok(rawInvite.stdout.includes('r4f health'));

    const badScope = await invokeCli(['agent-prompt', '--scopes', 'admin:all']);
    assert.equal(badScope.exitCode, EXIT_USAGE);
    assert.equal(badScope.errJson.error.code, 'invalid_scopes');
  });

  it('rejects unknown commands, invalid flags, and enforces no signing command exists', async () => {
    const unknown = await invokeCli(['sign', '1']);
    assert.equal(unknown.exitCode, EXIT_USAGE);
    assert.equal(unknown.errJson.error.code, 'unknown_command');

    const badFlag = await invokeCli(['health', '--bogus']);
    assert.equal(badFlag.exitCode, EXIT_USAGE);
    assert.equal(badFlag.errJson.error.code, 'unknown_flag');

    const badId = await invokeCli(['records', 'get', 'not-a-number', '--url', 'http://127.0.0.1:3000']);
    assert.equal(badId.exitCode, EXIT_USAGE);
    assert.equal(badId.errJson.error.code, 'invalid_argument');
  });
});

for (const backend of batchBackends()) {
  describe(`r4f CLI end-to-end over HTTP (${backend.name})`, () => {
    const p = (i) => (backend.name === 'postgres' ? `$${i}` : '?');
    let tmpDir;
    let store;
    let repo;
    let authService;
    let agentService;
    let batchService;
    let mainServer;
    let botServer;
    let mainBase;
    let botBase;
    let admin;
    let pilot;
    let viewer;
    let cAdmin;
    let cPilot;
    let fullReadToken;
    let formsOnlyToken;
    let botReadOnlyToken;
    let prepareToken;
    let downloadToken;
    let viewerPrepareToken;
    let form1Sub;

    before(async () => {
      tmpDir = mkdtempSync(path.join(tmpdir(), `r4f-cli-e2e-${backend.name}-`));
      store = backend.create();
      repo = await store.open();
      for (const f of registry.list()) await repo.upsertForm(f);
      const config = { ...loadConfig({ DRY_RUN: '1', MFA_KEY: TEST_MFA_KEY, BOT_API_ENABLED: '1' }), outDir: tmpDir };
      authService = createAuthService({ repo, config });
      agentService = createAgentService({ repo });
      batchService = createBatchService({ repo, limits: config.batch, logger: silentLogger });

      admin = await seedMfaAdmin(repo, {
        email: 'admin@example.com',
        displayName: 'Chief Pilot',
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
          name: 'CLI Full Read',
          scopes: ['records:read', 'forms:read', 'batch:read', 'bot:read'],
          actorUserId: admin.id,
        })
      ).token;
      formsOnlyToken = (
        await authService.createApiToken({
          userId: viewer.id,
          name: 'CLI Forms Only',
          scopes: ['forms:read'],
          actorUserId: admin.id,
        })
      ).token;
      botReadOnlyToken = (
        await authService.createApiToken({
          userId: viewer.id,
          name: 'CLI Bot Read',
          scopes: ['bot:read'],
          actorUserId: admin.id,
        })
      ).token;
      prepareToken = (
        await authService.createApiToken({
          userId: pilot.id,
          name: 'CLI Batch Prepare',
          scopes: ['batch:read', 'batch:prepare'],
          actorUserId: admin.id,
        })
      ).token;
      downloadToken = (
        await authService.createApiToken({
          userId: viewer.id,
          name: 'CLI Batch Download',
          scopes: ['batch:download'],
          actorUserId: admin.id,
        })
      ).token;
      viewerPrepareToken = (
        await authService.createApiToken({
          userId: viewer.id,
          name: 'Viewer Prepare',
          scopes: ['batch:prepare'],
          actorUserId: admin.id,
        })
      ).token;

      mainServer = createServer({ config, registry, repo, authService, agentService, batchService, version: '0.1.24-test', logger: silentLogger });
      await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
      mainBase = `http://127.0.0.1:${mainServer.address().port}`;

      const botActions = createBotActions({ repo, service: batchService });
      botServer = http.createServer(
        createBotApp({
          config,
          repo,
          actions: botActions,
          version: '0.1.24-test',
          logger: silentLogger,
          verifyToken: (t) => authService.verifyBotToken(t),
        }),
      );
      await new Promise((resolve) => botServer.listen(0, '127.0.0.1', resolve));
      botBase = `http://127.0.0.1:${botServer.address().port}`;

      cAdmin = createAuthClient(mainBase);
      await loginAdminWithMfa(cAdmin, admin.email, 'admin-long-passphrase', admin.mfaSecret);
      cPilot = createAuthClient(mainBase);
      assert.equal((await cPilot.login(pilot.email, 'pilot-long-passphrase')).status, 200);

      // Submit a signed Tech Log Form 1 record for query/pdf/verify tests.
      const subRes = await cPilot.post('/api/forms/tech-log-form1/submit', {
        values: { ...form1Values(), tail: 'N940CL' },
        pin: '5678',
        intentConfirmed: true,
      });
      assert.equal(subRes.status, 200);
      const subBody = await subRes.json();
      form1Sub = await repo.getSubmission(subBody.submissionId);
    });

    after(async () => {
      await new Promise((resolve) => mainServer.close(resolve));
      await new Promise((resolve) => botServer.close(resolve));
      await repo.close();
      await store.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it('runs health, forms list/get, and enforces scope/auth exit codes', async () => {
      const health = await invokeCli(['health', '--url', mainBase]);
      assert.equal(health.exitCode, EXIT_OK);
      assert.equal(health.json.ok, true);
      assert.equal(health.json.db, backend.name);

      // Missing token -> exit 2
      const noTok = await invokeCli(['forms', 'list', '--url', mainBase]);
      assert.equal(noTok.exitCode, EXIT_USAGE);
      assert.equal(noTok.errJson.error.code, 'missing_token');

      // forms list & get
      const formsList = await invokeCli(['forms', 'list'], { env: { R4F_URL: mainBase, R4F_TOKEN: formsOnlyToken } });
      assert.equal(formsList.exitCode, EXIT_OK);
      assert.ok(formsList.json.forms.some((f) => f.id === 'tech-log-form1'));

      const formGet = await invokeCli(['forms', 'get', 'tech-log-form1'], {
        env: { R4F_URL: mainBase, R4F_TOKEN: formsOnlyToken },
      });
      assert.equal(formGet.exitCode, EXIT_OK);
      assert.equal(formGet.json.id, 'tech-log-form1');

      // Unknown form -> exit 1 (404)
      const missingForm = await invokeCli(['forms', 'get', 'does-not-exist'], {
        env: { R4F_URL: mainBase, R4F_TOKEN: formsOnlyToken },
      });
      assert.equal(missingForm.exitCode, EXIT_RUNTIME);
      assert.equal(missingForm.errJson.error.status, 404);

      // formsOnlyToken lacks records:read -> exit 2 (403)
      const forbiddenRecs = await invokeCli(['records', 'list'], {
        env: { R4F_URL: mainBase, R4F_TOKEN: formsOnlyToken },
      });
      assert.equal(forbiddenRecs.exitCode, EXIT_USAGE);
      assert.equal(forbiddenRecs.errJson.error.status, 403);
    });

    it('runs records list, get, verify, and pdf download with SHA-256 verification', async () => {
      const env = { R4F_URL: mainBase, R4F_TOKEN: fullReadToken };

      const listRes = await invokeCli(['records', 'list', '--form', 'tech-log-form1', '--tail', 'N940CL', '--include-data', '--limit', '10'], { env });
      assert.equal(listRes.exitCode, EXIT_OK);
      assert.equal(listRes.json.records.length, 1);
      assert.equal(listRes.json.records[0].id, form1Sub.id);
      assert.equal(listRes.json.records[0].data.tail, 'N940CL');

      const getRes = await invokeCli(['records', 'get', String(form1Sub.id)], { env });
      assert.equal(getRes.exitCode, EXIT_OK);
      assert.equal(getRes.json.record.id, form1Sub.id);
      assert.equal(getRes.json.record.tail, 'N940CL');

      const verifyRes = await invokeCli(['records', 'verify', String(form1Sub.id)], { env });
      assert.equal(verifyRes.exitCode, EXIT_OK);
      assert.equal(verifyRes.json.ok, true);
      assert.equal(verifyRes.json.pdfIntegrityOk, true);

      // Download PDF to explicit path and to directory
      const outFile = path.join(tmpDir, 'downloaded-form1.pdf');
      const pdfRes = await invokeCli(['records', 'pdf', String(form1Sub.id), '--out', outFile], { env });
      assert.equal(pdfRes.exitCode, EXIT_OK);
      assert.equal(pdfRes.json.ok, true);
      assert.equal(pdfRes.json.verifiedHeaderSha256, true);
      assert.equal(pdfRes.json.sha256, form1Sub.pdfSha256);
      assert.equal(sha256(readFileSync(outFile)), form1Sub.pdfSha256);

      const pdfDir = path.join(tmpDir, 'pdf-dir');
      const dirRes = await invokeCli(['records', 'pdf', String(form1Sub.id), '--out', tmpDir], { env });
      assert.equal(dirRes.exitCode, EXIT_OK);
      assert.ok(dirRes.json.path.startsWith(tmpDir));
      assert.ok(existsSync(dirRes.json.path));
      assert.equal(existsSync(pdfDir), false);
    });

    it('prepares batches, checks status (main + bot), and downloads signed PDFs via bot listener', async () => {
      const pdfA = path.join(tmpDir, 'Letter-A.pdf');
      const pdfB = path.join(tmpDir, 'Letter-B.pdf');
      writeFileSync(pdfA, await fakeLetterPdf({ pilot: 'A. Testpilot' }));
      writeFileSync(pdfB, await fakeLetterPdf({ pilot: 'B. Testpilot' }));

      // Missing local file fails fast with exit 2 before HTTP
      const missingFile = await invokeCli(['batch', 'prepare', path.join(tmpDir, 'nope.pdf')], {
        env: { R4F_URL: mainBase, R4F_TOKEN: prepareToken },
      });
      assert.equal(missingFile.exitCode, EXIT_USAGE);
      assert.equal(missingFile.errJson.error.code, 'file_not_found');

      // Viewer role with batch:prepare scope gets 403 -> exit 2
      const viewerPrep = await invokeCli(['batch', 'prepare', pdfA], {
        env: { R4F_URL: mainBase, R4F_TOKEN: viewerPrepareToken },
      });
      assert.equal(viewerPrep.exitCode, EXIT_USAGE);
      assert.equal(viewerPrep.errJson.error.status, 403);

      // Prepare new batch with first PDF via main API
      const prep1 = await invokeCli(['batch', 'prepare', '--timezone', 'UTC', pdfA], {
        env: { R4F_URL: mainBase, R4F_TOKEN: prepareToken },
      });
      assert.equal(prep1.exitCode, EXIT_OK);
      assert.equal(prep1.json.ok, true);
      assert.equal(prep1.json.documents.length, 1);
      const batchId = prep1.json.batchId;
      const docAId = prep1.json.documents[0].id;

      // Append second PDF into existing batch via bot API
      const prep2 = await invokeCli(['batch', 'prepare', '--batch', String(batchId), pdfB], {
        env: { R4F_URL: mainBase, R4F_BOT_URL: botBase, R4F_TOKEN: prepareToken },
      });
      assert.equal(prep2.exitCode, EXIT_OK);
      assert.equal(prep2.json.documents.length, 1);

      // batch status on main API
      const mainStatus = await invokeCli(['batch', 'status', String(batchId)], {
        env: { R4F_URL: mainBase, R4F_TOKEN: fullReadToken },
      });
      assert.equal(mainStatus.exitCode, EXIT_OK);
      assert.equal(mainStatus.json.batch.id, batchId);
      assert.equal(mainStatus.json.documents.length, 2);

      // batch status on bot API (summary + queue)
      const botStatus = await invokeCli(['batch', 'status'], {
        env: { R4F_BOT_URL: botBase, R4F_TOKEN: botReadOnlyToken },
      });
      assert.equal(botStatus.exitCode, EXIT_OK);
      assert.equal(botStatus.json.ok, true);
      assert.equal(botStatus.json.queue.pendingDocuments, 2);

      const botQueue = await invokeCli(['batch', 'status', '--queue'], {
        env: { R4F_BOT_URL: botBase, R4F_TOKEN: botReadOnlyToken },
      });
      assert.equal(botQueue.exitCode, EXIT_OK);
      assert.equal(botQueue.json.totals.pending, 2);

      // Unsigned doc cannot be downloaded yet -> 409 -> exit 1
      const unsignedDl = await invokeCli(['batch', 'download', String(docAId), '--out', path.join(tmpDir, 'unsigned.pdf')], {
        env: { R4F_BOT_URL: botBase, R4F_TOKEN: downloadToken },
      });
      assert.equal(unsignedDl.exitCode, EXIT_RUNTIME);
      assert.equal(unsignedDl.errJson.error.status, 409);

      // Human pilot signs docA via authenticated session + PIN
      await batchService.setSignature(batchId, { signerName: 'Line Pilot', signature: fakeSignaturePng(), actorUserId: pilot.id });
      await batchService.setPlacement(batchId, LAST_PAGE_BOX, { actorUserId: pilot.id });
      const signed = await batchService.sign(batchId, docAId, { actorUserId: pilot.id });

      // Token without batch:download scope -> 403 -> exit 2
      const wrongScopeDl = await invokeCli(['batch', 'download', String(docAId), '--out', path.join(tmpDir, 'denied.pdf')], {
        env: { R4F_BOT_URL: botBase, R4F_TOKEN: prepareToken },
      });
      assert.equal(wrongScopeDl.exitCode, EXIT_USAGE);
      assert.equal(wrongScopeDl.errJson.error.status, 403);

      // Calling batch download against main port without R4F_BOT_URL -> 404 with hint -> exit 1
      const wrongPortDl = await invokeCli(['batch', 'download', String(docAId), '--out', path.join(tmpDir, 'wrongport.pdf')], {
        env: { R4F_URL: mainBase, R4F_TOKEN: downloadToken },
      });
      assert.equal(wrongPortDl.exitCode, EXIT_RUNTIME);
      assert.equal(wrongPortDl.errJson.error.status, 404);
      assert.ok(wrongPortDl.errJson.error.hint.includes('R4F_BOT_URL'));

      // Download signed PDF via bot listener with batch:download scope -> exit 0
      const signedOut = path.join(tmpDir, 'signed-letter-a.pdf');
      const dlRes = await invokeCli(['batch', 'download', String(docAId), '--out', signedOut], {
        env: { R4F_URL: mainBase, R4F_BOT_URL: botBase, R4F_TOKEN: downloadToken },
      });
      assert.equal(dlRes.exitCode, EXIT_OK);
      assert.equal(dlRes.json.ok, true);
      assert.equal(dlRes.json.documentId, docAId);
      assert.equal(dlRes.json.sha256, signed.document.signedSha256);
      assert.equal(sha256(readFileSync(signedOut)), signed.document.signedSha256);
    });

    it('redeems a #39 one-time invite with `r4f auth register` without echoing raw tokens, then queries API', async () => {
      const createRes = await cAdmin.post('/api/admin/agent-invites', {
        label: 'CLI Onboarding Agent',
        ttlMinutes: 15,
      });
      assert.equal(createRes.status, 201);
      const { code } = await createRes.json();

      const cfgPath = path.join(tmpDir, 'registered-config.json');
      const reg = await invokeCli(
        ['auth', 'register', '--url', mainBase, '--code', code, '--agent-name', 'Test CLI', '--config', cfgPath],
        { platform: 'linux' },
      );
      assert.equal(reg.exitCode, EXIT_OK);
      assert.equal(reg.json.ok, true);
      assert.equal(reg.json.tokenRedacted, true);
      assert.equal(reg.json.savedTo, 'config');
      assert.equal(statSync(cfgPath).mode & 0o777, 0o600);

      const saved = JSON.parse(readFileSync(cfgPath, 'utf8'));
      assert.match(saved.token, /^r4f_/);
      assert.equal(reg.stdout.includes(saved.token), false, 'raw token must never appear in stdout');
      assert.equal(reg.stderr.includes(saved.token), false, 'raw token must never appear in stderr');

      // Use the saved 0600 config file immediately without R4F_TOKEN env
      const forms = await invokeCli(['forms', 'list', '--config', cfgPath], { platform: 'linux' });
      assert.equal(forms.exitCode, EXIT_OK);
      assert.ok(forms.json.forms.length >= 1);

      const audit = await invokeCli(['audit', 'verify', '--config', cfgPath], { platform: 'linux' });
      assert.equal(audit.exitCode, EXIT_OK);
      assert.equal(audit.json.ok, true);
    });

    it('verifies audit chain via `r4f audit verify`, enforces records:read scope, and exits 1 on tampering', async () => {
      // bot:read or forms:read token lacks records:read -> 403 -> exit 2
      const deniedBot = await invokeCli(['audit', 'verify'], { env: { R4F_URL: mainBase, R4F_TOKEN: botReadOnlyToken } });
      assert.equal(deniedBot.exitCode, EXIT_USAGE);
      assert.equal(deniedBot.errJson.error.status, 403);

      const deniedForms = await invokeCli(['audit', 'verify'], { env: { R4F_URL: mainBase, R4F_TOKEN: formsOnlyToken } });
      assert.equal(deniedForms.exitCode, EXIT_USAGE);
      assert.equal(deniedForms.errJson.error.status, 403);

      // records:read token succeeds -> exit 0
      const okAudit = await invokeCli(['audit', 'verify'], { env: { R4F_URL: mainBase, R4F_TOKEN: fullReadToken } });
      assert.equal(okAudit.exitCode, EXIT_OK);
      assert.equal(okAudit.json.ok, true);
      assert.equal(okAudit.json.stageChains.ok, true);
      assert.match(okAudit.json.headHash, /^[0-9a-f]{64}$/);

      // Tamper retained PDF bytes -> records verify exits 1 with ok: false
      if (repo.dialect === 'postgres') {
        await repo._raw('ALTER TABLE submissions DISABLE TRIGGER submissions_pdf_immutable');
      } else {
        await repo._raw('DROP TRIGGER IF EXISTS submissions_pdf_immutable');
      }
      await repo._raw(`UPDATE submissions SET signed_pdf = ${p(1)} WHERE id = ${p(2)}`, [Buffer.from('%PDF-1.4 tampered'), form1Sub.id]);
      const badRec = await invokeCli(['records', 'verify', String(form1Sub.id)], {
        env: { R4F_URL: mainBase, R4F_TOKEN: fullReadToken },
      });
      assert.equal(badRec.exitCode, EXIT_RUNTIME);
      assert.equal(badRec.json.ok, false);
      assert.equal(badRec.json.pdfIntegrityOk, false);

      // Tamper audit_log -> audit verify exits 1 with ok: false
      await dropOrDisableAuditTriggers(repo);
      const rows = await repo._raw('SELECT id FROM audit_log ORDER BY id ASC LIMIT 1');
      const targetId = Number(rows[0].id);
      await repo._raw(`UPDATE audit_log SET action = ${p(1)} WHERE id = ${p(2)}`, ['tampered.via.cli.test', targetId]);

      const badAudit = await invokeCli(['audit', 'verify'], { env: { R4F_URL: mainBase, R4F_TOKEN: fullReadToken } });
      assert.equal(badAudit.exitCode, EXIT_RUNTIME);
      assert.equal(badAudit.json.ok, false);
      assert.equal(badAudit.json.brokenAt.id, targetId);
    });

    it('executes bin/r4f.mjs as a real subprocess with deterministic exit codes (0, 1, 2)', async () => {
      const binPath = path.resolve(new URL('../bin/r4f.mjs', import.meta.url).pathname);

      const ver = await execFileAsync(process.execPath, [binPath, '--version'], { env: { PATH: process.env.PATH } });
      const verJson = JSON.parse(ver.stdout);
      assert.equal(verJson.name, 'r4f');
      assert.ok(verJson.version);

      const health = await execFileAsync(process.execPath, [binPath, 'health', '--url', mainBase], {
        env: { PATH: process.env.PATH },
      });
      assert.equal(JSON.parse(health.stdout).ok, true);

      // Usage error -> exit 2
      await assert.rejects(
        () => execFileAsync(process.execPath, [binPath, 'unknown-verb'], { env: { PATH: process.env.PATH } }),
        (err) => {
          assert.equal(err.code, EXIT_USAGE);
          assert.equal(JSON.parse(err.stderr).error.code, 'unknown_command');
          return true;
        },
      );

      // Unreachable host -> exit 1
      await assert.rejects(
        () =>
          execFileAsync(process.execPath, [binPath, 'health', '--url', 'http://127.0.0.1:1', '--timeout', '500'], {
            env: { PATH: process.env.PATH },
          }),
        (err) => {
          assert.equal(err.code, EXIT_RUNTIME);
          assert.ok(['network_error', 'timeout'].includes(JSON.parse(err.stderr).error.code));
          return true;
        },
      );
    });
  });
}
