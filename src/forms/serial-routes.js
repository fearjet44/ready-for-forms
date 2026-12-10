import { json } from '../http.js';
import { MAX_VOID_REASON_LENGTH } from '../storage/repository.js';
import { isDocumentScope, normalizeScope, StorageError } from '../storage/serials.js';
import { scopeDefaults } from './serial.js';
import { formSerialDefaults, getOrgSerialSettings, updateOrgSerialSettings } from './serial-settings.js';

function clampInt(raw, fallback, min, max) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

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
      if (def?.serial && !def.serial.inheritFromParent) return def;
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
    [
      'GET',
      /^\/api\/admin\/serials$/,
      adminHuman(async ({ url }) => {
        const q = url.searchParams;
        const formId = (q.get('formId') || '').trim() || null;
        const lineKey = (q.get('lineKey') || '').trim() || null;
        const scope = (q.get('scope') || '').trim() || null;
        const status = (q.get('status') || '').trim() || null;
        const query = (q.get('q') || '').trim() || null;
        const limit = clampInt(q.get('limit'), 100, 1, 200);
        const offset = clampInt(q.get('offset'), 0, 0, 1_000_000);
        const [serials, scopes] = await Promise.all([
          repo.listSerialLedger({ formId, lineKey, scope, status, query, limit, offset }),
          repo.listSerialScopes(),
        ]);
        return json(200, { serials, scopes });
      }),
    ],
    [
      'POST',
      /^\/api\/admin\/serials\/void$/,
      adminHuman(async ({ auth, body }) => {
        const rawScope = typeof body?.scope === 'string' ? body.scope.trim() : '';
        if (!rawScope) {
          throw new StorageError('Serial scope is required', { code: 'invalid_scope', status: 400 });
        }
        const scope = normalizeScope(rawScope);
        const number = parseStrictInt(body?.number, {
          code: 'invalid_number',
          message: 'Serial number must be a non-negative whole number',
          min: 0,
        });
        if (typeof body?.reason !== 'string' || !body.reason.trim()) {
          throw new StorageError('A void reason is required', { code: 'reason_required', status: 400 });
        }
        const reason = body.reason.trim();
        if (reason.length > MAX_VOID_REASON_LENGTH) {
          throw new StorageError(`Void reason must be ${MAX_VOID_REASON_LENGTH} characters or fewer`, {
            code: 'reason_too_long',
            status: 400,
          });
        }
        const serial = await repo.voidSerial({ scope, number, reason, voidedBy: auth.user.id });
        let submission = null;
        let linkedSubmissions = [];
        if (serial.submissionId != null) {
          const [sub, children] = await Promise.all([
            repo.getSubmission(serial.submissionId),
            repo.listLinkedSubmissions(serial.submissionId),
          ]);
          if (sub) {
            submission = {
              id: sub.id,
              formId: sub.formId,
              status: sub.status,
              serial: sub.serial,
              serialStatus: sub.serialStatus,
              serialScope: sub.serialScope,
              serialNumber: sub.serialNumber,
              serialVoidReason: sub.serialVoidReason,
              serialVoidedAt: sub.serialVoidedAt,
            };
          }
          linkedSubmissions = children.map((ch) => ({
            id: ch.id,
            formId: ch.formId,
            status: ch.status,
            serial: ch.serial,
            serialStatus: ch.serialStatus,
          }));
        }
        const settings = await loadPayload();
        return json(200, { serial, submission, linkedSubmissions, settings });
      }),
    ],
  ];
}
