import {
  DEFAULT_LINE_KEY,
  GLOBAL_SCOPE,
  isDocumentScope,
  makeFormScopeKey,
  normalizeLineKey,
  normalizeScope,
  StorageError,
  validateScopeSettings,
} from '../storage/serials.js';

/** Stamp text before signing. Drafts and previews never allocate a number. */
export const DRAFT_SERIAL = 'DRAFT';
export const SERIAL_SCHEMES = ['per-tail', 'global'];
export const DEFAULT_SERIAL_SCHEME = 'per-tail';
export const FORM_SERIAL_MODES = Object.freeze(['none', 'single', 'lines', 'inherit']);
export const CONFIGURABLE_SERIAL_MODES = Object.freeze(['none', 'single', 'lines']);
export const SERIAL_LINE_SOURCES = Object.freeze(['field', 'picker']);

/**
 * Resolve the legacy org-level serial scheme for a form definition when no per-form
 * `serialConfig` has been configured yet.
 */
export function resolveSerialScheme(def, orgScheme = null) {
  if (!def?.serial) return null;
  if (orgScheme && SERIAL_SCHEMES.includes(orgScheme)) {
    if (orgScheme === 'per-tail' && !def.serial.scopeField) return 'global';
    return orgScheme;
  }
  return SERIAL_SCHEMES.includes(def.serial.scheme) ? def.serial.scheme : DEFAULT_SERIAL_SCHEME;
}

/**
 * Problems with a form's "serial" block (empty when valid). Shape:
 *   { mode?: 'single'|'lines', lineSource?: 'field'|'picker', scheme?: 'per-tail'|'global',
 *     scopeField?, scopeLabel?, allowAdHocLines?, prefix?, padding?, startNumber?,
 *     stamp: { page?, rect: [x, y, w, h] } }
 */
export function serialConfigErrors(def) {
  const s = def.serial;
  if (s === undefined) return [];
  const errors = [];
  if (!s || typeof s !== 'object') return ['serial must be an object'];
  if (s.inheritFromParent !== undefined && typeof s.inheritFromParent !== 'boolean') {
    errors.push('serial.inheritFromParent must be a boolean');
  }
  const rect = s.stamp?.rect;
  if (!Array.isArray(rect) || rect.length !== 4 || rect.some((n) => typeof n !== 'number')) {
    errors.push('serial.stamp.rect must be [x, y, width, height]');
  }
  if (s.inheritFromParent === true) {
    if (!def.link || (def.link.serialMode ?? 'inherit') !== 'inherit') {
      errors.push('serial.inheritFromParent requires link with serialMode "inherit"');
    }
    for (const key of ['prefix', 'padding', 'startNumber', 'scheme', 'scopeField', 'mode', 'lineSource', 'scopeLabel', 'allowAdHocLines']) {
      if (s[key] !== undefined) errors.push(`serial.${key} cannot be set when serial.inheritFromParent is true`);
    }
    return errors;
  }
  if (s.scheme !== undefined && !SERIAL_SCHEMES.includes(s.scheme)) {
    errors.push(`serial.scheme must be one of ${SERIAL_SCHEMES.join(', ')}`);
  }
  if (s.mode !== undefined && !CONFIGURABLE_SERIAL_MODES.includes(s.mode)) {
    errors.push(`serial.mode must be one of ${CONFIGURABLE_SERIAL_MODES.join(', ')}`);
  }
  if (s.lineSource !== undefined && !SERIAL_LINE_SOURCES.includes(s.lineSource)) {
    errors.push(`serial.lineSource must be one of ${SERIAL_LINE_SOURCES.join(', ')}`);
  }
  if (s.allowAdHocLines !== undefined && typeof s.allowAdHocLines !== 'boolean') {
    errors.push('serial.allowAdHocLines must be a boolean');
  }
  const needsScopeField =
    s.scheme === 'per-tail' ||
    (s.mode === 'lines' && (s.lineSource || (s.scopeField ? 'field' : 'picker')) === 'field');
  if (needsScopeField && !(def.fields || []).some((f) => f.name === s.scopeField)) {
    errors.push(`serial.scopeField "${s.scopeField}" must name a field`);
  } else if (s.scopeField !== undefined && !(def.fields || []).some((f) => f.name === s.scopeField)) {
    errors.push(`serial.scopeField "${s.scopeField}" must name a field`);
  }
  try {
    validateScopeSettings(scopeDefaults(def, 'N000AA'));
  } catch (err) {
    errors.push(`serial: ${err.message}`);
  }
  return errors;
}

