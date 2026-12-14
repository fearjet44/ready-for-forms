import { createHash } from 'node:crypto';
import path from 'node:path';
import { authError, redactSecrets, runtimeError, usageError } from './errors.js';

export function parseContentDispositionFilename(header) {
  if (!header) return null;
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (utf8Match) {
    try {
      return sanitizeFilename(decodeURIComponent(utf8Match[1].trim()));
    } catch {
      // Fall through to plain filename.
    }
  }
  const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(header);
  const raw = plainMatch?.[1] || plainMatch?.[2];
  return raw ? sanitizeFilename(raw.trim()) : null;
}

export function sanitizeFilename(name) {
  const base = path.basename(String(name || '').replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '');
  if (!base || base === '.' || base === '..') return null;
  return base;
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildUrl(baseUrl, pathname, query = null) {
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  const cleanPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const u = new URL(`${cleanBase}${cleanPath}`);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      u.searchParams.set(k, String(v));
    }
  }
  return u.toString();
}

async function parseErrorBody(res) {
  const text = await res.text().catch(() => '');
  if (!text) return { message: `HTTP ${res.status} ${res.statusText || ''}`.trim(), code: null, details: undefined };
  try {
    const parsed = JSON.parse(text);
    return {
      message: parsed.error || parsed.message || `HTTP ${res.status}`,
      code: parsed.code || null,
      details: parsed.errors || undefined,
    };
  } catch {
    return { message: text.slice(0, 300), code: null, details: undefined };
  }
}

function mapHttpError(status, parsed, { hint = null } = {}) {
  const msg = redactSecrets(parsed.message || `HTTP ${status}`);
  if (status === 401) {
    return authError(msg, parsed.code || 'unauthorized', {
      status,
      hint: hint || 'Check R4F_TOKEN (or saved keyring/config credentials) and verify the token has not been revoked or expired.',
    });
  }
  if (status === 403) {
    return authError(msg, parsed.code || 'forbidden', {
      status,
      hint: hint || 'Verify that your API token has the required scope and user role for this operation.',
    });
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return usageError(msg, parsed.code || 'bad_request', { status, hint, details: parsed.details });
  }
  if (status === 404) {
    return runtimeError(msg, parsed.code || 'not_found', { status, hint });
  }
  if (status === 409) {
    return runtimeError(msg, parsed.code || 'conflict', { status, hint });
  }
  if (status === 429) {
    return runtimeError(msg, parsed.code || 'rate_limited', { status, hint });
  }
  return runtimeError(msg, parsed.code || 'server_error', { status, hint });
}

export function createHttpClient({
  baseUrl,
  token = null,
  version = '0.0.0',
  timeoutMs = 30_000,
  fetchImpl = globalThis.fetch,
}) {
  async function execute(method, pathname, { query, body, contentType, auth = true, accept = 'application/json', hint404 = null } = {}) {
    if (!baseUrl) {
      throw usageError('Missing Ready 4 Forms instance URL', 'missing_url', {
        hint: 'Set R4F_URL, pass --url https://..., or save a default URL with `r4f auth save --url https://...`.',
      });
    }
    if (auth && !token) {
      throw authError('Missing Ready 4 Forms Bearer token', 'missing_token', {
        hint: 'Set R4F_TOKEN, store a token with `r4f auth save --token-stdin`, or redeem an invite with `r4f auth register`.',
      });
    }

    const url = buildUrl(baseUrl, pathname, query);
    const headers = {
      Accept: accept,
      'User-Agent': `r4f-cli/${version}`,
    };
    if (auth && token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (contentType) {
      headers['Content-Type'] = contentType;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw runtimeError(`Request timed out after ${timeoutMs}ms (${method} ${pathname})`, 'timeout');
      }
      throw runtimeError(`Network error calling ${method} ${pathname}: ${err?.message || err}`, 'network_error');
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const parsed = await parseErrorBody(res);
      throw mapHttpError(res.status, parsed, { hint: res.status === 404 ? hint404 : null });
    }
    return res;
  }

  async function requestJson(method, pathname, { query, body, auth = true, hint404 = null } = {}) {
    const hasBody = body !== undefined;
    const res = await execute(method, pathname, {
      query,
      body: hasBody ? JSON.stringify(body) : undefined,
      contentType: hasBody ? 'application/json' : undefined,
      auth,
      accept: 'application/json',
      hint404,
    });
    const text = await res.text();
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw runtimeError(`Server returned non-JSON response for ${method} ${pathname}`, 'invalid_response');
    }
  }

  async function uploadBinary(method, pathname, { query, bytes, contentType = 'application/pdf', auth = true, hint404 = null } = {}) {
    const res = await execute(method, pathname, {
      query,
      body: bytes,
      contentType,
      auth,
      accept: 'application/json',
      hint404,
    });
    const text = await res.text();
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw runtimeError(`Server returned non-JSON response for ${method} ${pathname}`, 'invalid_response');
    }
  }

  async function downloadBinary(pathname, { query, auth = true, hint404 = null } = {}) {
    const res = await execute('GET', pathname, {
      query,
      auth,
      accept: 'application/pdf, application/octet-stream',
      hint404,
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    const filename = parseContentDispositionFilename(res.headers.get('content-disposition'));
    const headerSha256 = res.headers.get('x-pdf-sha256') || null;
    const sha256 = sha256Hex(bytes);
    return {
      bytes,
      filename,
      contentType: res.headers.get('content-type') || 'application/octet-stream',
      headerSha256,
      sha256,
    };
  }

  return { requestJson, uploadBinary, downloadBinary };
}
