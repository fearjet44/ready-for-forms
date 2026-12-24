import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument, PDFTextField, PDFCheckBox, PDFRadioGroup, PDFSignature } from 'pdf-lib';
import { handlerFor } from './handlers.js';
import { hooksFor } from './hooks/index.js';
import { acroNamesOf } from './values.js';
import { serialConfigErrors } from './serial.js';
import { ruleConfigErrors } from './rules.js';
import { formulaConfigErrors } from './formulas.js';
import { linkConfigErrors, linkedChildrenOf, validateRegistryLinks } from './links.js';
import { hasStages, stageConfigErrors, supportsInstances } from './stages.js';
import { resolveStarterPackFormIds } from './packs.js';

export const FIELD_TYPES = new Set(['input', 'calculated']);
export const WIDGETS = new Set(['text', 'multiline', 'date', 'checkbox', 'signature', 'choice', 'radio', 'select', 'integer']);
// acroform: written into a named template field; overlay: drawn at rect; data: captured but not drawn on the template.
export const SOURCES = new Set(['acroform', 'overlay', 'data']);
export const PICK_LIST_SOURCES = Object.freeze(['crew', 'tails']);
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const CELL_REF_RE = /^(?:(?:'(?:[^']|'')+'|[A-Za-z0-9_.-]+)!)?\$?[A-Za-z]{1,3}\$?[1-9]\d*$/;

/** pdf-lib field class each widget must map to when source is "acroform". */
const ACRO_TYPES = {
  text: [PDFTextField],
  multiline: [PDFTextField],
  date: [PDFTextField],
  select: [PDFTextField],
  checkbox: [PDFCheckBox],
  radio: [PDFRadioGroup],
  signature: [PDFSignature, PDFTextField],
};

/**
 * Validate a form definition (forms/<id>/form.json). Throws with every problem
 * found so a broken definition fails loudly at boot instead of at fill time.
 */
