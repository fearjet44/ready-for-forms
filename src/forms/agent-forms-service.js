import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { validateRegistryLinks } from './links.js';
import { verifyTemplate } from './registry.js';
import { hasStages } from './stages.js';
import {
  generateBlankTemplatePdf,
  getBuilderForm,
  inspectTemplatePdf,
  MAX_TEMPLATE_BYTES,
  mirrorDirAndWrite,
  previewBuilderForm,
  safeFormDir,
  safeTemplateFilename,
  validateAndPinCandidate,
  validateFormId,
} from './builder-service.js';
import {
  copyVaultFormToDraft,
  DEFAULT_FORM_CATEGORIES,
  listVaultFormVersions,
  publishVaultForm,
  setVaultFormActive,
} from './vault-service.js';
import { formatFormJson } from './xlsx-import.js';

export const MAX_AGENT_FORM_JSON_BYTES = Math.ceil(MAX_TEMPLATE_BYTES * 1.45) + 1_000_000;

function apiError(status, message, code, extra = {}) {
  return Object.assign(new Error(message), { status, code, expose: true, ...extra });
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function decodeBase64Pdf(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw apiError(400, 'templatePdfBase64 must be a non-empty base64 string', 'invalid_pdf');
  }
  const stripped = raw.trim().replace(/^data:application\/pdf;base64,/i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped) || stripped.length % 4 !== 0) {
    throw apiError(400, 'templatePdfBase64 is not valid base64', 'invalid_pdf');
  }
  return Buffer.from(stripped, 'base64');
}

/**
 * Idempotently create or update an inactive custom form draft from JSON + PDF/blank template.
 * Active forms reject changes with 409 `form_active_readonly` unless payload matches identically.
 */