/** Return the form whose `serial` block owns the counter (the parent form when `inheritFromParent` is true). */
export function resolveSerialOwner(form, registry = null) {
  if (!form?.def?.serial?.inheritFromParent) return form;
  const parentId = form.def.link?.parentForm;
  if (!parentId || !registry) return form;
  return registry.get(parentId);
}

/**
 * Validation problems that block issuing a serial for legacy bare-scope data.
 */
export function serialDataErrors(def, data, { scheme = null } = {}) {
  const effectiveScheme = resolveSerialScheme(def, scheme);
  if (effectiveScheme !== 'per-tail') return [];
  const s = def.serial;
  const tail = data[s.scopeField];
  if (!tail) return [`${s.scopeField} is required to issue a serial number`];
  try {
    if (normalizeScope(tail) === GLOBAL_SCOPE) throw new Error();
  } catch {
    return [`${s.scopeField} must be 1-10 letters, digits or dashes to issue a serial number`];
  }
  if (isDocumentScope(tail)) return [`${s.scopeField} "${normalizeScope(tail)}" is reserved for document serials`];
  return [];
}

export function serialScopeFor(def, data, { scheme = null } = {}) {
  return resolveSerialScheme(def, scheme) === 'global' ? GLOBAL_SCOPE : normalizeScope(data[def.serial.scopeField]);
}

/** Settings used to create a scope on its first issue: prefix template, padding and START. */
export function scopeDefaults(def, scope) {
  const { prefix = '', padding = 5, startNumber = 1 } = def.serial;
  const expanded = expandPrefix(prefix, scope);
  const effectivePrefix = (scope === GLOBAL_SCOPE || scope === DEFAULT_LINE_KEY) && expanded.trim() === '' ? '' : expanded;
  return { prefix: effectivePrefix, padding, startNumber };
}

/** Expand `{tail}`, `{tail:N}`, `{value}`, or `{value:N}` placeholders for a line key. */
export function expandPrefix(template, scope) {
  const raw = String(scope ?? '').trim();
  const isDefault = raw.toLowerCase() === GLOBAL_SCOPE || raw.toLowerCase() === DEFAULT_LINE_KEY;
  const val = isDefault ? '' : raw.toUpperCase();
  return String(template ?? '').replace(/\{(?:tail|value)(?::(\d+))?\}/g, (_, n) => (n ? val.slice(-Number(n)) : val));
}

function defaultScopeLabel(scopeField) {
  if (!scopeField) return 'Serial Line';
  return scopeField === 'tail' ? 'Aircraft Tail' : scopeField;
}

/**
 * Resolve the effective generalized serial configuration for a form, layering
 * per-form DB `serialConfig` over `form.json` defaults and legacy org scheme.
 */