export function validateFormDefinition(def, { dirName } = {}) {
  const errors = [];
  if (!def || typeof def !== 'object') throw new Error('Form definition must be an object');
  if (!ID_RE.test(def.id || '')) errors.push(`invalid id "${def.id}"`);
  if (dirName && def.id !== dirName) errors.push(`id "${def.id}" must match directory "${dirName}"`);
  if (!def.title) errors.push('title is required');
  if (!def.template) errors.push('template is required');
  if (def.templateSha256 && !/^[0-9a-f]{64}$/.test(def.templateSha256)) errors.push('templateSha256 must be a hex SHA-256');
  if (!Array.isArray(def.fields)) errors.push('fields must be an array');
  try {
    handlerFor(def);
  } catch (err) {
    errors.push(err.message);
  }
  try {
    hooksFor(def);
  } catch (err) {
    errors.push(err.message);
  }

  const names = new Set();
  for (const [i, f] of (def.fields || []).entries()) {
    const where = `fields[${i}] (${f.name})`;
    if (!f.name || typeof f.name !== 'string') errors.push(`${where}: name is required`);
    if (names.has(f.name)) errors.push(`${where}: duplicate name`);
    names.add(f.name);
    if (!FIELD_TYPES.has(f.type)) errors.push(`${where}: type must be one of ${[...FIELD_TYPES].join(', ')}`);
    if (!WIDGETS.has(f.widget)) errors.push(`${where}: widget must be one of ${[...WIDGETS].join(', ')}`);
    if (!SOURCES.has(f.source)) errors.push(`${where}: source must be one of ${[...SOURCES].join(', ')}`);
    if (f.source === 'overlay' && (!Array.isArray(f.rect) || f.rect.length !== 4 || f.rect.some((n) => typeof n !== 'number'))) {
      errors.push(`${where}: overlay fields need rect [x, y, width, height]`);
    }
    if (['choice', 'radio', 'select'].includes(f.widget) && (!Array.isArray(f.options) || !f.options.length)) {
      errors.push(`${where}: ${f.widget} fields need options`);
    }
    if (f.widget === 'radio' && f.source === 'acroform' && (f.options || []).some((o) => !o.acroValue)) {
      errors.push(`${where}: acroform radio options need acroValue`);
    }
    if (f.widget === 'integer' && [f.min, f.max].some((n) => n !== undefined && !Number.isSafeInteger(n))) {
      errors.push(`${where}: integer min/max must be whole numbers`);
    }
    if (f.circle && ['cx', 'cy', 'rx', 'ry'].some((k) => typeof f.circle[k] !== 'number')) {
      errors.push(`${where}: circle needs numeric cx, cy, rx, ry`);
    }
    if (f.whenChecked !== undefined) {
      if (f.widget !== 'checkbox') errors.push(`${where}: whenChecked is only for checkboxes`);
      for (const target of Object.keys(f.whenChecked || {})) {
        if (!(def.fields || []).some((g) => g.name === target)) errors.push(`${where}: whenChecked target "${target}" is not a field`);
      }
    }
    if (f.cell !== undefined) {
      if (typeof f.cell !== 'string' || !CELL_REF_RE.test(f.cell.trim())) {
        errors.push(`${where}: cell must be a valid A1 cell reference`);
      }
    }
    if (f.pickList !== undefined) {
      if (typeof f.pickList !== 'string' || !PICK_LIST_SOURCES.includes(f.pickList)) {
        errors.push(`${where}: pickList must be one of ${PICK_LIST_SOURCES.join(', ')}`);
      }
      if (f.type !== 'input' || f.widget !== 'text') {
        errors.push(`${where}: pickList is only allowed on input text fields`);
      }
    }
  }
  if (def.signing !== undefined && def.signing !== null && def.signing !== false) {
    const sig = (def.fields || []).find((f) => f.name === def.signing?.field);
    if (!sig || sig.widget !== 'signature') errors.push(`signing.field must name a signature field`);
    if (def.signing?.intent !== undefined && (typeof def.signing.intent !== 'string' || !def.signing.intent.trim())) {
      errors.push('signing.intent must be a non-empty string');
    }
    if (def.signing?.requirePin !== undefined && typeof def.signing.requirePin !== 'boolean') {
      errors.push('signing.requirePin must be a boolean');
    }
  }
  if (def.retainPdf !== undefined && typeof def.retainPdf !== 'boolean') {
    errors.push('retainPdf must be a boolean');
  }
  if (def.guestSigning !== undefined) {
    if (typeof def.guestSigning !== 'boolean') errors.push('guestSigning must be a boolean');
    else if (def.guestSigning && hasStages(def)) errors.push('guestSigning is only supported on single-stage forms');
  }
  if (def.drafts !== undefined) {
    if (typeof def.drafts !== 'boolean') errors.push('drafts must be a boolean');
    else if (def.drafts && hasStages(def)) errors.push('drafts is only for single-stage forms (multi-stage forms always support drafts)');
    else if (def.drafts && def.handler && def.handler !== 'generic') errors.push('drafts require the generic form handler');
  }
  if (def.category !== undefined) {
    if (typeof def.category !== 'string' || def.category.trim().length > 40) {
      errors.push('category must be a string of 40 characters or fewer');
    }
  }
  if (def.carryForward !== undefined) {
    errors.push(...carryForwardConfigErrors(def));
  }
  errors.push(...serialConfigErrors(def));
  errors.push(...stageConfigErrors(def));
  errors.push(...ruleConfigErrors(def));
  errors.push(...formulaConfigErrors(def));
  errors.push(...linkConfigErrors(def));
  if (errors.length) {
    const err = new Error(`Invalid form definition${dirName ? ` in ${dirName}` : ''}:\n  - ${errors.join('\n  - ')}`);
    err.errors = errors;
    throw err;
  }
  return def;
}

function carryForwardConfigErrors(def) {
  const cf = def.carryForward;
  if (!cf || typeof cf !== 'object' || Array.isArray(cf)) {
    return ['carryForward must be an object'];
  }
  const errors = [];
  const byName = new Map((def.fields || []).map((f) => [f.name, f]));
  const scope = typeof cf.scopeField === 'string' ? byName.get(cf.scopeField) : null;
  if (!scope || scope.type !== 'input') {
    errors.push('carryForward.scopeField must name an existing input field');
  }
  if (!cf.fields || typeof cf.fields !== 'object' || Array.isArray(cf.fields) || !Object.keys(cf.fields).length) {
    errors.push('carryForward.fields must be a non-empty object mapping targetField -> sourceField');
  } else {
    for (const [target, source] of Object.entries(cf.fields)) {
      const tField = byName.get(target);
      if (!tField || tField.type !== 'input') {
        errors.push(`carryForward.fields target "${target}" must name an existing input field`);
      }
      const sField = typeof source === 'string' ? byName.get(source) : null;
      if (!sField) {
        errors.push(`carryForward.fields source "${source}" for "${target}" is not a field`);
      }
    }
  }
  return errors;
}

export function compileForm(def, { dir, templatePath, templateBytes, templateSha256 }) {
  return {
    def,
    dir,
    templatePath,
    templateBytes,
    templateSha256,
    handler: handlerFor(def),
    hooks: hooksFor(def),
    fieldsByName: new Map(def.fields.map((f) => [f.name, f])),
  };
}