export async function upsertAgentFormDraft({
  formsDir,
  registry = null,
  repo,
  id,
  def,
  templatePdfBase64 = null,
  blankTemplate = null,
  category = null,
  actorUserId = null,
  auditDetails = {},
}) {
  if (!repo) throw apiError(503, 'Forms repository is not configured', 'no_database');
  const cleanId = validateFormId(id);
  if (registry?.syncFromRepo) await registry.syncFromRepo(repo);

  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    throw apiError(400, 'Request must contain a form definition object `def`', 'invalid_form_definition');
  }

  const existing = await repo.getFormBundle(cleanId);
  const { dir } = safeFormDir(formsDir, cleanId);
  const templateName = safeTemplateFilename(def.template || 'template.pdf');
  const diskTemplatePath = path.join(dir, templateName);
  const hasDiskTemplate = await stat(diskTemplatePath).then((s) => s.isFile()).catch(() => false);

  let templateBytes;
  if (templatePdfBase64 !== undefined && templatePdfBase64 !== null) {
    templateBytes = decodeBase64Pdf(templatePdfBase64);
  } else if (existing?.templatePdf) {
    templateBytes = existing.templatePdf;
  } else if (hasDiskTemplate) {
    templateBytes = await readFile(diskTemplatePath);
  } else {
    const blank = blankTemplate && typeof blankTemplate === 'object' ? blankTemplate : {};
    templateBytes = await generateBlankTemplatePdf({
      pageSize: blank.pageSize || 'letter',
      orientation: blank.orientation || 'portrait',
      pages: blank.pages ?? 1,
      title: blank.title ?? def.title ?? cleanId,
      includeHeader: blank.includeHeader !== false,
    });
  }

  const templateInfo = await inspectTemplatePdf(templateBytes);
  const candidateInput = structuredClone(def);
  candidateInput.version = Number(def.version || existing?.version || 1);
  const cleanCategory =
    typeof category === 'string' && category.trim()
      ? category.trim().slice(0, 40)
      : candidateInput.category || existing?.category || DEFAULT_FORM_CATEGORIES[cleanId] || 'Custom';
  if (cleanCategory) candidateInput.category = cleanCategory;

  const candidate = validateAndPinCandidate({ id: cleanId, candidate: candidateInput, templateInfo });
  try {
    await verifyTemplate({ def: candidate, templateBytes });
  } catch (err) {
    throw apiError(400, err.message, 'template_mismatch', { errors: [err.message] });
  }

  if (registry) {
    const candidateMap = new Map();
    for (const existingId of registry.ids()) {
      candidateMap.set(existingId, existingId === cleanId ? { def: candidate } : registry.get(existingId));
    }
    candidateMap.set(cleanId, { def: candidate });
    try {
      validateRegistryLinks(candidateMap);
    } catch (err) {
      throw apiError(400, err.message, 'invalid_links', { errors: err.errors || [err.message] });
    }
  }

  const existingDefSame =
    existing?.definition &&
    existing.templateSha256 === candidate.templateSha256 &&
    stableStringify(existing.definition) === stableStringify(candidate);

  const isActive = existing ? Boolean(existing.active) : Boolean(registry?.has?.(cleanId) && registry.isActive(cleanId));
  if (isActive) {
    if (existingDefSame) {
      return {
        status: 200,
        id: cleanId,
        created: false,
        changed: false,
        active: true,
        version: existing.version || candidate.version || 1,
        def: existing.definition,
        templateSha256: existing.templateSha256,
      };
    }
    throw apiError(
      409,
      'Active forms are read-only. Copy this form to an inactive draft before modifying it.',
      'form_active_readonly',
    );
  }

  if (existingDefSame) {
    return {
      status: 200,
      id: cleanId,
      created: false,
      changed: false,
      active: false,
      version: existing.version || candidate.version || 1,
      def: existing.definition,
      templateSha256: existing.templateSha256,
    };
  }

  const isBundled = registry?.isBundled?.(cleanId) || false;
  const savedRow = await repo.saveVaultForm({
    id: cleanId,
    title: candidate.title,
    version: candidate.version || 1,
    templateSha256: candidate.templateSha256,
    origin: existing?.origin || (isBundled ? 'bundled' : 'custom'),
    category: cleanCategory,
    status: 'configured',
    active: false,
    setActive: false,
    guestSigningEnabled: Boolean(candidate.guestSigning),
    definition: candidate,
    templatePdf: templateBytes,
  });

  await mirrorDirAndWrite(
    dir,
    [
      [candidate.template, templateBytes],
      ['form.json', formatFormJson(candidate)],
    ],
    { ignoreReadOnly: true },
  );
  if (registry?.reloadFromRepo) await registry.reloadFromRepo(repo);

  await repo.appendAudit({
    actorUserId,
    action: 'form.agent_upserted',
    entityType: 'form',
    entityId: cleanId,
    details: {
      ...auditDetails,
      created: !existing,
      fieldCount: candidate.fields.length,
      templateSha256: candidate.templateSha256,
    },
  });

  return {
    status: existing ? 200 : 201,
    id: cleanId,
    created: !existing,
    changed: true,
    active: Boolean(savedRow?.active),
    version: Number(savedRow?.version || candidate.version || 1),
    def: candidate,
    templateSha256: candidate.templateSha256,
  };
}

/**
 * Idempotently copy an existing form (or historical version snapshot) into an editable draft.
 */
export async function copyAgentFormToDraft({
  formsDir,
  registry,
  repo,
  sourceFormId,
  sourceVersion = null,
  draftId = null,
  title = null,
  actorUserId = null,
  auditDetails = {},
}) {
  if (!repo) throw apiError(503, 'Forms repository is not configured', 'no_database');
  const cleanSourceId = validateFormId(sourceFormId);
  if (registry?.syncFromRepo) await registry.syncFromRepo(repo);

  const requestedDraftId = draftId ? validateFormId(draftId) : null;
  if (requestedDraftId) {
    const existingDraft = await repo.getFormBundle(requestedDraftId);
    if (existingDraft && !existingDraft.active && existingDraft.copiedFromFormId === cleanSourceId) {
      const matchesVer =
        sourceVersion == null || Number(sourceVersion) === Number(existingDraft.copiedFromVersion || 1);
      if (matchesVer) {
        return {
          status: 200,
          created: false,
          form: existingDraft,
          draftId: existingDraft.id,
          copiedFromFormId: existingDraft.copiedFromFormId,
          copiedFromVersion: existingDraft.copiedFromVersion,
          def: existingDraft.definition,
        };
      }
    }
  }

  const out = await copyVaultFormToDraft({
    formsDir,
    registry,
    repo,
    sourceFormId: cleanSourceId,
    sourceVersion,
    draftId: requestedDraftId,
    title,
    actorUserId,
    auditDetails,
  });
  return { status: 201, created: true, ...out };
}

/**
 * Idempotently publish a draft either as a new active form or replacing an existing form.
 */