export function resolveFormSerialConfig(def, formRecord = null, { orgScheme = null } = {}) {
  if (def?.serial?.inheritFromParent === true) {
    return {
      mode: 'inherit',
      configurable: false,
      parentForm: def.link?.parentForm || null,
      stamp: def.serial.stamp || null,
      source: 'link',
      isolated: false,
      single: null,
      lines: null,
    };
  }
  if (!def?.serial?.stamp?.rect) {
    return {
      mode: 'none',
      configurable: false,
      parentForm: null,
      stamp: null,
      source: 'definition',
      isolated: false,
      single: null,
      lines: null,
    };
  }

  const saved = formRecord?.serialConfig && typeof formRecord.serialConfig === 'object' ? formRecord.serialConfig : null;
  if (saved && CONFIGURABLE_SERIAL_MODES.includes(saved.mode)) {
    const single = {
      prefix: typeof saved.single?.prefix === 'string' ? saved.single.prefix : '',
      padding: Number.isInteger(saved.single?.padding) ? saved.single.padding : def.serial.padding ?? 5,
      startNumber: Number.isSafeInteger(saved.single?.startNumber) ? saved.single.startNumber : def.serial.startNumber ?? 1,
    };
    const fallbackField = def.serial.scopeField || null;
    const lineSource = SERIAL_LINE_SOURCES.includes(saved.lines?.lineSource)
      ? saved.lines.lineSource
      : fallbackField
        ? 'field'
        : 'picker';
    const scopeField = lineSource === 'field' ? saved.lines?.scopeField || fallbackField : null;
    const lines = {
      lineSource,
      scopeField,
      scopeLabel: typeof saved.lines?.scopeLabel === 'string' && saved.lines.scopeLabel.trim()
        ? saved.lines.scopeLabel.trim()
        : defaultScopeLabel(scopeField),
      allowAdHocLines: lineSource === 'picker' ? false : Boolean(saved.lines?.allowAdHocLines ?? true),
      prefixTemplate: typeof saved.lines?.prefixTemplate === 'string' ? saved.lines.prefixTemplate : '',
      padding: Number.isInteger(saved.lines?.padding) ? saved.lines.padding : def.serial.padding ?? 5,
      startNumber: Number.isSafeInteger(saved.lines?.startNumber) ? saved.lines.startNumber : def.serial.startNumber ?? 1,
    };
    return {
      mode: saved.mode,
      configurable: true,
      parentForm: null,
      stamp: def.serial.stamp,
      source: 'form',
      isolated: true,
      single,
      lines,
    };
  }

  const isCustom = formRecord?.origin === 'custom';
  const s = def.serial;
  const legacyScheme = resolveSerialScheme(def, orgScheme);
  const mode = CONFIGURABLE_SERIAL_MODES.includes(s.mode)
    ? s.mode
    : legacyScheme === 'global'
      ? 'single'
      : 'lines';
  const lineSource = SERIAL_LINE_SOURCES.includes(s.lineSource) ? s.lineSource : s.scopeField ? 'field' : 'picker';
  const scopeField = lineSource === 'field' ? s.scopeField || null : null;
  const prefixTemplate = s.prefix ?? '';
  const padding = s.padding ?? 5;
  const startNumber = s.startNumber ?? 1;
  const singlePrefixExpanded = expandPrefix(prefixTemplate, DEFAULT_LINE_KEY);
  const singlePrefix = singlePrefixExpanded.trim() === '' ? '' : singlePrefixExpanded;

  return {
    mode,
    configurable: true,
    parentForm: null,
    stamp: s.stamp,
    source: 'default',
    isolated: Boolean(isCustom || s.mode !== undefined || s.lineSource !== undefined),
    single: {
      prefix: singlePrefix,
      padding,
      startNumber,
    },
    lines: {
      lineSource,
      scopeField,
      scopeLabel: s.scopeLabel || defaultScopeLabel(scopeField),
      allowAdHocLines: lineSource === 'picker' ? false : s.allowAdHocLines !== undefined ? Boolean(s.allowAdHocLines) : true,
      prefixTemplate,
      padding,
      startNumber,
    },
  };
}

function strictInt(val, { code, message, min = 0, max = Number.MAX_SAFE_INTEGER }) {
  if (typeof val === 'boolean' || val === null || val === undefined) {
    throw new StorageError(message, { code, status: 400 });
  }
  const raw = typeof val === 'number' ? String(val) : String(val).trim();
  if (!/^\d+$/.test(raw)) throw new StorageError(message, { code, status: 400 });
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new StorageError(message, { code, status: 400 });
  return n;
}

/**
 * Validate and normalize an admin's per-form serial configuration payload before storing in `forms.serial_config`.
 */
