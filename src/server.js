import http from 'node:http';
import { readFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { loadRegistry } from './forms/registry.js';
import { syncBundledFormsToRepo } from './forms/vault-service.js';
import { createRepository } from './storage/index.js';
import { createAuthService } from './auth/service.js';
import { bootstrapAdminIfEmpty } from './auth/bootstrap.js';
import { createServer } from './app.js';
import { createBatchService } from './batch/service.js';
import { createDeliveryService } from './delivery/service.js';
import { createBotActions } from './bot/actions.js';
import { createBotApp } from './bot/routes.js';
import { createPdfSigner } from './pdf/sign-provider.js';

const config = loadConfig();
if (config.missing.length) console.warn('Missing env:', config.missing.join(', '));
if (config.auth.mfaKeyInvalid) console.warn('[ready-for-forms] MFA_KEY is invalid (expected 32-byte canonical base64); MFA and /admin stay locked (503).');
else if (!config.auth.mfaConfigured) console.warn('[ready-for-forms] MFA_KEY is unset; MFA and /admin stay locked (503) until configured.');
if (config.auth.selfRegistrationDefaultRoleInvalid) {
  console.warn('[ready-for-forms] SELF_REGISTRATION_DEFAULT_ROLE is invalid (must be a valid non-admin role slug); falling back to "viewer".');
}
const pdfSigner = createPdfSigner(config.pdfSigning, { logger: console });
if (pdfSigner.invalid) {
  console.error(`[ready-for-forms] PDF signing configuration invalid (${pdfSigner.invalidReason}): ${pdfSigner.message || ''}`);
  if (config.pdfSigning.required) process.exit(1);
} else if (config.pdfSigning.required && !pdfSigner.isEnabled()) {
  console.error('[ready-for-forms] PDF_SIGNING_REQUIRED=true but no signing certificate/key is configured; exiting.');
  process.exit(1);
} else if (pdfSigner.isEnabled()) {
  const m = pdfSigner.getMetadata();
  console.log(
    `[ready-for-forms] PDF PAdES signing active | signer="${m.signerName}" | sha256=${m.fingerprint256} | expires=${m.validTo} | tsa=${m.tsaUrl || 'off'} | ltv=${m.ltvEnabled ? 'on' : 'off'}`,
  );
}
const registry = loadRegistry(config.formsDir, { starterPacks: config.starterPacks });

const repo = await createRepository(config.db);
const applied = await repo.migrate();
await syncBundledFormsToRepo({ registry, repo, defaultActive: config.bundledFormsActive });
await registry.verifyTemplates();

const authService = createAuthService({ repo, config });
await bootstrapAdminIfEmpty({ repo, authService, config });

const deliveryService = createDeliveryService({ repo, registry, config });
if (config.delivery?.workerEnabled !== false) {
  deliveryService.startWorker();
}

const server = createServer({ config, registry, repo, authService, deliveryService, pdfSigner });
server.listen(config.port, config.host, () => {
  console.log(
    `[ready-for-forms] listening on ${config.host}:${config.port} | forms: ${registry.ids().join(', ')} | ` +
      `db: ${repo.dialect}${applied.length ? ` (migrated ${applied.join(', ')})` : ''} | dryRun=${config.dryRun} | auth on`,
  );
});

// Optional bot listener on the tailnet (bearer tokens only; reads, upload into pending batches, signed-PDF download; never signs).
let botServer = null;
if (config.bot.invalid) console.warn('BOT_READ_TOKEN_SHA256 must be a 64-character hex SHA-256 and BOT_PORT a free port; the bot API stays off.');
if (config.bot.enabled) {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const actions = createBotActions({ repo, service: createBatchService({ repo, limits: config.batch }) });
  botServer = http.createServer(createBotApp({ config, repo, actions, version, verifyToken: (t) => authService.verifyBotToken(t) }));
  botServer.listen(config.bot.port, config.host, () => console.log(`[ready-for-forms] bot API on ${config.host}:${config.bot.port}`));
}

function shutdown(signal) {
  console.log(`[ready-for-forms] ${signal}, shutting down`);
  deliveryService.stopWorker();
  const closeMain = new Promise((resolve) => server.close(resolve));
  const closeBot = botServer ? new Promise((resolve) => botServer.close(resolve)) : Promise.resolve();
  Promise.all([closeMain, closeBot]).finally(() => repo.close().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
