const EMAIL_RE = /^[^\s@,;<>"]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const LOCAL_HOSTNAMES = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VALID_ADAPTERS = ['email', 'webhook', 's3', 'dropbox'];

export const MAX_DELIVERY_RECIPIENTS = 10;

export function parseRecipientList(raw) {
  return (Array.isArray(raw) ? raw : String(raw || '').split(/[,;\s]+/))
    .map((x) => String(x).trim())
    .filter(Boolean);
}

export function jobStatusPillKind(status) {
  if (status === 'succeeded') return 'green';
  if (status === 'pending' || status === 'processing') return 'amber';
  if (status === 'failed' || status === 'dead') return 'red';
  return '';
}

const JOB_STATUS_LABELS = Object.freeze({
  pending: 'Pending',
  processing: 'Processing',
  succeeded: 'Succeeded',
  failed: 'Failed (will retry)',
  dead: 'Dead (gave up)',
});

const ADAPTER_LABELS = Object.freeze({
  email: 'Email',
  webhook: 'Signed Webhook',
  s3: 'S3-Compatible Storage',
  dropbox: 'Dropbox',
});

/** Human label for a delivery job status; unknown values pass through unchanged. */
export function jobStatusLabel(status) {
  return JOB_STATUS_LABELS[status] || String(status || '—');
}

/** Human label for a delivery adapter; unknown values pass through unchanged. */
export function adapterLabel(adapter) {
  return ADAPTER_LABELS[adapter] || String(adapter || '—');
}

export function canRetryJob(job) {
  return Boolean(job && (job.status === 'failed' || job.status === 'dead'));
}

export function summarizeDestinationTarget(dest) {
  if (!dest) return '';
  if (dest.adapter === 'email') {
    const to = Array.isArray(dest.config?.to) ? dest.config.to : [];
    if (!to.length) return 'No recipients';
    return to.length <= 2 ? to.join(', ') : `${to[0]}, ${to[1]} (+${to.length - 2})`;
  }
  if (dest.adapter === 'webhook') {
    return String(dest.config?.url || '');
  }
  if (dest.adapter === 's3') {
    const b = String(dest.config?.bucket || '');
    const p = String(dest.config?.prefix || '').replace(/^\/+/, '');
    return p ? `s3://${b}/${p}` : `s3://${b}`;
  }
  if (dest.adapter === 'dropbox') {
    return `dropbox:${dest.config?.folderPath || '/'}`;
  }
  return '';
}

export function filterDestinationsForForm(destinations, formId) {
  const cleanId = String(formId || '').trim().toLowerCase();
  return (Array.isArray(destinations) ? destinations : [])
    .filter(
      (d) =>
        (d.scopeType === 'form' && d.formId === cleanId) ||
        (d.scopeType === 'org' && Array.isArray(d.events) && d.events.includes('form.signed')),
    )
    .sort((a, b) => {
      if (a.scopeType !== b.scopeType) return a.scopeType === 'form' ? -1 : 1;
      return a.id - b.id;
    });
}

export function validateDestinationInput({
  name,
  adapter,
  scopeType,
  formId = null,
  events = [],
  config = {},
  credentials = null,
  isEdit = false,
  allowPrivateUrls = false,
} = {}) {
  const cleanName = String(name ?? '').trim();
  if (!cleanName) {
    return { ok: false, field: 'destName', message: 'Destination name is required.' };
  }

  const cleanAdapter = String(adapter || '').trim().toLowerCase();
  if (!VALID_ADAPTERS.includes(cleanAdapter)) {
    return { ok: false, field: 'destAdapter', message: 'Choose a supported delivery adapter.' };
  }

  const cleanScope = String(scopeType || '').trim().toLowerCase();
  if (!['org', 'form', 'batch'].includes(cleanScope)) {
    return { ok: false, field: 'destScope', message: 'Choose a valid destination scope.' };
  }

  const cleanFormId = cleanScope === 'form' ? String(formId ?? '').trim().toLowerCase() : null;
  if (cleanScope === 'form' && !cleanFormId) {
    return { ok: false, field: 'destFormId', message: 'Select a target form for a form-scoped destination.' };
  }

  const uniqueEvents = [...new Set((Array.isArray(events) ? events : []).map((e) => String(e).trim()).filter(Boolean))];
  if (!uniqueEvents.length) {
    return { ok: false, field: 'destEventFormSigned', message: 'Select at least one trigger event.' };
  }
  if (cleanScope === 'batch' && uniqueEvents.some((e) => e !== 'batch.completed')) {
    return { ok: false, field: 'destEventBatchCompleted', message: 'Batch destinations can only subscribe to batch.completed.' };
  }
  if (cleanScope === 'form' && uniqueEvents.some((e) => e !== 'form.signed')) {
    return { ok: false, field: 'destEventFormSigned', message: 'Form destinations can only subscribe to form.signed.' };
  }

  if (cleanAdapter === 'email') {
    const to = parseRecipientList(config.to);
    if (!to.length || to.length > MAX_DELIVERY_RECIPIENTS || to.some((a) => !EMAIL_RE.test(a) || a.length > 254)) {
      return {
        ok: false,
        field: 'destEmailTo',
        message: `Enter 1 to ${MAX_DELIVERY_RECIPIENTS} valid email addresses separated by commas or spaces.`,
      };
    }
    const subjectPrefix = String(config.subjectPrefix ?? '').trim();
    if (subjectPrefix.length > 80) {
      return { ok: false, field: 'destSubjectPrefix', message: 'Subject prefix must be 80 characters or fewer.' };
    }
    return {
      ok: true,
      value: {
        name: cleanName,
        adapter: 'email',
        scopeType: cleanScope,
        ...(cleanFormId ? { formId: cleanFormId } : {}),
        events: uniqueEvents,
        enabled: true,
        config: {
          to,
          subjectPrefix,
          attachPdf: config.attachPdf !== false,
          includeSummary: config.includeSummary !== false,
        },
      },
    };
  }

  if (cleanAdapter === 's3') {
    const bucket = String(config.bucket ?? '').trim().toLowerCase();
    if (!BUCKET_RE.test(bucket) || bucket.includes('..')) {
      return { ok: false, field: 'destS3Bucket', message: 'Enter a valid S3 bucket name (3–63 lowercase letters, digits, dots, hyphens).' };
    }
    const region = String(config.region ?? 'us-east-1').trim().toLowerCase() || 'us-east-1';
    if (!REGION_RE.test(region)) {
      return { ok: false, field: 'destS3Region', message: 'Enter a valid S3 region (e.g. us-east-1 or auto).' };
    }
    const rawEndpoint = String(config.endpoint ?? '').trim();
    let endpoint = '';
    if (rawEndpoint) {
      let parsedEp;
      try {
        parsedEp = new URL(rawEndpoint);
      } catch {
        return { ok: false, field: 'destS3Endpoint', message: 'Enter a valid S3 endpoint URL (https://...).' };
      }
      if (parsedEp.username || parsedEp.password) {
        return { ok: false, field: 'destS3Endpoint', message: 'S3 endpoint URL must not contain embedded credentials.' };
      }
      if (!allowPrivateUrls) {
        if (parsedEp.protocol !== 'https:') {
          return { ok: false, field: 'destS3Endpoint', message: 'S3 endpoint URL must use https://.' };
        }
        const host = parsedEp.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        if (!host || LOCAL_HOSTNAMES.test(host) || /^127\.|^10\.|^192\.168\.|^169\.254\.|^::1$/.test(host)) {
          return { ok: false, field: 'destS3Endpoint', message: 'S3 endpoint URL cannot target localhost or private IPs.' };
        }
      } else if (parsedEp.protocol !== 'https:' && parsedEp.protocol !== 'http:') {
        return { ok: false, field: 'destS3Endpoint', message: 'S3 endpoint URL must use http:// or https://.' };
      }
      endpoint = parsedEp.toString().replace(/\/+$/, '');
    }
    const prefix = String(config.prefix ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
    if (prefix.length > 240 || /(^|[/\\])\.\.([/\\]|$)/.test(prefix)) {
      return { ok: false, field: 'destS3Prefix', message: 'S3 key prefix must be <= 240 chars with no ".." segments.' };
    }
    const batchFileMode = config.batchFileMode === 'zip' ? 'zip' : 'individual';
    const accessKeyId = String(credentials?.accessKeyId ?? '').trim();
    const secretAccessKey = String(credentials?.secretAccessKey ?? '').trim();
    const hasAnyCreds = Boolean(accessKeyId || secretAccessKey);
    if (!isEdit || hasAnyCreds) {
      if (accessKeyId.length < 3 || accessKeyId.length > 128) {
        return { ok: false, field: 'destS3AccessKey', message: 'S3 Access Key ID is required (3–128 chars).' };
      }
      if (secretAccessKey.length < 8 || secretAccessKey.length > 256) {
        return { ok: false, field: 'destS3SecretKey', message: 'S3 Secret Access Key is required (8–256 chars).' };
      }
    }
    return {
      ok: true,
      value: {
        name: cleanName,
        adapter: 's3',
        scopeType: cleanScope,
        ...(cleanFormId ? { formId: cleanFormId } : {}),
        events: uniqueEvents,
        enabled: true,
        config: {
          bucket,
          region,
          endpoint,
          forcePathStyle: config.forcePathStyle === undefined ? Boolean(endpoint) : Boolean(config.forcePathStyle),
          prefix: prefix || 'ready-for-forms/{year}/{month}',
          batchFileMode,
          includeJson: config.includeJson !== false,
        },
        ...(hasAnyCreds ? { credentials: { accessKeyId, secretAccessKey } } : {}),
      },
    };
  }

  if (cleanAdapter === 'dropbox') {
    const rawFolder = String(config.folderPath ?? '').trim() || '/Ready 4 Forms/{year}/{month}';
    if (rawFolder.length > 240 || /(^|[/\\])\.\.([/\\]|$)/.test(rawFolder)) {
      return { ok: false, field: 'destDropboxFolder', message: 'Dropbox folder path must be <= 240 chars with no ".." segments.' };
    }
    const folderPath = rawFolder.startsWith('/') ? rawFolder.replace(/\/+$/, '') || '/' : `/${rawFolder.replace(/\/+$/, '')}`;
    const mode = config.mode === 'add' ? 'add' : 'overwrite';
    const batchFileMode = config.batchFileMode === 'zip' ? 'zip' : 'individual';

    const authMode = credentials?.authMode === 'access_token' ? 'access_token' : 'refresh_token';
    const refreshToken = String(credentials?.refreshToken ?? '').trim();
    const appKey = String(credentials?.appKey ?? '').trim();
    const appSecret = String(credentials?.appSecret ?? '').trim();
    const accessToken = String(credentials?.accessToken ?? '').trim();
    const hasAnyCreds = Boolean(refreshToken || appKey || appSecret || accessToken);

    let cleanCreds = null;
    if (!isEdit || hasAnyCreds) {
      if (authMode === 'refresh_token') {
        if (refreshToken.length < 10) {
          return { ok: false, field: 'destDropboxRefreshToken', message: 'Dropbox refresh token is required (min 10 chars).' };
        }
        if (!appKey) {
          return { ok: false, field: 'destDropboxAppKey', message: 'Dropbox App Key is required with refresh token.' };
        }
        if (!appSecret) {
          return { ok: false, field: 'destDropboxAppSecret', message: 'Dropbox App Secret is required with refresh token.' };
        }
        cleanCreds = { refreshToken, appKey, appSecret };
      } else {
        if (accessToken.length < 16) {
          return { ok: false, field: 'destDropboxAccessToken', message: 'Dropbox access token is required (min 16 chars).' };
        }
        cleanCreds = { accessToken };
      }
    }

    return {
      ok: true,
      value: {
        name: cleanName,
        adapter: 'dropbox',
        scopeType: cleanScope,
        ...(cleanFormId ? { formId: cleanFormId } : {}),
        events: uniqueEvents,
        enabled: true,
        config: {
          folderPath,
          mode,
          batchFileMode,
          includeJson: config.includeJson === true,
        },
        ...(cleanCreds ? { credentials: cleanCreds } : {}),
      },
    };
  }

  const rawUrl = String(config.url ?? '').trim();
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ok: false, field: 'destWebhookUrl', message: 'Enter a valid webhook URL (https://...).' };
  }
  if (parsedUrl.username || parsedUrl.password) {
    return { ok: false, field: 'destWebhookUrl', message: 'Webhook URL must not include embedded credentials.' };
  }
  if (!allowPrivateUrls) {
    if (parsedUrl.protocol !== 'https:') {
      return {
        ok: false,
        field: 'destWebhookUrl',
        message: 'Webhook URL must start with https:// (enable WEBHOOK_ALLOW_PRIVATE_URLS=1 for local HTTP dev).',
      };
    }
    const host = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || LOCAL_HOSTNAMES.test(host) || /^127\.|^10\.|^192\.168\.|^169\.254\.|^::1$/.test(host)) {
      return { ok: false, field: 'destWebhookUrl', message: 'Webhook URL cannot target localhost or private IP addresses.' };
    }
  } else if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return { ok: false, field: 'destWebhookUrl', message: 'Webhook URL must use http:// or https://.' };
  }

  const rawTimeout = config.timeoutMs == null || config.timeoutMs === '' ? 10_000 : Number(config.timeoutMs);
  if (!Number.isInteger(rawTimeout) || rawTimeout < 1000 || rawTimeout > 30_000) {
    return { ok: false, field: 'destWebhookTimeout', message: 'Webhook timeout must be an integer between 1000 and 30000 ms.' };
  }

  return {
    ok: true,
    value: {
      name: cleanName,
      adapter: 'webhook',
      scopeType: cleanScope,
      ...(cleanFormId ? { formId: cleanFormId } : {}),
      events: uniqueEvents,
      enabled: true,
      config: {
        url: parsedUrl.toString(),
        timeoutMs: rawTimeout,
        includeValues: config.includeValues !== false,
        includeDownloadUrl: config.includeDownloadUrl !== false,
      },
    },
  };
}
