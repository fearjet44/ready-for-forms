import { createHash } from 'node:crypto';
import { isSignCapableRole, signCapableRoleSlugs } from '../auth/roles.js';
import { GLOBAL_SCOPE, isDocumentScope, StorageError } from '../storage/serials.js';
import { hasStages, resolveStages, STAGE_ROLES } from './stages.js';

export const ORG_MAINTENANCE_SETTING_KEY = 'org.maintenance';
export const ORG_STAGE_ROLES_SETTING_KEY = 'org.stage_roles';
export const ORG_CREW_SETTING_KEY = 'org.crew';
export const ORG_BRANDING_SETTING_KEY = 'org.branding';
export const ORG_LABELS_SETTING_KEY = 'org.labels';
export const ORG_TIMEZONE_SETTING_KEY = 'org.timezone';
export const DEFAULT_WORKSPACE_LABELS = Object.freeze({
  batchEyebrow: 'Batch Signing',
  batchTitle: 'Batch signing',
  batchDescription: 'Sign a stack of PDFs, one tap each, and download the signed set as one ZIP.',
});
export const MAX_CREW_ENTRIES = 200;
export const MAX_CREW_NAME_LENGTH = 60;
export const MAX_ORG_LOGO_BYTES = 262_144;
export const MAX_ORG_NAME_LENGTH = 80;
export const MEL_CALENDAR_BASES = Object.freeze(['utc', 'local']);

export function isValidIanaTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  const clean = tz.trim();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read organization MEL calendar-day basis (`utc` default, or `local` + `melTimeZone`).
 */
export async function getOrgMaintenanceSettings(repo = null) {
  const stored = repo ? await repo.getAppSetting(ORG_MAINTENANCE_SETTING_KEY) : null;
  const rawBasis = stored?.value?.melCalendarBasis;
  const rawTz = typeof stored?.value?.melTimeZone === 'string' ? stored.value.melTimeZone.trim() : null;
  const validLocal = rawBasis === 'local' && isValidIanaTimeZone(rawTz);
  const melCalendarBasis = validLocal ? 'local' : 'utc';
  const melTimeZone = validLocal ? rawTz : rawTz && isValidIanaTimeZone(rawTz) ? rawTz : null;
  return {
    melCalendarBasis,
    melTimeZone,
    allowedBases: [...MEL_CALENDAR_BASES],
    source: stored ? 'admin' : 'default',
    updatedAt: stored?.updatedAt ?? null,
    updatedBy: stored?.updatedBy ?? null,
  };
}

/**
 * Persist organization MEL calendar-day basis and append an audit record (`settings.mel_calendar_basis`).
 */
export async function updateOrgMaintenanceSettings(repo, { melCalendarBasis, melTimeZone = null, actorUserId = null } = {}) {
  const basis = typeof melCalendarBasis === 'string' ? melCalendarBasis.trim().toLowerCase() : '';
  if (!MEL_CALENDAR_BASES.includes(basis)) {
    throw new StorageError(`MEL calendar basis must be one of: ${MEL_CALENDAR_BASES.join(', ')}`, {
      code: 'invalid_mel_basis',
      status: 400,
    });
  }
  const cleanTz = typeof melTimeZone === 'string' && melTimeZone.trim() ? melTimeZone.trim() : null;
  if (basis === 'local') {
    if (!cleanTz || !isValidIanaTimeZone(cleanTz)) {
      throw new StorageError('A valid IANA time zone (for example, America/Denver) is required when MEL calendar basis is local', {
        code: 'invalid_mel_timezone',
        status: 400,
      });
    }
  } else if (cleanTz !== null && !isValidIanaTimeZone(cleanTz)) {
    throw new StorageError('Invalid IANA time zone', {
      code: 'invalid_mel_timezone',
      status: 400,
    });
  }

  const current = await getOrgMaintenanceSettings(repo);
  const value = { melCalendarBasis: basis, melTimeZone: basis === 'local' ? cleanTz : null };
  await repo.setAppSetting(ORG_MAINTENANCE_SETTING_KEY, value, { updatedBy: actorUserId });
  await repo.appendAudit({
    actorUserId,
    action: 'settings.mel_calendar_basis',
    entityType: 'setting',
    entityId: ORG_MAINTENANCE_SETTING_KEY,
    details: {
      melCalendarBasis: value.melCalendarBasis,
      melTimeZone: value.melTimeZone,
      previousBasis: current.melCalendarBasis,
      previousTimeZone: current.melTimeZone,
    },
  });
  return getOrgMaintenanceSettings(repo);
}

