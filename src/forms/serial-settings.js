import { GLOBAL_SCOPE, StorageError } from '../storage/serials.js';
import { DEFAULT_SERIAL_SCHEME, scopeDefaults, SERIAL_SCHEMES } from './serial.js';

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
 * so the /configure/ UI matches the form defaults when creating a new scope.
 */
export function formSerialDefaults(registry) {
  let serialDef = null;
  if (registry) {
    for (const entry of registry.list()) {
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
