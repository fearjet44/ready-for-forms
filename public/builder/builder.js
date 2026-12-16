import * as pdfjs from '/vendor/pdfjs/legacy/build/pdf.min.mjs';
import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import { formatAdminApiError, parseApiResponse } from '/admin/admin-logic.js';
import {
  addChoiceOptionEllipse,
  BUILDER_ALIGNMENTS,
  BUILDER_FORMATS,
  BUILDER_WIDGETS,
  clampPdfEllipse,
  clampPdfRect,
  createChoiceWithEllipse,
  createOverlayField,
  DEFAULT_SIGNING_INTENT,
  duplicateFieldArray,
  ensureSerialStamp,
  formatFormJson,
  isGenericFieldName,
  movePdfEllipse,
  movePdfRect,
  nextUniqueFieldName,
  pdfEllipseToScreen,
  pdfRectToScreen,
  resizePdfEllipse,
  resizePdfRect,
  roundPt,
  screenDragToPdfEllipse,
  screenDragToPdfRect,
  screenToPdfPoint,
  slugifyFormIdFromTitle,
  syncDefaultSigning,
  validateBuilderDraft,
  validateFormIdInput,
} from '/builder/builder-logic.js';

pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/legacy/build/pdf.worker.min.mjs';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children.flat(Infinity)) if (c != null) node.append(c);
  return node;
};
const svgEl = (tag, attrs = {}) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
};

const EDIT_ONLY_CONTROLS = [
  'replacePdfBtn',
  'saveFormBtn',
  'toolRectBtn',
  'toolEllipseBtn',
  'toolStampBtn',
  'newWidgetSelect',
  'addDataFieldBtn',
];

const ENABLED_CONTROLS = [
  'formSelect',
  'newBlankFormBtn',
  'newFormBtn',
  'replacePdfBtn',
  'prevPageBtn',
  'nextPageBtn',
  'zoomOutBtn',
  'zoomFitBtn',
  'zoomInBtn',
  'undoBtn',
  'redoBtn',
  'previewPdfBtn',
  'downloadJsonBtn',
  'saveFormBtn',
  'copyToEditBtn',
  'toolSelectBtn',
  'toolRectBtn',
  'toolEllipseBtn',
  'toolStampBtn',
  'newWidgetSelect',
  'tabInspectorBtn',
  'tabFieldsBtn',
  'tabSettingsBtn',
  'tabJsonBtn',
  'fieldSearch',
  'addDataFieldBtn',
  'copyJsonBtn',
];

const manualNameFields = new WeakSet();

const state = {
  ready: false,
  user: null,
  forms: [],
  formId: '',
  status: 'configured',
  active: false,
  readOnly: false,
  viewingVersion: null,
  def: null,
  templateInfo: null,
  pageIndex: 0,
  zoom: 1,
  fitMode: true,
  tool: 'select',
  activeTab: 'inspector',
  selection: null, // { kind: 'field', name, optionIndex? } | { kind: 'stamp' } | null
  dirty: false,
  undoStack: [],
  redoStack: [],
  pdfDoc: null,
  pdfTask: null,
  renderGen: 0,
  lastRenderScale: 1,
  drag: null,
  pendingConfirm: null,
};

function setStatus(targetId, kind, text) {
  const box = $(targetId);
  if (!box) return;
  box.className = `status${kind ? ` show ${kind}` : ''}`;
  box.textContent = text;
}

function setControlsEnabled(enabled) {
  for (const id of ENABLED_CONTROLS) {
    const node = $(id);
    if (node) node.disabled = !enabled;
  }
}

function updateUndoRedoButtons() {
  $('undoBtn').disabled = !state.ready || state.readOnly || state.undoStack.length === 0;
  $('redoBtn').disabled = !state.ready || state.readOnly || state.redoStack.length === 0;
}

function updateReadOnlyUi() {
  const ro = Boolean(state.readOnly);
  for (const id of EDIT_ONLY_CONTROLS) {
    const node = $(id);
    if (node) node.disabled = !state.ready || ro;
  }
  const banner = $('readonlyBanner');
  if (banner) {
    banner.hidden = !ro || !state.formId;
    if (ro && state.formId) {
      $('readonlyBannerText').textContent = state.viewingVersion
        ? `Viewing historical snapshot "${state.formId}" v${state.viewingVersion} (read-only). Copy it into a draft to edit or republish.`
        : `Active form "${state.formId}" (v${state.def?.version || 1}) is read-only. Make a copy in the Forms Vault to edit and publish a new version.`;
    }
  }
  $('copyToEditBtn').disabled = !state.ready || !state.formId;
  if (ro && state.tool !== 'select') setTool('select');
  updateUndoRedoButtons();
}

function setDirty(flag) {
  state.dirty = Boolean(flag);
  $('dirtyBadge').hidden = !state.dirty;
}

function pushUndoSnapshot() {
  if (!state.def) return;
  state.undoStack.push(structuredClone(state.def));
  if (state.undoStack.length > 50) state.undoStack.shift();
  state.redoStack = [];
  setDirty(true);
  updateUndoRedoButtons();
}

function applyUndo() {
  if (!state.undoStack.length || !state.def) return;
  state.redoStack.push(structuredClone(state.def));
  state.def = state.undoStack.pop();
  setDirty(true);
  updateUndoRedoButtons();
  refreshAfterMutation();
}

function applyRedo() {
  if (!state.redoStack.length || !state.def) return;
  state.undoStack.push(structuredClone(state.def));
  state.def = state.redoStack.pop();
  setDirty(true);
  updateUndoRedoButtons();
  refreshAfterMutation();
}

function currentPageDims() {
  const page = state.templateInfo?.pages?.[state.pageIndex];
  return page || { index: state.pageIndex, width: 792, height: 612 };
}

function selectedField() {
  if (!state.def || state.selection?.kind !== 'field') return null;
  return (state.def.fields || []).find((f) => f.name === state.selection.name) || null;
}

function setTool(tool) {
  const effectiveTool = state.readOnly ? 'select' : tool;
  state.tool = effectiveTool;
  for (const btn of document.querySelectorAll('.tool-btn')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.tool === effectiveTool));
  }
  const svg = $('overlaySvg');
  svg.classList.toggle('mode-select', effectiveTool === 'select');
  updateToolHint();
}

function updateToolHint() {
  if (state.readOnly) {
    $('toolHint').textContent = 'View-only mode. Click any field to inspect it, or use "Make a Copy to Edit".';
    return;
  }
  const f = selectedField();
  let text = 'Select, drag, or resize placed fields on the PDF.';
  if (state.tool === 'rect') {
    text = `Drag on the PDF to place a "${$('newWidgetSelect').value}" overlay field rectangle.`;
  } else if (state.tool === 'ellipse') {
    if (f?.widget === 'choice') {
      text = `Click or drag on the PDF to add another circled option to "${f.name}".`;
    } else if (f?.widget === 'checkbox') {
      text = `Click or drag on the PDF to set the ellipse on checkbox "${f.name}".`;
    } else {
      text = 'Click or drag on the PDF to create a new circled-option "choice" field (or select a choice/checkbox first).';
    }
  } else if (state.tool === 'stamp') {
    text = 'Drag on the PDF to place or move the SERIAL NO. DRAFT stamp box.';
  }
  $('toolHint').textContent = text;
}

function switchTab(tab) {
  state.activeTab = tab;
  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === tab));
  }
  $('panelInspector').hidden = tab !== 'inspector';
  $('panelFields').hidden = tab !== 'fields';
  $('panelSettings').hidden = tab !== 'settings';
  $('panelJson').hidden = tab !== 'json';
  if (tab === 'json') renderJsonTab();
}

function openModal(modalId) {
  const m = $(modalId);
  if (!m) return;
  if (typeof m.showModal === 'function') {
    if (!m.open) m.showModal();
  } else {
    m.setAttribute('open', '');
  }
}

function closeModal(modalId) {
  const m = $(modalId);
  if (!m) return;
  if (typeof m.close === 'function') {
    if (m.open) m.close();
  } else {
    m.removeAttribute('open');
  }
}

function showConfirmDialog({ title, desc, submitLabel = 'Confirm', onConfirm }) {
  state.pendingConfirm = onConfirm;
  $('confirmModalTitle').textContent = title;
  $('confirmModalDesc').textContent = desc;
  $('confirmModalSubmitBtn').textContent = submitLabel;
  setStatus('confirmModalMsg', '', '');
  openModal('confirmModal');
}

function refreshAfterMutation() {
  renderOverlays();
  renderInspectorTab();
  renderFieldsTab();
  renderSettingsTab();
  renderJsonTab();
  updateToolHint();
}

async function fetchFormList({ selectId = '' } = {}) {
  const res = await authFetch('/api/admin/forms');
  const parsed = await parseApiResponse(res);
  if (!parsed.ok) {
    throw Object.assign(new Error(formatAdminApiError(parsed, 'Failed to list forms')), { status: parsed.status });
  }
  state.forms = parsed.data?.forms || [];
  const select = $('formSelect');
  select.replaceChildren();
  if (!state.forms.length) {
    select.append(el('option', { value: '', textContent: 'No forms yet — click Upload New PDF' }));
    return null;
  }
  for (const f of state.forms) {
    const stateTag = f.status === 'staged' ? 'staged PDF' : `${f.fieldCount} fields${f.active ? ' · active' : ''}`;
    const label = `${f.id} (${stateTag})`;
    select.append(el('option', { value: f.id, textContent: label }));
  }
  const target = (selectId && state.forms.some((f) => f.id === selectId) ? selectId : '') || state.forms[0].id;
  select.value = target;
  return target;
}