async function resolveAllowedStageRoles(repo = null, allowedRoles = null) {
  if (Array.isArray(allowedRoles) && allowedRoles.length) return allowedRoles;
  if (repo?.listWorkspaceRoles) {
    const roles = await repo.listWorkspaceRoles();
    const signable = signCapableRoleSlugs(roles);
    if (signable.length) return signable;
  }
  return [...STAGE_ROLES];
}

/**
 * Read stored `stageRoleOverrides` (`{ [formId]: { [stageId]: roles[] } }`).
 * Unknown forms or stages (or stages not marked `rolesConfigurable`) are ignored with a warning.
 */
export async function getOrgStageRoleOverrides(repo = null, { registry = null, logger = null, allowedRoles = null } = {}) {
  const [stored, validAllowed] = await Promise.all([
    repo ? repo.getAppSetting(ORG_STAGE_ROLES_SETTING_KEY) : null,
    resolveAllowedStageRoles(repo, allowedRoles),
  ]);
  const rawOverrides = stored?.value?.overrides;
  const overrides = {};
  if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
    for (const [formId, stageMap] of Object.entries(rawOverrides)) {
      if (!stageMap || typeof stageMap !== 'object' || Array.isArray(stageMap)) continue;
      let stagesById = null;
      if (registry) {
        if (!registry.has(formId)) {
          logger?.warn?.(`[stageRoleOverrides] Ignoring unknown form "${formId}"`);
          continue;
        }
        const def = registry.get(formId).def;
        stagesById = new Map((hasStages(def) ? resolveStages(def).stages : []).map((s) => [s.id, s]));
      }
      for (const [stageId, roles] of Object.entries(stageMap)) {
        if (stagesById) {
          const st = stagesById.get(stageId);
          if (!st) {
            logger?.warn?.(`[stageRoleOverrides] Ignoring unknown stage "${formId}.${stageId}"`);
            continue;
          }
          if (!st.rolesConfigurable) {
            logger?.warn?.(`[stageRoleOverrides] Ignoring non-configurable stage "${formId}.${stageId}"`);
            continue;
          }
        }
        if (!Array.isArray(roles)) continue;
        const validRoles = validAllowed.filter((r) => roles.includes(r));
        if (!validRoles.length) continue;
        if (!overrides[formId]) overrides[formId] = {};
        overrides[formId][stageId] = validRoles;
      }
    }
  }
  return {
    overrides,
    updatedAt: stored?.updatedAt ?? null,
    updatedBy: stored?.updatedBy ?? null,
  };
}

/**
 * List all stages across the registry marked `"rolesConfigurable": true` with default and effective roles.
 */
export function listConfigurableStages(registry, overrides = {}, allowedRoles = STAGE_ROLES) {
  if (!registry) return [];
  const fallback = Array.isArray(allowedRoles) && allowedRoles.length ? allowedRoles : STAGE_ROLES;
  const list = [];
  for (const summary of registry.list()) {
    const def = registry.get(summary.id).def;
    if (!hasStages(def)) continue;
    for (const s of resolveStages(def).stages) {
      if (!s.rolesConfigurable) continue;
      const override = overrides?.[def.id]?.[s.id] || null;
      const defaultRoles = Array.isArray(s.roles) && s.roles.length ? [...s.roles] : [...fallback];
      list.push({
        formId: def.id,
        formTitle: def.title,
        stageId: s.id,
        stageTitle: s.title,
        defaultRoles,
        effectiveRoles: override ? [...override] : [...defaultRoles],
        hasOverride: Boolean(override),
      });
    }
  }
  return list;
}

function validateOverrideRoles(roles, where, allowedRoles = STAGE_ROLES) {
  const allowed = Array.isArray(allowedRoles) && allowedRoles.length ? allowedRoles : STAGE_ROLES;
  if (!Array.isArray(roles) || !roles.length) {
    throw new StorageError(`${where}: roles must be a non-empty subset of ${allowed.join(', ')}`, {
      code: 'invalid_stage_roles',
      status: 400,
    });
  }
  for (const r of roles) {
    if (typeof r !== 'string' || !allowed.includes(r)) {
      throw new StorageError(`${where}: invalid role "${r}" (allowed: ${allowed.join(', ')})`, {
        code: 'invalid_stage_roles',
        status: 400,
      });
    }
  }
  return allowed.filter((r) => roles.includes(r));
}

