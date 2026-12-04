import { BATCH_PASSCODE_MIN_LENGTH, loadConfig } from './config.js';
import { loadRegistry } from './forms/registry.js';
import { createRepository } from './storage/index.js';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createServer } from './app.js';
import { createBotApp } from './bot/routes.js';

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

// Optional read-only listener for bots on the tailnet (token auth, GET only). Not started without a valid token hash.
let botServer = null;
if (config.bot.invalid) console.warn('BOT_READ_TOKEN_SHA256 must be a 64-character hex SHA-256 and BOT_PORT a free port; the bot API stays off.');
if (config.bot.enabled) {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  botServer = http.createServer(createBotApp({ config, repo, version }));
  botServer.listen(config.bot.port, config.host, () => console.log(`[ready-for-forms] read-only bot API on ${config.host}:${config.bot.port}`));
}

function shutdown(signal) {
  console.log(`[ready-for-forms] ${signal}, shutting down`);
  botServer?.close();
  server.close(() => repo.close().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
