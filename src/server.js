import { BATCH_PASSCODE_MIN_LENGTH, loadConfig } from './config.js';
import { loadRegistry } from './forms/registry.js';
import { createRepository } from './storage/index.js';
import { createServer } from './app.js';

const config = loadConfig();
if (config.missing.length) console.warn('Missing env:', config.missing.join(', '));
if (config.batch.passcodeTooShort) console.warn(`BATCH_PASSCODE is shorter than ${BATCH_PASSCODE_MIN_LENGTH} characters; batch signing stays off.`);
const registry = loadRegistry(config.formsDir);
await registry.verifyTemplates();

const repo = await createRepository(config.db);
const applied = await repo.migrate();
for (const f of registry.list()) {
  await repo.upsertForm({ id: f.id, title: f.title, version: f.version, templateSha256: f.templateSha256 });
}

const server = createServer({ config, registry, repo });
server.listen(config.port, config.host, () => {
  console.log(
    `[ready-for-forms] listening on ${config.host}:${config.port} | forms: ${registry.ids().join(', ')} | ` +
      `db: ${repo.dialect}${applied.length ? ` (migrated ${applied.join(', ')})` : ''} | dryRun=${config.dryRun}` +
      `${config.accessCode ? ' | access code on' : ''} | batch signing ${config.batch.enabled ? 'on' : 'off'}`,
  );
});

function shutdown(signal) {
  console.log(`[ready-for-forms] ${signal}, shutting down`);
  server.close(() => repo.close().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