export function validateFormSerialConfig(def, candidate) {
  if (def?.serial?.inheritFromParent === true) {
    throw new StorageError(
      `Serial numbering for "${def.title}" is inherited from "${def.link?.parentForm}". Configure the parent form instead.`,
      { code: 'inherited_serial', status: 400 },
    );
  }
  if (!def?.serial?.stamp?.rect) {
    throw new StorageError(
      `Place a Serial Stamp box on "${def?.title || 'this form'}" in the Visual Field Builder before configuring serials.`,
      { code: 'missing_serial_stamp', status: 400 },
    );
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new StorageError('Serial configuration must be an object', { code: 'invalid_serial_config', status: 400 });
  }
  const mode = typeof candidate.mode === 'string' ? candidate.mode.trim().toLowerCase() : '';
  if (!CONFIGURABLE_SERIAL_MODES.includes(mode)) {
    throw new StorageError(`Serial mode must be one of: ${CONFIGURABLE_SERIAL_MODES.join(', ')}`, {
      code: 'invalid_serial_mode',
      status: 400,
    });
  }

  const singleRaw = candidate.single || {};
  const singlePrefix = singleRaw.prefix === undefined ? '' : singleRaw.prefix;
  if (typeof singlePrefix !== 'string') {
    throw new StorageError('Single counter prefix must be a string', { code: 'invalid_prefix', status: 400 });
  }
  const singlePadding = strictInt(singleRaw.padding ?? def.serial.padding ?? 5, {
    code: 'invalid_padding',
    message: 'Padding must be a whole number between 0 and 12',
    min: 0,
    max: 12,
  });
  const singleStart = strictInt(singleRaw.startNumber ?? def.serial.startNumber ?? 1, {
    code: 'invalid_start',
    message: 'START must be a non-negative whole number',
    min: 0,
  });
  validateScopeSettings({ prefix: singlePrefix, padding: singlePadding, startNumber: singleStart });

  const linesRaw = candidate.lines || {};
  const defaultLineSource = def.serial.scopeField ? 'field' : 'picker';
  const lineSource = typeof linesRaw.lineSource === 'string'
    ? linesRaw.lineSource.trim().toLowerCase()
    : defaultLineSource;
  if (!SERIAL_LINE_SOURCES.includes(lineSource)) {
    throw new StorageError(`Line source must be one of: ${SERIAL_LINE_SOURCES.join(', ')}`, {
      code: 'invalid_line_source',
      status: 400,
    });
  }

  let scopeField = null;
  if (lineSource === 'field') {
    scopeField = typeof linesRaw.scopeField === 'string' ? linesRaw.scopeField.trim() : def.serial.scopeField || '';
    if (mode === 'lines' || linesRaw.scopeField !== undefined) {
      const fieldDef = (def.fields || []).find((f) => f.name === scopeField);
      if (!fieldDef || fieldDef.type !== 'input') {
        throw new StorageError('Choose a valid input field on this form to derive serial lines from', {
          code: 'invalid_scope_field',
          status: 400,
        });
      }
    } else if (!scopeField) {
      scopeField = null;
    }
  }

  const rawLabel = typeof linesRaw.scopeLabel === 'string' ? linesRaw.scopeLabel.trim() : '';
  const scopeLabel = rawLabel || def.serial.scopeLabel || defaultScopeLabel(scopeField);
  if (scopeLabel.length > 40) {
    throw new StorageError('Serial line label must be 40 characters or fewer', { code: 'invalid_scope_label', status: 400 });
  }

  const allowAdHocLines = lineSource === 'picker' ? false : Boolean(linesRaw.allowAdHocLines ?? true);
  const prefixTemplate = linesRaw.prefixTemplate === undefined ? def.serial.prefix ?? '' : linesRaw.prefixTemplate;
  if (typeof prefixTemplate !== 'string' || prefixTemplate.length > 24) {
    throw new StorageError('Prefix template must be a string of 24 characters or fewer', {
      code: 'invalid_prefix',
      status: 400,
    });
  }
  const linesPadding = strictInt(linesRaw.padding ?? def.serial.padding ?? 5, {
    code: 'invalid_padding',
    message: 'Padding must be a whole number between 0 and 12',
    min: 0,
    max: 12,
  });
  const linesStart = strictInt(linesRaw.startNumber ?? def.serial.startNumber ?? 1, {
    code: 'invalid_start',
    message: 'START must be a non-negative whole number',
    min: 0,
  });
  validateScopeSettings({
    prefix: expandPrefix(prefixTemplate, 'SAMPLE01'),
    padding: linesPadding,
    startNumber: linesStart,
  });

  return {
    mode,
    single: {
      prefix: singlePrefix,
      padding: singlePadding,
      startNumber: singleStart,
    },
    lines: {
      lineSource,
      scopeField,
      scopeLabel,
      allowAdHocLines,
      prefixTemplate,
      padding: linesPadding,
      startNumber: linesStart,
    },
  };
}

