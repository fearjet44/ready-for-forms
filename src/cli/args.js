import { usageError } from './errors.js';

const FORBIDDEN_SECRET_FLAGS = new Set(['token', 'api-token', 'bearer']);

/**
 * Deterministic, dependency-free argv parser.
 * Rejects unknown flags and rejects secret-leaking CLI flags such as --token.
 */
export function parseArgs(argv, { booleanFlags = [], valueFlags = [], aliases = {} } = {}) {
  const boolSet = new Set(booleanFlags);
  const valSet = new Set(valueFlags);
  const flags = {};
  const positionals = [];
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (endOfFlags) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      const rawName = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
      const inlineValue = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;
      const name = aliases[rawName] || rawName;

      if (FORBIDDEN_SECRET_FLAGS.has(name)) {
        throw usageError(
          `Passing secrets via --${rawName} is disallowed for secret hygiene`,
          'disallowed_secret_flag',
          { hint: 'Provide your token via R4F_TOKEN, OS keyring, or a 0600 config file (`r4f auth save --token-stdin`).' },
        );
      }
      if (boolSet.has(name)) {
        if (inlineValue !== null) {
          if (inlineValue === 'true' || inlineValue === '1') flags[name] = true;
          else if (inlineValue === 'false' || inlineValue === '0') flags[name] = false;
          else throw usageError(`Invalid boolean value for --${name}: "${inlineValue}"`, 'invalid_flag_value');
        } else {
          flags[name] = true;
        }
        continue;
      }
      if (valSet.has(name)) {
        let value = inlineValue;
        if (value === null) {
          if (i + 1 >= argv.length) {
            throw usageError(`Missing value for flag --${name}`, 'missing_flag_value');
          }
          i += 1;
          value = String(argv[i]);
        }
        flags[name] = value;
        continue;
      }
      throw usageError(`Unknown flag: --${rawName}`, 'unknown_flag');
    }

    if (arg.startsWith('-') && arg.length > 1) {
      const short = arg.slice(1);
      if (short === 't') {
        throw usageError(
          'Passing secrets via -t is disallowed for secret hygiene',
          'disallowed_secret_flag',
          { hint: 'Provide your token via R4F_TOKEN, OS keyring, or a 0600 config file.' },
        );
      }
      const mapped = aliases[short];
      if (!mapped) {
        throw usageError(`Unknown flag: -${short}`, 'unknown_flag');
      }
      if (boolSet.has(mapped)) {
        flags[mapped] = true;
        continue;
      }
      if (valSet.has(mapped)) {
        if (i + 1 >= argv.length) {
          throw usageError(`Missing value for flag -${short}`, 'missing_flag_value');
        }
        i += 1;
        flags[mapped] = String(argv[i]);
        continue;
      }
      throw usageError(`Unknown flag: -${short}`, 'unknown_flag');
    }

    positionals.push(arg);
  }

  return { flags, positionals };
}

export function parsePositiveInt(raw, label) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw usageError(`${label} must be a positive integer`, 'invalid_argument');
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw usageError(`${label} must be a positive integer`, 'invalid_argument');
  }
  return n;
}

export function parseNonNegativeInt(raw, label) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw usageError(`${label} must be a non-negative integer`, 'invalid_argument');
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw usageError(`${label} must be a non-negative integer`, 'invalid_argument');
  }
  return n;
}