function loadForm(formsDir, dirName) {
  const dir = path.join(formsDir, dirName);
  const def = JSON.parse(readFileSync(path.join(dir, 'form.json'), 'utf8'));
  validateFormDefinition(def, { dirName });
  const templatePath = path.join(dir, def.template);
  if (!existsSync(templatePath)) throw new Error(`Template not found for ${def.id}: ${templatePath}`);
  const templateBytes = readFileSync(templatePath);
  const templateSha256 = createHash('sha256').update(templateBytes).digest('hex');
  if (def.templateSha256 && def.templateSha256 !== templateSha256) {
    throw new Error(`Template for ${def.id} does not match pinned templateSha256 (got ${templateSha256})`);
  }
  return compileForm(def, { dir, templatePath, templateBytes, templateSha256 });
}

/**
 * Check that every acroform field maps to an existing AcroForm field of a compatible type,
 * and that radio option acroValues exist in the template's radio group.
 */
export async function verifyTemplate(form) {
  const acroFields = form.def.fields.filter((f) => f.source === 'acroform');
  if (!acroFields.length) return;
  const pdfForm = (await PDFDocument.load(form.templateBytes)).getForm();
  const errors = [];
  for (const f of acroFields) {
    for (const name of acroNamesOf(f)) {
      const target = pdfForm.getFieldMaybe(name);
      if (!target) {
        errors.push(`${f.name}: AcroForm field "${name}" not found`);
        continue;
      }
      if (!ACRO_TYPES[f.widget]?.some((T) => target instanceof T)) {
        errors.push(`${f.name}: "${name}" is a ${target.constructor.name}, not usable as ${f.widget}`);
        continue;
      }
      if (f.widget === 'radio') {
        const opts = target.getOptions();
        for (const o of f.options) if (!opts.includes(o.acroValue)) errors.push(`${f.name}: radio option "${o.acroValue}" not in ${name}`);
      }
    }
  }
  if (errors.length) throw new Error(`Template field mapping for ${form.def.id} is wrong:\n  - ${errors.join('\n  - ')}`);
}

function loadDiskForms(formsDir, allowedIds = null) {
  const nextForms = new Map();
  if (!existsSync(formsDir)) return nextForms;
  for (const entry of readdirSync(formsDir).sort()) {
    if (allowedIds && !allowedIds.has(entry)) continue;
    const dir = path.join(formsDir, entry);
    if (!statSync(dir).isDirectory() || !existsSync(path.join(dir, 'form.json'))) continue;
    const form = loadForm(formsDir, entry);
    nextForms.set(form.def.id, form);
  }
  return nextForms;
}

function loadAllForms(formsDir, allowedIds = null) {
  const nextForms = loadDiskForms(formsDir, allowedIds);
  validateRegistryLinks(nextForms);
  return nextForms;
}

/**
 * @param {string} formsDir
 * @param {{ starterPacks?: string[] | null }} [options] `starterPacks` (e.g. from
 * `loadConfig().starterPacks`) filters which bundled forms load from disk and seed on
 * fresh workspaces (Issue #84). Omitted/null keeps the current behavior: every valid
 * form dir in `formsDir` loads. Forms already persisted in the database are always
 * preserved regardless of the pack selection.
 */
