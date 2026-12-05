// Verify the SHA-256 hash chain across all audit_log entries (read-only):
//   npm run verify-audit
import { loadConfig } from '../src/config.js';
import { createRepository } from '../src/storage/index.js';

const { db } = loadConfig();
const repo = await createRepository(db);
try {
  const result = await repo.verifyAuditChain();
  console.log(JSON.stringify({ dialect: repo.dialect, ...result }, null, 2));
  process.exitCode = result.ok ? 0 : 1;
} finally {
  await repo.close();
}
