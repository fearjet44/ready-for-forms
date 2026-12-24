import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { fillPdf } from '../pdf/fill.js';
import { extractAcroFields } from '../pdf/inspect.js';
import { stampSerial } from '../pdf/stamp.js';
import { evaluateFormFormulas } from './formulas.js';
import { validateRegistryLinks } from './links.js';
import { resolveStarterPackFormIds } from './packs.js';
import { validateFormDefinition, verifyTemplate } from './registry.js';
import { resolveEffectiveSigning } from './signing.js';
import { formatFormJson } from './xlsx-import.js';

export const MAX_TEMPLATE_BYTES = 15 * 1024 * 1024;
export const FORM_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TEMPLATE_NAME_RE = /^[A-Za-z0-9._-]+\.pdf$/i;

const round1 = (n) => Math.round(Number(n) * 10) / 10;
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

function badRequest(message, { code = 'invalid_request', errors } = {}) {
  return Object.assign(new Error(message), {
    status: 400,
    code,
    ...(errors ? { errors } : {}),
    expose: true,
  });
}

function notFound(message, code = 'not_found') {
  return Object.assign(new Error(message), { status: 404, code, expose: true });
}

function conflict(message, code = 'form_exists') {
  return Object.assign(new Error(message), { status: 409, code, expose: true });
}

export function titleizeFormId(id) {
  return String(id || '')
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export function validateFormId(id) {
  const clean = typeof id === 'string' ? id.trim() : '';
  if (!FORM_ID_RE.test(clean)) {
    throw badRequest('Form ID must be 1–64 lowercase letters, digits, or hyphens (starting with a letter or digit)', {
      code: 'invalid_form_id',
    });
  }
  return clean;
}

export function safeFormDir(formsDir, id) {
  const cleanId = validateFormId(id);
  const root = path.resolve(formsDir);
  const dir = path.resolve(root, cleanId);
  if (!dir.startsWith(root + path.sep)) {
    throw badRequest('Invalid form directory path', { code: 'invalid_form_id' });
  }
  return { id: cleanId, root, dir };
}

export function safeTemplateFilename(name = 'template.pdf') {
  const clean = typeof name === 'string' ? name.trim() : '';
  if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..') || !TEMPLATE_NAME_RE.test(clean)) {
    throw badRequest('Template filename must be a plain .pdf filename (no paths)', { code: 'invalid_template_name' });
  }
  return clean;
}