async function loadFormIntoBuilder(id, { version = null } = {}) {
  if (!id) {
    state.formId = '';
    state.active = false;
    state.readOnly = false;
    state.viewingVersion = null;
    state.def = null;
    state.templateInfo = null;
    $('sheet').hidden = true;
    $('stageMsg').hidden = false;
    $('stageMsg').textContent = 'Select a form, start from a blank page, or upload a PDF template to begin.';
    updateReadOnlyUi();
    refreshAfterMutation();
    return;
  }

  setStatus('builderErr', '', '');
  setStatus('builderMsg', '', '');
  const endpoint = version != null
    ? `/api/admin/forms/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`
    : `/api/admin/forms/${encodeURIComponent(id)}`;
  const res = await authFetch(endpoint);
  const parsed = await parseApiResponse(res);
  if (!parsed.ok) {
    setStatus('builderErr', 'err', formatAdminApiError(parsed, `Could not load form "${id}"`));
    return;
  }

  state.formId = parsed.data.id;
  state.status = parsed.data.status;
  state.active = Boolean(parsed.data.active);
  state.viewingVersion = version != null ? Number(version) : null;
  state.readOnly = Boolean(parsed.data.readOnly ?? (parsed.data.active || version != null));
  state.def = parsed.data.def;
  state.templateInfo = parsed.data.templateInfo;
  for (const f of state.def?.fields || []) {
    if (!isGenericFieldName(f.name)) manualNameFields.add(f);
  }
  state.pageIndex = 0;
  state.fitMode = true;
  state.selection = null;
  state.undoStack = [];
  state.redoStack = [];
  setDirty(false);
  updateReadOnlyUi();
  $('formSelect').value = state.formId;

  const pdfEndpoint = version != null
    ? `/api/admin/forms/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/template.pdf`
    : `/api/admin/forms/${encodeURIComponent(id)}/template.pdf`;
  const pdfRes = await authFetch(pdfEndpoint);
  if (!pdfRes.ok) {
    setStatus('builderErr', 'err', `Failed to load template PDF (HTTP ${pdfRes.status})`);
    return;
  }
  const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer());
  if (state.pdfTask) await state.pdfTask.destroy().catch(() => {});
  state.pdfTask = pdfjs.getDocument({
    data: pdfBytes,
    cMapUrl: '/vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
    wasmUrl: '/vendor/pdfjs/wasm/',
    isEvalSupported: false,
  });
  state.pdfDoc = await state.pdfTask.promise;

  if (state.status === 'staged') {
    setStatus('builderMsg', 'ok', `Loaded staged template "${state.formId}". Draw fields and click Save when ready.`);
  }
  await renderCurrentPage();
  refreshAfterMutation();
}

async function renderCurrentPage() {
  if (!state.pdfDoc || !state.templateInfo) return;
  const gen = ++state.renderGen;
  const pageCount = state.templateInfo.pageCount || 1;
  state.pageIndex = Math.min(Math.max(state.pageIndex, 0), pageCount - 1);

  $('prevPageBtn').disabled = !state.ready || state.pageIndex <= 0;
  $('nextPageBtn').disabled = !state.ready || state.pageIndex >= pageCount - 1;
  $('pageLabel').textContent = `Page ${state.pageIndex + 1} of ${pageCount}`;

  const page = await state.pdfDoc.getPage(state.pageIndex + 1);
  if (gen !== state.renderGen) return;

  const base = page.getViewport({ scale: 1 });
  const stage = $('stage');
  if (stage.clientWidth < 50) await new Promise((r) => requestAnimationFrame(r));
  if (state.fitMode) {
    const availW = Math.max(stage.clientWidth - 40, 240);
    const availH = Math.max(stage.clientHeight - 40, 240);
    state.zoom = Math.max(Math.min(availW / base.width, availH / base.height, 2.2), 0.35);
  }
  const scale = state.zoom;
  state.lastRenderScale = scale;
  $('zoomLabel').textContent = `${Math.round(scale * 100)}%`;

  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale: scale * ratio });
  const canvas = $('pdfCanvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const cssW = Math.round(viewport.width / ratio);
  const cssH = Math.round(viewport.height / ratio);
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;

  const sheet = $('sheet');
  sheet.style.width = `${cssW}px`;
  sheet.style.height = `${cssH}px`;
  sheet.hidden = false;
  $('stageMsg').hidden = true;

  const svg = $('overlaySvg');
  svg.setAttribute('viewBox', `0 0 ${cssW} ${cssH}`);
  svg.setAttribute('width', String(cssW));
  svg.setAttribute('height', String(cssH));

  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  if (gen !== state.renderGen) return;
  renderOverlays();
}

function addHandles(svg, boxRect, targetAttrs) {
  const corners = [
    ['nw', boxRect.left, boxRect.top],
    ['ne', boxRect.left + boxRect.width, boxRect.top],
    ['sw', boxRect.left, boxRect.top + boxRect.height],
    ['se', boxRect.left + boxRect.width, boxRect.top + boxRect.height],
  ];
  for (const [handle, cx, cy] of corners) {
    svg.append(
      svgEl('rect', {
        x: cx - 4.5,
        y: cy - 4.5,
        width: 9,
        height: 9,
        rx: 2,
        class: 'ov-handle',
        'data-role': 'handle',
        'data-handle': handle,
        ...targetAttrs,
      }),
    );
  }
}

function renderOverlays() {
  const svg = $('overlaySvg');
  svg.replaceChildren();
  if (!state.def || !state.templateInfo) return;
  const dims = currentPageDims();
  const scale = state.lastRenderScale || 1;
  const pageFields = (state.def.fields || []).filter((f) => f.source === 'overlay' && (f.page || 0) === state.pageIndex);

  for (const f of pageFields) {
    const isFieldSel = state.selection?.kind === 'field' && state.selection.name === f.name;
    const isWholeFieldSel = isFieldSel && state.selection.optionIndex === undefined;
    const sr = pdfRectToScreen(f.rect, dims.height, scale);

    svg.append(
      svgEl('rect', {
        x: sr.left,
        y: sr.top,
        width: sr.width,
        height: sr.height,
        class: `ov-rect widget-${f.widget}${isWholeFieldSel ? ' selected' : ''}`,
        'data-role': 'field-rect',
        'data-field': f.name,
      }),
    );

    if (sr.height >= 12 && sr.width >= 18) {
      const label = svgEl('text', {
        x: sr.left + 3,
        y: Math.max(10, sr.top - 3),
        class: 'ov-label',
      });
      label.textContent = f.name;
      svg.append(label);
    }

    if (f.widget === 'checkbox' && f.circle) {
      const se = pdfEllipseToScreen(f.circle, dims.height, scale);
      svg.append(
        svgEl('ellipse', {
          cx: se.cx,
          cy: se.cy,
          rx: se.rx,
          ry: se.ry,
          class: `ov-ellipse${isFieldSel ? ' selected' : ''}`,
          'data-role': 'field-circle',
          'data-field': f.name,
        }),
      );
      if (isFieldSel && !state.readOnly) {
        addHandles(svg, se, { 'data-target': 'circle', 'data-field': f.name });
      }
    }

    if (f.widget === 'choice' && Array.isArray(f.options)) {
      f.options.forEach((opt, oi) => {
        if (!Number.isFinite(opt?.cx) || !Number.isFinite(opt?.cy)) return;
        const se = pdfEllipseToScreen(opt, dims.height, scale);
        const isOptSel = isFieldSel && state.selection.optionIndex === oi;
        svg.append(
          svgEl('ellipse', {
            cx: se.cx,
            cy: se.cy,
            rx: se.rx,
            ry: se.ry,
            class: `ov-ellipse${isOptSel ? ' selected' : ''}`,
            'data-role': 'choice-option',
            'data-field': f.name,
            'data-option-index': oi,
          }),
        );
        const optLbl = svgEl('text', {
          x: se.cx,
          y: se.top - 2,
          'text-anchor': 'middle',
          class: 'ov-label',
        });
        optLbl.textContent = opt.value;
        svg.append(optLbl);
        if (isOptSel && !state.readOnly) {
          addHandles(svg, se, { 'data-target': 'option', 'data-field': f.name, 'data-option-index': oi });
        }
      });
    }

    if (isWholeFieldSel && !(f.widget === 'checkbox' && f.circle) && !state.readOnly) {
      addHandles(svg, sr, { 'data-target': 'rect', 'data-field': f.name });
    }
  }

  const stamp = state.def.serial?.stamp;
  if (stamp && Array.isArray(stamp.rect) && (stamp.page || 0) === state.pageIndex) {
    const sr = pdfRectToScreen(stamp.rect, dims.height, scale);
    const isStampSel = state.selection?.kind === 'stamp';
    svg.append(
      svgEl('rect', {
        x: sr.left,
        y: sr.top,
        width: sr.width,
        height: sr.height,
        class: `ov-stamp${isStampSel ? ' selected' : ''}`,
        'data-role': 'stamp-rect',
      }),
    );
    const lbl = svgEl('text', { x: sr.left + 4, y: Math.max(11, sr.top + sr.height / 2 + 3), class: 'ov-label ov-stamp-label' });
    lbl.textContent = 'SERIAL NO. DRAFT';
    svg.append(lbl);
    if (isStampSel && !state.readOnly) {
      addHandles(svg, sr, { 'data-target': 'stamp' });
    }
  }
}

function drawPreviewBox(svg, rect) {
  let prev = svg.querySelector('.ov-preview');
  if (!prev) {
    prev = svgEl('rect', { class: 'ov-preview' });
    svg.append(prev);
  }
  prev.setAttribute('x', String(rect.left));
  prev.setAttribute('y', String(rect.top));
  prev.setAttribute('width', String(rect.width));
  prev.setAttribute('height', String(rect.height));
}

function pointerSvgCoords(ev) {
  const rect = $('overlaySvg').getBoundingClientRect();
  return {
    sx: Math.min(Math.max(ev.clientX - rect.left, 0), rect.width),
    sy: Math.min(Math.max(ev.clientY - rect.top, 0), rect.height),
  };
}

