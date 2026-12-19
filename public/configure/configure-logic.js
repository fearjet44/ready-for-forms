// Pure validation and preview helpers shared by /configure/configure.js and Node tests. No DOM access.

export const SERIAL_SCHEMES = Object.freeze(['per-tail', 'global']);
export const MEL_CALENDAR_BASES = Object.freeze(['utc', 'local']);
export const CONFIGURABLE_STAGE_ROLES = Object.freeze(['admin', 'pilot', 'mechanic']);
export const RESERVED_DOCUMENT_SCOPES = Object.freeze(['DA']);
export const MAX_VOID_REASON_LENGTH = 500;
export const MAX_CREW_ENTRIES = 200;
export const MAX_CREW_NAME_LENGTH = 60;

const GLOBAL_SCOPE = 'global';
const TAIL_RE = /^[A-Z0-9-]{1,10}$/;
const COMPOSITE_SCOPE_RE = /^([a-z0-9][a-z0-9-]{0,63}):([A-Za-z0-9][A-Za-z0-9_-]{0,31})$/;
const PREFIX_RE = /^[A-Za-z0-9_./ -]{0,16}$/;
const INT_RE = /^\d+$/;

/**
 * Expand a prefix template such as "{tail:3} " for a normalized scope ('N602AB' or 'global').
 */
export function expandPrefixTemplate(template, scope) {
  const tail = String(scope ?? '').trim().toLowerCase() === GLOBAL_SCOPE ? '' : String(scope ?? '').trim().toUpperCase();
  const expanded = String(template ?? '').replace(/\{tail(?::(\d+))?\}/g, (_, n) => (n ? tail.slice(-Number(n)) : tail));
  if (String(scope ?? '').trim().toLowerCase() === GLOBAL_SCOPE && expanded.trim() === '') return '';
  return expanded;
}

/**
 * Format a serial preview string from prefix, zero-padding width, and number.
 */
export function formatSerialPreview(prefix = '', padding = 5, number = 1) {
  const p = Number.isInteger(padding) && padding >= 0 && padding <= 12 ? padding : 0;
  const n = Number.isSafeInteger(number) && number >= 0 ? number : 0;
  return `${prefix}${String(n).padStart(p, '0')}`;
}

/**
 * Lowering START never moves an existing counter backwards.
 */
export function computeEffectiveNextNumber(startNumber, existingNextNumber = null) {
  if (existingNextNumber !== null && existingNextNumber !== undefined && Number.isSafeInteger(existingNextNumber)) {
    return Math.max(existingNextNumber, startNumber);
  }
  return startNumber;
}

/**
 * Validate org serial numbering scheme selection before PATCH /api/admin/serial-settings.
 */
export function validateSerialSchemeInput(scheme) {
  const clean = typeof scheme === 'string' ? scheme.trim().toLowerCase() : '';
  if (!SERIAL_SCHEMES.includes(clean)) {
    return {
      ok: false,
      field: 'schemePerTail',
      message: `Serial scheme must be one of: ${SERIAL_SCHEMES.join(', ')}.`,
    };
  }
  return { ok: true, value: { scheme: clean } };
}

