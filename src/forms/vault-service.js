import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StorageError } from '../storage/serials.js';
import { resolveFormSerialConfig, resolveSerialOwner } from './serial.js';
import { getOrgSerialSettings } from './serial-settings.js';

export const DEFAULT_FORM_CATEGORIES = Object.freeze({
  'tech-log-form1': 'Flight Operations',
  'aircraft-release': 'Flight Operations',
  'mx-discrepancy-mel': 'Maintenance',
  'cdc-attachment-a': 'Compliance',
});

const FORM_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

function titleize(id) {
  return String(id || '')
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function conflict(message, code, extra = {}) {
  return Object.assign(new Error(message), { status: 409, code, expose: true, ...extra });
}

function badRequest(message, code) {
  return Object.assign(new Error(message), { status: 400, code, expose: true });
}

/**
 * Sync all shipped disk forms into the `forms` table without overwriting admin
 * customizations (`active`, `serial_config`, DB-stored `definition` / `template_pdf`),
 * then hydrate the live registry from the database.
 */
export async function syncBundledFormsToRepo({ registry, repo, defaultActive = false }) {
  if (!repo) return registry.ids();
  const activeFlag = Boolean(defaultActive);
  for (const id of registry.ids()) {
    const form = registry.get(id);
    await repo.upsertForm({
      id: form.def.id,
      title: form.def.title,
      version: form.def.version || 1,
      templateSha256: form.templateSha256,
      origin: 'bundled',
      category: form.def.category || DEFAULT_FORM_CATEGORIES[id] || '',
      active: activeFlag,
      status: 'configured',
      guestSigningEnabled: Boolean(form.def.guestSigning),
    });
  }
  return registry.hydrateFromRepo(repo);
}

function describeSerialSummary(serialConfig, { lineCount = 0, ownerTitle = null } = {}) {
  if (!serialConfig) return 'Unserialized';
  if (serialConfig.mode === 'inherit') {
    return ownerTitle ? `Inherits from ${ownerTitle}` : 'Inherits from parent';
  }
  if (serialConfig.mode === 'none') {
    return serialConfig.configurable ? 'Serials disabled' : 'Unserialized';
  }
  if (serialConfig.mode === 'single') {
    return 'Single sequential counter';
  }
  if (serialConfig.mode === 'lines') {
    if (lineCount > 0) return lineCount === 1 ? '1 serial line' : `${lineCount} serial lines`;
    return serialConfig.lines?.lineSource === 'picker' ? 'Multiple lines (picker)' : 'Multiple lines (field)';
  }
  return 'Unserialized';
}

async function listDiskStagedForms(formsDir, knownIds) {
  const out = [];
  if (!formsDir) return out;
  const root = path.resolve(formsDir);
  let entries;
  try {
    entries = (await readdir(root)).sort();
  } catch {
    return out;
  }
  for (const id of entries) {
    if (!FORM_ID_RE.test(id) || knownIds.has(id)) continue;
    const dir = path.join(root, id);
    try {
      if (!(await stat(dir)).isDirectory()) continue;
      const pdfPath = path.join(dir, 'template.pdf');
      const jsonPath = path.join(dir, 'form.json');
      const hasJson = await stat(jsonPath).then((s) => s.isFile()).catch(() => false);
      if (hasJson) continue;
      if (!(await stat(pdfPath).then((s) => s.isFile()).catch(() => false))) continue;
      const bytes = await readFile(pdfPath);
      out.push({
        id,
        title: titleize(id),
        description: '',
        version: 1,
        fieldCount: 0,
        stageCount: 1,
        drafts: false,
        active: false,
        guestSigningEnabled: false,
        guestSigningSupported: false,
        origin: 'custom',
        category: 'Custom',
        status: 'staged',
        hasStamp: false,
        configurableSerial: false,
        serialMode: 'none',
        serialSummary: 'Staged PDF (setup needed)',
        lineCount: 0,
        submissionCount: 0,
        link: null,
        linkedForms: [],
        templateSha256: sha256Hex(bytes),
        activatedAt: null,
        updatedAt: null,
        ui: null,
      });
    } catch {
      // Ignore unreadable directories.
    }
  }
  return out;
}

/**
 * Build the Forms Vault catalog (active forms, bundled & custom configured forms,
 * staged blank PDFs, serial configuration summaries, and submission counts).
 */
export async function listVaultCatalog({ registry, repo = null, formsDir = null }) {
  const [dbForms, subCounts, orgSettings, allScopes] = repo
    ? await Promise.all([
        repo.listForms(),
        repo.getFormSubmissionCounts(),
        getOrgSerialSettings(repo),
        repo.listSerialScopes(),
      ])
    : [[], {}, null, []];

  const dbById = new Map(dbForms.map((f) => [f.id, f]));
  const knownIds = new Set();
  const catalog = [];

  for (const entry of registry.list({ includeInactive: true })) {
    knownIds.add(entry.id);
    const form = registry.get(entry.id);
    const dbRow = dbById.get(entry.id) || null;
    const serialCfg = resolveFormSerialConfig(form.def, dbRow, { orgScheme: orgSettings?.scheme || null });
    const owner = serialCfg.mode === 'inherit' ? resolveSerialOwner(form, registry) : null;
    const formScopes = allScopes.filter(
      (s) =>
        s.formId === entry.id ||
        (entry.id === 'tech-log-form1' && !s.formId && !s.isDocumentScope && s.scope !== 'global'),
    );
    const lineCount = formScopes.filter((s) => s.lineKey !== 'default' && s.scope !== 'global').length;
    const origin = dbRow?.origin || entry.origin || (registry.isBundled?.(entry.id) ? 'bundled' : 'custom');
    const category = dbRow?.category || entry.category || DEFAULT_FORM_CATEGORIES[entry.id] || (origin === 'custom' ? 'Custom' : '');
    const active = dbRow ? dbRow.active : entry.active;
    const guestSigningEnabled =
      entry.guestSigningSupported !== false && (dbRow ? Boolean(dbRow.guestSigningEnabled) : Boolean(entry.guestSigningEnabled));

    catalog.push({
      ...entry,
      active,
      guestSigningEnabled,
      origin,
      category,
      status: 'configured',
      hasStamp: Boolean(form.def.serial?.stamp?.rect),
      configurableSerial: serialCfg.configurable,
      serialMode: serialCfg.mode,
      serialSummary: describeSerialSummary(serialCfg, { lineCount, ownerTitle: owner?.def?.title || null }),
      lineCount,
      submissionCount: subCounts[entry.id] || 0,
      activatedAt: dbRow?.activatedAt || null,
      updatedAt: dbRow?.updatedAt || null,
    });
  }

  for (const row of dbForms) {
    if (knownIds.has(row.id)) continue;
    knownIds.add(row.id);
    if (row.status === 'staged') {
      catalog.push({
        id: row.id,
        title: row.title || titleize(row.id),
        description: '',
        version: row.version || 1,
        fieldCount: 0,
        stageCount: 1,
        drafts: false,
        active: false,
        guestSigningEnabled: false,
        guestSigningSupported: false,
        origin: row.origin || 'custom',
        category: row.category || 'Custom',
        status: 'staged',
        hasStamp: false,
        configurableSerial: false,
        serialMode: 'none',
        serialSummary: 'Staged PDF (setup needed)',
        lineCount: 0,
        submissionCount: subCounts[row.id] || 0,
        link: null,
        linkedForms: [],
        templateSha256: row.templateSha256,
        activatedAt: row.activatedAt,
        updatedAt: row.updatedAt,
        ui: null,
      });
    }
  }

  const diskStaged = await listDiskStagedForms(formsDir || registry.formsDir, knownIds);
  catalog.push(...diskStaged);

  catalog.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.status !== b.status) return a.status === 'configured' ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  const activeForms = catalog.filter((f) => f.active);
  const categories = [...new Set(catalog.map((f) => f.category).filter(Boolean))].sort((a, b) => a.localeCompare(b));

  return {
    activeForms,
    catalog,
    categories,
    counts: {
      total: catalog.length,
      active: activeForms.length,
      inactive: catalog.filter((f) => !f.active && f.status === 'configured').length,
      staged: catalog.filter((f) => f.status === 'staged').length,
      bundled: catalog.filter((f) => f.origin === 'bundled').length,
      custom: catalog.filter((f) => f.origin === 'custom').length,
    },
  };
}

