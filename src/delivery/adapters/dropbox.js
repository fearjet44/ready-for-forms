import { formatSecretHint } from '../crypto.js';
import { DeliveryError } from '../errors.js';
import { BATCH_FILE_MODES, planStorageUploads, validatePathTemplate } from '../storage-files.js';

const DROPBOX_TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
const DROPBOX_UPLOAD_URL = 'https://content.dropboxapi.com/2/files/upload';
const DROPBOX_MODES = Object.freeze(['overwrite', 'add']);

export const DROPBOX_ADAPTER_META = Object.freeze({
  id: 'dropbox',
  label: 'Dropbox',
  description: 'File signed PDFs and monthly duty-assignment batches (individual PDFs + manifest.csv) into a Dropbox folder.',
  requiresSecret: true,
});

function isRetryableHttpStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

/**
 * Dropbox requires `Dropbox-API-Arg` header JSON to escape all non-ASCII characters as `\uXXXX`.
 */
export function encodeDropboxApiArg(obj) {
  return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function validateDropboxConfig(raw = {}) {
  const folderPath = validatePathTemplate(raw.folderPath, {
    fieldName: 'Dropbox folder path',
    defaultValue: '/Ready 4 Forms/{year}/{month}',
    maxLength: 240,
    leadingSlash: true,
  });

  const mode = raw.mode == null || raw.mode === '' ? 'overwrite' : String(raw.mode).trim().toLowerCase();
  if (!DROPBOX_MODES.includes(mode)) {
    throw Object.assign(new Error(`Dropbox conflict mode must be one of: ${DROPBOX_MODES.join(', ')}`), {
      status: 400,
      expose: true,
    });
  }

  const batchFileMode = raw.batchFileMode == null || raw.batchFileMode === '' ? 'individual' : String(raw.batchFileMode).trim().toLowerCase();
  if (!BATCH_FILE_MODES.includes(batchFileMode)) {
    throw Object.assign(new Error(`Dropbox batchFileMode must be one of: ${BATCH_FILE_MODES.join(', ')}`), {
      status: 400,
      expose: true,
    });
  }

  const rawTimeout = raw.timeoutMs == null || raw.timeoutMs === '' ? 20_000 : Number(raw.timeoutMs);
  if (!Number.isInteger(rawTimeout) || rawTimeout < 1000 || rawTimeout > 60_000) {
    throw Object.assign(new Error('Dropbox timeoutMs must be an integer between 1000 and 60000 ms'), {
      status: 400,
      expose: true,
    });
  }

  return {
    folderPath,
    mode,
    batchFileMode,
    includeJson: raw.includeJson === true,
    timeoutMs: rawTimeout,
  };
}

/**
 * Validate Dropbox credentials stored encrypted in `secret_encrypted`.
 * Supports either:
 *   1. OAuth2 refresh token: `{ refreshToken, appKey, appSecret }` (recommended, never expires)
 *   2. Direct scoped access token: `{ accessToken }`
 */
export function validateDropboxSecretInput(rawCreds, { isUpdate = false, hasExisting = false } = {}) {
  const empty =
    rawCreds == null ||
    rawCreds === '' ||
    (typeof rawCreds === 'object' &&
      !String(rawCreds.refreshToken ?? '').trim() &&
      !String(rawCreds.accessToken ?? '').trim());
  if (empty) {
    if (isUpdate && hasExisting) return null;
    throw Object.assign(
      new Error('Dropbox credentials require either (refreshToken + appKey + appSecret) or an accessToken'),
      { status: 400, expose: true },
    );
  }
  if (typeof rawCreds !== 'object' || Array.isArray(rawCreds)) {
    throw Object.assign(new Error('Dropbox credentials must be an object'), { status: 400, expose: true });
  }

  const refreshToken = String(rawCreds.refreshToken ?? '').trim();
  const appKey = String(rawCreds.appKey ?? '').trim();
  const appSecret = String(rawCreds.appSecret ?? '').trim();
  const accessToken = String(rawCreds.accessToken ?? '').trim();

  if (refreshToken) {
    if (refreshToken.length < 10 || refreshToken.length > 512) {
      throw Object.assign(new Error('Dropbox refreshToken must be 10 to 512 characters'), { status: 400, expose: true });
    }
    if (!appKey || appKey.length > 128) {
      throw Object.assign(new Error('Dropbox appKey is required with refreshToken'), { status: 400, expose: true });
    }
    if (!appSecret || appSecret.length > 256) {
      throw Object.assign(new Error('Dropbox appSecret is required with refreshToken'), { status: 400, expose: true });
    }
    return {
      secretObj: { authType: 'refresh_token', refreshToken, appKey, appSecret },
      hint: `oauth:${formatSecretHint(refreshToken)}`,
    };
  }

  if (accessToken.length < 16 || accessToken.length > 1024) {
    throw Object.assign(new Error('Dropbox accessToken must be 16 to 1024 characters'), { status: 400, expose: true });
  }
  return {
    secretObj: { authType: 'access_token', accessToken },
    hint: `token:${formatSecretHint(accessToken)}`,
  };
}

async function resolveDropboxAccessToken(secret, { fetchImpl, timeoutMs, tokenUrl = DROPBOX_TOKEN_URL }) {
  if (secret?.refreshToken) {
    const basic = Buffer.from(`${secret.appKey}:${secret.appSecret}`, 'utf8').toString('base64');
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: secret.refreshToken,
    });
    let res;
    try {
      res = await fetchImpl(tokenUrl, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'ReadyForForms-Delivery/1.0',
        },
        body: params.toString(),
      });
    } catch (err) {
      const msg = err?.name === 'TimeoutError' ? `Dropbox OAuth refresh timed out after ${timeoutMs}ms` : err?.message || 'Dropbox OAuth network error';
      throw new DeliveryError(msg, { retryable: true, code: 'dropbox_oauth_network_error' });
    }

    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.access_token) {
      const errDesc = body?.error_description || body?.error || `HTTP ${res.status}`;
      throw new DeliveryError(`Dropbox OAuth refresh failed: ${String(errDesc).slice(0, 140)}`, {
        retryable: isRetryableHttpStatus(res.status),
        responseStatus: res.status,
        code: 'dropbox_oauth_failed',
      });
    }
    return String(body.access_token);
  }

  if (secret?.accessToken) return String(secret.accessToken);
  throw new DeliveryError('Dropbox credentials are missing', { retryable: false, code: 'missing_secret' });
}