export function loadRegistry(formsDir, { starterPacks = null } = {}) {
  const resolvedFormsDir = path.resolve(formsDir);
  const allowedDiskIds = starterPacks == null ? null : resolveStarterPackFormIds(resolvedFormsDir, starterPacks);
  let forms = loadAllForms(resolvedFormsDir, allowedDiskIds);
  let bundledIds = new Set(forms.keys());
  let activeForms = new Map();
  let formMeta = new Map();

  const metaFor = (id) => {
    const stored = formMeta.get(id);
    if (stored) return stored;
    const form = forms.get(id);
    return {
      origin: bundledIds.has(id) ? 'bundled' : 'custom',
      category: form?.def?.category || '',
      active: activeForms.has(id) ? activeForms.get(id) : true,
      hasDbOverride: false,
      serialConfig: null,
      guestSigningEnabled: Boolean(form?.def?.guestSigning),
      copiedFromFormId: null,
      copiedFromVersion: null,
    };
  };

  let lastRepoFingerprint = null;
  let pendingHydration = null;

  function computeRepoFingerprint(rows) {
    return rows
      .map((r) =>
        [
          r.id,
          r.version,
          r.templateSha256,
          r.origin,
          r.category,
          r.active ? 1 : 0,
          r.status,
          r.hasDefinition ? 1 : 0,
          r.hasTemplatePdf ? 1 : 0,
          r.guestSigningEnabled ? 1 : 0,
          r.copiedFromFormId || '',
          r.copiedFromVersion ?? '',
          r.updatedAt || '',
          r.activatedAt || '',
          JSON.stringify(r.serialConfig ?? null),
        ].join('|'),
      )
      .sort()
      .join('\n');
  }

  async function hydrateFromRepo(repo, preloadedRows = null) {
    if (!repo) {
      forms = loadAllForms(resolvedFormsDir, allowedDiskIds);
      bundledIds = new Set(forms.keys());
      lastRepoFingerprint = null;
      return [...forms.keys()];
    }
    if (pendingHydration) return pendingHydration;
    pendingHydration = (async () => {
      const diskForms = loadDiskForms(resolvedFormsDir, allowedDiskIds);
      const nextForms = new Map(diskForms);
      const nextActive = new Map();
      const nextMeta = new Map();

      for (const [id, form] of diskForms.entries()) {
        nextActive.set(id, true);
        nextMeta.set(id, {
          origin: bundledIds.has(id) ? 'bundled' : 'custom',
          category: form.def.category || '',
          active: true,
          hasDbOverride: false,
          serialConfig: null,
          guestSigningEnabled: Boolean(form.def.guestSigning),
          copiedFromFormId: null,
          copiedFromVersion: null,
        });
      }

      const rows = preloadedRows || (await repo.listForms());
      for (const row of rows) {
        nextActive.set(row.id, Boolean(row.active));
        let existingDisk = diskForms.get(row.id);
        if (!existingDisk && row.status === 'configured' && !(row.hasDefinition && row.hasTemplatePdf)
            && existsSync(path.join(resolvedFormsDir, row.id, 'form.json'))) {
          // Starter-pack filtering (Issue #84) can exclude a bundled form from diskForms,
          // but any form already persisted in the database (with or without a partial DB
          // override) must always be preserved and loaded, even after STARTER_PACK='none'.
          try {
            existingDisk = loadForm(resolvedFormsDir, row.id);
            if (!row.hasDefinition && !row.hasTemplatePdf) nextForms.set(row.id, existingDisk);
          } catch {
            existingDisk = null;
          }
        }
        if (row.status === 'configured' && (row.hasDefinition || row.hasTemplatePdf)) {
          const bundle = await repo.getFormBundle(row.id);
          const def = bundle?.definition || existingDisk?.def || null;
          const templateBytes = bundle?.templatePdf || existingDisk?.templateBytes || null;
          if (def && templateBytes) {
            validateFormDefinition(def, { dirName: row.id });
            const templateSha256 = createHash('sha256').update(templateBytes).digest('hex');
            if (def.templateSha256 && def.templateSha256 !== templateSha256) {
              throw new Error(`DB template for ${row.id} does not match pinned templateSha256 (got ${templateSha256})`);
            }
            const dir = path.join(resolvedFormsDir, row.id);
            const compiled = compileForm(def, {
              dir,
              templatePath: path.join(dir, def.template),
              templateBytes,
              templateSha256,
            });
            nextForms.set(row.id, compiled);
          }
        }
        const loadedDef = nextForms.get(row.id)?.def;
        nextMeta.set(row.id, {
          origin: row.origin || (bundledIds.has(row.id) ? 'bundled' : 'custom'),
          category: row.category || loadedDef?.category || '',
          active: Boolean(row.active),
          hasDbOverride: Boolean(row.hasDefinition || row.hasTemplatePdf),
          serialConfig: row.serialConfig ?? null,
          guestSigningEnabled: Boolean(row.guestSigningEnabled) && !hasStages(loadedDef || {}),
          copiedFromFormId: row.copiedFromFormId ?? null,
          copiedFromVersion: row.copiedFromVersion ?? null,
        });
      }

      const sorted = new Map([...nextForms.entries()].sort(([a], [b]) => a.localeCompare(b)));
      validateRegistryLinks(sorted);
      forms = sorted;
      activeForms = nextActive;
      formMeta = nextMeta;
      lastRepoFingerprint = computeRepoFingerprint(rows);
      return [...forms.keys()];
    })();
    try {
      return await pendingHydration;
    } finally {
      pendingHydration = null;
    }
  }

  /**
   * Lightweight check for out-of-band DB form imports (e.g. `operator import-form`).
   * Compares a cheap metadata fingerprint of `repo.listForms()` and only re-hydrates
   * full templates/definitions when the DB catalog actually changed.
   */
  async function syncFromRepo(repo) {
    if (!repo) return false;
    const rows = await repo.listForms();
    const fp = computeRepoFingerprint(rows);
    if (fp === lastRepoFingerprint) return false;
    await hydrateFromRepo(repo, rows);
    return true;
  }

  return {
    formsDir: resolvedFormsDir,
    reload() {
      const next = loadAllForms(resolvedFormsDir, allowedDiskIds);
      bundledIds = new Set(next.keys());
      forms = next;
      return [...forms.keys()];
    },
    hydrateFromRepo,
    reloadFromRepo: hydrateFromRepo,
    syncFromRepo,
    has: (id) => forms.has(id),
    get(id) {
      const form = forms.get(id);
      if (!form) {
        const err = new Error(`Unknown form "${id}"`);
        err.status = 404;
        throw err;
      }
      return form;
    },
    ids: () => [...forms.keys()],
    isActive: (id) => (activeForms.has(id) ? activeForms.get(id) : true),
    isGuestSigningEnabled(id) {
      const form = forms.get(id);
      if (!form || hasStages(form.def)) return false;
      const meta = metaFor(id);
      return Boolean(meta.guestSigningEnabled);
    },
    isBundled: (id) => bundledIds.has(id),
    getMeta: metaFor,
    setActiveState(id, active) {
      const flag = Boolean(active);
      activeForms.set(id, flag);
      const prev = formMeta.get(id);
      if (prev) formMeta.set(id, { ...prev, active: flag });
    },
    setGuestSigningState(id, enabled) {
      const form = forms.get(id);
      const flag = Boolean(enabled) && Boolean(form && !hasStages(form.def));
      const prev = metaFor(id);
      formMeta.set(id, { ...prev, guestSigningEnabled: flag });
    },
    setMetaSerialConfig(id, serialConfig) {
      const prev = formMeta.get(id);
      if (prev) formMeta.set(id, { ...prev, serialConfig });
    },
    linkedChildren: (id) => linkedChildrenOf(forms, id),
    verifyTemplates: async () => {
      for (const form of forms.values()) await verifyTemplate(form);
    },
    list: ({ includeInactive = false } = {}) =>
      [...forms.values()]
        .filter(({ def }) => includeInactive || (activeForms.has(def.id) ? activeForms.get(def.id) : true))
        .map(({ def, templateSha256 }) => {
          const meta = metaFor(def.id);
          return {
            id: def.id,
            title: def.title,
            description: def.description || '',
            version: def.version || 1,
            fieldCount: def.fields.length,
            stageCount: hasStages(def) ? def.stages.length : 1,
            drafts: supportsInstances(def),
            active: meta.active,
            guestSigningEnabled: Boolean(meta.guestSigningEnabled) && !hasStages(def),
            guestSigningSupported: !hasStages(def),
            origin: meta.origin,
            category: meta.category,
            copiedFromFormId: meta.copiedFromFormId ?? null,
            copiedFromVersion: meta.copiedFromVersion ?? null,
            link: def.link
              ? {
                  parentForm: def.link.parentForm,
                  cardinality: def.link.cardinality || 'many',
                  serialMode: def.link.serialMode || 'inherit',
                  autoCreateParent: Boolean(def.link.autoCreateParent),
                }
              : null,
            linkedForms: linkedChildrenOf(forms, def.id),
            templateSha256,
            ui: def.ui || `/fill.html?form=${encodeURIComponent(def.id)}`,
          };
        }),
  };
}

