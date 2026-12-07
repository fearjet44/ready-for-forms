import { json } from '../http.js';
import { isDocumentScope, normalizeScope, StorageError } from '../storage/serials.js';
import { scopeDefaults } from './serial.js';
import { formSerialDefaults, getOrgSerialSettings, updateOrgSerialSettings } from './serial-settings.js';

function parseStrictInt(value, { code, message, min = 0, max = Number.MAX_SAFE_INTEGER }) {
  if (typeof value === 'boolean' || value === null || value === undefined) {
    throw new StorageError(message, { code, status: 400 });
  }
  const raw = typeof value === 'number' ? String(value) : String(value).trim();
  if (!/^\d+$/.test(raw)) {
    throw new StorageError(message, { code, status: 400 });
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new StorageError(message, { code, status: 400 });
  }
  return n;
}

function defaultFormSerialDef(registry) {
  if (registry) {
    for (const entry of registry.list()) {
      const def = registry.get(entry.id)?.def;
      if (def?.serial) return def;
    }
  }
  return { serial: { prefix: '{tail:3} ', padding: 6, startNumber: 1 } };
}

export function serialRoutes({ repo, registry, requireAuth }) {
  const adminHuman = (fn) => requireAuth({ roles: ['admin'], allowToken: false, requireAdminMfa: true })(fn);

  async function loadPayload() {
    const settings = await getOrgSerialSettings(repo);
    const scopes = (await repo.listSerialScopes()).filter((s) => !s.isDocumentScope);
    return {
      ...settings,
      defaults: formSerialDefaults(registry),
      scopes,
    };
  }

  return [
    [
      'GET',
      /^\/api\/admin\/serial-settings$/,
      adminHuman(async () => json(200, await loadPayload())),
    ],
    [
      'PATCH',
      /^\/api\/admin\/serial-settings$/,
      adminHuman(async ({ auth, body }) => {
        await updateOrgSerialSettings(repo, { scheme: body?.scheme, actorUserId: auth.user.id });
        return json(200, await loadPayload());
      }),
    ],
    [
      'PUT',
      /^\/api\/admin\/serial-scopes$/,
      adminHuman(async ({ auth, body }) => {
        const rawScope = typeof body?.scope === 'string' ? body.scope.trim() : '';
        if (!rawScope) {
          throw new StorageError('Serial scope is required', { code: 'invalid_scope', status: 400 });
        }
        const scope = normalizeScope(rawScope);
        if (isDocumentScope(scope)) {
          throw new StorageError(`Scope "${scope}" is reserved for document serials`, {
            code: 'reserved_scope',
            status: 400,
          });
        }

        const existing = await repo.getSerialScope(scope);
        const fallback = scopeDefaults(defaultFormSerialDef(registry), scope);

        let prefix;
        if (body?.prefix === undefined) {
          prefix = existing ? existing.prefix : fallback.prefix;
        } else if (typeof body.prefix !== 'string') {
          throw new StorageError('Serial prefix must be a string', { code: 'invalid_prefix', status: 400 });
        } else {
          // Preserve intentional trailing spaces (e.g. "2AB ").
          prefix = body.prefix;
        }

        const padding =
          body?.padding === undefined
            ? existing
              ? existing.padding
              : fallback.padding
            : parseStrictInt(body.padding, {
                code: 'invalid_padding',
                message: 'Padding must be a whole number between 0 and 12',
                min: 0,
                max: 12,
              });

        const startNumber =
          body?.startNumber === undefined
            ? existing
              ? existing.startNumber
              : fallback.startNumber
            : parseStrictInt(body.startNumber, {
                code: 'invalid_start',
                message: 'START must be a non-negative whole number',
                min: 0,
              });

        const updated = await repo.configureSerialScope({
          scope,
          prefix,
          padding,
          startNumber,
          actorUserId: auth.user.id,
        });
        const counterKept = Boolean(existing && updated.nextNumber > updated.startNumber);
        const payload = await loadPayload();
        const updatedSummary = payload.scopes.find((s) => s.scope === scope) || updated;

        return json(200, {
          scope: updatedSummary,
          counterKept,
          previousNextNumber: existing?.nextNumber ?? null,
          settings: payload,
        });
      }),
    ],
  ];
}
