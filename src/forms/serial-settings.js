import { DEFAULT_LINE_KEY, formatSerial, GLOBAL_SCOPE, makeFormScopeKey, StorageError } from '../storage/serials.js';
import { hasStages } from './stages.js';
import {
  DEFAULT_SERIAL_SCHEME,
  resolveFormSerialConfig,
  resolveSerialOwner,
  scopeDefaults,
  SERIAL_SCHEMES,
} from './serial.js';

export const ORG_SERIAL_SETTING_KEY = 'org.serial';

/**
 * Read organization-level serial numbering settings from `app_settings`,
 * defaulting to `'per-tail'` when no admin override has been saved.
 */
export async function getOrgSerialSettings(repo = null) {
  const stored = repo ? await repo.getAppSetting(ORG_SERIAL_SETTING_KEY) : null;
  const storedScheme = stored?.value?.scheme;
  const scheme = SERIAL_SCHEMES.includes(storedScheme) ? storedScheme : DEFAULT_SERIAL_SCHEME;
  return {
    scheme,
    allowedSchemes: [...SERIAL_SCHEMES],
    source: stored ? 'admin' : 'default',
    updatedAt: stored?.updatedAt ?? null,
    updatedBy: stored?.updatedBy ?? null,
  };
}

/**
 * Persist organization-level serial numbering scheme (`per-tail` or `global`) and append an audit record.
 */
export async function updateOrgSerialSettings(repo, { scheme, actorUserId = null } = {}) {
  const cleanScheme = typeof scheme === 'string' ? scheme.trim().toLowerCase() : '';
  if (!SERIAL_SCHEMES.includes(cleanScheme)) {
    throw new StorageError(`Serial scheme must be one of: ${SERIAL_SCHEMES.join(', ')}`, {
      code: 'invalid_scheme',
      status: 400,
    });
  }
  const current = await getOrgSerialSettings(repo);
  await repo.setAppSetting(ORG_SERIAL_SETTING_KEY, { scheme: cleanScheme }, { updatedBy: actorUserId });
  await repo.appendAudit({
    actorUserId,
    action: 'settings.serial_scheme_update',
    entityType: 'setting',
    entityId: ORG_SERIAL_SETTING_KEY,
    details: {
      scheme: cleanScheme,
      previousScheme: current.scheme,
    },
  });
  return getOrgSerialSettings(repo);
}

/**
 * Extract baseline per-tail and global serial defaults from the form registry
 * so legacy /api/admin/serial-settings responses stay compatible.
 */
export function formSerialDefaults(registry) {
  let serialDef = null;
  if (registry) {
    for (const entry of registry.list({ includeInactive: true })) {
      const candidate = registry.get(entry.id)?.def?.serial;
      if (candidate && !candidate.inheritFromParent) {
        serialDef = candidate;
        break;
      }
    }
  }
  const s = serialDef || { prefix: '{tail:3} ', padding: 6, startNumber: 1 };
  return {
    perTail: {
      prefixTemplate: s.prefix ?? '{tail:3} ',
      padding: s.padding ?? 6,
      startNumber: s.startNumber ?? 1,
    },
    global: scopeDefaults({ serial: s }, GLOBAL_SCOPE),
  };
}

/**
 * Build full per-form serial control state (resolved mode, lines, single counter,
 * active lines for fill UI, linked children, and available input fields).
 */