/**
 * Resolve a form definition + template PDF for either the live active version
 * or an immutable historical snapshot stored in `form_versions`.
 */
export async function resolveFormVersion({ registry, repo = null, formId, version = null }) {
  const cleanId = String(formId ?? '').trim().toLowerCase();
  if (version === null || version === undefined || version === '') {
    return registry.get(cleanId);
  }
  const ver = Number(version);
  if (!Number.isInteger(ver) || ver < 1) {
    throw Object.assign(new Error(`Invalid form version "${version}"`), {
      status: 400,
      code: 'invalid_form_version',
      expose: true,
    });
  }
  if (registry.has(cleanId)) {
    const current = registry.get(cleanId);
    if ((current.def.version || 1) === ver) return current;
  }
  const snap = repo ? await repo.getFormVersion(cleanId, ver) : null;
  if (!snap || !snap.definition || !snap.templatePdf) {
    throw Object.assign(new Error(`Version v${ver} of form "${cleanId}" was not found`), {
      status: 404,
      code: 'form_version_not_found',
      expose: true,
    });
  }
  const dir = path.join(registry.formsDir, cleanId);
  return compileForm(snap.definition, {
    dir,
    templatePath: path.join(dir, snap.definition.template || 'template.pdf'),
    templateBytes: snap.templatePdf,
    templateSha256: snap.templateSha256,
  });
}