function assertStageConfigurable(registry, formId, stageId) {
  if (!registry || !registry.has(formId)) {
    throw new StorageError(`Unknown form "${formId}"`, { code: 'unknown_form', status: 400 });
  }
  const def = registry.get(formId).def;
  const stage = (hasStages(def) ? resolveStages(def).stages : []).find((s) => s.id === stageId);
  if (!stage) {
    throw new StorageError(`Unknown stage "${stageId}" on form "${formId}"`, { code: 'unknown_stage', status: 400 });
  }
  if (!stage.rolesConfigurable) {
    throw new StorageError(`Stage "${stage.title}" on "${def.title}" does not allow role overrides`, {
      code: 'stage_roles_not_configurable',
      status: 400,
    });
  }
  return stage;
}

/**
 * Update `stageRoleOverrides` — accepts either `{ formId, stageId, roles }` (pass `roles: null` to clear
 * one stage's override) or `{ overrides: { [formId]: { [stageId]: roles[] } } }` for bulk replacement.
 * Appends `settings.stage_roles` to `audit_log`.
 */
export async function updateOrgStageRoleOverrides(
  repo,
  registry,
  payload = {},
  { actorUserId = null, logger = null, allowedRoles = null } = {},
) {
  const validAllowed = await resolveAllowedStageRoles(repo, allowedRoles);
  const current = await getOrgStageRoleOverrides(repo, { registry, logger, allowedRoles: validAllowed });
  let next = structuredClone(current.overrides);

  if (payload && 'overrides' in payload) {
    const map = payload.overrides;
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      throw new StorageError('overrides must be an object mapping formId -> stageId -> roles', {
        code: 'invalid_stage_roles',
        status: 400,
      });
    }
    next = {};
    for (const [formId, stagesMap] of Object.entries(map)) {
      if (!stagesMap || typeof stagesMap !== 'object' || Array.isArray(stagesMap)) {
        throw new StorageError(`overrides.${formId} must be an object`, { code: 'invalid_stage_roles', status: 400 });
      }
      for (const [stageId, roles] of Object.entries(stagesMap)) {
        assertStageConfigurable(registry, formId, stageId);
        if (roles === null) continue;
        const cleanRoles = validateOverrideRoles(roles, `${formId}.${stageId}`, validAllowed);
        if (!next[formId]) next[formId] = {};
        next[formId][stageId] = cleanRoles;
      }
    }
  } else {
    const formId = typeof payload?.formId === 'string' ? payload.formId.trim() : '';
    const stageId = typeof payload?.stageId === 'string' ? payload.stageId.trim() : '';
    if (!formId || !stageId) {
      throw new StorageError('formId and stageId are required', { code: 'invalid_stage_roles', status: 400 });
    }
    assertStageConfigurable(registry, formId, stageId);
    if (payload.roles === null || payload.reset === true) {
      if (next[formId]) {
        delete next[formId][stageId];
        if (!Object.keys(next[formId]).length) delete next[formId];
      }
    } else {
      const cleanRoles = validateOverrideRoles(payload?.roles, `${formId}.${stageId}`, validAllowed);
      if (!next[formId]) next[formId] = {};
      next[formId][stageId] = cleanRoles;
    }
  }

  await repo.setAppSetting(ORG_STAGE_ROLES_SETTING_KEY, { overrides: next }, { updatedBy: actorUserId });
  await repo.appendAudit({
    actorUserId,
    action: 'settings.stage_roles',
    entityType: 'setting',
    entityId: ORG_STAGE_ROLES_SETTING_KEY,
    details: {
      overrides: next,
      previousOverrides: current.overrides,
    },
  });
  return getOrgStageRoleOverrides(repo, { registry, logger, allowedRoles: validAllowed });
}

/** Resolve the effective roles for one stage given stored overrides. */
export function effectiveStageRoles(formId, stage, overrides = null, allowedRoles = STAGE_ROLES) {
  const fallback = Array.isArray(allowedRoles) && allowedRoles.length ? allowedRoles : STAGE_ROLES;
  if (stage?.rolesConfigurable) {
    const override = overrides?.[formId]?.[stage.id];
    if (Array.isArray(override) && override.length) return [...override];
  }
  return Array.isArray(stage?.roles) && stage.roles.length ? [...stage.roles] : [...fallback];
}

