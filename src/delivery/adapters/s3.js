import crypto from 'node:crypto';
import { formatSecretHint } from '../crypto.js';
import { DeliveryError } from '../errors.js';
import { assertWebhookUrlSafe, validateWebhookUrl } from '../ssrf.js';
import { BATCH_FILE_MODES, planStorageUploads, validatePathTemplate } from '../storage-files.js';

const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const STORAGE_CLASSES = Object.freeze(['', 'STANDARD', 'STANDARD_IA', 'ONEZONE_IA', 'INTELLIGENT_TIERING', 'GLACIER_IR']);

export const S3_ADAPTER_META = Object.freeze({
  id: 's3',
  label: 'S3-Compatible Storage',
  description: 'Upload signed PDFs, metadata JSON, and batch files to AWS S3, Cloudflare R2, Backblaze B2, or MinIO via AWS SigV4.',
  requiresSecret: true,
});

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function uriEncode(str, encodeSlash = true) {
  return encodeURIComponent(str)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%2F/g, encodeSlash ? '%2F' : '/');
}

function amzTimestamps(now = new Date()) {
  const iso = (now instanceof Date ? now : new Date(now)).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const amzDate = iso.replace(/[-:]/g, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8); // YYYYMMDD
  return { amzDate, dateStamp };
}

function isRetryableHttpStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

/**
 * Validate non-sensitive S3 destination configuration.
 * Credentials (`accessKeyId`, `secretAccessKey`, optional `sessionToken`) are stored encrypted separately.
 */
export function validateS3Config(raw = {}, { allowPrivateUrls = false } = {}) {
  const bucket = String(raw.bucket ?? '').trim().toLowerCase();
  if (!BUCKET_RE.test(bucket) || bucket.includes('..')) {
    throw Object.assign(
      new Error('S3 bucket name must be 3–63 lowercase letters, digits, dots, or hyphens'),
      { status: 400, expose: true },
    );
  }

  const region = String(raw.region ?? 'us-east-1').trim().toLowerCase() || 'us-east-1';
  if (!REGION_RE.test(region)) {
    throw Object.assign(new Error('S3 region must be alphanumeric with hyphens (e.g. us-east-1 or auto)'), {
      status: 400,
      expose: true,
    });
  }

  let endpoint = '';
  if (raw.endpoint !== undefined && raw.endpoint !== null && String(raw.endpoint).trim() !== '') {
    endpoint = validateWebhookUrl(String(raw.endpoint).trim(), { allowPrivateUrls }).replace(/\/+$/, '');
  }

  const forcePathStyle =
    raw.forcePathStyle === undefined ? Boolean(endpoint) : Boolean(raw.forcePathStyle);

  const prefix = validatePathTemplate(raw.prefix, {
    fieldName: 'S3 key prefix',
    defaultValue: 'ready-for-forms/{year}/{month}',
    maxLength: 240,
    leadingSlash: false,
  });

  const batchFileMode = raw.batchFileMode == null || raw.batchFileMode === '' ? 'individual' : String(raw.batchFileMode).trim().toLowerCase();
  if (!BATCH_FILE_MODES.includes(batchFileMode)) {
    throw Object.assign(new Error(`S3 batchFileMode must be one of: ${BATCH_FILE_MODES.join(', ')}`), {
      status: 400,
      expose: true,
    });
  }

  const storageClass = String(raw.storageClass ?? '').trim().toUpperCase();
  if (!STORAGE_CLASSES.includes(storageClass)) {
    throw Object.assign(new Error(`Unsupported S3 storageClass "${storageClass}"`), { status: 400, expose: true });
  }

  const rawTimeout = raw.timeoutMs == null || raw.timeoutMs === '' ? 20_000 : Number(raw.timeoutMs);
  if (!Number.isInteger(rawTimeout) || rawTimeout < 1000 || rawTimeout > 60_000) {
    throw Object.assign(new Error('S3 timeoutMs must be an integer between 1000 and 60000 ms'), {
      status: 400,
      expose: true,
    });
  }

  return {
    bucket,
    region,
    endpoint,
    forcePathStyle,
    prefix,
    batchFileMode,
    includeJson: raw.includeJson !== false,
    storageClass,
    timeoutMs: rawTimeout,
  };
}

