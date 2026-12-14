import { createHash } from 'node:crypto';

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

export const BATCH_FILE_MODES = Object.freeze(['individual', 'zip']);

/**
 * Sanitize a single filename or path segment so traversal (`..`), slashes,
 * control characters, and leading/trailing dots/spaces can never escape a target folder.
 */
export function sanitizePathSegment(raw, fallback = 'item') {
  const s = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f<>:"\\|?*]/g, '')
    .replace(/[/]+/g, '-')
    .replace(/\.\.+/g, '.')
    .trim()
    .replace(/^[.\s-]+|[.\s-]+$/g, '');
  if (!s) return fallback;
  return s.slice(0, 120);
}

/**
 * Sanitize a file basename while preserving its extension cleanly.
 */
export function sanitizeFilename(raw, fallback = 'document.pdf') {
  const base = String(raw ?? '')
    .split(/[/\\]/)
    .pop()
    ?.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base || base === '.' || base === '..') return fallback;
  return base.slice(0, 180);
}

/**
 * Derive date parts in the given IANA timezone (falling back to UTC) for `{year}`, `{month}`, `{day}`, `{date}`.
 */
function datePartsFor(now = new Date(), timeZone = 'UTC') {
  const d = now instanceof Date ? now : new Date(now);
  let formatted;
  try {
    formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  } catch {
    formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  }
  const [year, month, day] = formatted.split('-');
  return { year, month, day, date: formatted };
}

/**
 * Build placeholder context for path templates from a delivery artifact envelope.
 */
export function buildPathContext(artifacts, now = new Date()) {
  const sub = artifacts?.payload?.submission || null;
  const batch = artifacts?.payload?.batch || null;
  const tz = batch?.timezone || 'UTC';
  const refDate = sub?.signedAt || batch?.completedAt || artifacts?.payload?.occurredAt || now;
  const dp = datePartsFor(refDate, tz);
  return {
    year: dp.year,
    month: dp.month,
    day: dp.day,
    date: dp.date,
    eventType: sanitizePathSegment(artifacts?.eventType || 'event', 'event'),
    formId: sanitizePathSegment(sub?.formId || (batch ? 'batch' : 'test'), 'form'),
    tail: sanitizePathSegment(sub?.tail || '', ''),
    serial: sanitizePathSegment(sub?.serial || '', ''),
    batchId: batch?.id != null ? `batch-${batch.id}` : '',
    serialScope: sanitizePathSegment(batch?.serialScope || '', ''),
  };
}

/**
 * Render a folder/prefix template (e.g. `ready-for-forms/{year}/{month}/{formId}`) into
 * clean, slash-joined path segments with zero traversal or empty segments.
 */
export function renderFolderPath(template, context = {}) {
  const raw = String(template ?? '').trim();
  if (!raw) return '';
  const expanded = raw.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key) => (context[key] != null ? String(context[key]) : ''));
  const parts = expanded
    .split(/[/\\]+/)
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => sanitizePathSegment(seg, ''))
    .filter(Boolean);
  return parts.join('/');
}

/**
 * Validate a folder/prefix template string at config-save time.
 */