/** Snapshot of org settings injected into pure form hooks (`computeStage` / `validateStage`). */
export async function getHookSettings(repo = null) {
  const maint = await getOrgMaintenanceSettings(repo);
  return {
    melCalendarBasis: maint.melCalendarBasis,
    melTimeZone: maint.melTimeZone,
  };
}

function dedupeCaseInsensitive(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = String(item ?? '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/** Read organization crew roster configuration (`org.crew`). */
export async function getOrgCrewSettings(repo = null) {
  const stored = repo ? await repo.getAppSetting(ORG_CREW_SETTING_KEY) : null;
  const rawEntries = Array.isArray(stored?.value?.entries) ? stored.value.entries : [];
  const entries = dedupeCaseInsensitive(rawEntries.filter((x) => typeof x === 'string')).slice(0, MAX_CREW_ENTRIES);
  const includeActiveUsers = stored?.value?.includeActiveUsers !== false;
  return {
    entries,
    includeActiveUsers,
    source: stored ? 'admin' : 'default',
    updatedAt: stored?.updatedAt ?? null,
    updatedBy: stored?.updatedBy ?? null,
  };
}

/** Update organization crew roster (`org.crew`) and append `settings.crew_list` audit entry. */
export async function updateOrgCrewSettings(repo, { entries, includeActiveUsers = true, actorUserId = null } = {}) {
  if (!Array.isArray(entries)) {
    throw new StorageError('entries must be an array of crew names', { code: 'invalid_crew_entries', status: 400 });
  }
  if (typeof includeActiveUsers !== 'boolean') {
    throw new StorageError('includeActiveUsers must be a boolean', { code: 'invalid_crew_include_users', status: 400 });
  }

  const seen = new Set();
  const cleanEntries = [];
  for (const raw of entries) {
    if (typeof raw !== 'string') {
      throw new StorageError('Each crew entry must be a non-empty string', { code: 'invalid_crew_entry', status: 400 });
    }
    const clean = raw.trim();
    if (!clean) {
      throw new StorageError('Crew entries cannot be blank', { code: 'invalid_crew_entry', status: 400 });
    }
    if (clean.length > MAX_CREW_NAME_LENGTH) {
      throw new StorageError(`Crew entry "${clean.slice(0, 20)}…" exceeds ${MAX_CREW_NAME_LENGTH} characters`, {
        code: 'crew_entry_too_long',
        status: 400,
      });
    }
    if (/[\x00-\x1f\x7f]/.test(clean)) {
      throw new StorageError('Crew entries cannot contain control characters', { code: 'invalid_crew_entry', status: 400 });
    }
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleanEntries.push(clean);
  }
  if (cleanEntries.length > MAX_CREW_ENTRIES) {
    throw new StorageError(`Crew roster is limited to ${MAX_CREW_ENTRIES} entries`, { code: 'too_many_crew_entries', status: 400 });
  }

  const current = await getOrgCrewSettings(repo);
  const value = { entries: cleanEntries, includeActiveUsers };
  await repo.setAppSetting(ORG_CREW_SETTING_KEY, value, { updatedBy: actorUserId });
  await repo.appendAudit({
    actorUserId,
    action: 'settings.crew_list',
    entityType: 'setting',
    entityId: ORG_CREW_SETTING_KEY,
    details: {
      count: cleanEntries.length,
      includeActiveUsers,
      previousCount: current.entries.length,
      previousIncludeActiveUsers: current.includeActiveUsers,
    },
  });
  return getOrgCrewSettings(repo);
}

/** Combine configured crew entries + active signing-capable non-mechanic user display names (deduped case-insensitively). */
export async function resolveCrewPickList(repo = null) {
  if (!repo) return [];
  const [settings, workspaceRoles] = await Promise.all([
    getOrgCrewSettings(repo),
    repo.listWorkspaceRoles ? repo.listWorkspaceRoles() : Promise.resolve(null),
  ]);
  const userNames = [];
  if (settings.includeActiveUsers !== false) {
    const users = await repo.listUsers();
    for (const u of users) {
      if (u.active === false) continue;
      if (u.role === 'mechanic' || !isSignCapableRole(u.role, workspaceRoles)) continue;
      const name = String(u.displayName || '').trim();
      if (name) userNames.push(name);
    }
    userNames.sort((a, b) => a.localeCompare(b));
  }
  return dedupeCaseInsensitive([...settings.entries, ...userNames]);
}

/** Combine Tech Log serial scopes (formId === 'tech-log-form1' or legacy unscoped) + Tech Log tails, sorted uppercase. */
export async function resolveTailPickList(repo = null) {
  if (!repo) return [];
  const [scopes, subs] = await Promise.all([
    repo.listSerialScopes(),
    repo.listSubmissions({ formId: 'tech-log-form1', limit: 500 }),
  ]);
  const tails = new Set();
  for (const s of scopes) {
    const sc = String(s.scope || '').trim();
    if (!sc || sc.toLowerCase() === GLOBAL_SCOPE || isDocumentScope(sc)) continue;
    if (s.formId) {
      if (s.formId !== 'tech-log-form1') continue;
      const lk = String(s.lineKey || '').trim();
      if (!lk || lk.toLowerCase() === 'default') continue;
      tails.add(lk.toUpperCase());
      continue;
    }
    tails.add(sc.toUpperCase());
  }
  for (const sub of subs) {
    const t = String(sub.tail || '').trim();
    if (!t || t.toLowerCase() === GLOBAL_SCOPE || isDocumentScope(t)) continue;
    tails.add(t.toUpperCase());
  }
  return [...tails].sort((a, b) => a.localeCompare(b));
}

/**
 * Inspect raster image magic bytes for an organization logo.
 * Returns the canonical MIME type or null when bytes are not PNG, JPEG, WebP, or GIF.
 */
export function detectLogoImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const head6 = buffer.length >= 6 ? buffer.subarray(0, 6).toString('ascii') : '';
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    return 'image/gif';
  }
  return null;
}

