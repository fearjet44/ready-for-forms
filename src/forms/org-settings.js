import { StorageError } from '../storage/serials.js';
import { hasStages, resolveStages, STAGE_ROLES } from './stages.js';

export const ORG_MAINTENANCE_SETTING_KEY = 'org.maintenance';
export const ORG_STAGE_ROLES_SETTING_KEY = 'org.stage_roles';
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

/**
 * Read stored `stageRoleOverrides` (`{ [formId]: { [stageId]: roles[] } }`).
 * Unknown forms or stages (or stages not marked `rolesConfigurable`) are ignored with a warning.
 */
export async function getOrgStageRoleOverrides(repo = null, { registry = null, logger = null } = {}) {
  const stored = repo ? await repo.getAppSetting(ORG_STAGE_ROLES_SETTING_KEY) : null;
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
        const validRoles = STAGE_ROLES.filter((r) => roles.includes(r));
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
export function listConfigurableStages(registry, overrides = {}) {
  if (!registry) return [];
  const list = [];
  for (const summary of registry.list()) {
    const def = registry.get(summary.id).def;
    if (!hasStages(def)) continue;
    for (const s of resolveStages(def).stages) {
      if (!s.rolesConfigurable) continue;
      const override = overrides?.[def.id]?.[s.id] || null;
      list.push({
        formId: def.id,
        formTitle: def.title,
        stageId: s.id,
        stageTitle: s.title,
        defaultRoles: [...s.roles],
        effectiveRoles: override ? [...override] : [...s.roles],
        hasOverride: Boolean(override),
      });
    }
  }
  return list;
}

function validateOverrideRoles(roles, where) {
  if (!Array.isArray(roles) || !roles.length) {
    throw new StorageError(`${where}: roles must be a non-empty subset of ${STAGE_ROLES.join(', ')}`, {
      code: 'invalid_stage_roles',
      status: 400,
    });
  }
  for (const r of roles) {
    if (typeof r !== 'string' || !STAGE_ROLES.includes(r)) {
      throw new StorageError(`${where}: invalid role "${r}" (allowed: ${STAGE_ROLES.join(', ')})`, {
        code: 'invalid_stage_roles',
        status: 400,
      });
    }
  }
  return STAGE_ROLES.filter((r) => roles.includes(r));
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
export async function updateOrgStageRoleOverrides(repo, registry, payload = {}, { actorUserId = null, logger = null } = {}) {
  const current = await getOrgStageRoleOverrides(repo, { registry, logger });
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
        const cleanRoles = validateOverrideRoles(roles, `${formId}.${stageId}`);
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
      const cleanRoles = validateOverrideRoles(payload?.roles, `${formId}.${stageId}`);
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
  return getOrgStageRoleOverrides(repo, { registry, logger });
}

/** Resolve the effective roles for one stage given stored overrides. */
export function effectiveStageRoles(formId, stage, overrides = null) {
  if (stage?.rolesConfigurable) {
    const override = overrides?.[formId]?.[stage.id];
    if (Array.isArray(override) && override.length) return [...override];
  }
  return [...(stage?.roles || STAGE_ROLES)];
}

/** Snapshot of org settings injected into pure form hooks (`computeStage` / `validateStage`). */
export async function getHookSettings(repo = null) {
  const maint = await getOrgMaintenanceSettings(repo);
  return {
    melCalendarBasis: maint.melCalendarBasis,
    melTimeZone: maint.melTimeZone,
  };
}