async function writeFileAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmp = path.join(dir, `.${base}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  await writeFile(tmp, data);
  try {
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function isDir(p) {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(p) {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

/**
 * Inspect and validate a PDF buffer, returning SHA-256, page sizes (PDF points),
 * and any existing AcroForm fields.
 */
export async function inspectTemplatePdf(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || '');
  if (!buf.length) {
    throw badRequest('Template PDF is empty', { code: 'invalid_pdf' });
  }
  if (buf.length > MAX_TEMPLATE_BYTES) {
    throw Object.assign(new Error('Template PDF exceeds 15 MB limit'), { status: 413, code: 'too_large', expose: true });
  }
  if (!buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw badRequest('Uploaded file is not a valid PDF (%PDF- header missing)', { code: 'invalid_pdf' });
  }

  let doc;
  try {
    doc = await PDFDocument.load(buf);
  } catch (err) {
    throw badRequest(`Cannot parse PDF template: ${err.message}`, { code: 'invalid_pdf' });
  }

  const pdfPages = doc.getPages();
  if (!pdfPages.length) {
    throw badRequest('PDF template must contain at least one page', { code: 'invalid_pdf' });
  }
  const pages = pdfPages.map((p, index) => {
    const { width, height } = p.getSize();
    return { index, width: round1(width), height: round1(height) };
  });

  const acro = await extractAcroFields(buf);
  return {
    sha256: sha256Hex(buf),
    pageCount: pages.length,
    pages,
    hasAcroForm: acro.hasAcroForm,
    acroFieldCount: acro.fields.length,
    acroFields: acro.fields,
  };
}

/** Build a valid starter `form.json` skeleton for a newly uploaded or staged PDF template. */
export function createStarterFormDef({ id, title, template = 'template.pdf', templateSha256, acroFieldCount = 0 }) {
  const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : titleizeFormId(id);
  return {
    id,
    title: cleanTitle,
    description: '',
    version: 1,
    template,
    templateSha256,
    flatten: true,
    retainPdf: true,
    drafts: false,
    acroForm: {
      fieldCount: acroFieldCount,
    },
    email: {
      subject: `${cleanTitle} - {serial}`,
      body: `Attached is completed ${cleanTitle}.`,
      filename: `${id}.pdf`,
    },
    sections: [{ id: 'general', title: 'General' }],
    fields: [],
  };
}

/** Validate overlay geometry & serial stamp bounds against the loaded PDF template page sizes. */
export function validateOverlayGeometry(def, templateInfo) {
  const errors = [];
  const pageCount = templateInfo?.pageCount || 1;
  const checkRect = (rect, where) => {
    if (!Array.isArray(rect) || rect.length !== 4 || rect.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
      errors.push(`${where}: rect must be 4 finite numbers [x, y, w, h]`);
      return;
    }
    if (rect[2] <= 0 || rect[3] <= 0) {
      errors.push(`${where}: rect width and height must be positive`);
    }
  };
  const checkPage = (page, where) => {
    const p = page === undefined ? 0 : page;
    if (!Number.isInteger(p) || p < 0 || p >= pageCount) {
      errors.push(`${where}: page ${p} is out of range (0–${pageCount - 1})`);
    }
  };

  for (const [i, f] of (def?.fields || []).entries()) {
    const where = `fields[${i}] (${f?.name || 'unnamed'})`;
    if (f?.source === 'overlay') {
      checkPage(f.page, where);
      checkRect(f.rect, where);
      if (f.circle) {
        const { cx, cy, rx, ry } = f.circle;
        if ([cx, cy, rx, ry].some((n) => typeof n !== 'number' || !Number.isFinite(n)) || rx <= 0 || ry <= 0) {
          errors.push(`${where}: circle needs finite cx, cy and positive rx, ry`);
        }
      }
      if (f.widget === 'choice' && Array.isArray(f.options)) {
        for (const [oi, o] of f.options.entries()) {
          if (typeof o?.value !== 'string' || !o.value.trim()) {
            errors.push(`${where}: option[${oi}] value must be a non-empty string`);
          }
          const hasAnyCoord = o && ['cx', 'cy', 'rx', 'ry'].some((k) => o[k] !== undefined);
          if (hasAnyCoord) {
            const rx = o.rx === undefined ? 6 : o.rx;
            const ry = o.ry === undefined ? 5 : o.ry;
            if (
              typeof o.cx !== 'number' ||
              !Number.isFinite(o.cx) ||
              typeof o.cy !== 'number' ||
              !Number.isFinite(o.cy) ||
              typeof rx !== 'number' ||
              !Number.isFinite(rx) ||
              rx <= 0 ||
              typeof ry !== 'number' ||
              !Number.isFinite(ry) ||
              ry <= 0
            ) {
              errors.push(`${where}: option "${o?.value || oi}" needs finite cx, cy and positive rx, ry`);
            }
          }
        }
      }
    }
  }

  if (def?.serial?.stamp) {
    checkPage(def.serial.stamp.page, 'serial.stamp');
    checkRect(def.serial.stamp.rect, 'serial.stamp');
  }
  return errors;
}

export async function mirrorDirAndWrite(dir, files, { ignoreReadOnly = false } = {}) {
  try {
    await mkdir(dir, { recursive: true });
    for (const [name, data] of files) {
      await writeFileAtomic(path.join(dir, name), data);
    }
    return true;
  } catch (err) {
    if (ignoreReadOnly && (err.code === 'EACCES' || err.code === 'EROFS' || err.code === 'EPERM')) {
      return false;
    }
    throw err;
  }
}

export async function removeDraftDiskMirror(formsDir, draftId) {
  if (!formsDir || !draftId) return false;
  try {
    const { dir } = safeFormDir(formsDir, draftId);
    await rm(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

async function resolveDiskSource(dir, id) {
  if (!(await isDir(dir))) return null;
  const jsonPath = path.join(dir, 'form.json');
  if (await isFile(jsonPath)) {
    let def;
    try {
      def = JSON.parse(await readFile(jsonPath, 'utf8'));
    } catch (err) {
      throw badRequest(`Cannot parse forms/${id}/form.json: ${err.message}`, { code: 'invalid_form_json' });
    }
    const templateName = safeTemplateFilename(def.template || 'template.pdf');
    const templatePath = path.join(dir, templateName);
    const hasTemplate = await isFile(templatePath);
    return {
      status: 'configured',
      jsonPath,
      def,
      templateName,
      templatePath: hasTemplate ? templatePath : null,
      templateBytes: hasTemplate ? await readFile(templatePath) : null,
    };
  }
  const templateName = 'template.pdf';
  const templatePath = path.join(dir, templateName);
  if (await isFile(templatePath)) {
    return {
      status: 'staged',
      jsonPath,
      def: null,
      templateName,
      templatePath,
      templateBytes: await readFile(templatePath),
    };
  }
  return null;
}

async function readDiskConfiguredSummary(root, id) {
  const dir = path.join(root, id);
  const jsonPath = path.join(dir, 'form.json');
  try {
    const def = JSON.parse(await readFile(jsonPath, 'utf8'));
    const fields = Array.isArray(def.fields) ? def.fields : [];
    let templateSha256 = def.templateSha256 || null;
    if (!templateSha256 && def.template) {
      const tPath = path.join(dir, path.basename(def.template));
      if (await isFile(tPath)) templateSha256 = sha256Hex(await readFile(tPath));
    }
    return {
      id,
      status: 'configured',
      origin: 'bundled',
      active: true,
      version: Number(def.version) || 1,
      copiedFromFormId: null,
      copiedFromVersion: null,
      title: def.title || titleizeFormId(id),
      description: def.description || '',
      template: def.template || 'template.pdf',
      templateSha256,
      fieldCount: fields.length,
      overlayFieldCount: fields.filter((f) => f.source === 'overlay').length,
      acroFieldCount: fields.filter((f) => f.source === 'acroform').length,
      hasStamp: Boolean(def.serial?.stamp?.rect),
    };
  } catch (err) {
    return {
      id,
      status: 'invalid',
      origin: 'bundled',
      active: false,
      title: titleizeFormId(id),
      description: err.message,
      template: 'template.pdf',
      templateSha256: null,
      fieldCount: 0,
      overlayFieldCount: 0,
      acroFieldCount: 0,
      hasStamp: false,
    };
  }
}

/** List both configured and staged forms, merging DB Vault persistence with disk forms. */
export async function listBuilderForms({ formsDir, repo = null, starterPacks = null }) {
  const byId = new Map();
  const root = path.resolve(formsDir);
  const allowedDiskIds = starterPacks == null ? null : resolveStarterPackFormIds(root, starterPacks);
  if (await isDir(root)) {
    const entries = (await readdir(root)).sort();
    for (const id of entries) {
      if (!FORM_ID_RE.test(id)) continue;
      const dir = path.join(root, id);
      if (!(await isDir(dir))) continue;
      const jsonPath = path.join(dir, 'form.json');
      if (await isFile(jsonPath)) {
        if (allowedDiskIds && !allowedDiskIds.has(id)) continue;
        byId.set(id, await readDiskConfiguredSummary(root, id));
        continue;
      }

      const stagedPdf = path.join(dir, 'template.pdf');
      if (await isFile(stagedPdf)) {
        const bytes = await readFile(stagedPdf);
        byId.set(id, {
          id,
          status: 'staged',
          origin: 'custom',
          active: false,
          version: 1,
          copiedFromFormId: null,
          copiedFromVersion: null,
          title: titleizeFormId(id),
          description: '',
          template: 'template.pdf',
          templateSha256: sha256Hex(bytes),
          fieldCount: 0,
          overlayFieldCount: 0,
          acroFieldCount: 0,
          hasStamp: false,
        });
      }
    }
  }

  if (repo) {
    const dbRows = await repo.listForms();
    for (const row of dbRows) {
      const prev = byId.get(row.id);
      if (row.hasDefinition) {
        const bundle = await repo.getFormBundle(row.id);
        const def = bundle?.definition;
        const fields = Array.isArray(def?.fields) ? def.fields : [];
        byId.set(row.id, {
          id: row.id,
          status: row.status,
          origin: row.origin,
          active: row.active,
          version: Number(row.version) || 1,
          copiedFromFormId: row.copiedFromFormId ?? null,
          copiedFromVersion: row.copiedFromVersion ?? null,
          title: def?.title || row.title || titleizeFormId(row.id),
          description: def?.description || '',
          template: def?.template || 'template.pdf',
          templateSha256: row.templateSha256,
          fieldCount: fields.length,
          overlayFieldCount: fields.filter((f) => f.source === 'overlay').length,
          acroFieldCount: fields.filter((f) => f.source === 'acroform').length,
          hasStamp: Boolean(def?.serial?.stamp?.rect),
        });
      } else if (row.status === 'staged') {
        byId.set(row.id, {
          id: row.id,
          status: 'staged',
          origin: row.origin || 'custom',
          active: false,
          version: Number(row.version) || 1,
          copiedFromFormId: row.copiedFromFormId ?? null,
          copiedFromVersion: row.copiedFromVersion ?? null,
          title: row.title || titleizeFormId(row.id),
          description: '',
          template: 'template.pdf',
          templateSha256: row.templateSha256,
          fieldCount: 0,
          overlayFieldCount: 0,
          acroFieldCount: 0,
          hasStamp: false,
        });
      } else {
        const diskSummary =
          prev ||
          ((await isFile(path.join(root, row.id, 'form.json')))
            ? await readDiskConfiguredSummary(root, row.id)
            : null);
        if (diskSummary) {
          byId.set(row.id, {
            ...diskSummary,
            origin: row.origin || diskSummary.origin,
            active: row.active,
            version: Number(row.version) || diskSummary.version || 1,
            copiedFromFormId: row.copiedFromFormId ?? null,
            copiedFromVersion: row.copiedFromVersion ?? null,
            templateSha256: row.templateSha256 || diskSummary.templateSha256,
          });
        }
      }
    }
  }

  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function loadResolvedBuilderSource({ formsDir, id, repo = null }) {
  const { id: cleanId, dir } = safeFormDir(formsDir, id);
  const [bundle, disk] = await Promise.all([
    repo ? repo.getFormBundle(cleanId) : null,
    resolveDiskSource(dir, cleanId),
  ]);
  if (!bundle && !disk) {
    throw notFound(`Form "${cleanId}" not found`, 'form_not_found');
  }
  const def = bundle?.definition || disk?.def || null;
  const templateBytes = bundle?.templatePdf || disk?.templateBytes || null;
  if (!templateBytes) {
    throw notFound(`Template PDF not found for form "${cleanId}"`, 'template_not_found');
  }
  const templateName = safeTemplateFilename(def?.template || disk?.templateName || 'template.pdf');
  const status = def ? 'configured' : bundle?.status || disk?.status || 'staged';
  return {
    id: cleanId,
    dir,
    jsonPath: path.join(dir, 'form.json'),
    templatePath: path.join(dir, templateName),
    templateName,
    templateBytes,
    def,
    status,
    origin: bundle?.origin || (disk?.def ? 'bundled' : 'custom'),
    active: bundle ? bundle.active : Boolean(disk?.def),
    version: Number(def?.version || bundle?.version || 1),
    copiedFromFormId: bundle?.copiedFromFormId ?? null,
    copiedFromVersion: bundle?.copiedFromVersion ?? null,
    title: def?.title || bundle?.title || titleizeFormId(cleanId),
  };
}

/** Load one configured or staged form together with PDF template geometry and AcroForm fields. */
export async function getBuilderForm({ formsDir, id, repo = null }) {
  const resolved = await loadResolvedBuilderSource({ formsDir, id, repo });
  const templateInfo = await inspectTemplatePdf(resolved.templateBytes);
  const def =
    resolved.def ||
    createStarterFormDef({
      id: resolved.id,
      title: resolved.title,
      template: resolved.templateName,
      templateSha256: templateInfo.sha256,
      acroFieldCount: templateInfo.acroFieldCount,
    });
  return {
    id: resolved.id,
    status: resolved.status,
    origin: resolved.origin,
    active: resolved.active,
    version: resolved.version,
    readOnly: Boolean(resolved.active),
    copiedFromFormId: resolved.copiedFromFormId,
    copiedFromVersion: resolved.copiedFromVersion,
    def,
    templateInfo,
  };
}

/** Load an immutable historical version snapshot (read-only) for the Builder view. */
export async function getBuilderFormVersion({ formsDir, id, version, repo = null }) {
  const { id: cleanId } = safeFormDir(formsDir, id);
  const ver = Number(version);
  if (!Number.isInteger(ver) || ver < 1) {
    throw badRequest(`Invalid form version "${version}"`, { code: 'invalid_form_version' });
  }
  const snap = repo ? await repo.getFormVersion(cleanId, ver) : null;
  if (snap && snap.definition && snap.templatePdf) {
    const templateInfo = await inspectTemplatePdf(snap.templatePdf);
    return {
      id: cleanId,
      version: ver,
      status: snap.status,
      origin: 'custom',
      active: snap.status === 'active',
      readOnly: true,
      def: snap.definition,
      templateInfo,
      templateBytes: snap.templatePdf,
    };
  }
  const resolved = await loadResolvedBuilderSource({ formsDir, id: cleanId, repo });
  if (resolved.def && (resolved.def.version || 1) === ver) {
    const templateInfo = await inspectTemplatePdf(resolved.templateBytes);
    return {
      id: resolved.id,
      version: ver,
      status: resolved.active ? 'active' : 'inactive',
      origin: resolved.origin,
      active: resolved.active,
      readOnly: true,
      def: resolved.def,
      templateInfo,
      templateBytes: resolved.templateBytes,
    };
  }
  throw notFound(`Version v${ver} of form "${cleanId}" not found`, 'form_version_not_found');
}

/** Read raw template PDF bytes for rendering inside the builder canvas. */
export async function getBuilderTemplatePdf({ formsDir, id, repo = null }) {
  const resolved = await loadResolvedBuilderSource({ formsDir, id, repo });
  return { bytes: resolved.templateBytes, filename: `${resolved.id}-blank.pdf` };
}

export const BLANK_PAGE_SIZES = Object.freeze({
  letter: Object.freeze([612, 792]),
  legal: Object.freeze([612, 1008]),
  a4: Object.freeze([595.28, 841.89]),
});

/** Generate a clean blank PDF template (Letter, Legal, or A4; portrait or landscape; 1–10 pages). */
export async function generateBlankTemplatePdf({
  pageSize = 'letter',
  orientation = 'portrait',
  pages = 1,
  title = '',
  includeHeader = true,
} = {}) {
  const sizeKey = String(pageSize || 'letter').trim().toLowerCase();
  const baseDims = BLANK_PAGE_SIZES[sizeKey];
  if (!baseDims) {
    throw badRequest(`Page size must be one of: ${Object.keys(BLANK_PAGE_SIZES).join(', ')}`, {
      code: 'invalid_page_size',
    });
  }
  const orient = String(orientation || 'portrait').trim().toLowerCase();
  if (orient !== 'portrait' && orient !== 'landscape') {
    throw badRequest('Orientation must be portrait or landscape', { code: 'invalid_orientation' });
  }
  const pageCount = Number(pages ?? 1);
  if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > 10) {
    throw badRequest('Page count must be a whole number from 1 to 10', { code: 'invalid_page_count' });
  }

  const [w, h] = orient === 'landscape' ? [baseDims[1], baseDims[0]] : baseDims;
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = includeHeader && String(title || '').trim() ? await doc.embedFont(StandardFonts.HelveticaBold) : null;
  const cleanTitle = String(title || '').trim().slice(0, 120);

  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([w, h]);
    if (i === 0 && font && cleanTitle) {
      const margin = 48;
      const fontSize = 16;
      const y = h - 56;
      page.drawText(cleanTitle, {
        x: margin,
        y,
        size: fontSize,
        font,
        color: rgb(0.08, 0.13, 0.2),
      });
      page.drawLine({
        start: { x: margin, y: y - 10 },
        end: { x: w - margin, y: y - 10 },
        thickness: 0.75,
        color: rgb(0.75, 0.8, 0.87),
      });
    }
  }
  return Buffer.from(await doc.save());
}

/** Create a new staged form directly from a generated blank PDF page (no upload required). */
export async function createBlankStagedForm({
  formsDir,
  id,
  title = '',
  category = 'Custom',
  pageSize = 'letter',
  orientation = 'portrait',
  pages = 1,
  includeHeader = true,
  repo = null,
  actorUserId = null,
}) {
  const cleanId = validateFormId(id);
  const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : titleizeFormId(cleanId);
  const bytes = await generateBlankTemplatePdf({
    pageSize,
    orientation,
    pages,
    title: cleanTitle,
    includeHeader: includeHeader !== false,
  });
  return createStagedForm({
    formsDir,
    id: cleanId,
    bytes,
    title: cleanTitle,
    category,
    repo,
    actorUserId,
  });
}

/** Upload a new blank template PDF into the Forms Vault (and mirror to disk when writable) as a staged form. */
export async function createStagedForm({ formsDir, id, bytes, title = '', category = 'Custom', repo = null, actorUserId = null }) {
  const { id: cleanId, dir } = safeFormDir(formsDir, id);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || '');
  const templateInfo = await inspectTemplatePdf(buf);

  if (repo && (await repo.getVaultForm(cleanId))) {
    throw conflict(`Form "${cleanId}" already exists`, 'form_exists');
  }
  if (await isDir(dir)) {
    throw conflict(`Form "${cleanId}" already exists`, 'form_exists');
  }

  const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : titleizeFormId(cleanId);

  if (repo) {
    await repo.saveVaultForm({
      id: cleanId,
      title: cleanTitle,
      version: 1,
      templateSha256: templateInfo.sha256,
      origin: 'custom',
      category: category || 'Custom',
      status: 'staged',
      active: false,
      setActive: false,
      definition: null,
      templatePdf: buf,
    });
    await mirrorDirAndWrite(dir, [['template.pdf', buf]], { ignoreReadOnly: true });
    if (repo.appendAudit) {
      await repo.appendAudit({
        actorUserId,
        action: 'form.template_uploaded',
        entityType: 'form',
        entityId: cleanId,
        details: {
          sha256: templateInfo.sha256,
          pageCount: templateInfo.pageCount,
          acroFieldCount: templateInfo.acroFieldCount,
        },
      });
    }
  } else {
    try {
      await mkdir(dir, { recursive: false });
    } catch (err) {
      if (err.code === 'EEXIST') throw conflict(`Form "${cleanId}" already exists`, 'form_exists');
      throw err;
    }
    try {
      await writeFileAtomic(path.join(dir, 'template.pdf'), buf);
    } catch (err) {
      await unlink(path.join(dir, 'template.pdf')).catch(() => {});
      throw err;
    }
  }

  const out = await getBuilderForm({ formsDir, id: cleanId, repo });
  if (typeof title === 'string' && title.trim()) {
    out.def.title = title.trim();
    out.def.email = {
      subject: `${out.def.title} - {serial}`,
      body: `Attached is completed ${out.def.title}.`,
      filename: `${cleanId}.pdf`,
    };
  }
  return out;
}

/** Replace an existing form's blank PDF template, re-pinning templateSha256 in DB and mirroring to disk. */
export async function replaceFormTemplate({ formsDir, registry = null, id, bytes, repo = null, actorUserId = null }) {
  const resolved = await loadResolvedBuilderSource({ formsDir, id, repo });
  const isCurrentlyActive = repo
    ? Boolean(resolved.active)
    : Boolean(registry?.has?.(resolved.id) ? registry.isActive(resolved.id) : resolved.active);
  if (isCurrentlyActive) {
    throw conflict(
      'Active forms are read-only. Make a copy in the Forms Vault to edit and publish a new version.',
      'form_active_readonly',
    );
  }
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || '');
  const templateInfo = await inspectTemplatePdf(buf);

  if (resolved.def) {
    try {
      await verifyTemplate({ def: resolved.def, templateBytes: buf });
    } catch (err) {
      throw badRequest(err.message, { code: 'template_mismatch' });
    }
  }

  let nextDef = null;
  if (resolved.def) {
    nextDef = structuredClone(resolved.def);
    nextDef.templateSha256 = templateInfo.sha256;
    if (nextDef.acroForm && typeof nextDef.acroForm === 'object') {
      nextDef.acroForm.fieldCount = templateInfo.acroFieldCount;
    }
  }

  if (repo) {
    await repo.saveVaultForm({
      id: resolved.id,
      title: nextDef?.title || resolved.title,
      version: nextDef?.version || 1,
      templateSha256: templateInfo.sha256,
      origin: resolved.origin,
      category: nextDef?.category || '',
      status: nextDef ? 'configured' : 'staged',
      active: resolved.active,
      definition: nextDef,
      templatePdf: buf,
    });
    const diskFiles = [[resolved.templateName, buf]];
    if (nextDef) diskFiles.push(['form.json', formatFormJson(nextDef)]);
    await mirrorDirAndWrite(resolved.dir, diskFiles, { ignoreReadOnly: true });
    if (registry?.reloadFromRepo) await registry.reloadFromRepo(repo);
    else registry?.reload?.();
  } else {
    await writeFileAtomic(resolved.templatePath, buf);
    if (nextDef) await writeFileAtomic(resolved.jsonPath, formatFormJson(nextDef));
    registry?.reload?.();
  }

  if (repo?.appendAudit) {
    await repo.appendAudit({
      actorUserId,
      action: 'form.template_replaced',
      entityType: 'form',
      entityId: resolved.id,
      details: {
        sha256: templateInfo.sha256,
        pageCount: templateInfo.pageCount,
        acroFieldCount: templateInfo.acroFieldCount,
      },
    });
  }

  return getBuilderForm({ formsDir, id: resolved.id, repo });
}

export function validateAndPinCandidate({ id, candidate, templateInfo }) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw badRequest('Form definition must be an object', { code: 'invalid_form_definition' });
  }
  const cloned = structuredClone(candidate);
  cloned.id = id;
  cloned.template = safeTemplateFilename(cloned.template || 'template.pdf');
  cloned.templateSha256 = templateInfo.sha256;
  if (cloned.signing === undefined) {
    const inferredSigning = resolveEffectiveSigning(cloned);
    if (inferredSigning) cloned.signing = inferredSigning;
  }

  try {
    validateFormDefinition(cloned, { dirName: id });
  } catch (err) {
    throw badRequest(err.message, { code: 'invalid_form_definition', errors: err.errors || [err.message] });
  }

  const geomErrors = validateOverlayGeometry(cloned, templateInfo);
  if (geomErrors.length) {
    throw badRequest(`Invalid overlay geometry:\n  - ${geomErrors.join('\n  - ')}`, {
      code: 'invalid_geometry',
      errors: geomErrors,
    });
  }
  return cloned;
}

/** Validate, format, persist `form.json` to DB (+ best-effort disk mirror), and reload the live registry. */
export async function saveBuilderForm({ formsDir, registry = null, id, def, repo = null, actorUserId = null }) {
  const { id: cleanId, dir } = safeFormDir(formsDir, id);
  const bundle = repo ? await repo.getFormBundle(cleanId) : null;
  const isCurrentlyActive = bundle
    ? Boolean(bundle.active)
    : Boolean(registry?.has?.(cleanId) && registry.isActive(cleanId));
  if (isCurrentlyActive) {
    throw conflict(
      'Active forms are read-only. Make a copy in the Forms Vault to edit and publish a new version.',
      'form_active_readonly',
    );
  }
  const templateName = safeTemplateFilename(def?.template || 'template.pdf');
  const templatePath = path.join(dir, templateName);
  const hasDiskTemplate = await isFile(templatePath);
  const templateBytes = bundle?.templatePdf || (hasDiskTemplate ? await readFile(templatePath) : null);
  if (!templateBytes) {
    if (!(await isDir(dir)) && !bundle) throw notFound(`Form "${cleanId}" not found`, 'form_not_found');
    throw badRequest(`Template file "${templateName}" does not exist for form "${cleanId}"`, { code: 'template_not_found' });
  }
  const templateInfo = await inspectTemplatePdf(templateBytes);
  const candidate = validateAndPinCandidate({ id: cleanId, candidate: def, templateInfo });

  try {
    await verifyTemplate({ def: candidate, templateBytes });
  } catch (err) {
    throw badRequest(err.message, { code: 'template_mismatch', errors: [err.message] });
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
      throw badRequest(err.message, { code: 'invalid_links', errors: err.errors || [err.message] });
    }
  }

  const jsonText = formatFormJson(candidate);
  let savedRow = null;
  if (repo) {
    const isBundled = registry?.isBundled?.(cleanId) || false;
    savedRow = await repo.saveVaultForm({
      id: cleanId,
      title: candidate.title,
      version: candidate.version || 1,
      templateSha256: candidate.templateSha256,
      origin: bundle?.origin || (isBundled ? 'bundled' : 'custom'),
      category: candidate.category || bundle?.category || (isBundled ? '' : 'Custom'),
      status: 'configured',
      active: false,
      setActive: bundle ? null : false,
      guestSigningEnabled: Boolean(candidate.guestSigning),
      definition: candidate,
      templatePdf: bundle?.templatePdf ? null : templateBytes,
    });
    const diskFiles = [['form.json', jsonText]];
    if (!hasDiskTemplate) diskFiles.push([templateName, templateBytes]);
    await mirrorDirAndWrite(dir, diskFiles, { ignoreReadOnly: true });
    if (registry?.reloadFromRepo) await registry.reloadFromRepo(repo);
    else registry?.reload?.();
  } else {
    await writeFileAtomic(path.join(dir, 'form.json'), jsonText);
    registry?.reload?.();
  }

  const overlayFieldCount = candidate.fields.filter((f) => f.source === 'overlay').length;
  if (repo?.appendAudit) {
    await repo.appendAudit({
      actorUserId,
      action: 'form.definition_saved',
      entityType: 'form',
      entityId: cleanId,
      details: {
        fieldCount: candidate.fields.length,
        overlayFieldCount,
        hasStamp: Boolean(candidate.serial?.stamp?.rect),
        templateSha256: candidate.templateSha256,
      },
    });
  }

  return {
    id: cleanId,
    saved: true,
    active: savedRow ? savedRow.active : registry?.isActive?.(cleanId) ?? true,
    path: `forms/${cleanId}/form.json`,
    def: candidate,
    jsonText,
    templateSha256: candidate.templateSha256,
  };
}

/**
 * Audited out-of-band operator form import (used by `scripts/operator.mjs import-form`).
 * Stages a validated `form.json` + `template.pdf` directly in the DB (even before any user
 * claims the initial admin seat) as an inactive draft by default (or active with `activate: true`).
 */
export async function importOperatorForm({
  repo,
  formsDir = null,
  def,
  templateBytes,
  id = null,
  category = null,
  replace = false,
  activate = false,
  reason = '',
}) {
  if (!repo) throw badRequest('A database repository is required to import a form', { code: 'db_required' });
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    throw badRequest('Form definition must be a JSON object', { code: 'invalid_form_definition' });
  }
  const cleanId = validateFormId(id || def.id);
  const existing = await repo.getVaultForm(cleanId);
  if (existing && !replace) {
    throw conflict(`Form "${cleanId}" already exists in the Forms Vault (pass --replace to overwrite)`, 'form_exists');
  }

  const buf = Buffer.isBuffer(templateBytes) ? templateBytes : Buffer.from(templateBytes || '');
  const templateInfo = await inspectTemplatePdf(buf);
  const candidate = validateAndPinCandidate({ id: cleanId, candidate: def, templateInfo });

  try {
    await verifyTemplate({ def: candidate, templateBytes: buf });
  } catch (err) {
    throw badRequest(err.message, { code: 'template_mismatch', errors: [err.message] });
  }

  const cleanCategory =
    typeof category === 'string' && category.trim()
      ? category.trim().slice(0, 40)
      : candidate.category || existing?.category || 'Custom';
  if (cleanCategory) candidate.category = cleanCategory;

  const isActive = Boolean(activate);
  const savedRow = await repo.saveVaultForm({
    id: cleanId,
    title: candidate.title,
    version: candidate.version || 1,
    templateSha256: candidate.templateSha256,
    origin: existing?.origin || 'custom',
    category: cleanCategory,
    status: 'configured',
    active: isActive,
    setActive: isActive ? true : existing ? false : null,
    guestSigningEnabled: Boolean(candidate.guestSigning),
    definition: candidate,
    templatePdf: buf,
  });

  if (formsDir) {
    const { dir } = safeFormDir(formsDir, cleanId);
    const jsonText = formatFormJson(candidate);
    await mirrorDirAndWrite(
      dir,
      [
        [candidate.template || 'template.pdf', buf],
        ['form.json', jsonText],
      ],
      { ignoreReadOnly: true },
    );
  }

  if (isActive && repo.upsertFormVersion) {
    await repo.upsertFormVersion({
      formId: cleanId,
      version: candidate.version || 1,
      title: candidate.title,
      category: cleanCategory,
      templateSha256: candidate.templateSha256,
      definition: candidate,
      templatePdf: buf,
      status: 'active',
      publishedBy: null,
    });
  }

  if (repo.appendAudit) {
    await repo.appendAudit({
      actorUserId: null,
      action: 'form.imported',
      entityType: 'form',
      entityId: cleanId,
      details: {
        by: 'operator',
        templateSha256: candidate.templateSha256,
        fieldCount: candidate.fields.length,
        active: Boolean(savedRow?.active),
        replaced: Boolean(existing),
        category: cleanCategory,
        ...(String(reason || '').trim() ? { reason: String(reason).trim() } : {}),
      },
    });
  }

  return {
    id: cleanId,
    title: candidate.title,
    version: candidate.version || 1,
    templateSha256: candidate.templateSha256,
    fieldCount: candidate.fields.length,
    active: Boolean(savedRow?.active),
    replaced: Boolean(existing),
    category: cleanCategory,
    signing: candidate.signing ?? null,
  };
}

let cachedSampleSigUrl = null;

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function sampleSignaturePngDataUrl() {
  if (cachedSampleSigUrl) return cachedSampleSigUrl;
  const w = 120;
  const h = 36;
  const raw = Buffer.alloc((1 + w * 4) * h);
  for (let y = 0; y < h; y++) {
    const rowStart = y * (1 + w * 4);
    raw[rowStart] = 0;
    for (let x = 8; x < w - 8; x++) {
      const curveY = Math.round(18 + 7 * Math.sin((x - 8) * 0.14) - Math.cos((x - 8) * 0.05) * 3);
      if (Math.abs(y - curveY) <= 1) {
        const px = rowStart + 1 + x * 4;
        raw[px] = 12;
        raw[px + 1] = 28;
        raw[px + 2] = 115;
        raw[px + 3] = 255;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  cachedSampleSigUrl = `data:image/png;base64,${png.toString('base64')}`;
  return cachedSampleSigUrl;
}

/** Generate readable sample field values so builder previews show every placed overlay & stamp. */
export function synthesizeSampleValues(def, overrides = {}) {
  const out = { ...(overrides && typeof overrides === 'object' ? overrides : {}) };
  for (const f of def?.fields || []) {
    if (f.type === 'calculated') continue;
    if (out[f.name] !== undefined) continue;
    if (f.widget === 'signature') {
      out[f.name] = sampleSignaturePngDataUrl();
    } else if (f.widget === 'checkbox') {
      out[f.name] = true;
    } else if (f.widget === 'choice') {
      const opts = (f.options || []).filter((o) => String(o?.value || '').trim());
      out[f.name] = opts
        .slice(0, f.multiple ? 2 : 1)
        .map((o) => o.value)
        .join(', ');
    } else if (f.widget === 'radio' || f.widget === 'select') {
      const first = (f.options || []).find((o) => String(o?.value || '').trim());
      out[f.name] = first ? first.value : '';
    } else if (f.widget === 'date') {
      out[f.name] = '2026-01-15';
    } else if (f.widget === 'integer') {
      out[f.name] = String(Math.max(f.min ?? 1, 1));
    } else if (f.widget === 'multiline') {
      out[f.name] = 'Sample line 1\nSample line 2';
    } else {
      out[f.name] = f.name === 'tail' ? 'N123AB' : String(f.label || f.name).slice(0, 18);
    }
  }
  const calc = evaluateFormFormulas(def, out);
  return { ...out, ...calc };
}

/** Render an unsaved builder definition against the PDF template with sample data and DRAFT stamp. */
export async function previewBuilderForm({ formsDir, id, def, values = {}, repo = null }) {
  const { id: cleanId, dir } = safeFormDir(formsDir, id);
  const bundle = repo ? await repo.getFormBundle(cleanId) : null;
  const templateName = safeTemplateFilename(def?.template || 'template.pdf');
  const templatePath = path.join(dir, templateName);
  const hasDiskTemplate = await isFile(templatePath);
  const templateBytes = bundle?.templatePdf || (hasDiskTemplate ? await readFile(templatePath) : null);
  if (!templateBytes) {
    if (!(await isDir(dir)) && !bundle) throw notFound(`Form "${cleanId}" not found`, 'form_not_found');
    throw badRequest(`Template file "${templateName}" does not exist for form "${cleanId}"`, { code: 'template_not_found' });
  }
  const templateInfo = await inspectTemplatePdf(templateBytes);
  const candidate = validateAndPinCandidate({ id: cleanId, candidate: def, templateInfo });

  try {
    await verifyTemplate({ def: candidate, templateBytes });
  } catch (err) {
    throw badRequest(err.message, { code: 'template_mismatch', errors: [err.message] });
  }

  const sampleValues = synthesizeSampleValues(candidate, values);
  const filled = await fillPdf({ def: candidate, templateBytes }, sampleValues);
  let bytes = Buffer.from(filled.bytes);
  if (candidate.serial?.stamp?.rect) {
    bytes = await stampSerial(bytes, candidate.serial.stamp, '');
  }
  return {
    pdf: bytes,
    filename: `${cleanId}-builder-preview.pdf`,
    warnings: filled.warnings,
  };
}
