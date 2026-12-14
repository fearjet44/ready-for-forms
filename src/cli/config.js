import { execFileSync as defaultExecFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { authError, runtimeError, usageError } from './errors.js';

const KEYRING_SERVICE = 'ready-for-forms';
const KEYRING_TIMEOUT_MS = 2000;

export function defaultConfigPath(env = process.env) {
  if (env.R4F_CONFIG && String(env.R4F_CONFIG).trim()) {
    return path.resolve(String(env.R4F_CONFIG).trim());
  }
  const baseDir =
    env.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim()
      ? String(env.XDG_CONFIG_HOME).trim()
      : path.join(os.homedir(), '.config');
  return path.join(baseDir, 'r4f', 'config.json');
}

export function normalizeBaseUrl(raw, label = 'URL') {
  const s = String(raw || '').trim();
  if (!s) return null;
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw usageError(`Invalid ${label}: "${s}" (expected http:// or https:// URL)`, 'invalid_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw usageError(`Invalid ${label} protocol "${parsed.protocol}" (expected http: or https:)`, 'invalid_url');
  }
  if (parsed.username || parsed.password) {
    throw usageError(`${label} must not embed credentials in the URL`, 'invalid_url');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

export function assertSecureConfigPermissions(filePath, { platform = process.platform, stat = statSync } = {}) {
  if (platform === 'win32') return;
  const info = stat(filePath);
  const mode = info.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    const oct = mode.toString(8).padStart(4, '0');
    throw authError(
      `Refusing to read token from insecure config file "${filePath}" (mode ${oct}; expected 0600)`,
      'insecure_config_permissions',
      { hint: `Run: chmod 600 "${filePath}"` },
    );
  }
}

export function readConfigFile(filePath, { platform = process.platform } = {}) {
  if (!existsSync(filePath)) {
    return { exists: false, path: filePath, data: {} };
  }
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw runtimeError(`Failed to read config file "${filePath}": ${err.message}`, 'config_read_error');
  }
  let data;
  try {
    data = JSON.parse(raw || '{}');
  } catch {
    throw usageError(`Config file "${filePath}" contains invalid JSON`, 'invalid_config');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw usageError(`Config file "${filePath}" must be a JSON object`, 'invalid_config');
  }
  if (typeof data.token === 'string' && data.token.trim()) {
    assertSecureConfigPermissions(filePath, { platform });
  }
  return { exists: true, path: filePath, data };
}

export function writeConfigFile(filePath, data, { platform = process.platform } = {}) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort tighten if directory already existed.
    }
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    if (platform !== 'win32') chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    if (platform !== 'win32') chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw runtimeError(`Failed to write config file "${filePath}": ${err.message}`, 'config_write_error');
  }
}