export async function publishAgentForm({
  formsDir,
  registry,
  repo,
  formId,
  mode = 'new',
  replaceFormId = null,
  includeParent = false,
  actorUserId = null,
  auditDetails = {},
}) {
  if (!repo) throw apiError(503, 'Forms repository is not configured', 'no_database');
  if (registry?.syncFromRepo) await registry.syncFromRepo(repo);
  const cleanId = validateFormId(formId);
  const cleanMode = String(mode || 'new').trim().toLowerCase();
  if (cleanMode === 'new') {
    const existing = await repo.getVaultForm(cleanId);
    if (existing?.active) {
      return {
        mode: 'new',
        changed: false,
        form: existing,
        version: existing.version || 1,
      };
    }
  }
  const out = await publishVaultForm({
    formsDir,
    registry,
    repo,
    formId: cleanId,
    mode: cleanMode,
    replaceFormId,
    includeParent: Boolean(includeParent),
    actorUserId,
    auditDetails,
  });
  return { changed: true, ...out };
}

/**
 * Idempotently deactivate an active form.
 */
export async function unpublishAgentForm({
  registry,
  repo,
  formId,
  cascade = false,
  actorUserId = null,
}) {
  if (!repo) throw apiError(503, 'Forms repository is not configured', 'no_database');
  if (registry?.syncFromRepo) await registry.syncFromRepo(repo);
  const cleanId = validateFormId(formId);
  const existing = await repo.getVaultForm(cleanId);
  if (existing && !existing.active) {
    return { form: existing, changed: false };
  }
  const out = await setVaultFormActive({
    registry,
    repo,
    formId: cleanId,
    active: false,
    cascade: Boolean(cascade),
    actorUserId,
  });
  return { changed: true, form: out.form, affectedForms: out.affectedForms };
}

/**
 * Enable or disable one-time guest signing links for a single-stage form.
 */
export async function setAgentFormGuestSigning({
  registry,
  repo,
  formId,
  enabled,
  actorUserId = null,
}) {
  if (!repo) throw apiError(503, 'Forms repository is not configured', 'no_database');
  if (registry?.syncFromRepo && !registry.has(formId)) await registry.syncFromRepo(repo);
  const cleanId = validateFormId(formId);
  if (typeof enabled !== 'boolean') {
    throw apiError(400, 'enabled must be a boolean', 'invalid_guest_signing');
  }
  const form = registry.get(cleanId);
  if (enabled && hasStages(form.def)) {
    throw apiError(400, 'Guest signing links are only supported on single-stage forms', 'staged_form_unsupported');
  }
  if (!(await repo.getVaultForm(cleanId))) {
    await repo.upsertForm({
      id: form.def.id,
      title: form.def.title,
      version: form.def.version || 1,
      templateSha256: form.templateSha256,
      origin: registry.isBundled?.(cleanId) ? 'bundled' : 'custom',
      category: form.def.category || DEFAULT_FORM_CATEGORIES[cleanId] || '',
      active: registry.isActive(cleanId),
      status: 'configured',
      guestSigningEnabled: Boolean(form.def.guestSigning),
    });
  }
  const updated = await repo.setFormGuestSigning({
    id: cleanId,
    enabled,
    actorUserId,
  });
  registry.setGuestSigningState?.(cleanId, updated.guestSigningEnabled);
  return { form: updated, guestSigningEnabled: updated.guestSigningEnabled };
}

/** Render a live sample PDF preview for either a supplied `def` or saved form ID. */
export async function previewAgentForm({ formsDir, registry, repo, id, def = null, values = {} }) {
  if (!repo) throw apiError(503, 'Forms repository is not configured', 'no_database');
  if (registry?.syncFromRepo && !registry.has(id)) await registry.syncFromRepo(repo);
  const cleanId = validateFormId(id);
  let targetDef = def;
  if (!targetDef) {
    const loaded = await getBuilderForm({ formsDir, id: cleanId, repo });
    targetDef = loaded.def;
  }
  return previewBuilderForm({
    formsDir,
    id: cleanId,
    def: targetDef,
    values: values || {},
    repo,
  });
}

export async function getAgentFormVersions({ registry, repo, id }) {
  if (!repo) throw apiError(503, 'Forms repository is not configured', 'no_database');
  return listVaultFormVersions({ registry, repo, formId: validateFormId(id) });
}
