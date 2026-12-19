import { readFileSync } from 'node:fs';
import { cmdAgentPrompt, cmdAudit, cmdAuth, cmdBatch, cmdForms, cmdHealth, cmdRecords } from './commands.js';
import { CliError, EXIT_OK, EXIT_RUNTIME, EXIT_USAGE, redactSecrets, usageError } from './errors.js';

const PKG_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || '0.0.0';

export const HELP_TEXT = `r4f ${PKG_VERSION} — Thin deterministic CLI for Ready 4 Forms

Usage:
  r4f <command> [subcommand] [options]

Core commands:
  r4f health
  r4f forms list [--include-inactive]
  r4f forms get <formId>
  r4f records list [--form <id>] [--tail <tail>] [--status <status>] [--serial <serial>]
                   [--signer <name>] [--from <date>] [--to <date>] [--field <name>]
                   [--field-value <val>] [--q <query>] [--include-data] [--limit <n>] [--offset <n>]
  r4f records get <recordId>
  r4f records pdf <recordId> --out <file-or-dir> [--stage <stageIndex>]
  r4f records verify <recordId>
  r4f batch status [batchId] [--open] [--queue] [--via main|bot]
  r4f batch prepare [file.pdf ...] [--batch <batchId>] [--timezone <tz>] [--via main|bot]  (omitting --timezone uses workspace default or UTC)
  r4f batch download <documentId> --out <file-or-dir>
  r4f audit verify
  r4f agent-prompt [--url <url>] [--code <r4fi_...>] [--label <label>] [--scopes <csv>] [--raw]

Auth & config hygiene:
  r4f auth status
  r4f auth save [--url <url>] [--bot-url <url>] [--token-stdin] [--keyring]
  r4f auth register --url <url> --code <r4fi_...> [--agent-name <name>] [--keyring]
  r4f auth clear [--keyring]

Global options:
  --url <url>          Ready 4 Forms instance URL (or R4F_URL)
  --bot-url <url>      Bot listener URL for batch download/bot status (or R4F_BOT_URL)
  --config <path>      Config file path (default ~/.config/r4f/config.json, 0600 required for tokens)
  --timeout <ms>       Request timeout in milliseconds (default 30000)
  --compact            Emit compact single-line JSON
  -h, --help           Show help
  -v, --version        Show CLI version

Environment & secret hygiene:
  R4F_URL              Default instance base URL
  R4F_BOT_URL          Optional bot listener base URL (for batch:download / /api/bot/*)
  R4F_TOKEN            Scoped r4f_... Bearer token (never pass tokens as CLI flags)
  R4F_CONFIG           Custom config file path
  R4F_USE_KEYRING=1    Enable OS keyring lookup when R4F_TOKEN is unset

Exit codes:
  0  Success (and verification ok: true)
  1  Runtime, network, remote 404/409/429/5xx, or verification ok: false
  2  Validation, CLI usage, config permission, or 401/403 authentication/scope error
`;

async function defaultReadStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function formatJson(obj, compact) {
  return `${JSON.stringify(obj, null, compact ? 0 : 2)}\n`;
}

export async function runCli(
  argv,
  {
    env = process.env,
    platform = process.platform,
    fetchImpl = globalThis.fetch,
    stdout = (s) => process.stdout.write(s),
    stderr = (s) => process.stderr.write(s),
    readStdin = defaultReadStdin,
    keyring = null,
    version = PKG_VERSION,
  } = {},
) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const compact = args.includes('--compact');

  if (args.length === 0 || args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
    stdout(HELP_TEXT);
    return EXIT_OK;
  }
  if (args[0] === '-v' || args[0] === '--version' || args[0] === 'version') {
    stdout(formatJson({ name: 'r4f', version }, compact));
    return EXIT_OK;
  }

  const [command, ...rest] = args;
  if (rest.includes('--help') || rest.includes('-h')) {
    stdout(HELP_TEXT);
    return EXIT_OK;
  }

  const ctx = { env, platform, fetchImpl, readStdin, keyring, version };

  try {
    let result;
    switch (command) {
      case 'health':
        result = await cmdHealth(rest, ctx);
        break;
      case 'forms':
        result = await cmdForms(rest, ctx);
        break;
      case 'records':
        result = await cmdRecords(rest, ctx);
        break;
      case 'batch':
        result = await cmdBatch(rest, ctx);
        break;
      case 'audit':
        result = await cmdAudit(rest, ctx);
        break;
      case 'agent-prompt':
        result = await cmdAgentPrompt(rest, ctx);
        break;
      case 'auth':
        result = await cmdAuth(rest, ctx);
        break;
      default:
        throw usageError(`Unknown command "${command}". Run \`r4f --help\` for available commands.`, 'unknown_command');
    }

    if (result.rawText !== undefined) {
      stdout(result.rawText);
    } else {
      stdout(formatJson(result.output, compact));
    }
    return result.exitCode ?? EXIT_OK;
  } catch (err) {
    if (err instanceof CliError) {
      stderr(formatJson(err.toJSON(), compact));
      return err.exitCode;
    }
    const safeMsg = redactSecrets(err?.message || String(err));
    stderr(
      formatJson(
        {
          ok: false,
          error: {
            code: 'unexpected_error',
            message: safeMsg,
          },
        },
        compact,
      ),
    );
    return EXIT_RUNTIME;
  }
}

export { EXIT_OK, EXIT_RUNTIME, EXIT_USAGE, PKG_VERSION };
