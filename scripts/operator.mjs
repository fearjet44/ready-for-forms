// Audited out-of-band operator CLI (never exposed over HTTP):
//   npm run operator -- reset-mfa   <email> <reason (>= 10 chars)> [--role pilot]
//   npm run operator -- demote      <email> <reason (>= 10 chars)> [--role pilot]
//   npm run operator -- promote     <email> <reason (>= 10 chars)>
//   npm run operator -- resend-welcome [--email <email>] [--name <name>] [--reason <text>]
//   npm run operator -- import-form --def <form.json> --pdf <template.pdf> [--id <slug>] [--category <name>] [--replace] [--activate] [--reason <text>]
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { sendAdminWelcomeEmail } from '../src/auth/welcome.js';
import { loadConfig } from '../src/config.js';
import { importOperatorForm } from '../src/forms/builder-service.js';
import { createRepository } from '../src/storage/index.js';

const COMMANDS = ['reset-mfa', 'demote', 'promote', 'resend-welcome', 'import-form'];
const REASON_MIN_LENGTH = 10;

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error(
    'usage:\n' +
      '  npm run operator -- reset-mfa      <email> <reason (>= 10 chars)> [--role pilot|mechanic|viewer]\n' +
      '  npm run operator -- demote         <email> <reason (>= 10 chars)> [--role pilot|mechanic|viewer]\n' +
      '  npm run operator -- promote        <email> <reason (>= 10 chars)>\n' +
      '  npm run operator -- resend-welcome [--email <email>] [--name <name>] [--reason <text>]\n' +
      '  npm run operator -- import-form --def <form.json> --pdf <template.pdf> [--id <slug>] [--category <name>] [--replace] [--activate] [--reason <text>]',
  );
  process.exit(2);
}

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    reason: { type: 'string' },
    role: { type: 'string', default: 'pilot' },
    email: { type: 'string' },
    name: { type: 'string' },
    def: { type: 'string' },
    pdf: { type: 'string' },
    id: { type: 'string' },
    category: { type: 'string' },
    replace: { type: 'boolean', default: false },
    activate: { type: 'boolean', default: false },
  },
});

const [command, ...restArgs] = positionals;
if (!command || !COMMANDS.includes(command)) usage(`command must be one of: ${COMMANDS.join(', ')}`);

if (command === 'resend-welcome') {
  const config = loadConfig();
  const recipientEmail = String(opts.email || restArgs[0] || config.auth.bootstrapAdmin.email || '').trim();
  if (!recipientEmail) usage('resend-welcome requires --email <email> or ADMIN_EMAIL');
  const recipientName = String(opts.name ?? config.auth.welcomeName ?? '').trim();
  const reason = String(opts.reason ?? 'operator_resend').trim() || 'operator_resend';

  const repo = await createRepository(config.db);
  try {
    await repo.migrate();
    const cliLogger = { log: (...a) => console.error(...a), warn: (...a) => console.error(...a), error: (...a) => console.error(...a) };
    const res = await sendAdminWelcomeEmail({
      repo,
      config,
      email: recipientEmail,
      displayName: recipientName,
      reason,
      isResend: true,
      logger: cliLogger,
    });
    console.log(JSON.stringify({ ok: true, command, recipient: res.recipient, expiresAt: res.expiresAt }, null, 2));
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await repo.close();
  }
  process.exit(process.exitCode || 0);
}

if (command === 'import-form') {
  if (!opts.def) usage('import-form requires --def <form.json>');
  if (!opts.pdf) usage('import-form requires --pdf <template.pdf>');

  let def;
  try {
    def = JSON.parse(await readFile(opts.def, 'utf8'));
  } catch (err) {
    console.error(`error: failed to read/parse --def "${opts.def}": ${err.message}`);
    process.exit(1);
  }
  let templateBytes;
  try {
    templateBytes = await readFile(opts.pdf);
  } catch (err) {
    console.error(`error: failed to read --pdf "${opts.pdf}": ${err.message}`);
    process.exit(1);
  }

  const config = loadConfig();
  const repo = await createRepository(config.db);
  try {
    await repo.migrate();
    const form = await importOperatorForm({
      repo,
      formsDir: config.formsDir,
      def,
      templateBytes,
      id: opts.id || null,
      category: opts.category || null,
      replace: Boolean(opts.replace),
      activate: Boolean(opts.activate),
      reason: String(opts.reason ?? '').trim(),
    });
    console.log(JSON.stringify({ ok: true, command, form }, null, 2));
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await repo.close();
  }
  process.exit(process.exitCode || 0);
}

const [email, ...rest] = restArgs;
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