export function createOsKeyring({ platform = process.platform, execFileSync = defaultExecFileSync } = {}) {
  const supported = platform === 'linux' || platform === 'darwin';

  function get(account) {
    const key = String(account || 'default');
    if (platform === 'linux') {
      try {
        const out = execFileSync('secret-tool', ['lookup', 'service', KEYRING_SERVICE, 'account', key], {
          encoding: 'utf8',
          timeout: KEYRING_TIMEOUT_MS,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        return out.trim() || null;
      } catch {
        return null;
      }
    }
    if (platform === 'darwin') {
      try {
        const out = execFileSync('security', ['find-generic-password', '-s', KEYRING_SERVICE, '-a', key, '-w'], {
          encoding: 'utf8',
          timeout: KEYRING_TIMEOUT_MS,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        return out.trim() || null;
      } catch {
        return null;
      }
    }
    return null;
  }

  function set(account, secret) {
    const key = String(account || 'default');
    const value = String(secret || '').trim();
    if (!value) throw usageError('Token value cannot be empty', 'invalid_token');
    if (platform === 'linux') {
      try {
        execFileSync('secret-tool', ['store', `--label=Ready 4 Forms (${key})`, 'service', KEYRING_SERVICE, 'account', key], {
          input: value,
          encoding: 'utf8',
          timeout: KEYRING_TIMEOUT_MS,
          stdio: ['pipe', 'ignore', 'pipe'],
        });
        return;
      } catch (err) {
        throw runtimeError(
          `Failed to store token in Linux keyring via secret-tool: ${err.message}`,
          'keyring_unavailable',
          { hint: 'Install libsecret-tools or omit --keyring to store in a 0600 config file.' },
        );
      }
    }
    if (platform === 'darwin') {
      try {
        execFileSync('security', ['add-generic-password', '-U', '-s', KEYRING_SERVICE, '-a', key, '-w', value], {
          encoding: 'utf8',
          timeout: KEYRING_TIMEOUT_MS,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        return;
      } catch (err) {
        throw runtimeError(
          `Failed to store token in macOS Keychain: ${err.message}`,
          'keyring_unavailable',
          { hint: 'Omit --keyring to store in a 0600 config file.' },
        );
      }
    }
    throw usageError(
      `OS keyring integration is not supported on platform "${platform}"`,
      'keyring_unsupported',
      { hint: 'Use R4F_TOKEN or a 0600 config file.' },
    );
  }

  function clear(account) {
    const key = String(account || 'default');
    if (platform === 'linux') {
      try {
        execFileSync('secret-tool', ['clear', 'service', KEYRING_SERVICE, 'account', key], {
          encoding: 'utf8',
          timeout: KEYRING_TIMEOUT_MS,
          stdio: ['ignore', 'ignore', 'ignore'],
        });
        return true;
      } catch {
        return false;
      }
    }
    if (platform === 'darwin') {
      try {
        execFileSync('security', ['delete-generic-password', '-s', KEYRING_SERVICE, '-a', key], {
          encoding: 'utf8',
          timeout: KEYRING_TIMEOUT_MS,
          stdio: ['ignore', 'ignore', 'ignore'],
        });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  return { supported, get, set, clear };
}

export function resolveCliConfig({
  flags = {},
  env = process.env,
  platform = process.platform,
  keyring = null,
} = {}) {
  const configPath = flags.config ? path.resolve(String(flags.config)) : defaultConfigPath(env);
  const file = readConfigFile(configPath, { platform });

  const url = normalizeBaseUrl(flags.url ?? env.R4F_URL ?? file.data.url ?? '', 'R4F_URL');
  const botUrl = normalizeBaseUrl(flags['bot-url'] ?? env.R4F_BOT_URL ?? file.data.botUrl ?? '', 'R4F_BOT_URL');

  let token = null;
  let tokenSource = 'none';
  const keyringAccount = file.data.keyringAccount || url || 'default';
  const envToken = env.R4F_TOKEN ? String(env.R4F_TOKEN).trim() : '';

  if (envToken) {
    token = envToken;
    tokenSource = 'env';
  } else if (file.data.tokenStorage === 'keyring' || env.R4F_USE_KEYRING === '1') {
    const kr = keyring || createOsKeyring({ platform });
    const found = kr.get(keyringAccount);
    if (found) {
      token = found;
      tokenSource = 'keyring';
    }
  }

  if (!token && typeof file.data.token === 'string' && file.data.token.trim()) {
    token = file.data.token.trim();
    tokenSource = 'config';
  }

  const timeoutRaw = flags.timeout ?? env.R4F_TIMEOUT_MS ?? file.data.timeoutMs;
  let timeoutMs = 30_000;
  if (timeoutRaw !== undefined && timeoutRaw !== null && String(timeoutRaw).trim() !== '') {
    const n = Number(timeoutRaw);
    if (!Number.isInteger(n) || n < 100 || n > 600_000) {
      throw usageError('timeout must be an integer between 100 and 600000 milliseconds', 'invalid_timeout');
    }
    timeoutMs = n;
  }

  return {
    configPath,
    configExists: file.exists,
    fileData: file.data,
    url,
    botUrl,
    token,
    tokenSource,
    tokenPrefix: token ? token.slice(0, 12) : null,
    keyringAccount,
    timeoutMs,
  };
}