/**
 * Validate and decode a base64 raster logo data URL (`PNG`, `JPEG`, `WebP`, or `GIF`).
 */
export function parseOrgLogoDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') {
    throw new StorageError('Logo must be a valid PNG, JPEG, WebP, or GIF image', {
      code: 'invalid_logo_image',
      status: 400,
    });
  }
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) {
    throw new StorageError('Logo must be a valid PNG, JPEG, WebP, or GIF image', {
      code: 'invalid_logo_image',
      status: 400,
    });
  }
  const compactB64 = match[2].replace(/\s+/g, '');
  if (!compactB64 || compactB64.length % 4 === 1 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compactB64)) {
    throw new StorageError('Logo must be a valid PNG, JPEG, WebP, or GIF image', {
      code: 'invalid_logo_image',
      status: 400,
    });
  }
  const bytes = Buffer.from(compactB64, 'base64');
  if (bytes.length === 0) {
    throw new StorageError('Logo must be a valid PNG, JPEG, WebP, or GIF image', {
      code: 'invalid_logo_image',
      status: 400,
    });
  }
  if (bytes.length > MAX_ORG_LOGO_BYTES) {
    throw new StorageError(`Logo image exceeds maximum size of ${MAX_ORG_LOGO_BYTES} bytes`, {
      code: 'logo_too_large',
      status: 400,
    });
  }
  const detectedType = detectLogoImageType(bytes);
  if (!detectedType) {
    throw new StorageError('Logo must be a valid PNG, JPEG, WebP, or GIF image', {
      code: 'invalid_logo_image',
      status: 400,
    });
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    mimeType: detectedType,
    base64: bytes.toString('base64'),
    sha256,
    byteLength: bytes.length,
  };
}

/**
 * Read organization display branding metadata (never includes raw logo bytes).
 */
export async function getOrgBrandingSettings(repo = null) {
  const stored = repo ? await repo.getAppSetting(ORG_BRANDING_SETTING_KEY) : null;
  const val = stored?.value && typeof stored.value === 'object' ? stored.value : {};
  const orgName = typeof val.orgName === 'string' && val.orgName.trim() ? val.orgName.trim() : null;
  const logoMimeType = typeof val.logoMimeType === 'string' && val.logoMimeType ? val.logoMimeType : null;
  const logoBase64 = typeof val.logoBase64 === 'string' && val.logoBase64 ? val.logoBase64 : null;
  const logoSha256 = typeof val.logoSha256 === 'string' && val.logoSha256 ? val.logoSha256 : null;
  const hasLogo = Boolean(logoBase64 && logoMimeType && logoSha256);
  return {
    orgName,
    hasLogo,
    logoUrl: hasLogo ? `/api/org/logo?v=${logoSha256.slice(0, 12)}` : null,
    logoMimeType: hasLogo ? logoMimeType : null,
    logoSha256: hasLogo ? logoSha256 : null,
    updatedAt: stored?.updatedAt ?? null,
    updatedBy: stored?.updatedBy ?? null,
  };
}

