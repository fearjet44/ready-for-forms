// Audited out-of-band operator recovery CLI (never exposed over HTTP):
//   npm run operator -- reset-mfa <email> <reason (>= 10 chars)> [--role pilot]
//   npm run operator -- demote    <email> <reason (>= 10 chars)> [--role pilot]
//   npm run operator -- promote   <email> <reason (>= 10 chars)>
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { createRepository } from '../src/storage/index.js';

const COMMANDS = ['reset-mfa', 'demote', 'promote'];
const REASON_MIN_LENGTH = 10;

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error(
    'usage:\n' +
      '  npm run operator -- reset-mfa <email> <reason (>= 10 chars)> [--role pilot|mechanic|viewer]\n' +
      '  npm run operator -- demote    <email> <reason (>= 10 chars)> [--role pilot|mechanic|viewer]\n' +
      '  npm run operator -- promote   <email> <reason (>= 10 chars)>',
  );
  process.exit(2);
}

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    reason: { type: 'string' },
    role: { type: 'string', default: 'pilot' },
  },
});

const [command, email, ...rest] = positionals;
if (!command || !COMMANDS.includes(command)) usage(`command must be one of: ${COMMANDS.join(', ')}`);
if (!email) usage('missing <email>');

const reason = String(opts.reason ?? rest.join(' ')).trim();
if (reason.length < REASON_MIN_LENGTH) {
  usage(`documented reason must be at least ${REASON_MIN_LENGTH} characters`);
}

const config = loadConfig();
const repo = await createRepository(config.db);
try {
  await repo.migrate();
  const user = await repo.getUserByEmail(email);
  if (!user) {
    console.error(`User not found: ${email}`);
    process.exitCode = 1;
  } else {
    let updated;
    if (command === 'reset-mfa') {
      updated = await repo.operatorResetMfa({ userId: user.id, reason, demoteRole: opts.role });
    } else if (command === 'demote') {
      updated = await repo.operatorDemoteAdmin({ userId: user.id, reason, demoteRole: opts.role });
    } else {
      updated = await repo.operatorPromoteAdmin({ userId: user.id, reason });
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          command,
          user: {
            id: updated.id,
            email: updated.email,
            displayName: updated.displayName,
            role: updated.role,
            active: updated.active,
            mfaEnabled: updated.mfaEnabled,
          },
        },
        null,
        2,
      ),
    );
  }
} finally {
  await repo.close();
}