export async function getFormSerialControlState({ repo = null, registry, formId }) {
  const form = registry.get(formId);
  const { def, templateSha256 } = form;
  const [formRecord, orgSettings] = await Promise.all([
    repo ? repo.getVaultForm(def.id) : null,
    repo ? getOrgSerialSettings(repo) : null,
  ]);
  const serialConfig = resolveFormSerialConfig(def, formRecord, { orgScheme: orgSettings?.scheme || null });
  const owner = serialConfig.mode === 'inherit' ? resolveSerialOwner(form, registry) : null;
  const linkedChildren = registry.linkedChildren(def.id);
  const meta = registry.getMeta?.(def.id) || {};

  let allScopes = [];
  if (repo && serialConfig.mode !== 'inherit' && serialConfig.mode !== 'none') {
    let includeLegacyScopes = [];
    if (def.id === 'tech-log-form1') {
      const scopes = await repo.listSerialScopes();
      includeLegacyScopes = scopes
        .filter((s) => !s.formId && !s.isDocumentScope)
        .map((s) => s.scope);
    }
    allScopes = await repo.listFormSerialScopes(def.id, { includeLegacyScopes });
  } else if (repo && serialConfig.mode === 'none') {
    allScopes = await repo.listFormSerialScopes(def.id);
  }

  const singleExisting = allScopes.find((s) => s.lineKey === DEFAULT_LINE_KEY || s.scope === GLOBAL_SCOPE) || null;
  const singleCounter = serialConfig.single
    ? singleExisting
      ? { ...singleExisting, lineKey: DEFAULT_LINE_KEY, configured: true }
      : {
          scope: serialConfig.isolated ? makeFormScopeKey(def.id, DEFAULT_LINE_KEY) : GLOBAL_SCOPE,
          formId: serialConfig.isolated ? def.id : null,
          lineKey: DEFAULT_LINE_KEY,
          label: 'Default',
          active: true,
          prefix: serialConfig.single.prefix,
          padding: serialConfig.single.padding,
          startNumber: serialConfig.single.startNumber,
          nextNumber: serialConfig.single.startNumber,
          nextFormatted: formatSerial(serialConfig.single.prefix, serialConfig.single.padding, serialConfig.single.startNumber),
          issuedCount: 0,
          voidCount: 0,
          configured: false,
        }
    : null;

  const lines = allScopes
    .filter((s) => s.lineKey !== DEFAULT_LINE_KEY && s.scope !== GLOBAL_SCOPE)
    .map((s) => ({
      ...s,
      lineKey: s.lineKey || s.scope,
      label: s.label || s.lineKey || s.scope,
      configured: true,
    }));

  const activeLines = lines
    .filter((l) => l.active !== false)
    .map((l) => ({
      lineKey: l.lineKey,
      label: l.label || l.lineKey,
      prefix: l.prefix,
      nextFormatted: l.nextFormatted,
    }));

  const inputFields = (def.fields || [])
    .filter((f) => f.type === 'input' && f.widget !== 'signature')
    .map((f) => ({
      name: f.name,
      label: f.label || f.name,
      widget: f.widget,
    }));

  return {
    form: {
      id: def.id,
      title: def.title,
      description: def.description || '',
      version: def.version || 1,
      origin: formRecord?.origin || meta.origin || (registry.isBundled?.(def.id) ? 'bundled' : 'custom'),
      category: formRecord?.category || meta.category || def.category || '',
      active: formRecord ? formRecord.active : registry.isActive ? registry.isActive(def.id) : true,
      guestSigningSupported: !hasStages(def),
      guestSigningEnabled:
        !hasStages(def) &&
        (formRecord ? Boolean(formRecord.guestSigningEnabled) : registry.isGuestSigningEnabled ? registry.isGuestSigningEnabled(def.id) : Boolean(def.guestSigning)),
      status: formRecord?.status || 'configured',
      copiedFromFormId: formRecord?.copiedFromFormId ?? meta.copiedFromFormId ?? null,
      copiedFromVersion: formRecord?.copiedFromVersion ?? meta.copiedFromVersion ?? null,
      templateSha256,
      hasStamp: Boolean(def.serial?.stamp?.rect),
      stamp: def.serial?.stamp || null,
    },
    serialConfig,
    ownerForm: owner ? { id: owner.def.id, title: owner.def.title } : null,
    linkedChildren,
    singleCounter,
    lines,
    activeLines,
    inputFields,
  };
}
