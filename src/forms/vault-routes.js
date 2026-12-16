import { json } from '../http.js';
import { DEFAULT_LINE_KEY, GLOBAL_SCOPE, isDocumentScope, normalizeLineKey, StorageError } from '../storage/serials.js';
import { resolveFormSerialConfig, validateFormSerialConfig } from './serial.js';
import { getFormSerialControlState } from './serial-settings.js';
import { hasStages } from './stages.js';
import {
  copyVaultFormToDraft,
  DEFAULT_FORM_CATEGORIES,
  listVaultCatalog,
  listVaultFormVersions,
  publishVaultForm,
  setVaultFormActive,
} from './vault-service.js';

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

async function ensureFormRow(repo, registry, formId) {
  const existing = await repo.getVaultForm(formId);
  if (existing) return existing;
  const form = registry.get(formId);
  await repo.upsertForm({
    id: form.def.id,
    title: form.def.title,
    version: form.def.version || 1,
    templateSha256: form.templateSha256,
    origin: registry.isBundled?.(formId) ? 'bundled' : 'custom',
    category: form.def.category || DEFAULT_FORM_CATEGORIES[formId] || '',
    active: registry.isActive(formId),
    status: 'configured',
    guestSigningEnabled: Boolean(form.def.guestSigning),
  });
  return repo.getVaultForm(formId);
}

/**
 * Admin MFA-gated routes for the Forms Vault (/vault/) and generalized
 * per-form serial controls (/vault/form.html).
 */