/**
 * Unified runtime serial target resolver for single-stage and multi-stage forms.
 * Resolves exact DB scope, defaults, and domain-agnostic validation errors before allocation.
 */
export async function resolveSerialTarget({
  def,
  formRecord = null,
  data = {},
  serialLine = null,
  orgScheme = null,
  repo = null,
} = {}) {
  const cfg = resolveFormSerialConfig(def, formRecord, { orgScheme });
  if (cfg.mode === 'none' || !cfg.stamp) {
    return { enabled: false, mode: 'none', lineSource: null, errors: [] };
  }

  if (cfg.mode === 'single') {
    if (!cfg.isolated) {
      const defaults = scopeDefaults(def, GLOBAL_SCOPE);
      return {
        enabled: true,
        mode: 'single',
        lineSource: null,
        errors: [],
        scope: GLOBAL_SCOPE,
        formId: null,
        lineKey: null,
        label: '',
        ...defaults,
      };
    }

    const existing = repo ? await repo.getFormSerialScope(def.id, DEFAULT_LINE_KEY) : null;
    if (existing) {
      if (existing.active === false) {
        return {
          enabled: true,
          mode: 'single',
          lineSource: null,
          errors: [`Serial counter for ${def.title} is archived and cannot issue new numbers`],
        };
      }
      return {
        enabled: true,
        mode: 'single',
        lineSource: null,
        errors: [],
        scope: existing.scope,
        formId: existing.formId ?? def.id,
        lineKey: existing.lineKey ?? DEFAULT_LINE_KEY,
        label: existing.label || '',
        prefix: existing.prefix,
        padding: existing.padding,
        startNumber: existing.startNumber,
      };
    }

    if (repo && def.id === 'tech-log-form1') {
      const legacyGlobal = (await repo.listSerialScopes()).find((s) => s.scope === GLOBAL_SCOPE && !s.formId);
      if (legacyGlobal) {
        return {
          enabled: true,
          mode: 'single',
          lineSource: null,
          errors: [],
          scope: GLOBAL_SCOPE,
          formId: null,
          lineKey: null,
          label: '',
          prefix: legacyGlobal.prefix,
          padding: legacyGlobal.padding,
          startNumber: legacyGlobal.startNumber,
        };
      }
    }

    return {
      enabled: true,
      mode: 'single',
      lineSource: null,
      errors: [],
      scope: makeFormScopeKey(def.id, DEFAULT_LINE_KEY),
      formId: def.id,
      lineKey: DEFAULT_LINE_KEY,
      label: 'Default',
      prefix: cfg.single.prefix,
      padding: cfg.single.padding,
      startNumber: cfg.single.startNumber,
    };
  }

  // mode === 'lines'
  const isPicker = cfg.lines.lineSource === 'picker';
  const fieldName = cfg.lines.scopeField;
  const rawVal = isPicker ? serialLine ?? data?.__serialLine ?? '' : data?.[fieldName] ?? '';
  const trimmed = String(rawVal ?? '').trim();
  const promptName = isPicker ? cfg.lines.scopeLabel || 'Serial line' : fieldName || cfg.lines.scopeLabel || 'Serial line';

  if (!trimmed) {
    return {
      enabled: true,
      mode: 'lines',
      lineSource: cfg.lines.lineSource,
      errors: [`${promptName} is required to issue a serial number`],
    };
  }

  if (!cfg.isolated) {
    const legacyErrors = serialDataErrors({ ...def, serial: { ...def.serial, scheme: 'per-tail', scopeField: fieldName } }, { [fieldName]: trimmed }, { scheme: 'per-tail' });
    if (legacyErrors.length) {
      return {
        enabled: true,
        mode: 'lines',
        lineSource: cfg.lines.lineSource,
        errors: legacyErrors,
      };
    }
    const bare = normalizeScope(trimmed);
    const allScopes = repo ? await repo.listSerialScopes() : [];
    const existing = allScopes.find((s) => s.scope === bare && !s.formId && !s.isDocumentScope) || (repo ? await repo.getFormSerialScope(def.id, bare) : null);
    if (existing && existing.active === false) {
      return {
        enabled: true,
        mode: 'lines',
        lineSource: cfg.lines.lineSource,
        errors: [`Serial line "${bare}" is archived and cannot issue new numbers`],
      };
    }
    if (existing) {
      return {
        enabled: true,
        mode: 'lines',
        lineSource: cfg.lines.lineSource,
        errors: [],
        scope: existing.scope,
        formId: existing.formId ?? null,
        lineKey: existing.lineKey ?? null,
        label: existing.label || '',
        prefix: existing.prefix,
        padding: existing.padding,
        startNumber: existing.startNumber,
      };
    }
    const defaults = scopeDefaults(def, bare);
    return {
      enabled: true,
      mode: 'lines',
      lineSource: cfg.lines.lineSource,
      errors: [],
      scope: bare,
      formId: null,
      lineKey: null,
      label: '',
      ...defaults,
    };
  }

  let lineKey;
  try {
    const lower = trimmed.toLowerCase();
    if (lower === GLOBAL_SCOPE || lower === DEFAULT_LINE_KEY) {
      throw new Error('reserved');
    }
    lineKey = normalizeLineKey(trimmed);
  } catch {
    return {
      enabled: true,
      mode: 'lines',
      lineSource: cfg.lines.lineSource,
      errors: [`${promptName} must be 1-32 letters, digits, hyphens, or underscores`],
    };
  }

  let existing = repo ? await repo.getFormSerialScope(def.id, lineKey) : null;
  if (!existing && repo && def.id === 'tech-log-form1') {
    const allScopes = await repo.listSerialScopes();
    existing = allScopes.find((s) => s.scope === lineKey && !s.formId && !s.isDocumentScope) || null;
  }

  if (existing) {
    if (existing.active === false) {
      return {
        enabled: true,
        mode: 'lines',
        lineSource: cfg.lines.lineSource,
        errors: [`Serial line "${lineKey}" is archived and cannot issue new numbers`],
      };
    }
    return {
      enabled: true,
      mode: 'lines',
      lineSource: cfg.lines.lineSource,
      errors: [],
      scope: existing.scope,
      formId: existing.formId ?? def.id,
      lineKey: existing.lineKey ?? lineKey,
      label: existing.label || '',
      prefix: existing.prefix,
      padding: existing.padding,
      startNumber: existing.startNumber,
    };
  }

  if (!cfg.lines.allowAdHocLines) {
    return {
      enabled: true,
      mode: 'lines',
      lineSource: cfg.lines.lineSource,
      errors: [`Serial line "${lineKey}" is not configured for ${def.title}`],
    };
  }

  return {
    enabled: true,
    mode: 'lines',
    lineSource: cfg.lines.lineSource,
    errors: [],
    scope: makeFormScopeKey(def.id, lineKey),
    formId: def.id,
    lineKey,
    label: '',
    prefix: expandPrefix(cfg.lines.prefixTemplate, lineKey),
    padding: cfg.lines.padding,
    startNumber: cfg.lines.startNumber,
  };
}

/**
 * Issue the next serial for a signed submission through the repository's transactional
 * allocator. The scope is created with the form's defaults if this is its first number.
 */
export async function issueSerial(repo, def, data, { submissionId = null, issuedBy = null, scheme = null, target = null } = {}) {
  if (target) {
    await repo.ensureSerialScope({
      scope: target.scope,
      prefix: target.prefix,
      padding: target.padding,
      startNumber: target.startNumber,
      actorUserId: issuedBy,
      formId: target.formId ?? null,
      lineKey: target.lineKey ?? null,
      label: target.label || '',
    });
    return repo.allocateSerial({ scope: target.scope, submissionId, issuedBy });
  }
  const scope = serialScopeFor(def, data, { scheme });
  await repo.ensureSerialScope({ scope, ...scopeDefaults(def, scope), actorUserId: issuedBy });
  return repo.allocateSerial({ scope, submissionId, issuedBy });
}