function parseStrictNonNegInt(raw) {
  if (typeof raw === 'boolean' || raw === null || raw === undefined) return null;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!INT_RE.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * Validate a global or per-tail serial scope payload before PUT /api/admin/serial-scopes.
 */
export function validateSerialScopeInput({ scope, prefix = '', padding, startNumber, allowGlobal = false } = {}) {
  const fieldPrefix = allowGlobal && String(scope ?? '').trim().toLowerCase() === GLOBAL_SCOPE ? 'global' : 'tail';
  const rawScope = String(scope ?? '').trim();
  let normalizedScope;
  if (rawScope.toLowerCase() === GLOBAL_SCOPE) {
    if (!allowGlobal) {
      return {
        ok: false,
        field: 'tailScope',
        message: 'Enter an aircraft tail number here (use the Global Serial Counter section above for global settings).',
      };
    }
    normalizedScope = GLOBAL_SCOPE;
  } else {
    normalizedScope = rawScope.toUpperCase();
    if (!TAIL_RE.test(normalizedScope)) {
      return {
        ok: false,
        field: 'tailScope',
        message: 'Tail must be 1–10 uppercase letters, digits, or dashes (e.g. N602AB).',
      };
    }
    if (RESERVED_DOCUMENT_SCOPES.includes(normalizedScope)) {
      return {
        ok: false,
        field: 'tailScope',
        message: `Scope "${normalizedScope}" is reserved for document serials.`,
      };
    }
  }

  if (typeof prefix !== 'string' || !PREFIX_RE.test(prefix)) {
    return {
      ok: false,
      field: `${fieldPrefix}Prefix`,
      message: 'Prefix must be at most 16 letters, digits, spaces, or _ . / - characters.',
    };
  }

  const parsedPadding = parseStrictNonNegInt(padding);
  if (parsedPadding === null || parsedPadding > 12) {
    return {
      ok: false,
      field: `${fieldPrefix}Padding`,
      message: 'Padding must be a whole number from 0 to 12.',
    };
  }

  const parsedStart = parseStrictNonNegInt(startNumber);
  if (parsedStart === null) {
    return {
      ok: false,
      field: `${fieldPrefix}Start`,
      message: 'START must be a whole number of 0 or greater.',
    };
  }

  return {
    ok: true,
    value: {
      scope: normalizedScope,
      prefix,
      padding: parsedPadding,
      startNumber: parsedStart,
    },
  };
}

/**
 * Validate a void-serial request payload before POST /api/admin/serials/void.
 */
export function validateVoidSerialInput({ scope, number, reason } = {}) {
  const rawScope = String(scope ?? '').trim();
  let normalizedScope;
  if (rawScope.toLowerCase() === GLOBAL_SCOPE) {
    normalizedScope = GLOBAL_SCOPE;
  } else {
    const comp = COMPOSITE_SCOPE_RE.exec(rawScope);
    if (comp) {
      const lineLower = comp[2].toLowerCase();
      const lineNorm = lineLower === 'default' || lineLower === 'global' ? 'default' : comp[2].toUpperCase();
      normalizedScope = `${comp[1].toLowerCase()}:${lineNorm}`;
    } else {
      normalizedScope = rawScope.toUpperCase();
      if (!TAIL_RE.test(normalizedScope)) {
        return {
          ok: false,
          field: 'voidReason',
          message: 'Invalid serial scope.',
        };
      }
    }
  }

  const parsedNumber = parseStrictNonNegInt(number);
  if (parsedNumber === null) {
    return {
      ok: false,
      field: 'voidReason',
      message: 'Serial number must be a non-negative whole number.',
    };
  }

  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (!cleanReason) {
    return {
      ok: false,
      field: 'voidReason',
      message: 'Enter a reason for voiding this serial.',
    };
  }
  if (cleanReason.length > MAX_VOID_REASON_LENGTH) {
    return {
      ok: false,
      field: 'voidReason',
      message: `Void reason must be ${MAX_VOID_REASON_LENGTH} characters or fewer.`,
    };
  }

  return {
    ok: true,
    value: {
      scope: normalizedScope,
      number: parsedNumber,
      reason: cleanReason,
    },
  };
}

/**
 * Only active MFA-verified admins may void issued serials from the UI.
 */
export function canVoidSerial(authState) {
  return Boolean(
    authState?.authenticated &&
      (authState?.plan === 'solo' || authState?.user?.role === 'admin') &&
      (authState?.adminMfaWaived ||
        (authState?.mfaConfigured && authState?.mfaVerified && !authState?.mfaEnrollmentRequired)),
  );
}

export function validateMelCalendarInput({ melCalendarBasis, melTimeZone = '' } = {}) {
  const basis = typeof melCalendarBasis === 'string' ? melCalendarBasis.trim().toLowerCase() : '';
  if (!MEL_CALENDAR_BASES.includes(basis)) {
    return {
      ok: false,
      field: 'melBasisUtc',
      message: `MEL calendar basis must be one of: ${MEL_CALENDAR_BASES.join(', ')}.`,
    };
  }
  const cleanTz = typeof melTimeZone === 'string' ? melTimeZone.trim() : '';
  if (basis === 'local') {
    if (!cleanTz) {
      return {
        ok: false,
        field: 'melTimeZone',
        message: 'Enter an IANA time zone (for example, America/Denver) when using local calendar days.',
      };
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: cleanTz });
    } catch {
      return {
        ok: false,
        field: 'melTimeZone',
        message: `"${cleanTz}" is not a valid IANA time zone (try America/Denver or America/New_York).`,
      };
    }
    return { ok: true, value: { melCalendarBasis: 'local', melTimeZone: cleanTz } };
  }
  return { ok: true, value: { melCalendarBasis: 'utc', melTimeZone: null } };
}