export function validatePathTemplate(raw, { fieldName = 'Prefix', defaultValue = '', maxLength = 240, leadingSlash = false } = {}) {
  const value = raw === undefined || raw === null || String(raw).trim() === '' ? defaultValue : String(raw).trim();
  if (value.length > maxLength) {
    throw Object.assign(new Error(`${fieldName} must be ${maxLength} characters or fewer`), { status: 400, expose: true });
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw Object.assign(new Error(`${fieldName} contains invalid control characters`), { status: 400, expose: true });
  }
  if (/(^|[/\\])\.\.([/\\]|$)/.test(value)) {
    throw Object.assign(new Error(`${fieldName} must not contain ".." path traversal segments`), { status: 400, expose: true });
  }
  const normalized = value.replace(/\\+/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  if (leadingSlash) {
    if (!normalized) return '';
    return normalized.startsWith('/') ? normalized : `/${normalized}`;
  }
  return normalized.replace(/^\/+/, '');
}

/**
 * Plan the concrete list of files `{ relativePath, filename, content, contentType, sha256 }`
 * to upload to an object/cloud storage destination for a given delivery job.
 */
export function planStorageUploads({
  artifacts,
  job,
  pathTemplate = '',
  batchFileMode = 'individual',
  includeJson = false,
  now = new Date(),
}) {
  const ctx = buildPathContext(artifacts, now);
  const folder = renderFolderPath(pathTemplate, ctx);
  const joinPath = (filename) => {
    const clean = sanitizeFilename(filename);
    return folder ? `${folder}/${clean}` : clean;
  };

  const uploads = [];

  if (artifacts.eventType === 'delivery.test') {
    const testFilename = `ready-for-forms-delivery-test-${job?.id ?? Date.now()}.json`;
    const body = Buffer.from(JSON.stringify(artifacts.payload, null, 2) + '\n', 'utf8');
    uploads.push({
      filename: testFilename,
      relativePath: joinPath(testFilename),
      content: body,
      contentType: 'application/json; charset=utf-8',
      sha256: sha256Hex(body),
    });
    return { folder, uploads };
  }

  if (artifacts.eventType === 'form.signed') {
    const pdfAtt = (artifacts.attachments || []).find((a) => a.contentType === 'application/pdf') || artifacts.attachments?.[0];
    if (pdfAtt) {
      const content = Buffer.from(pdfAtt.content);
      const filename = sanitizeFilename(pdfAtt.filename, 'signed-form.pdf');
      uploads.push({
        filename,
        relativePath: joinPath(filename),
        content,
        contentType: 'application/pdf',
        sha256: sha256Hex(content),
      });
    }
    if (includeJson || !pdfAtt) {
      const base = pdfAtt ? sanitizeFilename(pdfAtt.filename).replace(/\.pdf$/i, '') : `${ctx.formId}-record-${artifacts.meta?.submissionId ?? job?.id}`;
      const jsonFilename = `${base}.json`;
      const jsonBuf = Buffer.from(JSON.stringify(artifacts.payload, null, 2) + '\n', 'utf8');
      uploads.push({
        filename: jsonFilename,
        relativePath: joinPath(jsonFilename),
        content: jsonBuf,
        contentType: 'application/json; charset=utf-8',
        sha256: sha256Hex(jsonBuf),
      });
    }
    return { folder, uploads };
  }

  if (artifacts.eventType === 'batch.completed') {
    const mode = BATCH_FILE_MODES.includes(batchFileMode) ? batchFileMode : 'individual';
    if (mode === 'individual' && Array.isArray(artifacts.batchFiles) && artifacts.batchFiles.length > 0) {
      for (const f of artifacts.batchFiles) {
        const content = Buffer.from(f.content);
        const filename = sanitizeFilename(f.filename, 'document.pdf');
        uploads.push({
          filename,
          relativePath: joinPath(filename),
          content,
          contentType: f.contentType || 'application/pdf',
          sha256: f.sha256 || sha256Hex(content),
        });
      }
      if (artifacts.payload?.manifestCsv != null) {
        const csvBuf = Buffer.from(String(artifacts.payload.manifestCsv), 'utf8');
        const csvName = `batch-${artifacts.meta?.batchId ?? job?.id}-manifest.csv`;
        uploads.push({
          filename: csvName,
          relativePath: joinPath(csvName),
          content: csvBuf,
          contentType: 'text/csv; charset=utf-8',
          sha256: sha256Hex(csvBuf),
        });
      }
    } else {
      for (const att of artifacts.attachments || []) {
        const content = Buffer.from(att.content);
        const filename = sanitizeFilename(att.filename, 'batch.zip');
        uploads.push({
          filename,
          relativePath: joinPath(filename),
          content,
          contentType: att.contentType || 'application/octet-stream',
          sha256: sha256Hex(content),
        });
      }
    }
    if (includeJson) {
      const jsonName = `batch-${artifacts.meta?.batchId ?? job?.id}-metadata.json`;
      const jsonBuf = Buffer.from(JSON.stringify(artifacts.payload, null, 2) + '\n', 'utf8');
      uploads.push({
        filename: jsonName,
        relativePath: joinPath(jsonName),
        content: jsonBuf,
        contentType: 'application/json; charset=utf-8',
        sha256: sha256Hex(jsonBuf),
      });
    }
    return { folder, uploads };
  }

  return { folder, uploads };
}
