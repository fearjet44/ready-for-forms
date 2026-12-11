const EMAIL_RE = /^[^\s@,;<>"]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const LOCAL_HOSTNAMES = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i;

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
  allowPrivateUrls = false,
} = {}) {
  const cleanName = String(name ?? '').trim();
  if (!cleanName) {
    return { ok: false, field: 'destName', message: 'Destination name is required.' };
  }

  const cleanAdapter = String(adapter || '').trim().toLowerCase();
  if (cleanAdapter !== 'email' && cleanAdapter !== 'webhook') {
    return { ok: false, field: 'destAdapter', message: 'Choose Email or Signed Webhook adapter.' };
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