function handleSvgPointerDown(ev) {
  if (!state.ready || !state.def || !state.templateInfo) return;
  if (ev.button && ev.button !== 0) return;
  const svg = $('overlaySvg');
  const { sx, sy } = pointerSvgCoords(ev);
  const target = ev.target;
  const role = target?.getAttribute?.('data-role') || '';

  if (state.readOnly) {
    if (role === 'stamp-rect') {
      state.selection = { kind: 'stamp' };
    } else if (role === 'choice-option') {
      state.selection = { kind: 'field', name: target.getAttribute('data-field'), optionIndex: Number(target.getAttribute('data-option-index')) };
    } else if (role === 'field-circle' || role === 'field-rect') {
      state.selection = { kind: 'field', name: target.getAttribute('data-field') };
    } else {
      state.selection = null;
    }
    refreshAfterMutation();
    return;
  }

  svg.setPointerCapture?.(ev.pointerId);

  if (state.tool === 'rect') {
    state.drag = { mode: 'draw-rect', pointerId: ev.pointerId, x0: sx, y0: sy, x1: sx, y1: sy };
    return;
  }
  if (state.tool === 'ellipse') {
    state.drag = { mode: 'draw-ellipse', pointerId: ev.pointerId, x0: sx, y0: sy, x1: sx, y1: sy };
    return;
  }
  if (state.tool === 'stamp') {
    state.drag = { mode: 'draw-stamp', pointerId: ev.pointerId, x0: sx, y0: sy, x1: sx, y1: sy };
    return;
  }

  if (role === 'handle') {
    const handle = target.getAttribute('data-handle');
    const kind = target.getAttribute('data-target');
    const fieldName = target.getAttribute('data-field');
    const optionIndex = target.hasAttribute('data-option-index') ? Number(target.getAttribute('data-option-index')) : undefined;
    let orig = null;
    if (kind === 'stamp') {
      orig = [...state.def.serial.stamp.rect];
    } else {
      const f = (state.def.fields || []).find((x) => x.name === fieldName);
      if (!f) return;
      if (kind === 'rect') orig = [...f.rect];
      else if (kind === 'circle') orig = { ...f.circle };
      else if (kind === 'option') orig = { ...f.options[optionIndex] };
    }
    pushUndoSnapshot();
    state.drag = { mode: 'resize', pointerId: ev.pointerId, kind, handle, fieldName, optionIndex, x0: sx, y0: sy, orig };
    return;
  }

  if (role === 'stamp-rect') {
    state.selection = { kind: 'stamp' };
    pushUndoSnapshot();
    state.drag = {
      mode: 'move',
      kind: 'stamp',
      pointerId: ev.pointerId,
      x0: sx,
      y0: sy,
      orig: [...state.def.serial.stamp.rect],
    };
    renderOverlays();
    renderInspectorTab();
    return;
  }

  if (role === 'choice-option') {
    const name = target.getAttribute('data-field');
    const optionIndex = Number(target.getAttribute('data-option-index'));
    const f = (state.def.fields || []).find((x) => x.name === name);
    if (!f) return;
    state.selection = { kind: 'field', name, optionIndex };
    pushUndoSnapshot();
    state.drag = {
      mode: 'move',
      kind: 'option',
      fieldName: name,
      optionIndex,
      pointerId: ev.pointerId,
      x0: sx,
      y0: sy,
      orig: { ...f.options[optionIndex] },
    };
    refreshAfterMutation();
    return;
  }

  if (role === 'field-circle') {
    const name = target.getAttribute('data-field');
    const f = (state.def.fields || []).find((x) => x.name === name);
    if (!f?.circle) return;
    state.selection = { kind: 'field', name };
    pushUndoSnapshot();
    state.drag = {
      mode: 'move',
      kind: 'circle',
      fieldName: name,
      pointerId: ev.pointerId,
      x0: sx,
      y0: sy,
      orig: { ...f.circle },
    };
    refreshAfterMutation();
    return;
  }

  if (role === 'field-rect') {
    const name = target.getAttribute('data-field');
    const f = (state.def.fields || []).find((x) => x.name === name);
    if (!f) return;
    state.selection = { kind: 'field', name };
    pushUndoSnapshot();
    state.drag = {
      mode: 'move',
      kind: 'rect',
      fieldName: name,
      pointerId: ev.pointerId,
      x0: sx,
      y0: sy,
      orig: [...f.rect],
    };
    refreshAfterMutation();
    return;
  }

  state.selection = null;
  refreshAfterMutation();
}

function handleSvgPointerMove(ev) {
  if (!state.def || !state.templateInfo) return;
  const dims = currentPageDims();
  const scale = state.lastRenderScale || 1;
  const { sx, sy } = pointerSvgCoords(ev);
  const pt = screenToPdfPoint(sx, sy, dims.height, scale);
  $('coordReadout').textContent = `X: ${pt.x.toFixed(1)} Y: ${pt.y.toFixed(1)} pt`;

  const d = state.drag;
  if (!d) return;
  const svg = $('overlaySvg');
  if (d.mode === 'draw-rect' || d.mode === 'draw-ellipse' || d.mode === 'draw-stamp') {
    d.x1 = sx;
    d.y1 = sy;
    drawPreviewBox(svg, {
      left: Math.min(d.x0, d.x1),
      top: Math.min(d.y0, d.y1),
      width: Math.max(Math.abs(d.x1 - d.x0), 4),
      height: Math.max(Math.abs(d.y1 - d.y0), 4),
    });
    return;
  }

  const dxPt = (sx - d.x0) / scale;
  const dyPt = -(sy - d.y0) / scale;

  if (d.mode === 'move') {
    if (d.kind === 'stamp') {
      state.def.serial.stamp.rect = movePdfRect(d.orig, dxPt, dyPt, dims.width, dims.height);
    } else {
      const f = (state.def.fields || []).find((x) => x.name === d.fieldName);
      if (!f) return;
      if (d.kind === 'rect') {
        f.rect = movePdfRect(d.orig, dxPt, dyPt, dims.width, dims.height);
      } else if (d.kind === 'circle') {
        f.circle = movePdfEllipse(d.orig, dxPt, dyPt, dims.width, dims.height);
      } else if (d.kind === 'option') {
        const opt = f.options[d.optionIndex];
        Object.assign(opt, movePdfEllipse(d.orig, dxPt, dyPt, dims.width, dims.height));
      }
    }
    renderOverlays();
    return;
  }

  if (d.mode === 'resize') {
    if (d.kind === 'stamp') {
      state.def.serial.stamp.rect = resizePdfRect(d.orig, d.handle, dxPt, dyPt, dims.width, dims.height);
    } else {
      const f = (state.def.fields || []).find((x) => x.name === d.fieldName);
      if (!f) return;
      if (d.kind === 'rect') {
        f.rect = resizePdfRect(d.orig, d.handle, dxPt, dyPt, dims.width, dims.height);
      } else if (d.kind === 'circle') {
        f.circle = resizePdfEllipse(d.orig, d.handle, dxPt, dyPt, dims.width, dims.height);
      } else if (d.kind === 'option') {
        const opt = f.options[d.optionIndex];
        Object.assign(opt, resizePdfEllipse(d.orig, d.handle, dxPt, dyPt, dims.width, dims.height));
      }
    }
    renderOverlays();
  }
}

function handleSvgPointerUp(ev) {
  const d = state.drag;
  if (!d) return;
  state.drag = null;
  $('overlaySvg').releasePointerCapture?.(ev.pointerId);
  $('overlaySvg').querySelector('.ov-preview')?.remove();

  const dims = currentPageDims();
  const scale = state.lastRenderScale || 1;
  const section = state.def.sections?.[0]?.id || 'general';

  if (d.mode === 'draw-rect') {
    const dist = Math.hypot(d.x1 - d.x0, d.y1 - d.y0);
    const rect =
      dist < 4
        ? clampPdfRect([screenToPdfPoint(d.x1, d.y1, dims.height, scale).x - 45, screenToPdfPoint(d.x1, d.y1, dims.height, scale).y - 8, 90, 16], dims.width, dims.height)
        : screenDragToPdfRect(d.x0, d.y0, d.x1, d.y1, dims.width, dims.height, scale);
    pushUndoSnapshot();
    const field = createOverlayField({
      widget: $('newWidgetSelect').value,
      page: state.pageIndex,
      rect,
      existingFields: state.def.fields,
      section,
    });
    state.def.fields.push(field);
    syncDefaultSigning(state.def);
    state.selection = { kind: 'field', name: field.name };
    setTool('select');
    switchTab('inspector');
    refreshAfterMutation();
    focusInspectorLabel();
    return;
  }

  if (d.mode === 'draw-ellipse') {
    const circle = screenDragToPdfEllipse(d.x0, d.y0, d.x1, d.y1, dims.width, dims.height, scale);
    const current = selectedField();
    let createdNew = false;
    pushUndoSnapshot();
    if (current?.widget === 'choice' && current.source === 'overlay') {
      addChoiceOptionEllipse(current, circle);
      state.selection = { kind: 'field', name: current.name, optionIndex: current.options.length - 1 };
    } else if (current?.widget === 'checkbox' && current.source === 'overlay') {
      current.circle = circle;
      state.selection = { kind: 'field', name: current.name };
      setTool('select');
    } else {
      const created = createChoiceWithEllipse({
        page: state.pageIndex,
        circle,
        existingFields: state.def.fields,
        section,
      });
      state.def.fields.push(created);
      state.selection = { kind: 'field', name: created.name, optionIndex: 0 };
      createdNew = true;
    }
    if (createdNew) switchTab('inspector');
    refreshAfterMutation();
    if (createdNew) focusInspectorLabel();
    return;
  }

  if (d.mode === 'draw-stamp') {
    const dist = Math.hypot(d.x1 - d.x0, d.y1 - d.y0);
    const rect =
      dist < 4
        ? clampPdfRect([screenToPdfPoint(d.x1, d.y1, dims.height, scale).x - 80, screenToPdfPoint(d.x1, d.y1, dims.height, scale).y - 12, 160, 24], dims.width, dims.height)
        : screenDragToPdfRect(d.x0, d.y0, d.x1, d.y1, dims.width, dims.height, scale);
    pushUndoSnapshot();
    ensureSerialStamp(state.def, { page: state.pageIndex, rect });
    state.selection = { kind: 'stamp' };
    setTool('select');
    refreshAfterMutation();
    return;
  }

  refreshAfterMutation();
}

