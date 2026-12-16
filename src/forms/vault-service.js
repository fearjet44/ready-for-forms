import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StorageError } from '../storage/serials.js';
import {
  inspectTemplatePdf,
  mirrorDirAndWrite,
  removeDraftDiskMirror,
  safeFormDir,
  safeTemplateFilename,
  validateAndPinCandidate,
  validateFormId,
} from './builder-service.js';
import { validateRegistryLinks } from './links.js';
import { resolveFormVersion, verifyTemplate } from './registry.js';
import { resolveFormSerialConfig, resolveSerialOwner } from './serial.js';
import { getOrgSerialSettings } from './serial-settings.js';
import { formatFormJson } from './xlsx-import.js';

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
      copiedFromFormId: dbRow?.copiedFromFormId ?? entry.copiedFromFormId ?? null,
      copiedFromVersion: dbRow?.copiedFromVersion ?? entry.copiedFromVersion ?? null,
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
        copiedFromFormId: row.copiedFromFormId ?? null,
        copiedFromVersion: row.copiedFromVersion ?? null,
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

async function ensureActiveVersionSnapshot({ registry, repo, formId, actorUserId = null }) {
  if (!repo?.upsertFormVersion || !registry?.has(formId)) return;
  const fObj = registry.get(formId);
  await repo.upsertFormVersion({
    formId: fObj.def.id,
    version: fObj.def.version || 1,
    title: fObj.def.title,
    category: fObj.def.category || DEFAULT_FORM_CATEGORIES[fObj.def.id] || '',
    templateSha256: fObj.templateSha256,
    definition: fObj.def,
    templatePdf: fObj.templateBytes,
    status: 'active',
    publishedBy: actorUserId,
  });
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
      await ensureActiveVersionSnapshot({ registry, repo, formId: parentId, actorUserId });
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
  if (active) {
    await ensureActiveVersionSnapshot({ registry, repo, formId: cleanId, actorUserId });
  }
  affectedForms.push(updated);

  return {
    form: updated,
    affectedForms,
    vault: await listVaultCatalog({ registry, repo }),
  };
}