/**
 * Read and verify raw organization logo image bytes for HTTP delivery.
 */
export async function getOrgLogoBinary(repo = null) {
  if (!repo) return null;
  const stored = await repo.getAppSetting(ORG_BRANDING_SETTING_KEY);
  const val = stored?.value && typeof stored.value === 'object' ? stored.value : null;
  if (!val?.logoBase64 || !val?.logoMimeType) return null;
  const bytes = Buffer.from(String(val.logoBase64), 'base64');
  const detectedType = detectLogoImageType(bytes);
  if (!detectedType) return null;
  const sha256 =
    typeof val.logoSha256 === 'string' && val.logoSha256
      ? val.logoSha256
      : createHash('sha256').update(bytes).digest('hex');
  return {
    bytes,
    mimeType: detectedType,
    sha256,
  };
}

/**
 * Update organization display name and/or uploaded logo, appending a `settings.org_branding` audit entry.
 */
export async function updateOrgBrandingSettings(
  repo,
  { orgName, logoDataUrl, removeLogo = false, actorUserId = null } = {},
) {
  const stored = await repo.getAppSetting(ORG_BRANDING_SETTING_KEY);
  const existing = stored?.value && typeof stored.value === 'object' ? stored.value : {};

  let nextOrgName = typeof existing.orgName === 'string' && existing.orgName.trim() ? existing.orgName.trim() : null;
  if (orgName !== undefined) {
    if (orgName === null) {
      nextOrgName = null;
    } else {
      const trimmed = String(orgName).trim();
      if (trimmed.length > MAX_ORG_NAME_LENGTH) {
        throw new StorageError(`Organization name must be at most ${MAX_ORG_NAME_LENGTH} characters`, {
          code: 'invalid_org_name',
          status: 400,
        });
      }
      nextOrgName = trimmed || null;
    }
  }

  let nextLogoMimeType = typeof existing.logoMimeType === 'string' && existing.logoMimeType ? existing.logoMimeType : null;
  let nextLogoBase64 = typeof existing.logoBase64 === 'string' && existing.logoBase64 ? existing.logoBase64 : null;
  let nextLogoSha256 = typeof existing.logoSha256 === 'string' && existing.logoSha256 ? existing.logoSha256 : null;

  const removedLogo = Boolean(removeLogo === true || logoDataUrl === null);
  if (removedLogo) {
    nextLogoMimeType = null;
    nextLogoBase64 = null;
    nextLogoSha256 = null;
  } else if (logoDataUrl !== undefined) {
    const parsed = parseOrgLogoDataUrl(logoDataUrl);
    nextLogoMimeType = parsed.mimeType;
    nextLogoBase64 = parsed.base64;
    nextLogoSha256 = parsed.sha256;
  }

  const nextValue = {
    orgName: nextOrgName,
    logoMimeType: nextLogoMimeType,
    logoBase64: nextLogoBase64,
    logoSha256: nextLogoSha256,
  };
  await repo.setAppSetting(ORG_BRANDING_SETTING_KEY, nextValue, { updatedBy: actorUserId });
  await repo.appendAudit({
    actorUserId,
    action: 'settings.org_branding',
    entityType: 'setting',
    entityId: ORG_BRANDING_SETTING_KEY,
    details: {
      orgName: nextOrgName,
      hasLogo: Boolean(nextLogoBase64),
      logoSha256: nextLogoSha256,
      removedLogo,
    },
  });
  return getOrgBrandingSettings(repo);
}

function cleanLabelValue(raw, maxLen, fieldLabel) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) {
    throw new StorageError(`${fieldLabel} must be at most ${maxLen} characters`, {
      code: 'invalid_org_label',
      status: 400,
    });
  }
  return trimmed;
}

/**
 * Read tenant-customizable UI labels alongside generic defaults (#79).
 */