function focusInspectorLabel() {
  const focusNow = () => {
    const inp = $('inspFieldLabel');
    if (!inp) return;
    inp.scrollIntoView?.({ block: 'nearest' });
    inp.focus();
    inp.select?.();
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(focusNow);
  } else {
    focusNow();
  }
}

function makeInputField(labelText, inputEl, { full = false } = {}) {
  const wrap = el('div', { className: `field${full ? ' full' : ''}` }, el('label', { textContent: labelText }), inputEl);
  return wrap;
}

function renderInspectorTab() {
  const body = $('inspectorBody');
  const empty = $('inspectorEmpty');
  body.replaceChildren();
  if (!state.def || !state.selection) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;

  if (state.selection.kind === 'stamp') {
    renderStampInspector(body);
    if (state.readOnly) {
      for (const ctrl of body.querySelectorAll('input, select, textarea, button')) ctrl.disabled = true;
    }
    return;
  }

  const f = selectedField();
  if (!f) {
    state.selection = null;
    empty.hidden = false;
    return;
  }

  const dims = currentPageDims();
  const commit = (fn) => {
    if (state.readOnly) return;
    pushUndoSnapshot();
    fn();
    refreshAfterMutation();
  };

  // Core metadata (#49: Label first with live Label -> Name auto-slug until Name edited)
  const nameIn = el('input', { type: 'text', value: f.name });
  nameIn.addEventListener('input', () => {
    if (nameIn.value.trim()) manualNameFields.add(f);
  });
  nameIn.addEventListener('change', () => {
    const next = nextUniqueFieldName(nameIn.value || f.name, state.def.fields.filter((x) => x !== f));
    manualNameFields.add(f);
    if (next === f.name) {
      nameIn.value = f.name;
      return;
    }
    commit(() => {
      const old = f.name;
      f.name = next;
      if (state.def.signing?.field === old) state.def.signing.field = next;
      if (state.def.serial?.scopeField === old) state.def.serial.scopeField = next;
      state.selection.name = next;
    });
  });

  const labelIn = el('input', {
    id: 'inspFieldLabel',
    type: 'text',
    value: f.label || '',
    placeholder: 'e.g. Customer Name, Date, Signature',
  });
  let labelSnapshotTaken = false;
  labelIn.addEventListener('focus', () => {
    labelSnapshotTaken = false;
  });
  labelIn.addEventListener('input', () => {
    if (state.readOnly) return;
    if (!labelSnapshotTaken) {
      pushUndoSnapshot();
      labelSnapshotTaken = true;
    }
    f.label = labelIn.value;
    const cleanLabel = labelIn.value.trim();
    if (cleanLabel && !manualNameFields.has(f)) {
      const next = nextUniqueFieldName(cleanLabel, state.def.fields.filter((x) => x !== f));
      if (next !== f.name) {
        const old = f.name;
        f.name = next;
        if (state.def.signing?.field === old) state.def.signing.field = next;
        if (state.def.serial?.scopeField === old) state.def.serial.scopeField = next;
        if (state.selection?.kind === 'field' && state.selection.name === old) state.selection.name = next;
        nameIn.value = next;
      }
    }
    renderOverlays();
    renderFieldsTab();
    renderJsonTab();
    updateToolHint();
  });
  labelIn.addEventListener('change', () => {
    if (state.readOnly) return;
    f.label = labelIn.value;
    refreshAfterMutation();
  });

  const typeSel = el('select', {}, el('option', { value: 'input', textContent: 'input' }), el('option', { value: 'calculated', textContent: 'calculated' }));
  typeSel.value = f.type || 'input';
  typeSel.addEventListener('change', () => commit(() => {
    f.type = typeSel.value;
    if (f.type === 'calculated' && !f.formula) f.formula = '';
  }));

  const widgetSel = el('select', {}, ...BUILDER_WIDGETS.map((w) => el('option', { value: w, textContent: w })));
  widgetSel.value = f.widget || 'text';
  widgetSel.addEventListener('change', () => commit(() => {
    f.widget = widgetSel.value;
    if (['choice', 'select', 'radio'].includes(f.widget) && (!Array.isArray(f.options) || !f.options.length)) {
      const rect = f.rect || [100, 100, 60, 16];
      f.options =
        f.widget === 'choice'
          ? [{ value: 'OPT1', cx: roundPt(rect[0] + rect[2] / 2), cy: roundPt(rect[1] + rect[3] / 2), rx: 6.5, ry: 4.5 }]
          : [{ value: 'OPT1', label: 'Option 1' }];
    }
    syncDefaultSigning(state.def);
  }));

  const sourceSel = el('select', {}, ['overlay', 'acroform', 'data'].map((s) => el('option', { value: s, textContent: s })));
  sourceSel.value = f.source || 'overlay';
  sourceSel.addEventListener('change', () => commit(() => {
    f.source = sourceSel.value;
    if (f.source === 'overlay' && !Array.isArray(f.rect)) {
      f.page = state.pageIndex;
      f.rect = [72, 600, 120, 18];
    }
  }));

  const secOptions = (state.def.sections || []).map((s) => el('option', { value: s.id, textContent: s.title || s.id }));
  if (f.section && !(state.def.sections || []).some((s) => s.id === f.section)) {
    secOptions.push(el('option', { value: f.section, textContent: f.section }));
  }
  const secSel = el('select', {}, el('option', { value: '', textContent: '— None —' }), ...secOptions);
  secSel.value = f.section || '';
  secSel.addEventListener('change', () => commit(() => {
    if (secSel.value) f.section = secSel.value;
    else delete f.section;
  }));

  const reqChk = el('input', { type: 'checkbox', checked: Boolean(f.required) });
  reqChk.addEventListener('change', () => commit(() => {
    if (reqChk.checked) f.required = true;
    else delete f.required;
  }));

  body.append(
    el('div', { className: 'insp-section' },
      el('div', { className: 'micro', textContent: 'Field Identity' }),
      el('div', { className: 'insp-grid', style: 'margin-top:8px' },
        makeInputField('Label', labelIn, { full: true }),
        !manualNameFields.has(f) && !state.readOnly
          ? el('div', { className: 'hint', style: 'grid-column: 1 / -1; margin: -2px 0 2px; font-size: 12px', textContent: 'Name updates automatically from Label until edited.' })
          : null,
        makeInputField('Name', nameIn),
        makeInputField('Widget', widgetSel),
        makeInputField('Type', typeSel),
        makeInputField('Source', sourceSel),
        makeInputField('Section', secSel),
        el('label', { className: 'check', style: 'margin-top:18px' }, reqChk, el('span', { textContent: 'Required' })),
      ),
    ),
  );

  // AcroForm name binding if acroform
  if (f.source === 'acroform') {
    const acroNames = state.templateInfo?.acroFields || [];
    const acroSel = el(
      'select',
      {},
      el('option', { value: '', textContent: '— Select template field —' }),
      ...acroNames.map((a) => el('option', { value: a.name, textContent: `${a.name} (${a.type})` })),
    );
    acroSel.value = typeof f.acroName === 'string' ? f.acroName : '';
    acroSel.addEventListener('change', () => commit(() => {
      if (acroSel.value) f.acroName = acroSel.value;
      else delete f.acroName;
    }));
    body.append(
      el('div', { className: 'insp-section' },
        el('div', { className: 'micro', textContent: 'AcroForm Binding' }),
        el('div', { className: 'insp-grid', style: 'margin-top:8px' }, makeInputField('Template AcroForm Field', acroSel, { full: true })),
      ),
    );
  }

  // Geometry section
  if (f.source === 'overlay' && Array.isArray(f.rect)) {
    const pageSel = el(
      'select',
      {},
      ...(state.templateInfo?.pages || [{ index: 0 }]).map((p) => el('option', { value: String(p.index), textContent: `Page ${p.index + 1}` })),
    );
    pageSel.value = String(f.page || 0);
    pageSel.addEventListener('change', () => commit(() => {
      f.page = Number(pageSel.value);
      state.pageIndex = f.page;
      void renderCurrentPage();
    }));

    const coordInputs = ['X', 'Y', 'W', 'H'].map((lbl, idx) => {
      const inp = el('input', { type: 'number', step: '0.1', value: String(f.rect[idx]) });
      inp.addEventListener('change', () => {
        const nextRect = [...f.rect];
        nextRect[idx] = Number(inp.value);
        commit(() => {
          f.rect = clampPdfRect(nextRect, dims.width, dims.height);
        });
      });
      return makeInputField(`${lbl} (pt)`, inp);
    });

    const alignSel = el('select', {}, el('option', { value: '', textContent: 'default' }), ...BUILDER_ALIGNMENTS.map((a) => el('option', { value: a, textContent: a })));
    alignSel.value = f.align || '';
    alignSel.addEventListener('change', () => commit(() => {
      if (alignSel.value) f.align = alignSel.value;
      else delete f.align;
    }));

    const fontIn = el('input', { type: 'number', step: '0.5', min: '4', max: '48', value: f.fontSize ?? '' });
    fontIn.addEventListener('change', () => commit(() => {
      const n = Number(fontIn.value);
      if (fontIn.value !== '' && Number.isFinite(n) && n > 0) f.fontSize = n;
      else delete f.fontSize;
    }));

    const minFontIn = el('input', { type: 'number', step: '0.5', min: '3', max: '24', value: f.minFontSize ?? '' });
    minFontIn.addEventListener('change', () => commit(() => {
      const n = Number(minFontIn.value);
      if (minFontIn.value !== '' && Number.isFinite(n) && n > 0) f.minFontSize = n;
      else delete f.minFontSize;
    }));

    body.append(
      el('div', { className: 'insp-section' },
        el('div', { className: 'micro', textContent: 'PDF Geometry (Bottom-Left pt)' }),
        el('div', { className: 'insp-grid-4', style: 'margin-top:8px' }, ...coordInputs),
        el('div', { className: 'insp-grid', style: 'margin-top:8px' },
          makeInputField('Page', pageSel),
          makeInputField('Align', alignSel),
          makeInputField('Font Size', fontIn),
          makeInputField('Min Font Size', minFontIn),
        ),
      ),
    );
  }

  // Widget specifics: multiline / integer / checkbox circle / choice options / formula
  if (f.widget === 'multiline') {
    const linesIn = el('input', { type: 'number', min: '1', max: '50', value: f.lines ?? 3 });
    linesIn.addEventListener('change', () => commit(() => {
      const n = Number(linesIn.value);
      if (Number.isInteger(n) && n > 0) f.lines = n;
    }));
    body.append(el('div', { className: 'insp-section' }, makeInputField('Ruled Lines', linesIn)));
  }

  if (f.widget === 'integer') {
    const minIn = el('input', { type: 'number', step: '1', value: f.min ?? '' });
    minIn.addEventListener('change', () => commit(() => {
      if (minIn.value === '') delete f.min;
      else f.min = Math.trunc(Number(minIn.value));
    }));
    const maxIn = el('input', { type: 'number', step: '1', value: f.max ?? '' });
    maxIn.addEventListener('change', () => commit(() => {
      if (maxIn.value === '') delete f.max;
      else f.max = Math.trunc(Number(maxIn.value));
    }));
    body.append(
      el('div', { className: 'insp-section' },
        el('div', { className: 'insp-grid' }, makeInputField('Min', minIn), makeInputField('Max', maxIn)),
      ),
    );
  }

  if (f.widget === 'checkbox' && f.source === 'overlay') {
    const circleChk = el('input', { type: 'checkbox', checked: Boolean(f.circle) });
    circleChk.addEventListener('change', () => commit(() => {
      if (circleChk.checked) {
        const [x, y, w, h] = f.rect || [100, 100, 16, 16];
        f.circle = clampPdfEllipse({ cx: x + w / 2, cy: y + h / 2, rx: Math.max(w / 2, 4.5), ry: Math.max(h / 2, 4.5) }, dims.width, dims.height);
      } else {
        delete f.circle;
      }
    }));
    const sec = el('div', { className: 'insp-section' },
      el('div', { className: 'micro', textContent: 'Checkbox Overlay Mode' }),
      el('label', { className: 'check', style: 'margin-top:8px' }, circleChk, el('span', { textContent: 'Draw ellipse instead of X check' })),
    );
    if (f.circle) {
      const cGrid = ['cx', 'cy', 'rx', 'ry'].map((k) => {
        const inp = el('input', { type: 'number', step: '0.1', value: String(f.circle[k]) });
        inp.addEventListener('change', () => commit(() => {
          f.circle = clampPdfEllipse({ ...f.circle, [k]: Number(inp.value) }, dims.width, dims.height);
        }));
        return makeInputField(k, inp);
      });
      sec.append(el('div', { className: 'insp-grid-4', style: 'margin-top:8px' }, ...cGrid));
    }
    body.append(sec);
  }

  if (['choice', 'select', 'radio'].includes(f.widget)) {
    const sec = el('div', { className: 'insp-section' });
    sec.append(el('div', { className: 'micro', textContent: 'Options' }));
    if (f.widget === 'choice') {
      const multChk = el('input', { type: 'checkbox', checked: Boolean(f.multiple) });
      multChk.addEventListener('change', () => commit(() => {
        if (multChk.checked) f.multiple = true;
        else delete f.multiple;
      }));
      sec.append(el('label', { className: 'check', style: 'margin:8px 0' }, multChk, el('span', { textContent: 'Allow multiple selections' })));
    }
    (f.options || []).forEach((opt, oi) => {
      const isOptSel = state.selection?.optionIndex === oi;
      const card = el('div', { className: `option-card${isOptSel ? ' active' : ''}` });
      const valIn = el('input', { type: 'text', value: opt.value || '' });
      valIn.addEventListener('change', () => commit(() => { opt.value = valIn.value.trim() || `OPT${oi + 1}`; }));
      const rmBtn = el('button', { type: 'button', className: 'secondary small', textContent: 'Remove' });
      rmBtn.disabled = f.options.length <= 1;
      rmBtn.addEventListener('click', () => commit(() => {
        f.options.splice(oi, 1);
        state.selection.optionIndex = undefined;
      }));
      card.append(
        el('div', { className: 'option-head' }, el('span', { className: 'mono', textContent: `#${oi + 1}` }), rmBtn),
        el('div', { className: 'insp-grid' }, makeInputField('Value', valIn, { full: f.widget === 'choice' })),
      );
      if (f.widget === 'choice' && f.source === 'overlay') {
        const eGrid = ['cx', 'cy', 'rx', 'ry'].map((k) => {
          const inp = el('input', { type: 'number', step: '0.1', value: String(opt[k] ?? '') });
          inp.addEventListener('change', () => commit(() => {
            Object.assign(opt, clampPdfEllipse({ ...opt, [k]: Number(inp.value) }, dims.width, dims.height));
          }));
          return makeInputField(k, inp);
        });
        card.append(el('div', { className: 'insp-grid-4', style: 'margin-top:6px' }, ...eGrid));
      } else {
        const lblIn = el('input', { type: 'text', value: opt.label || '' });
        lblIn.addEventListener('change', () => commit(() => { opt.label = lblIn.value; }));
        card.append(el('div', { className: 'insp-grid', style: 'margin-top:6px' }, makeInputField('Label', lblIn, { full: true })));
      }
      sec.append(card);
    });

    const addOptBtn = el('button', { type: 'button', className: 'secondary small', textContent: f.widget === 'choice' ? '+ Add option / draw ellipse' : '+ Add option' });
    addOptBtn.addEventListener('click', () => {
      if (f.widget === 'choice' && f.source === 'overlay') {
        const last = f.options?.[f.options.length - 1];
        const nextCircle = last && Number.isFinite(last.cx)
          ? clampPdfEllipse({ cx: last.cx + 20, cy: last.cy, rx: last.rx || 6.5, ry: last.ry || 4.5 }, dims.width, dims.height)
          : { cx: roundPt((f.rect?.[0] || 100) + 15), cy: roundPt((f.rect?.[1] || 100) + 8), rx: 6.5, ry: 4.5 };
        commit(() => {
          addChoiceOptionEllipse(f, nextCircle);
          state.selection.optionIndex = f.options.length - 1;
        });
      } else {
        commit(() => {
          f.options.push({ value: `OPT${f.options.length + 1}`, label: `Option ${f.options.length + 1}` });
        });
      }
    });
    sec.append(addOptBtn);
    body.append(sec);
  }

  if (f.type === 'calculated') {
    const formulaIn = el('input', { type: 'text', value: f.formula || '', placeholder: 'e.g. SUM(leg*_flight_total)' });
    formulaIn.addEventListener('change', () => commit(() => { f.formula = formulaIn.value.trim(); }));
    const fmtSel = el('select', {}, ...BUILDER_FORMATS.map((fmt) => el('option', { value: fmt, textContent: fmt })));
    fmtSel.value = f.format || 'decimal';
    fmtSel.addEventListener('change', () => commit(() => { f.format = fmtSel.value; }));
    const precIn = el('input', { type: 'number', min: '0', max: '6', value: f.precision ?? 1 });
    precIn.addEventListener('change', () => commit(() => {
      const n = Number(precIn.value);
      if (Number.isInteger(n) && n >= 0 && n <= 6) f.precision = n;
    }));
    body.append(
      el('div', { className: 'insp-section' },
        el('div', { className: 'micro', textContent: 'Calculated Formula' }),
        el('div', { className: 'insp-grid', style: 'margin-top:8px' },
          makeInputField('Formula', formulaIn, { full: true }),
          makeInputField('Format', fmtSel),
          makeInputField('Precision', precIn),
        ),
      ),
    );
  }

  // Actions: Duplicate, Array, Delete
  const dupBtn = el('button', { type: 'button', className: 'secondary small', textContent: 'Duplicate' });
  dupBtn.addEventListener('click', () => {
    commit(() => {
      const [copy] = duplicateFieldArray(f, {
        count: 1,
        dxPt: 18,
        dyPt: -18,
        startIndex: 2,
        pageWidth: dims.width,
        pageHeight: dims.height,
        existingFields: state.def.fields,
      });
      state.def.fields.push(copy);
      state.selection = { kind: 'field', name: copy.name };
    });
  });

  const arrBtn = el('button', { type: 'button', className: 'secondary small', textContent: 'Duplicate Array…' });
  arrBtn.addEventListener('click', () => openArrayDialogForField(f));

  const delBtn = el('button', { type: 'button', className: 'danger small', textContent: 'Delete Field' });
  delBtn.addEventListener('click', () => {
    showConfirmDialog({
      title: `Delete "${f.name}"?`,
      desc: 'This removes the field from the form definition. You can still Undo before saving.',
      submitLabel: 'Delete field',
      onConfirm: () => {
        commit(() => {
          state.def.fields = state.def.fields.filter((x) => x.name !== f.name);
          syncDefaultSigning(state.def);
          state.selection = null;
        });
      },
    });
  });

  body.append(
    el('div', { className: 'insp-section' },
      el('div', { className: 'actions' }, dupBtn, arrBtn, delBtn),
    ),
  );
  if (state.readOnly) {
    for (const ctrl of body.querySelectorAll('input, select, textarea, button')) ctrl.disabled = true;
  }
}