async function ensureDbRowForRegistryForm(registry, repo, formId) {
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
 * Activate or deactivate a form in the Vault with linked-form dependency guards.
 */
export async function setVaultFormActive({
  registry,
  repo,
  formId,
  active,
  includeParent = false,
  cascade = false,
  actorUserId = null,
}) {
  if (!repo) throw new StorageError('Forms Vault requires a database', { code: 'no_database', status: 503 });
  const cleanId = String(formId ?? '').trim().toLowerCase();
  if (!registry.has(cleanId)) {
    const dbRow = await repo.getVaultForm(cleanId);
    if (dbRow?.status === 'staged') {
      throw badRequest('Finish setting up this form in the Visual Field Builder before activating it.', 'form_not_configured');
    }
    throw Object.assign(new Error(`Unknown form "${cleanId}"`), { status: 404, code: 'not_found', expose: true });
  }

  const form = registry.get(cleanId);
  const affectedForms = [];

  if (active) {
    const parentId = form.def.link?.parentForm;
    if (parentId && registry.has(parentId) && !registry.isActive(parentId)) {
      const parentTitle = registry.get(parentId).def.title;
      if (!includeParent) {
        throw conflict(
          `"${form.def.title}" links to "${parentTitle}", which is currently inactive in the Vault.`,
          'parent_form_inactive',
          { parentFormId: parentId, parentFormTitle: parentTitle },
        );
      }
      await ensureDbRowForRegistryForm(registry, repo, parentId);
      const updatedParent = await repo.setFormActive({ id: parentId, active: true, actorUserId });
      registry.setActiveState(parentId, true);
      affectedForms.push(updatedParent);
    }
  } else {
    const activeChildren = registry.linkedChildren(cleanId).filter((ch) => registry.isActive(ch.id));
    if (activeChildren.length) {
      if (!cascade) {
        throw conflict(
          `Deactivating "${form.def.title}" affects active linked form(s): ${activeChildren.map((c) => c.title).join(', ')}.`,
          'active_linked_children',
          { linkedChildren: activeChildren },
        );
      }
      for (const ch of activeChildren) {
        await ensureDbRowForRegistryForm(registry, repo, ch.id);
        const updatedChild = await repo.setFormActive({ id: ch.id, active: false, actorUserId });
        registry.setActiveState(ch.id, false);
        affectedForms.push(updatedChild);
      }
    }
  }

  await ensureDbRowForRegistryForm(registry, repo, cleanId);
  const updated = await repo.setFormActive({ id: cleanId, active: Boolean(active), actorUserId });
  registry.setActiveState(cleanId, Boolean(active));
  affectedForms.push(updated);

  return {
    form: updated,
    affectedForms,
    vault: await listVaultCatalog({ registry, repo }),
  };
}