export async function getOrgLabelSettings(repo = null) {
  const stored = repo ? await repo.getAppSetting(ORG_LABELS_SETTING_KEY) : null;
  const val = stored?.value && typeof stored.value === 'object' ? stored.value : {};
  const batchEyebrow = typeof val.batchEyebrow === 'string' && val.batchEyebrow.trim() ? val.batchEyebrow.trim() : null;
  const batchTitle = typeof val.batchTitle === 'string' && val.batchTitle.trim() ? val.batchTitle.trim() : null;
  const batchDescription = typeof val.batchDescription === 'string' && val.batchDescription.trim() ? val.batchDescription.trim() : null;
  return {
    batchEyebrow,
    batchTitle,
    batchDescription,
    effective: {
      batchEyebrow: batchEyebrow || DEFAULT_WORKSPACE_LABELS.batchEyebrow,
      batchTitle: batchTitle || DEFAULT_WORKSPACE_LABELS.batchTitle,
      batchDescription: batchDescription || DEFAULT_WORKSPACE_LABELS.batchDescription,
    },
    defaults: { ...DEFAULT_WORKSPACE_LABELS },
    updatedAt: stored?.updatedAt ?? null,
    updatedBy: stored?.updatedBy ?? null,
  };
}

/**
 * Persist custom tenant UI labels (blank clears back to default) and append `settings.org_labels` audit.
 */
export async function updateOrgLabelSettings(repo, { batchEyebrow, batchTitle, batchDescription, actorUserId = null } = {}) {
  const current = await getOrgLabelSettings(repo);
  const next = {
    batchEyebrow: batchEyebrow !== undefined ? cleanLabelValue(batchEyebrow, 60, 'Batch eyebrow') : current.batchEyebrow,
    batchTitle: batchTitle !== undefined ? cleanLabelValue(batchTitle, 80, 'Batch title') : current.batchTitle,
    batchDescription: batchDescription !== undefined ? cleanLabelValue(batchDescription, 240, 'Batch description') : current.batchDescription,
  };
  await repo.setAppSetting(ORG_LABELS_SETTING_KEY, next, { updatedBy: actorUserId });
  await repo.appendAudit({
    actorUserId,
    action: 'settings.org_labels',
    entityType: 'setting',
    entityId: ORG_LABELS_SETTING_KEY,
    details: { labels: next },
  });
  return getOrgLabelSettings(repo);
}

/**
 * Read workspace default IANA time zone fallback for API/agent-created batches (#94).
 * Resolution order: admin workspace setting (`org.timezone`) -> `DEFAULT_TIMEZONE` env -> `UTC`.
 */
export async function getOrgTimeZoneSettings(repo = null, { fallbackTimeZone = null } = {}) {
  const stored = repo?.getAppSetting ? await repo.getAppSetting(ORG_TIMEZONE_SETTING_KEY) : null;
  const rawStored = typeof stored?.value?.timeZone === 'string' ? stored.value.timeZone.trim() : '';
  const configured = rawStored && isValidIanaTimeZone(rawStored) ? rawStored : null;
  const rawFallback = typeof fallbackTimeZone === 'string' ? fallbackTimeZone.trim() : '';
  const envFallback = rawFallback && isValidIanaTimeZone(rawFallback) ? rawFallback : null;
  return {
    timeZone: configured,
    effectiveTimeZone: configured || envFallback || 'UTC',
    source: configured ? 'admin' : envFallback ? 'env' : 'default',
    updatedAt: stored?.updatedAt ?? null,
    updatedBy: stored?.updatedBy ?? null,
  };
}

/**
 * Persist workspace default IANA time zone (`null` / blank clears back to env/UTC fallback)
 * and append a `settings.org_timezone` audit record (#94).
 */
export async function updateOrgTimeZoneSettings(
  repo,
  { timeZone = null, actorUserId = null, fallbackTimeZone = null } = {},
) {
  const raw = timeZone === null || timeZone === undefined ? '' : String(timeZone).trim();
  let clean = null;
  if (raw) {
    if (!isValidIanaTimeZone(raw)) {
      throw new StorageError('Enter a valid IANA time zone (for example, America/Chicago or America/New_York)', {
        code: 'invalid_timezone',
        status: 400,
      });
    }
    clean = raw;
  }

  const current = await getOrgTimeZoneSettings(repo, { fallbackTimeZone });
  await repo.setAppSetting(ORG_TIMEZONE_SETTING_KEY, { timeZone: clean }, { updatedBy: actorUserId });
  await repo.appendAudit({
    actorUserId,
    action: 'settings.org_timezone',
    entityType: 'setting',
    entityId: ORG_TIMEZONE_SETTING_KEY,
    details: {
      timeZone: clean,
      previousTimeZone: current.timeZone,
    },
  });
  return getOrgTimeZoneSettings(repo, { fallbackTimeZone });
}