function renderStampInspector(body) {
  const s = state.def.serial;
  if (!s?.stamp) return;
  const dims = currentPageDims();
  const commit = (fn) => {
    pushUndoSnapshot();
    fn();
    refreshAfterMutation();
  };

  const coordInputs = ['X', 'Y', 'W', 'H'].map((lbl, idx) => {
    const inp = el('input', { type: 'number', step: '0.1', value: String(s.stamp.rect[idx]) });
    inp.addEventListener('change', () => {
      const next = [...s.stamp.rect];
      next[idx] = Number(inp.value);
      commit(() => {
        s.stamp.rect = clampPdfRect(next, dims.width, dims.height);
      });
    });
    return makeInputField(`${lbl} (pt)`, inp);
  });

  const schemeSel = el('select', {}, el('option', { value: 'global', textContent: 'global' }), el('option', { value: 'per-tail', textContent: 'per-line / asset (per-tail)' }));
  schemeSel.value = s.scheme || 'per-tail';
  schemeSel.addEventListener('change', () => commit(() => { s.scheme = schemeSel.value; }));

  const scopeSel = el(
    'select',
    {},
    el('option', { value: '', textContent: '— None —' }),
    ...(state.def.fields || []).map((f) => el('option', { value: f.name, textContent: f.name })),
  );
  scopeSel.value = s.scopeField || '';
  scopeSel.addEventListener('change', () => commit(() => {
    if (scopeSel.value) s.scopeField = scopeSel.value;
    else delete s.scopeField;
  }));

  const prefixIn = el('input', { type: 'text', value: s.prefix ?? '' });
  prefixIn.addEventListener('change', () => commit(() => { s.prefix = prefixIn.value; }));

  const padIn = el('input', { type: 'number', min: '0', max: '12', value: s.padding ?? 6 });
  padIn.addEventListener('change', () => commit(() => { s.padding = Math.trunc(Number(padIn.value) || 0); }));

  const rmBtn = el('button', { type: 'button', className: 'danger small', textContent: 'Remove Serial Stamp' });
  rmBtn.addEventListener('click', () => {
    showConfirmDialog({
      title: 'Remove serial configuration?',
      desc: 'Removes the serial stamp box and serial configuration from this form definition.',
      submitLabel: 'Remove stamp',
      onConfirm: () => {
        commit(() => {
          delete state.def.serial;
          state.selection = null;
        });
      },
    });
  });

  body.append(
    el('div', { className: 'insp-section' },
      el('div', { className: 'micro', textContent: 'Serial Stamp Geometry (pt)' }),
      el('div', { className: 'insp-grid-4', style: 'margin-top:8px' }, ...coordInputs),
    ),
    el('div', { className: 'insp-section' },
      el('div', { className: 'micro', textContent: 'Serial Configuration' }),
      el('div', { className: 'insp-grid', style: 'margin-top:8px' },
        makeInputField('Scheme', schemeSel),
        makeInputField('Scope Field', scopeSel),
        makeInputField('Prefix Template', prefixIn),
        makeInputField('Padding Digits', padIn),
      ),
    ),
    el('div', { className: 'insp-section' }, el('div', { className: 'actions' }, rmBtn)),
  );
}

