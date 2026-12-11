import { generateWebhookSecret, signWebhookPayload } from '../crypto.js';
import { DeliveryError } from '../errors.js';
import { assertWebhookUrlSafe, validateWebhookUrl } from '../ssrf.js';

export const WEBHOOK_ADAPTER_META = Object.freeze({
  id: 'webhook',
  label: 'Signed Webhook',
  description: 'HMAC-SHA256 signed JSON HTTP POST with structured fields and short-lived download URL.',
  requiresSecret: true,
});

export function validateWebhookConfig(raw = {}, { allowPrivateUrls = false } = {}) {
  const url = validateWebhookUrl(raw.url, { allowPrivateUrls });
  const includeValues = raw.includeValues !== false;
  const includeDownloadUrl = raw.includeDownloadUrl !== false;
  const rawTimeout = raw.timeoutMs == null || raw.timeoutMs === '' ? 10_000 : Number(raw.timeoutMs);
  if (!Number.isInteger(rawTimeout) || rawTimeout < 1000 || rawTimeout > 30_000) {
    throw Object.assign(new Error('Webhook timeoutMs must be an integer between 1000 and 30000 ms'), { status: 400, expose: true });
  }
  return {
    url,
    includeValues,
    includeDownloadUrl,
    timeoutMs: rawTimeout,
  };
}

export function validateWebhookSecretInput(rawSecret, { isUpdate = false, hasExisting = false } = {}) {
  if (rawSecret === undefined || rawSecret === null || rawSecret === '') {
    if (isUpdate && hasExisting) return null;
    return { signingSecret: generateWebhookSecret() };
  }
  const s = String(rawSecret).trim();
  if (s.length < 16 || s.length > 256) {
    throw Object.assign(new Error('Webhook signing secret must be 16 to 256 characters'), { status: 400, expose: true });
  }
  return { signingSecret: s };
}

function isRetryableHttpStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

export async function deliverWebhook({
  destination,
  job,
  secret,
  artifacts,
  config,
  fetchImpl = fetch,
  dnsLookup,
  now = new Date(),
}) {
  const cfg = destination.config || {};
  const allowPrivateUrls = Boolean(config?.delivery?.allowPrivateUrls);
  let targetUrl;
  try {
    targetUrl = await assertWebhookUrlSafe(cfg.url, { allowPrivateUrls, lookup: dnsLookup });
  } catch (err) {
    throw new DeliveryError(err.message, { retryable: Boolean(err.retryable), code: 'webhook_url_blocked' });
  }

  const signingSecret = secret?.signingSecret;
  if (!signingSecret) {
    throw new DeliveryError('Webhook signing secret is missing', { retryable: false, code: 'missing_secret' });
  }

  const rawBody = JSON.stringify(artifacts.payload);
  const timestampSec = Math.floor(now.getTime() / 1000);
  const sig = signWebhookPayload(rawBody, signingSecret, timestampSec);
  const timeoutMs = Number(cfg.timeoutMs || 10_000);

  let res;
  try {
    res = await fetchImpl(targetUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'ReadyForForms-Delivery/1.0',
        'X-R4F-Event': artifacts.eventType,
        'X-R4F-Delivery-Id': String(job.id),
        'X-R4F-Timestamp': sig.timestamp,
        'X-R4F-Signature': sig.signature,
      },
      body: rawBody,
    });
  } catch (err) {
    const msg = err?.name === 'TimeoutError' ? `Webhook request timed out after ${timeoutMs}ms` : err?.message || 'Webhook network error';
    const isRedirectBlock = /redirect/i.test(msg);
    throw new DeliveryError(msg, { retryable: !isRedirectBlock, code: isRedirectBlock ? 'redirect_blocked' : 'network_error' });
  }

  if (res.ok) {
    await res.body?.cancel?.().catch(() => {});
    const reqId = res.headers?.get?.('x-request-id') || null;
    return {
      ok: true,
      responseStatus: res.status,
      externalId: reqId ? String(reqId).slice(0, 128) : null,
    };
  }

  const text = await res.text().catch(() => '');
  const snippet = text.trim().slice(0, 180);
  const msg = `HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`;
  await res.body?.cancel?.().catch(() => {});
  throw new DeliveryError(msg, {
    retryable: isRetryableHttpStatus(res.status),
    responseStatus: res.status,
    code: 'webhook_http_error',
  });
}
