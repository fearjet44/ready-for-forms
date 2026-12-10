// Pure validation, filtering, and serial preview helpers shared by /vault/ UI and Node tests. No DOM access.

export const FORM_SERIAL_MODES = Object.freeze(['none', 'single', 'lines']);
export const SERIAL_LINE_SOURCES = Object.freeze(['field', 'picker']);
export const LINE_KEY_RE = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;
export const PREFIX_RE = /^[A-Za-z0-9_./ -]{0,16}$/;
export const MAX_VOID_REASON_LENGTH = 500;
const INT_RE = /^\d+$/;

export function expandPrefixTemplate(template, value) {
  const raw = String(value ?? '').trim();
  const isDefault = raw.toLowerCase() === 'global' || raw.toLowerCase() === 'default';
  const val = isDefault ? '' : raw.toUpperCase();
  const expanded = String(template ?? '').replace(/\{(?:tail|value)(?::(\d+))?\}/g, (_, n) => (n ? val.slice(-Number(n)) : val));
  if (isDefault && expanded.trim() === '') return '';
  return expanded;
}

export function formatSerialPreview(prefix = '', padding = 5, number = 1) {
  const p = Number.isInteger(padding) && padding >= 0 && padding <= 12 ? padding : 0;
  const n = Number.isSafeInteger(number) && number >= 0 ? number : 0;
  return `${prefix}${String(n).padStart(p, '0')}`;
}

export function computeEffectiveNextNumber(startNumber, existingNextNumber = null) {
  if (existingNextNumber !== null && existingNextNumber !== undefined && Number.isSafeInteger(existingNextNumber)) {
    return Math.max(existingNextNumber, startNumber);
  }
  return startNumber;
}