function renderFieldsTab() {
  const fields = state.def?.fields || [];
  $('fieldsCount').textContent = String(fields.length);
  const query = ($('fieldSearch').value || '').trim().toLowerCase();
  const list = $('fieldsList');
  list.replaceChildren();

  const filtered = fields.filter(
    (f) => !query || f.name.toLowerCase().includes(query) || String(f.label || '').toLowerCase().includes(query),
  );
  if (!filtered.length) {
    list.append(el('p', { className: 'hint', textContent: fields.length ? 'No matching fields.' : 'No fields placed yet.' }));
    return;
  }

  for (const f of filtered) {
    const active = state.selection?.kind === 'field' && state.selection.name === f.name;
    const btn = el(
      'button',
      { type: 'button', className: `field-row${active ? ' active' : ''}` },
      el('span', { className: 'field-row-name', textContent: f.name }),
      el('span', { className: 'field-row-meta', textContent: `P${(f.page || 0) + 1} · ${f.widget} · ${f.source}` }),
    );
    btn.addEventListener('click', () => {
      state.selection = { kind: 'field', name: f.name };
      if (f.source === 'overlay' && (f.page || 0) !== state.pageIndex) {
        state.pageIndex = f.page || 0;
        void renderCurrentPage();
      } else {
        renderOverlays();
      }
      renderInspectorTab();
      renderFieldsTab();
      switchTab('inspector');
    });
    list.append(btn);
  }
}

function renderSettingsTab() {
  const container = $('settingsBody');
  container.replaceChildren();
  const d = state.def;
  if (!d) return;

  const commit = (fn) => {
    pushUndoSnapshot();
    fn();
    refreshAfterMutation();
  };

  const titleIn = el('input', { type: 'text', value: d.title || '' });
  titleIn.addEventListener('change', () => commit(() => { d.title = titleIn.value.trim(); }));

  const descIn = el('input', { type: 'text', value: d.description || '' });
  descIn.addEventListener('change', () => commit(() => { d.description = descIn.value; }));

  const verIn = el('input', { type: 'number', min: '1', value: String(d.version || 1) });
  verIn.addEventListener('change', () => commit(() => { d.version = Math.max(1, Math.trunc(Number(verIn.value) || 1)); }));

  const flatChk = el('input', { type: 'checkbox', checked: d.flatten !== false });
  flatChk.addEventListener('change', () => commit(() => { d.flatten = flatChk.checked; }));

  const retChk = el('input', { type: 'checkbox', checked: d.retainPdf !== false });
  retChk.addEventListener('change', () => commit(() => { d.retainPdf = retChk.checked; }));

  const draftsChk = el('input', { type: 'checkbox', checked: Boolean(d.drafts) });
  draftsChk.addEventListener('change', () => commit(() => { d.drafts = draftsChk.checked; }));

  const sigFields = (d.fields || []).filter((f) => f.widget === 'signature');
  const sigSel = el(
    'select',
    {},
    el('option', { value: '', textContent: '— None (unsigned submission) —' }),
    ...sigFields.map((f) => el('option', { value: f.name, textContent: f.name })),
  );
  sigSel.value = d.signing?.field || '';
  sigSel.addEventListener('change', () => commit(() => {
    if (!sigSel.value) {
      d.signing = sigFields.length ? null : undefined;
      if (d.signing === undefined) delete d.signing;
    } else {
      d.signing = {
        ...(d.signing && typeof d.signing === 'object' ? d.signing : {}),
        field: sigSel.value,
        requirePin: d.signing?.requirePin !== false,
        intent: d.signing?.intent || DEFAULT_SIGNING_INTENT,
      };
    }
  }));

  const requirePinChk = el('input', {
    type: 'checkbox',
    checked: Boolean(d.signing && d.signing.requirePin !== false),
    disabled: !d.signing,
  });
  requirePinChk.addEventListener('change', () => commit(() => {
    if (!d.signing) return;
    d.signing.requirePin = requirePinChk.checked;
  }));

  const sigWarn =
    sigFields.length > 0 && !d.signing && !(Array.isArray(d.stages) && d.stages.length > 0)
      ? el('div', {
          className: 'warn-banner',
          style: 'grid-column: 1 / -1; margin-top: 4px',
          textContent:
            'Warning: This form has a signature field, but Signing is set to None. Submissions will skip the signing PIN and will not record signer identity or signature SHA-256 evidence.',
        })
      : null;

  const intentIn = el('textarea', { rows: 2, value: d.signing?.intent || '', disabled: !d.signing });
  intentIn.addEventListener('change', () => commit(() => {
    if (!d.signing) return;
    if (intentIn.value.trim()) d.signing.intent = intentIn.value.trim();
    else delete d.signing.intent;
  }));

  const subjIn = el('input', { type: 'text', value: d.email?.subject || '' });
  subjIn.addEventListener('change', () => commit(() => {
    d.email = { ...(d.email || {}), subject: subjIn.value };
  }));

  const fnIn = el('input', { type: 'text', value: d.email?.filename || '' });
  fnIn.addEventListener('change', () => commit(() => {
    d.email = { ...(d.email || {}), filename: fnIn.value };
  }));

  const addSectionBtn = el('button', { type: 'button', className: 'secondary small', textContent: '+ Add section' });
  const secRows = (d.sections || []).map((sec, idx) => {
    const idIn = el('input', { type: 'text', value: sec.id || '' });
    idIn.addEventListener('change', () => commit(() => {
      const next = idIn.value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_') || `section_${idx + 1}`;
      const old = sec.id;
      sec.id = next;
      for (const f of d.fields || []) if (f.section === old) f.section = next;
    }));
    const tIn = el('input', { type: 'text', value: sec.title || '' });
    tIn.addEventListener('change', () => commit(() => { sec.title = tIn.value; }));
    const rmSecBtn = el('button', { type: 'button', className: 'secondary small', textContent: 'Remove' });
    rmSecBtn.disabled = (d.sections || []).length <= 1;
    rmSecBtn.addEventListener('click', () => commit(() => { d.sections.splice(idx, 1); }));
    return el('div', { className: 'option-card' },
      el('div', { className: 'option-head' }, el('span', { className: 'mono', textContent: `Section #${idx + 1}` }), rmSecBtn),
      el('div', { className: 'insp-grid' }, makeInputField('ID', idIn), makeInputField('Title', tIn)),
    );
  });
  addSectionBtn.addEventListener('click', () => commit(() => {
    if (!Array.isArray(d.sections)) d.sections = [];
    const n = d.sections.length + 1;
    d.sections.push({ id: `section_${n}`, title: `Section ${n}` });
  }));

  container.append(
    el('div', { className: 'insp-section' },
      el('div', { className: 'micro', textContent: 'Form Metadata' }),
      el('div', { className: 'insp-grid', style: 'margin-top:8px' },
        makeInputField('Title', titleIn, { full: true }),
        makeInputField('Description', descIn, { full: true }),
        makeInputField('Version', verIn),
      ),
      el('div', { className: 'insp-grid', style: 'margin-top:8px' },
        el('label', { className: 'check' }, flatChk, el('span', { textContent: 'Flatten PDF' })),
        el('label', { className: 'check' }, retChk, el('span', { textContent: 'Retain PDF' })),
        el('label', { className: 'check' }, draftsChk, el('span', { textContent: 'Allow drafts' })),
      ),
    ),
    el('div', { className: 'insp-section' },
      el('div', { className: 'micro', textContent: 'Signing & Delivery' }),
      el('div', { className: 'insp-grid', style: 'margin-top:8px' },
        makeInputField('Signature Field', sigSel, { full: true }),
        sigWarn,
        el('label', { className: 'check', style: 'grid-column: 1 / -1' }, requirePinChk, el('span', { textContent: 'Require signing PIN' })),
        makeInputField('Signing Intent', intentIn, { full: true }),
        makeInputField('Email Subject', subjIn, { full: true }),
        makeInputField('PDF Filename', fnIn, { full: true }),
      ),
    ),
    el('div', { className: 'insp-section' },
      el('div', { className: 'micro', style: 'margin-bottom:8px', textContent: 'Sections' }),
      ...secRows,
      addSectionBtn,
    ),
    el('div', { className: 'insp-section' },
      el('div', { className: 'micro', textContent: 'Template Info' }),
      el('p', {
        className: 'hint mono',
        textContent: `File: ${d.template || 'template.pdf'} · Pages: ${state.templateInfo?.pageCount || 1} · AcroForm: ${state.templateInfo?.acroFieldCount ?? 0} · SHA-256: ${String(state.templateInfo?.sha256 || '').slice(0, 12)}…`,
      }),
    ),
  );
  if (state.readOnly) {
    for (const ctrl of container.querySelectorAll('input, select, textarea, button')) ctrl.disabled = true;
  }
}