async function generateAvailableDraftId(sourceId, { registry, repo, formsDir }) {
  const existingIds = new Set(registry?.ids?.() || []);
  if (repo) {
    for (const row of await repo.listForms()) existingIds.add(row.id);
  }
  const hasDir = async (id) => {
    if (!formsDir) return false;
    try {
      await stat(path.join(path.resolve(formsDir), id));
      return true;
    } catch {
      return false;
    }
  };
  const base = `${sourceId.slice(0, 56)}-draft`;
  if (!existingIds.has(base) && !(await hasDir(base))) return base;
  for (let n = 2; n <= 999; n++) {
    const suffix = `-draft-${n}`;
    const candidate = `${sourceId.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
    if (!existingIds.has(candidate) && !(await hasDir(candidate))) return candidate;
  }
  throw conflict('Could not allocate an available draft form ID', 'draft_id_exhausted');
}

/**
 * Create an editable inactive draft copy from an existing form or a retired version snapshot.
 */
export async function copyVaultFormToDraft({
  formsDir = null,
  registry,
  repo,
  sourceFormId,
  sourceVersion = null,
  draftId = null,
  title = null,
  actorUserId = null,
  auditDetails = {},
}) {
  if (!repo) throw new StorageError('Forms Vault requires a database', { code: 'no_database', status: 503 });
  const cleanSourceId = String(sourceFormId ?? '').trim().toLowerCase();
  if (registry?.syncFromRepo && !registry.has(cleanSourceId)) await registry.syncFromRepo(repo);

  const dbRow = await repo.getVaultForm(cleanSourceId);
  if (dbRow?.status === 'staged' && !registry.has(cleanSourceId)) {
    throw badRequest('Finish setting up this form in the Visual Field Builder before making a copy.', 'form_not_configured');
  }

  let resolvedVersion = sourceVersion != null && sourceVersion !== '' ? Number(sourceVersion) : null;
  const source = await resolveFormVersion({
    registry,
    repo,
    formId: cleanSourceId,
    version: resolvedVersion,
  });
  if (resolvedVersion == null) resolvedVersion = source.def.version || 1;

  const cleanDraftId = draftId
    ? validateFormId(draftId)
    : await generateAvailableDraftId(cleanSourceId, {
        registry,
        repo,
        formsDir: formsDir || registry?.formsDir,
      });

  const cleanTitle = typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : source.def.title;
  const clonedDef = structuredClone(source.def);
  clonedDef.id = cleanDraftId;
  clonedDef.version = 1;
  clonedDef.title = cleanTitle;
  clonedDef.template = safeTemplateFilename(source.def.template || 'template.pdf');
  clonedDef.templateSha256 = source.templateSha256;
  if (typeof clonedDef.ui === 'string' && clonedDef.ui.startsWith('/fill.html')) {
    clonedDef.ui = `/fill.html?form=${encodeURIComponent(cleanDraftId)}`;
  }

  const templateInfo = await inspectTemplatePdf(source.templateBytes);
  const validatedDef = validateAndPinCandidate({ id: cleanDraftId, candidate: clonedDef, templateInfo });
  const category = dbRow?.category || validatedDef.category || DEFAULT_FORM_CATEGORIES[cleanSourceId] || 'Custom';
  if (category) validatedDef.category = category;

  const created = await repo.copyFormToDraft({
    sourceFormId: cleanSourceId,
    sourceVersion: resolvedVersion,
    draftId: cleanDraftId,
    draftTitle: validatedDef.title,
    category,
    templateSha256: source.templateSha256,
    definition: validatedDef,
    templatePdf: source.templateBytes,
    actorUserId,
    auditDetails,
  });

  const targetFormsDir = formsDir || registry?.formsDir;
  if (targetFormsDir) {
    const { dir } = safeFormDir(targetFormsDir, cleanDraftId);
    await mirrorDirAndWrite(
      dir,
      [
        [validatedDef.template, source.templateBytes],
        ['form.json', formatFormJson(validatedDef)],
      ],
      { ignoreReadOnly: true },
    );
  }
  if (registry?.reloadFromRepo) await registry.reloadFromRepo(repo);

  return {
    form: created,
    draftId: cleanDraftId,
    copiedFromFormId: cleanSourceId,
    copiedFromVersion: resolvedVersion,
    def: validatedDef,
  };
}

/**
 * Publish an inactive Vault form either as a new active form (`mode: 'new'`) or by
 * replacing an existing form (`mode: 'replace'`), retiring the prior version cleanly.
 */
export async function publishVaultForm({
  formsDir = null,
  registry,
  repo,
  formId,
  mode = 'new',
  replaceFormId = null,
  includeParent = false,
  actorUserId = null,
  auditDetails = {},
}) {
  if (!repo) throw new StorageError('Forms Vault requires a database', { code: 'no_database', status: 503 });
  const cleanId = validateFormId(formId);
  if (registry?.syncFromRepo) await registry.syncFromRepo(repo);

  const cleanMode = String(mode || 'new').trim().toLowerCase();
  if (cleanMode !== 'new' && cleanMode !== 'replace') {
    throw badRequest('Publish mode must be "new" or "replace"', 'invalid_publish_mode');
  }

  if (cleanMode === 'new') {
    const act = await setVaultFormActive({
      registry,
      repo,
      formId: cleanId,
      active: true,
      includeParent,
      actorUserId,
    });
    return {
      mode: 'new',
      form: act.form,
      version: act.form?.version || 1,
      affectedForms: act.affectedForms,
      vault: act.vault,
    };
  }

  const cleanTargetId = validateFormId(replaceFormId || '');
  if (cleanTargetId === cleanId) {
    throw badRequest('A draft cannot replace itself; choose an existing form to replace.', 'invalid_replace_target');
  }

  const draftRow = await repo.getVaultForm(cleanId);
  if (draftRow?.status === 'staged' || !registry.has(cleanId)) {
    throw badRequest('Finish setting up this form before publishing it.', 'form_not_configured');
  }
  if (draftRow?.active ?? registry.isActive(cleanId)) {
    throw conflict('Only inactive draft forms can be published to replace another form.', 'draft_already_active');
  }

  if (!registry.has(cleanTargetId)) {
    throw Object.assign(new Error(`Unknown target form "${cleanTargetId}"`), {
      status: 404,
      code: 'replace_target_not_found',
      expose: true,
    });
  }
  const targetRow = await repo.getVaultForm(cleanTargetId);
  if (targetRow?.status === 'staged') {
    throw badRequest(`Target form "${cleanTargetId}" is staged and cannot be replaced yet.`, 'target_not_configured');
  }

  const draftForm = registry.get(cleanId);
  const targetForm = registry.get(cleanTargetId);
  const existingVersions = await repo.listFormVersions(cleanTargetId);
  const currentVersion = Number(targetForm.def.version || targetRow?.version || 1);
  const maxVersion = existingVersions.reduce((max, v) => Math.max(max, Number(v.version) || 0), currentVersion);
  const nextVersion = maxVersion + 1;

  const nextDef = structuredClone(draftForm.def);
  nextDef.id = cleanTargetId;
  nextDef.version = nextVersion;
  nextDef.template = safeTemplateFilename(draftForm.def.template || targetForm.def.template || 'template.pdf');
  nextDef.templateSha256 = draftForm.templateSha256;
  if (targetForm.def.ui && !targetForm.def.ui.startsWith('/fill.html')) {
    nextDef.ui = targetForm.def.ui;
  } else if (typeof nextDef.ui === 'string' && nextDef.ui.startsWith('/fill.html')) {
    nextDef.ui = `/fill.html?form=${encodeURIComponent(cleanTargetId)}`;
  }

  const templateInfo = await inspectTemplatePdf(draftForm.templateBytes);
  const validatedNextDef = validateAndPinCandidate({ id: cleanTargetId, candidate: nextDef, templateInfo });
  try {
    await verifyTemplate({ def: validatedNextDef, templateBytes: draftForm.templateBytes });
  } catch (err) {
    throw Object.assign(new Error(err.message), { status: 400, code: 'template_mismatch', expose: true });
  }

  const candidateMap = new Map();
  for (const existingId of registry.ids()) {
    if (existingId === cleanId) continue;
    candidateMap.set(existingId, existingId === cleanTargetId ? { def: validatedNextDef } : registry.get(existingId));
  }
  candidateMap.set(cleanTargetId, { def: validatedNextDef });
  try {
    validateRegistryLinks(candidateMap);
  } catch (err) {
    throw Object.assign(new Error(err.message), { status: 400, code: 'invalid_links', expose: true });
  }

  const parentId = validatedNextDef.link?.parentForm;
  if (parentId && registry.has(parentId) && !registry.isActive(parentId)) {
    const parentTitle = registry.get(parentId).def.title;
    if (!includeParent) {
      throw conflict(
        `"${validatedNextDef.title}" links to "${parentTitle}", which is currently inactive in the Vault.`,
        'parent_form_inactive',
        { parentFormId: parentId, parentFormTitle: parentTitle },
      );
    }
    await ensureDbRowForRegistryForm(registry, repo, parentId);
    await repo.setFormActive({ id: parentId, active: true, actorUserId });
    registry.setActiveState(parentId, true);
    await ensureActiveVersionSnapshot({ registry, repo, formId: parentId, actorUserId });
  }

  await ensureDbRowForRegistryForm(registry, repo, cleanTargetId);

  const nextCategory = validatedNextDef.category || targetRow?.category || DEFAULT_FORM_CATEGORIES[cleanTargetId] || '';
  const { form, draftDeleted } = await repo.publishReplaceForm({
    draftFormId: cleanId,
    targetFormId: cleanTargetId,
    nextVersion,
    targetPreviousSnapshot: {
      version: currentVersion,
      title: targetForm.def.title,
      category: targetRow?.category || targetForm.def.category || DEFAULT_FORM_CATEGORIES[cleanTargetId] || '',
      templateSha256: targetForm.templateSha256,
      definition: targetForm.def,
      templatePdf: targetForm.templateBytes,
      publishedBy: targetRow?.activatedBy ?? null,
    },
    nextTitle: validatedNextDef.title,
    nextCategory,
    nextTemplateSha256: validatedNextDef.templateSha256,
    nextDefinition: validatedNextDef,
    nextTemplatePdf: draftForm.templateBytes,
    actorUserId,
    deleteDraft: true,
    auditDetails,
  });

  const targetFormsDir = formsDir || registry?.formsDir;
  if (targetFormsDir) {
    const { dir } = safeFormDir(targetFormsDir, cleanTargetId);
    await mirrorDirAndWrite(
      dir,
      [
        [validatedNextDef.template, draftForm.templateBytes],
        ['form.json', formatFormJson(validatedNextDef)],
      ],
      { ignoreReadOnly: true },
    );
    if (draftDeleted && !registry.isBundled?.(cleanId)) {
      await removeDraftDiskMirror(targetFormsDir, cleanId);
    }
  }

  if (registry?.reloadFromRepo) await registry.reloadFromRepo(repo);

  return {
    mode: 'replace',
    form,
    replacedFormId: cleanTargetId,
    previousVersion: currentVersion,
    version: nextVersion,
    draftDeleted,
    vault: await listVaultCatalog({ registry, repo, formsDir: targetFormsDir }),
  };
}

/** List historical + current published versions of a form for Vault version history. */
export async function listVaultFormVersions({ registry, repo, formId }) {
  if (!repo) throw new StorageError('Forms Vault requires a database', { code: 'no_database', status: 503 });
  const cleanId = validateFormId(formId);
  if (registry?.syncFromRepo && !registry.has(cleanId)) await registry.syncFromRepo(repo);

  const dbRow = await repo.getVaultForm(cleanId);
  if (!dbRow && !registry.has(cleanId)) {
    throw Object.assign(new Error(`Unknown form "${cleanId}"`), { status: 404, code: 'not_found', expose: true });
  }

  const rows = await repo.listFormVersions(cleanId);
  const subCounts = await repo.getFormSubmissionCounts();
  const current = registry.has(cleanId) ? registry.get(cleanId) : null;
  const activeVersion = Number(current?.def?.version || dbRow?.version || 1);
  const isActive = dbRow ? Boolean(dbRow.active) : registry.isActive(cleanId);

  const versions = [...rows];
  if (current && !versions.some((v) => v.version === activeVersion)) {
    versions.unshift({
      id: null,
      formId: cleanId,
      version: activeVersion,
      title: current.def.title,
      category: dbRow?.category || current.def.category || '',
      templateSha256: current.templateSha256,
      fieldCount: current.def.fields?.length || 0,
      status: isActive ? 'active' : 'draft',
      publishedAt: dbRow?.activatedAt || dbRow?.updatedAt || null,
      publishedBy: dbRow?.activatedBy ?? null,
      retiredAt: null,
      retiredBy: null,
      sourceDraftId: null,
      submissionCount: subCounts[cleanId] || 0,
    });
  }

  return {
    formId: cleanId,
    title: current?.def?.title || dbRow?.title || cleanId,
    active: isActive,
    activeVersion,
    versions,
  };
}
