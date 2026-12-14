export const EXIT_OK = 0;
export const EXIT_RUNTIME = 1;
export const EXIT_USAGE = 2;

const BEARER_RE = /\bBearer\s+[^\s"',;]+/gi;
const RAW_TOKEN_RE = /\br4f_[A-Za-z0-9_-]{8,}\b/g;

/**
 * Scrub live Bearer credentials and raw r4f_ API tokens from any error text or diagnostic string.
 */
export function redactSecrets(input) {
  if (input == null) return '';
  return String(input)
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(RAW_TOKEN_RE, 'r4f_[REDACTED]');
}

export class CliError extends Error {
  constructor(message, { code = 'error', exitCode = EXIT_RUNTIME, status = null, hint = null, details = undefined } = {}) {
    super(redactSecrets(message));
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
    this.status = status;
    this.hint = hint ? redactSecrets(hint) : null;
    this.details = details;
  }

  toJSON() {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        ...(this.status != null ? { status: this.status } : {}),
        ...(this.hint ? { hint: this.hint } : {}),
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

export const usageError = (message, code = 'invalid_usage', extra = {}) =>
  new CliError(message, { code, exitCode: EXIT_USAGE, ...extra });

export const authError = (message, code = 'auth_error', extra = {}) =>
  new CliError(message, { code, exitCode: EXIT_USAGE, ...extra });

export const runtimeError = (message, code = 'runtime_error', extra = {}) =>
  new CliError(message, { code, exitCode: EXIT_RUNTIME, ...extra });