function renderJsonTab() {
  $('jsonPreview').textContent = state.def ? formatFormJson(state.def) : '';
}

function openArrayDialogForField(f) {
  $('arrayModalDesc').textContent = `Replicate "${f.name}" across a grid row/column using PDF point increments (positive X = right, positive Y = up).`;
  const m = /^leg(\d+)_(.+)$/.exec(f.name);
  $('arrayCount').value = m ? '7' : '3';
  $('arrayStart').value = m ? String(Number(m[1]) + 1) : '2';
  $('arrayDx').value = '54';
  $('arrayDy').value = '0';
  $('arrayNamePattern').value = m ? `leg{n}_${m[2]}` : `${f.name}_{n}`;
  $('arrayLabelPattern').value = m ? f.label.replace(/\bLeg \d+\b/i, 'Leg {n}') : `${f.label || f.name} {n}`;
  setStatus('arrayModalMsg', '', '');
  openModal('arrayModal');
}

async function saveCurrentForm() {
  if (!state.def || !state.formId || state.readOnly) return;
  const check = validateBuilderDraft(state.def);
  if (!check.ok) {
    setStatus('builderErr', 'err', check.errors.join(' · '));
    return;
  }
  setStatus('builderErr', '', '');
  setStatus('builderMsg', '', '');
  $('saveFormBtn').disabled = true;
  try {
    const res = await authFetch(`/api/admin/forms/${encodeURIComponent(state.formId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ def: state.def }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok) {
      setStatus('builderErr', 'err', formatAdminApiError(parsed, 'Failed to save form.json'));
      return;
    }
    state.def = parsed.data.def;
    state.status = 'configured';
    setDirty(false);
    await fetchFormList({ selectId: state.formId });
    refreshAfterMutation();
    setStatus(
      'builderMsg',
      'ok',
      `Saved ${parsed.data.path} (${state.def.fields.length} fields) as an inactive draft in the Forms Vault. Publish from /vault/ when ready.`,
    );
  } finally {
    $('saveFormBtn').disabled = !state.ready || state.readOnly;
  }
}

async function copyCurrentFormToDraft() {
  if (!state.formId || !state.ready) return;
  setStatus('builderErr', '', '');
  $('copyToEditBtn').disabled = true;
  try {
    const res = await authFetch(`/api/admin/vault/forms/${encodeURIComponent(state.formId)}/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.viewingVersion != null ? { version: state.viewingVersion } : {}),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.draftId) {
      setStatus('builderErr', 'err', formatAdminApiError(parsed, 'Could not create editable draft copy'));
      return;
    }
    const nextId = parsed.data.draftId;
    await fetchFormList({ selectId: nextId });
    await loadFormIntoBuilder(nextId);
    history.replaceState?.(null, '', `/builder/?form=${encodeURIComponent(nextId)}`);
    setStatus('builderMsg', 'ok', `Created editable draft "${nextId}". Make your edits, click Save, and publish from the Forms Vault.`);
  } finally {
    $('copyToEditBtn').disabled = !state.ready || !state.formId;
  }
}

async function previewCurrentForm() {
  if (!state.def || !state.formId) return;
  const check = validateBuilderDraft(state.def);
  if (!check.ok) {
    setStatus('builderErr', 'err', check.errors.join(' · '));
    return;
  }
  setStatus('builderErr', '', '');
  $('previewPdfBtn').disabled = true;
  try {
    const res = await authFetch(`/api/admin/forms/${encodeURIComponent(state.formId)}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ def: state.def }),
    });
    if (!res.ok) {
      const parsed = await parseApiResponse(res);
      setStatus('builderErr', 'err', formatAdminApiError(parsed, 'Preview render failed'));
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const win = window.open(url, '_blank', 'noopener');
    if (!win) {
      const a = document.createElement('a');
      a.href = url;
      a.download = `${state.formId}-preview.pdf`;
      a.click();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    setStatus('builderMsg', 'ok', 'Rendered live PDF preview with sample field values.');
  } finally {
    $('previewPdfBtn').disabled = false;
  }
}

function downloadFormJson() {
  if (!state.def) return;
  const blob = new Blob([formatFormJson(state.def)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${state.formId || 'form'}-form.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function nudgeSelection(dxPt, dyPt) {
  if (!state.def || !state.selection) return;
  const dims = currentPageDims();
  pushUndoSnapshot();
  if (state.selection.kind === 'stamp' && state.def.serial?.stamp?.rect) {
    state.def.serial.stamp.rect = movePdfRect(state.def.serial.stamp.rect, dxPt, dyPt, dims.width, dims.height);
  } else if (state.selection.kind === 'field') {
    const f = selectedField();
    if (!f) return;
    if (state.selection.optionIndex !== undefined && f.options?.[state.selection.optionIndex]) {
      Object.assign(f.options[state.selection.optionIndex], movePdfEllipse(f.options[state.selection.optionIndex], dxPt, dyPt, dims.width, dims.height));
    } else if (f.circle) {
      f.circle = movePdfEllipse(f.circle, dxPt, dyPt, dims.width, dims.height);
    } else if (Array.isArray(f.rect)) {
      f.rect = movePdfRect(f.rect, dxPt, dyPt, dims.width, dims.height);
    }
  }
  refreshAfterMutation();
}

// ---------------------------------------------------------------------------
// Synchronous event bindings before init()
// ---------------------------------------------------------------------------

$('formSelect').addEventListener('change', () => {
  const nextId = $('formSelect').value;
  if (!nextId || nextId === state.formId) return;
  if (state.dirty) {
    $('formSelect').value = state.formId;
    showConfirmDialog({
      title: 'Discard unsaved changes?',
      desc: `Switch from "${state.formId}" to "${nextId}" without saving?`,
      submitLabel: 'Discard & switch',
      onConfirm: () => { void loadFormIntoBuilder(nextId); },
    });
    return;
  }
  void loadFormIntoBuilder(nextId);
});

let blankIdTouched = false;

$('newBlankFormBtn').addEventListener('click', () => {
  $('blankFormForm').reset();
  blankIdTouched = false;
  setStatus('blankModalMsg', '', '');
  openModal('blankFormModal');
  $('blankFormTitle').focus();
});

$('blankModalCancelBtn').addEventListener('click', () => closeModal('blankFormModal'));

$('blankFormId').addEventListener('input', () => {
  blankIdTouched = Boolean($('blankFormId').value.trim());
});

$('blankFormTitle').addEventListener('input', () => {
  if (!blankIdTouched) {
    $('blankFormId').value = slugifyFormIdFromTitle($('blankFormTitle').value);
  }
});

$('blankFormForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const title = $('blankFormTitle').value.trim();
  if (!title) return setStatus('blankModalMsg', 'err', 'Enter a form title.');
  const rawId = $('blankFormId').value.trim() || slugifyFormIdFromTitle(title);
  const v = validateFormIdInput(rawId);
  if (!v.ok) return setStatus('blankModalMsg', 'err', v.message);
  const pages = Number($('blankPageCount').value || 1);
  if (!Number.isInteger(pages) || pages < 1 || pages > 10) {
    return setStatus('blankModalMsg', 'err', 'Pages must be a whole number from 1 to 10.');
  }

  $('blankModalSubmitBtn').disabled = true;
  setStatus('blankModalMsg', '', '');
  try {
    const res = await authFetch('/api/admin/forms/blank', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: v.value,
        title,
        pageSize: $('blankPageSize').value,
        orientation: $('blankOrientation').value,
        pages,
        includeHeader: $('blankIncludeHeader').checked,
      }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok) return setStatus('blankModalMsg', 'err', formatAdminApiError(parsed, 'Could not create blank form'));
    closeModal('blankFormModal');
    await fetchFormList({ selectId: v.value });
    await loadFormIntoBuilder(v.value);
  } finally {
    $('blankModalSubmitBtn').disabled = false;
  }
});

$('newFormBtn').addEventListener('click', () => {
  $('uploadFormForm').reset();
  setStatus('uploadModalMsg', '', '');
  openModal('uploadFormModal');
});

$('uploadModalCancelBtn').addEventListener('click', () => closeModal('uploadFormModal'));

$('uploadFormForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const v = validateFormIdInput($('uploadFormId').value);
  if (!v.ok) return setStatus('uploadModalMsg', 'err', v.message);
  const file = $('uploadPdfFile').files?.[0];
  if (!file) return setStatus('uploadModalMsg', 'err', 'Select a PDF template file.');

  $('uploadModalSubmitBtn').disabled = true;
  setStatus('uploadModalMsg', '', '');
  try {
    const title = $('uploadFormTitle').value.trim();
    const qs = new URLSearchParams({ id: v.value, ...(title ? { title } : {}) });
    const res = await authFetch(`/api/admin/forms?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: await file.arrayBuffer(),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok) return setStatus('uploadModalMsg', 'err', formatAdminApiError(parsed, 'Upload failed'));
    closeModal('uploadFormModal');
    await fetchFormList({ selectId: v.value });
    await loadFormIntoBuilder(v.value);
  } finally {
    $('uploadModalSubmitBtn').disabled = false;
  }
});