export async function deliverDropbox({
  destination,
  job,
  secret,
  artifacts,
  fetchImpl = fetch,
  now = new Date(),
  endpoints = null,
}) {
  const cfg = destination.config || {};
  const timeoutMs = Number(cfg.timeoutMs || 20_000);
  const tokenUrl = endpoints?.tokenUrl || DROPBOX_TOKEN_URL;
  const uploadUrl = endpoints?.uploadUrl || DROPBOX_UPLOAD_URL;

  const accessToken = await resolveDropboxAccessToken(secret, { fetchImpl, timeoutMs, tokenUrl });

  const { uploads } = planStorageUploads({
    artifacts,
    job,
    pathTemplate: cfg.folderPath || '/Ready 4 Forms/{year}/{month}',
    batchFileMode: cfg.batchFileMode || 'individual',
    includeJson: cfg.includeJson === true,
    now,
  });

  if (!uploads.length) {
    throw new DeliveryError('No files available to upload to Dropbox', { retryable: false, code: 'no_artifacts' });
  }

  const mode = DROPBOX_MODES.includes(cfg.mode) ? cfg.mode : 'overwrite';
  const uploadedPaths = [];
  let firstFileId = null;
  let lastStatus = 200;

  for (const item of uploads) {
    const dbxPath = `/${item.relativePath.replace(/^\/+/, '')}`;
    const apiArg = encodeDropboxApiArg({
      path: dbxPath,
      mode,
      autorename: mode === 'add',
      mute: false,
      strict_conflict: false,
    });

    let res;
    try {
      res = await fetchImpl(uploadUrl, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/octet-stream',
          'Dropbox-API-Arg': apiArg,
          'User-Agent': 'ReadyForForms-Delivery/1.0',
        },
        body: item.content,
      });
    } catch (err) {
      const msg = err?.name === 'TimeoutError' ? `Dropbox upload timed out after ${timeoutMs}ms` : err?.message || 'Dropbox network error';
      throw new DeliveryError(msg, { retryable: true, code: 'dropbox_network_error' });
    }

    lastStatus = res.status;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let detail = text.trim().slice(0, 160);
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error_summary) detail = String(parsed.error_summary).slice(0, 160);
      } catch {
        // Non-JSON error body: keep the raw text slice as the detail.
      }
      throw new DeliveryError(`Dropbox HTTP ${res.status}${detail ? `: ${detail}` : ''}`, {
        retryable: isRetryableHttpStatus(res.status),
        responseStatus: res.status,
        code: 'dropbox_http_error',
      });
    }

    const meta = await res.json().catch(() => ({}));
    if (!firstFileId && meta?.id) firstFileId = String(meta.id);
    uploadedPaths.push(meta?.path_display || dbxPath);
  }

  return {
    ok: true,
    responseStatus: lastStatus,
    externalId: String(firstFileId || uploadedPaths[0]).slice(0, 256),
    meta: {
      uploadedCount: uploadedPaths.length,
      uploadedPaths: uploadedPaths.slice(0, 50),
    },
  };
}
