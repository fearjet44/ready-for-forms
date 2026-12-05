import http from 'node:http';
import { readFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { loadRegistry } from './forms/registry.js';
import { createRepository } from './storage/index.js';
import { createAuthService } from './auth/service.js';
import { bootstrapAdminIfEmpty } from './auth/bootstrap.js';
import { createServer } from './app.js';
import { createBotApp } from './bot/routes.js';

const config = loadConfig();
if (config.missing.length) console.warn('Missing env:', config.missing.join(', '));
const registry = loadRegistry(config.formsDir);
await registry.verifyTemplates();

const repo = await createRepository(config.db);
const applied = await repo.migrate();
for (const f of registry.list()) {
  await repo.upsertForm({ id: f.id, title: f.title, version: f.version, templateSha256: f.templateSha256 });
}

const authService = createAuthService({ repo, config });
await bootstrapAdminIfEmpty({ repo, authService, config });

const server = createServer({ config, registry, repo, authService });
server.listen(config.port, config.host, () => {
  console.log(
    `[ready-for-forms] listening on ${config.host}:${config.port} | forms: ${registry.ids().join(', ')} | ` +
      `db: ${repo.dialect}${applied.length ? ` (migrated ${applied.join(', ')})` : ''} | dryRun=${config.dryRun} | auth on`,
  );
});

// Optional read-only listener for bots on the tailnet (token auth, GET only).
let botServer = null;
if (config.bot.invalid) console.warn('BOT_READ_TOKEN_SHA256 must be a 64-character hex SHA-256 and BOT_PORT a free port; the bot API stays off.');
if (config.bot.enabled) {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  botServer = http.createServer(createBotApp({ config, repo, version, verifyToken: (t) => authService.verifyBotToken(t) }));
  botServer.listen(config.bot.port, config.host, () => console.log(`[ready-for-forms] read-only bot API on ${config.host}:${config.bot.port}`));
}

function shutdown(signal) {
  console.log(`[ready-for-forms] ${signal}, shutting down`);
  const closeMain = new Promise((resolve) => server.close(resolve));
  const closeBot = botServer ? new Promise((resolve) => botServer.close(resolve)) : Promise.resolve();
  Promise.all([closeMain, closeBot]).finally(() => repo.close().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