export function vaultRoutes({ config, repo, registry, requireAuth }) {
  const adminHuman = (fn) => requireAuth({ roles: ['admin'], allowToken: false, requireAdminMfa: true })(fn);
  const formsDir = () => registry?.formsDir || config.formsDir;

  return [
    [
      'GET',
      /^\/api\/admin\/vault$/,
      adminHuman(async () => {
        if (repo && registry?.syncFromRepo) await registry.syncFromRepo(repo);
        return json(200, await listVaultCatalog({ registry, repo, formsDir: formsDir() }));
      }),
    ],
    [
      'POST',
      /^\/api\/admin\/vault\/forms\/([a-z0-9-]+)\/activate$/,
      adminHuman(async ({ auth, body }, [id]) => {
        if (repo && registry?.syncFromRepo && !registry.has(id)) await registry.syncFromRepo(repo);
        return json(
          200,
          await setVaultFormActive({
            registry,
            repo,
            formId: id,
            active: true,
            includeParent: body?.includeParent === true,
            actorUserId: auth.user.id,
          }),
        );
      }),
    ],
    [
      'POST',
      /^\/api\/admin\/vault\/forms\/([a-z0-9-]+)\/deactivate$/,
      adminHuman(async ({ auth, body }, [id]) => {
        if (repo && registry?.syncFromRepo && !registry.has(id)) await registry.syncFromRepo(repo);
        return json(
          200,
          await setVaultFormActive({
            registry,
            repo,
            formId: id,
            active: false,
            cascade: body?.cascade === true,
            actorUserId: auth.user.id,
          }),
        );
      }),
    ],
    [
      'POST',
      /^\/api\/admin\/vault\/forms\/([a-z0-9-]+)\/copy$/,
      adminHuman(async ({ auth, body }, [id]) => {
        if (repo && registry?.syncFromRepo && !registry.has(id)) await registry.syncFromRepo(repo);
        return json(
          201,
          await copyVaultFormToDraft({
            formsDir: formsDir(),
            registry,
            repo,
            sourceFormId: id,
            sourceVersion: body?.version ?? null,
            draftId: body?.draftId || null,
            title: body?.title || null,
            actorUserId: auth.user.id,
          }),
        );
      }),
    ],
    [
      'POST',
      /^\/api\/admin\/vault\/forms\/([a-z0-9-]+)\/publish$/,
      adminHuman(async ({ auth, body }, [id]) => {
        if (repo && registry?.syncFromRepo) await registry.syncFromRepo(repo);
        return json(
          200,
          await publishVaultForm({
            formsDir: formsDir(),
            registry,
            repo,
            formId: id,
            mode: body?.mode || 'new',
            replaceFormId: body?.replaceFormId || null,
            includeParent: body?.includeParent === true,
            actorUserId: auth.user.id,
          }),
        );
      }),
    ],
    [
      'GET',
      /^\/api\/admin\/vault\/forms\/([a-z0-9-]+)\/versions$/,
      adminHuman(async (_ctx, [id]) =>
        json(200, await listVaultFormVersions({ registry, repo, formId: id })),
      ),
    ],
    [
      'PUT',
      /^\/api\/admin\/forms\/([a-z0-9-]+)\/guest-signing$/,
      adminHuman(async ({ auth, body }, [id]) => {
        const form = registry.get(id);
        if (typeof body?.enabled !== 'boolean') {
          throw new StorageError('enabled must be a boolean', { code: 'invalid_guest_signing', status: 400 });
        }
        if (body.enabled && hasStages(form.def)) {
          throw new StorageError('Guest signing links are only supported on single-stage forms', {
            code: 'staged_form_unsupported',
            status: 400,
          });
        }
        await ensureFormRow(repo, registry, id);
        const updated = await repo.setFormGuestSigning({ id, enabled: body.enabled, actorUserId: auth.user.id });
        registry.setGuestSigningState?.(id, updated.guestSigningEnabled);
        const control = await getFormSerialControlState({ repo, registry, formId: id });
        return json(200, {
          ...control,
          guestSigningEnabled: updated.guestSigningEnabled,
        });
      }),
    ],
    [
      'GET',
      /^\/api\/admin\/forms\/([a-z0-9-]+)\/serial-control$/,
      adminHuman(async (_ctx, [id]) => json(200, await getFormSerialControlState({ repo, registry, formId: id }))),
    ],
    [
      'PUT',
      /^\/api\/admin\/forms\/([a-z0-9-]+)\/serial-config$/,
      adminHuman(async ({ auth, body }, [id]) => {
        const form = registry.get(id);
        const validated = validateFormSerialConfig(form.def, body);
        await ensureFormRow(repo, registry, id);
        await repo.setFormSerialConfig({ id, serialConfig: validated, actorUserId: auth.user.id });
        registry.setMetaSerialConfig?.(id, validated);

        if (validated.mode === 'single') {
          await repo.configureFormSerialScope({
            formId: id,
            lineKey: DEFAULT_LINE_KEY,
            label: 'Default',
            prefix: validated.single.prefix,
            padding: validated.single.padding,
            startNumber: validated.single.startNumber,
            active: true,
            adoptLegacyScope: id === 'tech-log-form1' ? GLOBAL_SCOPE : null,
            actorUserId: auth.user.id,
          });
        }

        return json(200, await getFormSerialControlState({ repo, registry, formId: id }));
      }),
    ],
    [
      'PUT',
      /^\/api\/admin\/forms\/([a-z0-9-]+)\/serial-lines$/,
      adminHuman(async ({ auth, body }, [id]) => {
        const form = registry.get(id);
        if (form.def.serial?.inheritFromParent) {
          throw new StorageError('This form inherits its serial counter from its parent form.', {
            code: 'inherited_serial',
            status: 400,
          });
        }
        if (!form.def.serial?.stamp?.rect) {
          throw new StorageError('Place a Serial Stamp box in the Visual Field Builder before configuring lines.', {
            code: 'missing_serial_stamp',
            status: 400,
          });
        }

        const rawKey = typeof body?.lineKey === 'string' ? body.lineKey.trim() : '';
        if (!rawKey) {
          throw new StorageError('Line key is required', { code: 'invalid_line_key', status: 400 });
        }
        const lineKey = normalizeLineKey(rawKey);
        if (lineKey === DEFAULT_LINE_KEY || lineKey === GLOBAL_SCOPE) {
          throw new StorageError('Use Single Sequential mode to configure the default counter.', {
            code: 'reserved_line_key',
            status: 400,
          });
        }
        if (id === 'tech-log-form1' && isDocumentScope(lineKey)) {
          throw new StorageError(`Line key "${lineKey}" is reserved for document serials`, {
            code: 'reserved_scope',
            status: 400,
          });
        }

        await ensureFormRow(repo, registry, id);
        const formRecord = await repo.getVaultForm(id);
        const cfg = resolveFormSerialConfig(form.def, formRecord);
        let existing = await repo.getFormSerialScope(id, lineKey);
        if (!existing && id === 'tech-log-form1') {
          existing = (await repo.listSerialScopes()).find((s) => !s.formId && !s.isDocumentScope && s.scope === lineKey) || null;
        }

        const label =
          body?.label === undefined
            ? existing?.label || lineKey
            : String(body.label ?? '').trim().slice(0, 80) || lineKey;

        let prefix;
        if (body?.prefix === undefined) {
          prefix = existing ? existing.prefix : '';
        } else if (typeof body.prefix !== 'string') {
          throw new StorageError('Serial prefix must be a string', { code: 'invalid_prefix', status: 400 });
        } else {
          prefix = body.prefix;
        }

        const fallbackPadding = cfg.lines?.padding ?? form.def.serial.padding ?? 5;
        const padding =
          body?.padding === undefined
            ? existing
              ? existing.padding
              : fallbackPadding
            : parseStrictInt(body.padding, {
                code: 'invalid_padding',
                message: 'Padding must be a whole number between 0 and 12',
                min: 0,
                max: 12,
              });

        const fallbackStart = cfg.lines?.startNumber ?? form.def.serial.startNumber ?? 1;
        const startNumber =
          body?.startNumber === undefined
            ? existing
              ? existing.startNumber
              : fallbackStart
            : parseStrictInt(body.startNumber, {
                code: 'invalid_start',
                message: 'START must be a non-negative whole number',
                min: 0,
              });

        const active = body?.active === undefined ? (existing ? existing.active !== false : true) : Boolean(body.active);
        const line = await repo.configureFormSerialScope({
          formId: id,
          lineKey,
          label,
          prefix,
          padding,
          startNumber,
          active,
          adoptLegacyScope: id === 'tech-log-form1' ? lineKey : null,
          actorUserId: auth.user.id,
        });
        const counterKept = Boolean(existing && line.nextNumber > line.startNumber);
        const control = await getFormSerialControlState({ repo, registry, formId: id });
        return json(200, {
          line,
          counterKept,
          previousNextNumber: existing?.nextNumber ?? null,
          control,
        });
      }),
    ],
    [
      'PATCH',
      /^\/api\/admin\/forms\/([a-z0-9-]+)\/serial-lines\/([^/]+)$/,
      adminHuman(async ({ auth, body }, [id, rawLineKey]) => {
        registry.get(id);
        if (typeof body?.active !== 'boolean') {
          throw new StorageError('active must be a boolean', { code: 'invalid_active', status: 400 });
        }
        const lineKey = normalizeLineKey(decodeURIComponent(rawLineKey));
        let target = await repo.getFormSerialScope(id, lineKey);
        if (!target && id === 'tech-log-form1') {
          target = (await repo.listSerialScopes()).find((s) => !s.formId && !s.isDocumentScope && s.scope === lineKey) || null;
        }
        if (!target) {
          throw new StorageError(`Serial line "${lineKey}" is not configured for ${id}`, {
            code: 'scope_not_found',
            status: 404,
          });
        }
        const line = await repo.setSerialScopeActive({
          scope: target.scope,
          active: body.active,
          actorUserId: auth.user.id,
        });
        const control = await getFormSerialControlState({ repo, registry, formId: id });
        return json(200, { line, control });
      }),
    ],
    [
      'GET',
      /^\/api\/admin\/forms\/([a-z0-9-]+)\/serials$/,
      adminHuman(async ({ url }, [id]) => {
        registry.get(id);
        const q = url.searchParams;
        const lineKey = (q.get('lineKey') || '').trim() || null;
        const status = (q.get('status') || '').trim() || null;
        const query = (q.get('q') || '').trim() || null;
        const limit = clampInt(q.get('limit'), 100, 1, 200);
        const offset = clampInt(q.get('offset'), 0, 0, 1_000_000);
        const [serials, control] = await Promise.all([
          repo.listSerialLedger({ formId: id, lineKey, status, query, limit, offset }),
          getFormSerialControlState({ repo, registry, formId: id }),
        ]);
        return json(200, {
          form: control.form,
          lines: control.lines,
          singleCounter: control.singleCounter,
          serials,
        });
      }),
    ],
  ];
}