function parseStrictNonNegInt(raw) {
  if (typeof raw === 'boolean' || raw === null || raw === undefined) return null;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!INT_RE.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function filterVaultCatalog(catalog, { query = '', status = 'all', origin = 'all' } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  return (catalog || []).filter((item) => {
    if (status === 'active' && !item.active) return false;
    if (status === 'inactive' && (item.active || item.status === 'staged')) return false;
    if (status === 'staged' && item.status !== 'staged') return false;
    if (origin === 'bundled' && item.origin !== 'bundled') return false;
    if (origin === 'custom' && item.origin !== 'custom') return false;
    if (q) {
      const hay = `${item.id} ${item.title} ${item.description || ''} ${item.category || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function validateSerialLineInput({ lineKey, label = '', prefix = '', padding, startNumber, active = true } = {}) {
  const rawKey = String(lineKey ?? '').trim();
  if (!rawKey) {
    return { ok: false, field: 'lineKey', message: 'Enter a serial line key (e.g. N602AB or DR-SMITH).' };
  }
  const lower = rawKey.toLowerCase();
  if (lower === 'default' || lower === 'global') {
    return {
      ok: false,
      field: 'lineKey',
      message: '"default" and "global" are reserved. Use Single Sequential mode for a single counter.',
    };
  }
  const normalizedKey = rawKey.toUpperCase();
  if (!LINE_KEY_RE.test(normalizedKey)) {
    return {
      ok: false,
      field: 'lineKey',
      message: 'Line key must be 1–32 uppercase letters, digits, hyphens, or underscores.',
    };
  }

  const cleanLabel = String(label ?? '').trim();
  if (cleanLabel.length > 80) {
    return { ok: false, field: 'lineLabel', message: 'Display label must be 80 characters or fewer.' };
  }

  if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) {
    return {
      ok: false,
      field: 'linePrefix',
      message: 'Prefix must be at most 16 letters, digits, spaces, or _ . / - characters.',
    };
  }

  const parsedPadding = parseStrictNonNegInt(padding);
  if (parsedPadding === null || parsedPadding > 12) {
    return { ok: false, field: 'linePadding', message: 'Padding must be a whole number from 0 to 12.' };
  }

  const parsedStart = parseStrictNonNegInt(startNumber);
  if (parsedStart === null) {
    return { ok: false, field: 'lineStart', message: 'START must be a whole number of 0 or greater.' };
  }

  return {
    ok: true,
    value: {
      lineKey: normalizedKey,
      label: cleanLabel || normalizedKey,
      prefix,
      padding: parsedPadding,
      startNumber: parsedStart,
      active: Boolean(active),
    },
  };
}

export function validateFormSerialPolicyInput({ mode, single = {}, lines = {}, availableFieldNames = [] } = {}) {
  const cleanMode = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (!FORM_SERIAL_MODES.includes(cleanMode)) {
    return { ok: false, field: 'modeSingle', message: `Serial mode must be one of: ${FORM_SERIAL_MODES.join(', ')}.` };
  }

  const singlePrefix = typeof single.prefix === 'string' ? single.prefix : '';
  if (!PREFIX_RE.test(singlePrefix)) {
    return {
      ok: false,
      field: 'singlePrefix',
      message: 'Prefix must be at most 16 letters, digits, spaces, or _ . / - characters.',
    };
  }
  const singlePadding = parseStrictNonNegInt(single.padding ?? 5);
  if (singlePadding === null || singlePadding > 12) {
    return { ok: false, field: 'singlePadding', message: 'Padding must be a whole number from 0 to 12.' };
  }
  const singleStart = parseStrictNonNegInt(single.startNumber ?? 1);
  if (singleStart === null) {
    return { ok: false, field: 'singleStart', message: 'START must be a whole number of 0 or greater.' };
  }

  const lineSource = typeof lines.lineSource === 'string' ? lines.lineSource.trim().toLowerCase() : 'picker';
  if (!SERIAL_LINE_SOURCES.includes(lineSource)) {
    return { ok: false, field: 'lineSourcePicker', message: 'Choose how serial lines are selected.' };
  }

  let scopeField = null;
  if (lineSource === 'field') {
    scopeField = typeof lines.scopeField === 'string' ? lines.scopeField.trim() : '';
    if (!scopeField || (availableFieldNames.length > 0 && !availableFieldNames.includes(scopeField))) {
      return { ok: false, field: 'linesScopeField', message: 'Select an input field on this form to derive serial lines from.' };
    }
  }

  const scopeLabel = typeof lines.scopeLabel === 'string' ? lines.scopeLabel.trim() : '';
  if (scopeLabel.length > 40) {
    return { ok: false, field: 'linesScopeLabel', message: 'Serial line label must be 40 characters or fewer.' };
  }

  const prefixTemplate = typeof lines.prefixTemplate === 'string' ? lines.prefixTemplate : '';
  if (prefixTemplate.length > 24) {
    return { ok: false, field: 'linesPrefixTemplate', message: 'Prefix template must be 24 characters or fewer.' };
  }
  const sampleExpanded = expandPrefixTemplate(prefixTemplate, 'SAMPLE01');
  if (!PREFIX_RE.test(sampleExpanded)) {
    return {
      ok: false,
      field: 'linesPrefixTemplate',
      message: 'Expanded prefix template may only contain up to 16 letters, digits, spaces, or _ . / -.',
    };
  }

  const linesPadding = parseStrictNonNegInt(lines.padding ?? 5);
  if (linesPadding === null || linesPadding > 12) {
    return { ok: false, field: 'linesPadding', message: 'Default line padding must be a whole number from 0 to 12.' };
  }
  const linesStart = parseStrictNonNegInt(lines.startNumber ?? 1);
  if (linesStart === null) {
    return { ok: false, field: 'linesStart', message: 'Default line START must be a whole number of 0 or greater.' };
  }

  return {
    ok: true,
    value: {
      mode: cleanMode,
      single: {
        prefix: singlePrefix,
        padding: singlePadding,
        startNumber: singleStart,
      },
      lines: {
        lineSource,
        scopeField,
        scopeLabel: scopeLabel || (scopeField === 'tail' ? 'Aircraft Tail' : scopeField || 'Serial Line'),
        allowAdHocLines: lineSource === 'picker' ? false : Boolean(lines.allowAdHocLines),
        prefixTemplate,
        padding: linesPadding,
        startNumber: linesStart,
      },
    },
  };
}
