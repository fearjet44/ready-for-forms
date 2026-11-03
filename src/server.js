import http from 'node:http';
import { loadConfig } from './config.js';
import { loadRegistry } from './forms/registry.js';
import { createRepository } from './storage/index.js';
import { createApp } from './app.js';

const config = loadConfig();
const registry = loadRegistry(config.formsDir);

const repo = await createRepository(config.db);
const applied = await repo.migrate();
for (const f of registry.list()) {
  await repo.upsertForm({ id: f.id, title: f.title, version: f.version, templateSha256: f.templateSha256 });
}

const server = http.createServer(createApp({ config, registry, repo }));
server.listen(config.port, config.host, () => {
  console.log(
    `[ready-for-forms] listening on ${config.host}:${config.port} | forms: ${registry.ids().join(', ')} | ` +
      `db: ${repo.dialect}${applied.length ? ` (migrated ${applied.join(', ')})` : ''} | ` +
      `mail: ${config.dryRun ? 'DRY_RUN' : 'postmark'}${config.mail.defaultRecipient ? ` | default recipient: ${config.mail.defaultRecipient}` : ''}`,
  );
});

function shutdown(signal) {
  console.log(`[ready-for-forms] ${signal}, shutting down`);
  server.close(() => repo.close().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