/**
 * Validate S3 credentials stored encrypted in `secret_encrypted`.
 * On update, omitting credentials keeps existing encrypted keys intact.
 */
export function validateS3SecretInput(rawCreds, { isUpdate = false, hasExisting = false } = {}) {
  const empty =
    rawCreds == null ||
    rawCreds === '' ||
    (typeof rawCreds === 'object' &&
      !String(rawCreds.accessKeyId ?? '').trim() &&
      !String(rawCreds.secretAccessKey ?? '').trim());
  if (empty) {
    if (isUpdate && hasExisting) return null;
    throw Object.assign(new Error('S3 accessKeyId and secretAccessKey are required'), { status: 400, expose: true });
  }
  if (typeof rawCreds !== 'object' || Array.isArray(rawCreds)) {
    throw Object.assign(new Error('S3 credentials must be an object with accessKeyId and secretAccessKey'), {
      status: 400,
      expose: true,
    });
  }
  const accessKeyId = String(rawCreds.accessKeyId ?? '').trim();
  const secretAccessKey = String(rawCreds.secretAccessKey ?? '').trim();
  const sessionToken = String(rawCreds.sessionToken ?? '').trim();
  if (accessKeyId.length < 3 || accessKeyId.length > 128) {
    throw Object.assign(new Error('S3 accessKeyId must be 3 to 128 characters'), { status: 400, expose: true });
  }
  if (secretAccessKey.length < 8 || secretAccessKey.length > 256) {
    throw Object.assign(new Error('S3 secretAccessKey must be 8 to 256 characters'), { status: 400, expose: true });
  }
  const secretObj = {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
  };
  const hint =
    accessKeyId.length > 8
      ? `${accessKeyId.slice(0, 4)}…${accessKeyId.slice(-4)}`
      : formatSecretHint(accessKeyId);
  return { secretObj, hint };
}

/**
 * Construct target URL and AWS Signature Version 4 headers for an S3 PutObject request.
 */