export function validateStageRolesInput(roles, allowedRoles = CONFIGURABLE_STAGE_ROLES) {
  const allowed = Array.isArray(allowedRoles) && allowedRoles.length ? allowedRoles : CONFIGURABLE_STAGE_ROLES;
  if (!Array.isArray(roles) || !roles.length) {
    return {
      ok: false,
      message: 'Choose at least one role allowed to sign this stage.',
    };
  }
  const invalid = roles.filter((r) => !allowed.includes(r));
  if (invalid.length) {
    return {
      ok: false,
      message: `Invalid role(s): ${invalid.join(', ')}.`,
    };
  }
  return {
    ok: true,
    value: allowed.filter((r) => roles.includes(r)),
  };
}

/** Show the Tech Log Crew Roster card only when the Tech Log form is active in the workspace. */
export function shouldShowCrewRosterCard(authState) {
  return Boolean(authState?.features?.logbook);
}

/** Validate org crew pick-list input (one crew name per line, <= 200 entries, <= 60 chars each). */
export function validateCrewListInput({ entriesText = '', includeActiveUsers = true } = {}) {
  const lines = String(entriesText ?? '').split(/\r?\n/);
  const seen = new Set();
  const entries = [];
  for (const line of lines) {
    const clean = line.trim();
    if (!clean) continue;
    if (clean.length > MAX_CREW_NAME_LENGTH) {
      return {
        ok: false,
        field: 'crewEntries',
        message: `Crew entry "${clean.slice(0, 20)}…" exceeds ${MAX_CREW_NAME_LENGTH} characters.`,
      };
    }
    if (/[\x00-\x1f\x7f]/.test(clean)) {
      return {
        ok: false,
        field: 'crewEntries',
        message: 'Crew entries cannot contain control characters.',
      };
    }
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(clean);
  }
  if (entries.length > MAX_CREW_ENTRIES) {
    return {
      ok: false,
      field: 'crewEntries',
      message: `Crew roster is limited to ${MAX_CREW_ENTRIES} entries.`,
    };
  }
  return {
    ok: true,
    value: {
      entries,
      includeActiveUsers: Boolean(includeActiveUsers),
    },
  };
}

/** Validate workspace default IANA time zone input (blank clears back to env/UTC fallback). */
export function validateWorkspaceTimeZoneInput(rawTimeZone = '') {
  const clean = typeof rawTimeZone === 'string' ? rawTimeZone.trim() : '';
  if (!clean) {
    return { ok: true, value: { timeZone: null } };
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean });
  } catch {
    return {
      ok: false,
      field: 'workspaceTimeZone',
      message: `"${clean}" is not a valid IANA time zone (try America/Chicago or America/New_York).`,
    };
  }
  return { ok: true, value: { timeZone: clean } };
}