$('replacePdfBtn').addEventListener('click', () => {
  if (!state.formId) return;
  $('replacePdfForm').reset();
  setStatus('replaceModalMsg', '', '');
  openModal('replacePdfModal');
});

$('replaceModalCancelBtn').addEventListener('click', () => closeModal('replacePdfModal'));

$('replacePdfForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const file = $('replacePdfFile').files?.[0];
  if (!file) return setStatus('replaceModalMsg', 'err', 'Select an updated PDF template file.');
  $('replaceModalSubmitBtn').disabled = true;
  setStatus('replaceModalMsg', '', '');
  try {
    const res = await authFetch(`/api/admin/forms/${encodeURIComponent(state.formId)}/template.pdf`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf' },
      body: await file.arrayBuffer(),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok) return setStatus('replaceModalMsg', 'err', formatAdminApiError(parsed, 'Replace failed'));
    closeModal('replacePdfModal');
    await loadFormIntoBuilder(state.formId);
    setStatus('builderMsg', 'ok', 'Replaced template PDF and updated templateSha256.');
  } finally {
    $('replaceModalSubmitBtn').disabled = false;
  }
});

$('arrayModalCancelBtn').addEventListener('click', () => closeModal('arrayModal'));

$('arrayForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = selectedField();
  if (!f || !state.def) return closeModal('arrayModal');
  const dims = currentPageDims();
  const count = Number($('arrayCount').value);
  const startIndex = Number($('arrayStart').value);
  const dxPt = Number($('arrayDx').value);
  const dyPt = Number($('arrayDy').value);
  if (!Number.isInteger(count) || count < 1 || count > 50) {
    return setStatus('arrayModalMsg', 'err', 'Copies must be a whole number from 1 to 50.');
  }
  if (!Number.isFinite(dxPt) || !Number.isFinite(dyPt)) {
    return setStatus('arrayModalMsg', 'err', 'Step ΔX and ΔY must be numeric.');
  }
  pushUndoSnapshot();
  const created = duplicateFieldArray(f, {
    count,
    dxPt,
    dyPt,
    startIndex,
    namePattern: $('arrayNamePattern').value.trim(),
    labelPattern: $('arrayLabelPattern').value.trim(),
    pageWidth: dims.width,
    pageHeight: dims.height,
    existingFields: state.def.fields,
  });
  state.def.fields.push(...created);
  closeModal('arrayModal');
  refreshAfterMutation();
  setStatus('builderMsg', 'ok', `Added ${created.length} replicated fields.`);
});

$('confirmModalCancelBtn').addEventListener('click', () => {
  state.pendingConfirm = null;
  closeModal('confirmModal');
});

for (const modalId of ['blankFormModal', 'uploadFormModal', 'replacePdfModal', 'arrayModal', 'confirmModal']) {
  const dlg = $(modalId);
  if (!dlg) continue;
  dlg.addEventListener('cancel', (ev) => {
    ev.preventDefault();
    if (modalId === 'confirmModal') state.pendingConfirm = null;
    closeModal(modalId);
  });
  dlg.addEventListener('click', (ev) => {
    if (ev.target === dlg) {
      if (modalId === 'confirmModal') state.pendingConfirm = null;
      closeModal(modalId);
    }
  });
}

$('confirmModalForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const fn = state.pendingConfirm;
  state.pendingConfirm = null;
  closeModal('confirmModal');
  if (typeof fn === 'function') fn();
});

$('prevPageBtn').addEventListener('click', () => {
  if (state.pageIndex > 0) {
    state.pageIndex -= 1;
    void renderCurrentPage();
  }
});

$('nextPageBtn').addEventListener('click', () => {
  if (state.templateInfo && state.pageIndex < state.templateInfo.pageCount - 1) {
    state.pageIndex += 1;
    void renderCurrentPage();
  }
});

$('zoomOutBtn').addEventListener('click', () => {
  state.fitMode = false;
  state.zoom = Math.max(roundPt(state.zoom - 0.15), 0.35);
  void renderCurrentPage();
});

$('zoomInBtn').addEventListener('click', () => {
  state.fitMode = false;
  state.zoom = Math.min(roundPt(state.zoom + 0.15), 3);
  void renderCurrentPage();
});

$('zoomFitBtn').addEventListener('click', () => {
  state.fitMode = true;
  void renderCurrentPage();
});

for (const btn of document.querySelectorAll('.tool-btn')) {
  btn.addEventListener('click', () => setTool(btn.dataset.tool));
}
$('newWidgetSelect').addEventListener('change', () => updateToolHint());

for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
}

$('undoBtn').addEventListener('click', () => { if (!state.readOnly) applyUndo(); });
$('redoBtn').addEventListener('click', () => { if (!state.readOnly) applyRedo(); });
$('previewPdfBtn').addEventListener('click', () => { void previewCurrentForm(); });
$('downloadJsonBtn').addEventListener('click', downloadFormJson);
$('saveFormBtn').addEventListener('click', () => { void saveCurrentForm(); });
$('copyToEditBtn').addEventListener('click', () => { void copyCurrentFormToDraft(); });
$('fieldSearch').addEventListener('input', renderFieldsTab);

$('addDataFieldBtn').addEventListener('click', () => {
  if (!state.def || state.readOnly) return;
  pushUndoSnapshot();
  const name = nextUniqueFieldName('data_field', state.def.fields);
  state.def.fields.push({ name, label: name, type: 'input', widget: 'text', source: 'data', section: state.def.sections?.[0]?.id || 'general' });
  state.selection = { kind: 'field', name };
  switchTab('inspector');
  refreshAfterMutation();
  focusInspectorLabel();
});

$('copyJsonBtn').addEventListener('click', async () => {
  if (!state.def) return;
  await navigator.clipboard?.writeText?.(formatFormJson(state.def)).catch(() => {});
  $('jsonStatus').textContent = 'Copied to clipboard';
});

const svg = $('overlaySvg');
svg.addEventListener('pointerdown', handleSvgPointerDown);
svg.addEventListener('pointermove', handleSvgPointerMove);
svg.addEventListener('pointerup', handleSvgPointerUp);
svg.addEventListener('pointercancel', () => {
  state.drag = null;
  $('overlaySvg').querySelector('.ov-preview')?.remove();
});

document.addEventListener('keydown', (ev) => {
  if (!state.ready) return;
  const tag = String(document.activeElement?.tagName || '').toLowerCase();
  if (['input', 'textarea', 'select'].includes(tag)) return;
  if (state.readOnly) return;

  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'z') {
    ev.preventDefault();
    if (ev.shiftKey) applyRedo();
    else applyUndo();
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
    ev.preventDefault();
    void saveCurrentForm();
    return;
  }

  if (!ev.metaKey && !ev.ctrlKey && !ev.altKey) {
    const key = ev.key.toLowerCase();
    if (key === 'v') setTool('select');
    else if (key === 'r') setTool('rect');
    else if (key === 'e') setTool('ellipse');
    else if (key === 's') setTool('stamp');
    else if ((key === 'delete' || key === 'backspace') && state.selection && state.def) {
      ev.preventDefault();
      if (state.selection.kind === 'stamp') {
        showConfirmDialog({
          title: 'Remove serial configuration?',
          desc: 'Removes the serial stamp box and serial configuration from this form definition.',
          submitLabel: 'Remove stamp',
          onConfirm: () => {
            pushUndoSnapshot();
            delete state.def.serial;
            state.selection = null;
            refreshAfterMutation();
          },
        });
      } else if (state.selection.kind === 'field') {
        const f = selectedField();
        if (!f) return;
        if (state.selection.optionIndex !== undefined && f.options?.length > 1) {
          pushUndoSnapshot();
          f.options.splice(state.selection.optionIndex, 1);
          state.selection.optionIndex = undefined;
          refreshAfterMutation();
        } else {
          showConfirmDialog({
            title: `Delete "${f.name}"?`,
            desc: 'This removes the field from the form definition. You can still Undo before saving.',
            submitLabel: 'Delete field',
            onConfirm: () => {
              pushUndoSnapshot();
              state.def.fields = state.def.fields.filter((x) => x.name !== f.name);
              syncDefaultSigning(state.def);
              state.selection = null;
              refreshAfterMutation();
            },
          });
        }
      }
    } else if (['arrowleft', 'arrowright', 'arrowup', 'arrowdown'].includes(key) && state.selection) {
      ev.preventDefault();
      const step = ev.shiftKey ? 5 : 0.5;
      if (key === 'arrowleft') nudgeSelection(-step, 0);
      if (key === 'arrowright') nudgeSelection(step, 0);
      if (key === 'arrowup') nudgeSelection(0, step);
      if (key === 'arrowdown') nudgeSelection(0, -step);
    }
  }
});

async function init() {
  const authState = await fetchAuthState();
  if (!authState) {
    setStatus('builderErr', 'err', 'Cannot reach the server – check the connection and try again.');
    return;
  }
  if (!authState.authenticated && authState.mfaRequired) {
    redirectToMfa();
    return;
  }
  if (!authState.authenticated || !authState.user) {
    redirectToLogin();
    return;
  }

  state.user = authState.user;
  renderNav(state.user);

  if (state.plan !== 'solo' && state.user.role !== 'admin') {
    setStatus('builderErr', 'err', 'Administrator access is required to open the visual PDF field builder.');
    return;
  }

  try {
    const params = new URLSearchParams(location.search);
    const reqForm = params.get('form') || '';
    const rawVer = params.get('version');
    const reqVersion = rawVer && /^\d+$/.test(rawVer) ? Number(rawVer) : null;
    const initialId = await fetchFormList({ selectId: reqForm });
    state.ready = true;
    setControlsEnabled(true);
    updateReadOnlyUi();
    await loadFormIntoBuilder(initialId, { version: reqForm && initialId === reqForm ? reqVersion : null });
  } catch (err) {
    setStatus('builderErr', 'err', err.message || 'Unable to unlock builder controls (check MFA enrollment on /account.html).');
  }
}

void init();