export function buildSignedS3PutRequest({
  bucket,
  region,
  endpoint = '',
  forcePathStyle = false,
  key,
  body,
  contentType,
  accessKeyId,
  secretAccessKey,
  sessionToken = '',
  storageClass = '',
  metadata = {},
  now = new Date(),
}) {
  const cleanKey = String(key || '').replace(/^\/+/, '');
  const encodedKey = uriEncode(cleanKey, false);

  let baseUrl;
  let canonicalUri;
  if (endpoint) {
    const parsed = new URL(endpoint);
    const basePath = parsed.pathname.replace(/\/+$/, '');
    if (forcePathStyle) {
      canonicalUri = `${basePath}/${uriEncode(bucket, true)}/${encodedKey}`;
      baseUrl = `${parsed.origin}${canonicalUri}`;
    } else {
      const virtualHost = `${bucket}.${parsed.host}`;
      canonicalUri = `${basePath}/${encodedKey}`;
      baseUrl = `${parsed.protocol}//${virtualHost}${canonicalUri}`;
    }
  } else if (forcePathStyle) {
    canonicalUri = `/${uriEncode(bucket, true)}/${encodedKey}`;
    baseUrl = `https://s3.${region}.amazonaws.com${canonicalUri}`;
  } else {
    canonicalUri = `/${encodedKey}`;
    baseUrl = `https://${bucket}.s3.${region}.amazonaws.com${canonicalUri}`;
  }

  const url = new URL(baseUrl);
  const { amzDate, dateStamp } = amzTimestamps(now);
  const payloadHash = sha256Hex(body);

  const rawHeaders = {
    host: url.host,
    'content-type': contentType || 'application/octet-stream',
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...(sessionToken ? { 'x-amz-security-token': sessionToken } : {}),
    ...(storageClass ? { 'x-amz-storage-class': storageClass } : {}),
  };
  for (const [k, v] of Object.entries(metadata || {})) {
    if (v != null && String(v).trim() !== '') {
      rawHeaders[`x-amz-meta-${String(k).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`] = String(v).trim().slice(0, 256);
    }
  }

  const sortedNames = Object.keys(rawHeaders).sort();
  const canonicalHeaders = sortedNames.map((k) => `${k}:${String(rawHeaders[k]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = sortedNames.join(';');

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '', // empty canonical query string
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  const headers = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (k !== 'host') headers[k] = v;
  }
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  headers['user-agent'] = 'ReadyForForms-Delivery/1.0';

  return {
    url: url.toString(),
    headers,
    key: cleanKey,
    payloadHash,
  };
}

export async function deliverS3({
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
  if (!secret?.accessKeyId || !secret?.secretAccessKey) {
    throw new DeliveryError('S3 credentials are missing', { retryable: false, code: 'missing_secret' });
  }

  const { uploads } = planStorageUploads({
    artifacts,
    job,
    pathTemplate: cfg.prefix || '',
    batchFileMode: cfg.batchFileMode || 'individual',
    includeJson: cfg.includeJson !== false,
    now,
  });

  if (!uploads.length) {
    throw new DeliveryError('No files available to upload to S3', { retryable: false, code: 'no_artifacts' });
  }

  const timeoutMs = Number(cfg.timeoutMs || 20_000);
  const uploadedKeys = [];
  let lastStatus = 200;

  for (const item of uploads) {
    const signed = buildSignedS3PutRequest({
      bucket: cfg.bucket,
      region: cfg.region || 'us-east-1',
      endpoint: cfg.endpoint || '',
      forcePathStyle: Boolean(cfg.forcePathStyle),
      key: item.relativePath,
      body: item.content,
      contentType: item.contentType,
      accessKeyId: secret.accessKeyId,
      secretAccessKey: secret.secretAccessKey,
      sessionToken: secret.sessionToken || '',
      storageClass: cfg.storageClass || '',
      metadata: {
        'r4f-event': artifacts.eventType,
        'r4f-job-id': String(job.id),
        'r4f-sha256': item.sha256,
      },
      now,
    });

    let safeUrl;
    try {
      safeUrl = await assertWebhookUrlSafe(signed.url, { allowPrivateUrls, lookup: dnsLookup });
    } catch (err) {
      throw new DeliveryError(err.message, { retryable: Boolean(err.retryable), code: 's3_endpoint_blocked' });
    }

    let res;
    try {
      res = await fetchImpl(safeUrl, {
        method: 'PUT',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: signed.headers,
        body: item.content,
      });
    } catch (err) {
      const msg = err?.name === 'TimeoutError' ? `S3 upload timed out after ${timeoutMs}ms` : err?.message || 'S3 network error';
      throw new DeliveryError(msg, { retryable: true, code: 's3_network_error' });
    }

    lastStatus = res.status;
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const codeMatch = /<Code>([^<]+)<\/Code>/.exec(bodyText);
      const errDetail = codeMatch ? codeMatch[1] : bodyText.trim().slice(0, 140);
      await res.body?.cancel?.().catch(() => {});
      throw new DeliveryError(`S3 HTTP ${res.status}${errDetail ? `: ${errDetail}` : ''}`, {
        retryable: isRetryableHttpStatus(res.status),
        responseStatus: res.status,
        code: 's3_http_error',
      });
    }
    await res.body?.cancel?.().catch(() => {});
    uploadedKeys.push(signed.key);
  }

  return {
    ok: true,
    responseStatus: lastStatus,
    externalId: `s3://${cfg.bucket}/${uploadedKeys[0]}`.slice(0, 256),
    meta: {
      bucket: cfg.bucket,
      uploadedCount: uploadedKeys.length,
      uploadedKeys: uploadedKeys.slice(0, 50),
    },
  };
}
