const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

export function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).trim().toLowerCase();
  if (TRUE_VALUES.has(v)) return true;
  if (FALSE_VALUES.has(v)) return false;
  return fallback;
}

/**
 * Build runtime config from environment variables. Secrets (POSTMARK_SERVER_TOKEN,
 * DATABASE_URL) are only ever read from the environment.
 */
export function loadConfig(env = process.env) {
  const postmarkToken = env.POSTMARK_SERVER_TOKEN || '';
  // Without a token there is nothing to send with, so default to dry-run.
  const dryRun = parseBool(env.DRY_RUN, !postmarkToken);

  return {
    port: Number(env.PORT) || 3000,
    host: env.HOST || '0.0.0.0',
    dryRun,
    mail: {
      postmarkToken,
      from: env.MAIL_FROM || '',
      messageStream: env.POSTMARK_MESSAGE_STREAM || 'outbound',
      // Optional flight-docs mailbox (e.g. fltdocs@yourdomain) that receives a copy by default.
      defaultRecipient: (env.DEFAULT_RECIPIENT || '').trim(),
    },
    db: {
      databaseUrl: env.DATABASE_URL || '',
      dbPath: env.DB_PATH || './data/dev.sqlite',
    },
    formsDir: env.FORMS_DIR || new URL('../forms/', import.meta.url).pathname,
  };
}
