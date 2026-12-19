import * as pdfjs from '/vendor/pdfjs/legacy/build/pdf.min.mjs';
import { CSRF_HEADERS, redirectToLogin, renderNav, requireAuth } from '/auth.js';
import { imageFileToSignaturePng, mountSignaturePad } from '/sig-image.js';
import {
  CURRENT_SIGNATURE_VALUE,
  NEW_SIGNATURE_VALUE,
  canStartBatchSigning,
  dateOnPage,
  datePageOf,
  DEFAULT_PLACEMENT,
  formatBatchDatePreview,
  formatBatchIntroHint,
  formatBatchStep2Hint,
  formatBatchTimeZoneHint,
  moveBox,
  nextIndex,
  obviousNonPdf,
  pageOf,
  placeBoxAt,
  placementOnPage,
  prevIndex,
  progressText,
  resizeBox,
  resolveStep2SignatureSelection,
  sameBox,
  showDoneButton,
  step2SignatureStatus,
} from '/batch/logic.js';

pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/legacy/build/pdf.worker.min.mjs';

const $ = (id) => document.getElementById(id);
const state = {
  limits: { maxFileBytes: 5 * 1048576 },
  user: null,
  batchPinVerified: false,
  signingIntent: '',
  defaultKind: 'generic',
  defaultSerialEnabled: true,
  defaultSerialPrefix: 'DA-',
  pdfSigningEnabled: false,
  perLetterPin: false,
  batch: null,
  documents: [],
  index: 0,
  doc: null,
  box: { ...DEFAULT_PLACEMENT },
  applyAll: true,
  pageIndex: 0,
  pageCount: 1,
  savedSigners: [],
  defaultSignerId: null,
  step2SigMode: null,
  sigUrl: '',
  busy: false,
};

let pdfDoc = null;
let pdfLoadingTask = null;
let pdfKey = '';
let renderGen = 0;

function msg(el, text, kind = 'err') {
  el.className = `status${text ? ` show ${kind}` : ''}`;
  el.textContent = text;
}

async function api(method, path, { json, body, headers } = {}) {
  const h = { ...(method === 'GET' ? {} : CSRF_HEADERS), ...headers };
  let payload = body;
  if (json !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(json);
  }
  const res = await fetch(path, { method, headers: h, body: payload, cache: 'no-store' });
  if (res.status === 401) {
    const data = await res.clone().json().catch(() => ({}));
    if (data.locked) {
      redirectToLogin();
      throw Object.assign(new Error('Sign in required'), { locked: true });
    }
  }
  return res;
}

async function apiJson(method, path, options) {
  const res = await api(method, path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data.error || `Request failed (${res.status})`), {
      status: res.status,
      code: data.code,
      lockedUntil: data.lockedUntil,
      attemptsRemaining: data.attemptsRemaining,
    });
  }
  return data;
}

function route() {
  const m = /^#\/b\/(\d+)(?:\/q\/(\d+))?$/.exec(location.hash);
  if (!m) return showHome().catch(fail);
  if (m[2] != null) return showQueue(Number(m[1]), Number(m[2])).catch(fail);
  return showSetup(Number(m[1])).catch(fail);
}
window.addEventListener('hashchange', route);

function fail(err) {
  if (err.locked) return;
  const where = $('queue').hidden ? $('setupMsg') : $('qMsg');
  msg(where, err.message);
}

function show(name) {
  $('home').hidden = name !== 'home';
  $('setup').hidden = name !== 'setup';
  $('queue').hidden = name !== 'queue';
  document.body.classList.toggle('queue-open', name === 'queue');
}

// ---------- Home ----------

function batchLabel(b) {
  return b?.name || `Batch ${b?.id}`;
}

async function showHome() {
  show('home');
  const { batches } = await apiJson('GET', '/api/batch/batches');
  const list = $('batches');
  list.replaceChildren();
  if (!batches.length) {
    list.append(Object.assign(document.createElement('p'), { className: 'hint', textContent: 'No batches yet.' }));
    return;
  }
  for (const b of batches) {
    const a = document.createElement('a');
    a.className = 'card';
    a.href = `#/b/${b.id}`;
    a.append(
      Object.assign(document.createElement('h2'), { textContent: batchLabel(b) }),
      Object.assign(document.createElement('div'), { className: 'meta', textContent: batchSummary(b) }),
    );
    list.append(a);
  }
}

const batchSummary = (b) =>
  `${b.serialEnabled === false ? 'No serial' : b.serialScope || 'Serial'} · ${b.counts.total} documents · ${b.counts.signed} signed · ${b.counts.skipped} skipped${b.signerName ? ` · ${b.signerName}` : ''}${b.completedAt ? ' · completed' : ''}`;

function syncSerialPrefixField() {
  const on = $('batchSerialEnabled')?.checked !== false;
  if ($('batchSerialPrefixField')) $('batchSerialPrefixField').hidden = !on;
  if ($('batchSerialPrefix')) $('batchSerialPrefix').disabled = !on;
}
$('batchSerialEnabled')?.addEventListener('change', syncSerialPrefixField);

$('newBatch').addEventListener('click', async () => {
  $('newBatch').disabled = true;
  try {
    const name = $('batchName')?.value?.trim() || null;
    const kind = $('batchKind')?.value || state.defaultKind;
    const serialEnabled = $('batchSerialEnabled') ? $('batchSerialEnabled').checked : state.defaultSerialEnabled;
    const serialPrefix = serialEnabled ? $('batchSerialPrefix')?.value?.trim() || state.defaultSerialPrefix : undefined;
    const { batch } = await apiJson('POST', '/api/batch/batches', {
      json: { name, kind, serialEnabled, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...(serialPrefix ? { serialPrefix } : {}) },
    });
    if ($('batchName')) $('batchName').value = '';
    location.hash = `#/b/${batch.id}`;
  } catch (err) {
    fail(err);
  } finally {
    $('newBatch').disabled = false;
  }
});

// ---------- Setup ----------

function updateSetupHeading(batch) {
  const label = batchLabel(batch);
  const scopeTag = batch.serialEnabled === false ? 'No serial' : batch.serialScope || '';
  $('setupTitle').textContent = label;
  $('setupHeading').textContent = scopeTag ? `${label} · ${scopeTag}` : label;
  if ($('setupTimezoneHint')) {
    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    $('setupTimezoneHint').textContent = formatBatchTimeZoneHint(batch.timezone, browserTz);
  }
  if ($('setupBatchName')) $('setupBatchName').value = batch.name || '';
  if ($('setupRenameRow')) $('setupRenameRow').hidden = Boolean(batch.completedAt);
}

function renderHintWithFormsLink(el, { beforeForms, afterForms }) {
  if (!el) return;
  const link = Object.assign(document.createElement('a'), { href: '/', textContent: 'Forms' });
  el.replaceChildren(document.createTextNode(beforeForms), link, document.createTextNode(afterForms));
}

async function showSetup(id) {
  show('setup');
  msg($('setupMsg'), '');
  $('rejects').replaceChildren();
  $('rejects').hidden = true;
  const { batch, documents } = await apiJson('GET', `/api/batch/batches/${id}`);
  state.batch = batch;
  state.documents = documents;
  updateSetupHeading(batch);
  renderHintWithFormsLink(
    $('step2SigHint'),
    formatBatchStep2Hint({ serialEnabled: batch.serialEnabled !== false, pdfSigningEnabled: state.pdfSigningEnabled }),
  );
  renderFiles();
  await loadProfiles();
  await renderStep2Signature({ autoApply: true });
  syncStart();
  const zip = $('setupZip');
  zip.hidden = batch.counts.signed < 1;
  zip.href = `/api/batch/batches/${id}/download.zip`;
}

$('saveBatchName')?.addEventListener('click', async () => {
  if (!state.batch || state.batch.completedAt) return;
  $('saveBatchName').disabled = true;
  try {
    const { batch } = await apiJson('PATCH', `/api/batch/batches/${state.batch.id}`, {
      json: { name: $('setupBatchName')?.value ?? '' },
    });
    state.batch = batch;
    updateSetupHeading(batch);
    msg($('setupMsg'), batch.name ? `Renamed batch to "${batch.name}".` : `Cleared custom name (showing Batch ${batch.id}).`, 'ok');
  } catch (err) {
    if (!err.locked) msg($('setupMsg'), err.message);
  } finally {
    $('saveBatchName').disabled = false;
  }
});

function renderFiles() {
  const ul = $('files');
  ul.replaceChildren();
  for (const d of state.documents) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = d.filename;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = d.status === 'signed' ? d.serial || 'signed' : d.status === 'skipped' ? 'skipped' : `${d.pageCount} page${d.pageCount === 1 ? '' : 's'}`;
    li.append(name, meta);
    ul.append(li);
  }
  if (!state.documents.length) {
    ul.append(Object.assign(document.createElement('li'), { textContent: 'No PDFs yet.' }));
  }
}

function addReject(text) {
  const ul = $('rejects');
  ul.hidden = false;
  ul.append(Object.assign(document.createElement('li'), { textContent: text }));
}

const seen = new Map();
let uploadChain = Promise.resolve();

function take(fileList) {
  if (state.batch?.completedAt) return;
  const fresh = [];
  for (const file of fileList) {
    const key = `${file.name}:${file.size}:${file.lastModified}`;
    if (seen.get(key) && Date.now() - seen.get(key) < 2000) continue;
    seen.set(key, Date.now());
    fresh.push(file);
  }
  if (!fresh.length) return;
  uploadChain = uploadChain.then(() => uploadAll(fresh)).catch(fail);
}

async function uploadAll(files) {
  const id = state.batch.id;
  for (const file of files) {
    const local = obviousNonPdf(file);
    if (file.size > state.limits.maxFileBytes) {
      addReject(local || `"${file.name}" is larger than ${mb(state.limits.maxFileBytes)} MB.`);
      continue;
    }
    // Known non-PDFs are still sent, so the refusal is audited; the message shown is the same one.
    if (local) addReject(local);
    const res = await api('POST', `/api/batch/batches/${id}/documents?name=${encodeURIComponent(file.name)}`, {
      body: file,
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
    });
    if (!res.ok && !local) addReject((await res.json().catch(() => ({}))).error || `${file.name} was not added.`);
  }
  if (location.hash === `#/b/${id}`) {
    const { batch, documents } = await apiJson('GET', `/api/batch/batches/${id}`);
    state.batch = batch;
    state.documents = documents;
    renderFiles();
    syncStart();
  }
}

const mb = (bytes) => Number((bytes / 1048576).toFixed(2));

$('file').addEventListener('change', () => {
  if ($('file').files.length) take($('file').files);
  $('file').value = '';
});
const drop = $('drop');
drop.addEventListener('dragover', (e) => {
  e.preventDefault();
  drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  if (e.dataTransfer?.files?.length) take(e.dataTransfer.files);
});

async function loadProfiles() {
  const { signers, defaultSignerId } = await apiJson('GET', '/api/batch/signers');
  state.savedSigners = (signers || []).filter((s) => s.hasSignature);
  state.defaultSignerId = defaultSignerId ?? null;
}

function updateSavedSigPreview(mode, selectedValue) {
  const preview = $('savedSigPreview');
  const meta = $('savedSigMeta');
  if (!preview || !meta) return;
  if (mode === 'current') {
    const tag = encodeURIComponent(state.batch?.signatureSha256 || Date.now());
    preview.src = `/api/batch/batches/${state.batch.id}/signature.png?v=${tag}`;
    meta.textContent = state.batch?.signerName ? `Signer: ${state.batch.signerName}` : 'Current batch signature';
    return;
  }
  const prof = state.savedSigners.find((s) => String(s.id) === String(selectedValue));
  if (prof) {
    const tag = encodeURIComponent(prof.signatureSha256 || Date.now());
    preview.src = `/api/batch/signers/${prof.id}/signature.png?v=${tag}`;
    meta.textContent = prof.isDefault ? `Signer: ${prof.name} (Default)` : `Signer: ${prof.name}`;
  } else {
    preview.removeAttribute('src');
    meta.textContent = '';
  }
}

function applyStep2PanelMode(mode, selectedValue, { isDefaultAuto = false } = {}) {
  state.step2SigMode = mode;
  const isNew = mode === 'new';
  $('savedSigPanel').hidden = isNew;
  $('newSigPanel').hidden = !isNew;
  if (isNew) {
    if (!$('signerName').value.trim() && state.user?.displayName) {
      $('signerName').value = state.user.displayName;
    }
    pad.resize();
  } else {
    updateSavedSigPreview(mode, selectedValue);
  }
  const selectedProfile =
    mode === 'saved' ? state.savedSigners.find((s) => String(s.id) === String(selectedValue)) || null : null;
  const status = step2SignatureStatus({ mode, batch: state.batch, selectedProfile, isDefaultAuto });
  $('sigState').textContent = status.text;
  $('sigState').className = status.ok ? 'hint ok' : 'hint';
  syncStart();
}

async function applySavedSignatureProfile(profileId, { isDefaultAuto = false } = {}) {
  $('profile').disabled = true;
  try {
    const { batch } = await apiJson('PUT', `/api/batch/batches/${state.batch.id}/signature`, {
      json: { signerProfileId: Number(profileId), useSaved: true },
    });
    state.batch = batch;
    applyStep2PanelMode('saved', String(profileId), { isDefaultAuto });
    msg($('setupMsg'), '');
    syncStart();
  } catch (err) {
    if (!err.locked) msg($('setupMsg'), err.message);
  } finally {
    $('profile').disabled = Boolean(state.batch?.completedAt);
  }
}

async function renderStep2Signature({ autoApply = false } = {}) {
  const sel = resolveStep2SignatureSelection({
    batch: state.batch,
    savedSigners: state.savedSigners,
    defaultSignerId: state.defaultSignerId,
  });
  const select = $('profile');
  select.replaceChildren();
  for (const opt of sel.options) select.append(new Option(opt.label, opt.value));
  select.value = sel.selectedValue;
  applyStep2PanelMode(sel.mode, sel.selectedValue);
  if (autoApply && sel.autoApplyProfileId != null && !state.batch?.completedAt) {
    await applySavedSignatureProfile(sel.autoApplyProfileId, { isDefaultAuto: true });
  }
}

$('profile').addEventListener('change', async () => {
  const val = $('profile').value;
  if (val === NEW_SIGNATURE_VALUE) {
    msg($('setupMsg'), '');
    applyStep2PanelMode('new', val);
    return;
  }
  if (val === CURRENT_SIGNATURE_VALUE) {
    applyStep2PanelMode('current', val);
    return;
  }
  await applySavedSignatureProfile(Number(val));
});

$('saveSig').addEventListener('click', async () => {
  const signature = pad.png();
  if (!signature) return msg($('setupMsg'), 'Draw or upload a signature first.');
  const signerName = $('signerName').value.trim();
  if (!signerName) return msg($('setupMsg'), 'Enter the signer name.');
  $('saveSig').disabled = true;
  try {
    const { batch } = await apiJson('PUT', `/api/batch/batches/${state.batch.id}/signature`, {
      json: { signerName, signature, saveToProfile: $('saveProfile').checked },
    });
    state.batch = batch;
    pad.clear();
    msg($('setupMsg'), '');
    await loadProfiles();
    await renderStep2Signature({ autoApply: false });
    syncStart();
  } catch (err) {
    msg($('setupMsg'), err.message);
  } finally {
    $('saveSig').disabled = Boolean(state.batch?.completedAt);
  }
});

function syncStart() {
  const completed = Boolean(state.batch?.completedAt);
  const ready = canStartBatchSigning({ batch: state.batch, documents: state.documents, signatureMode: state.step2SigMode });
  $('start').hidden = completed;
  $('start').disabled = !ready;
  $('start').textContent = state.batch?.placement ? 'Continue signing' : 'Place and sign';
  $('drop').hidden = completed;
  $('file').disabled = completed;
  $('profile').disabled = completed;
  $('saveSig').disabled = completed;
  if (completed) $('newSigPanel').hidden = true;
  $('batchCompletedBadge').hidden = !completed;
  $('completeBatchBtn').hidden = completed || !(state.batch?.counts?.signed >= 1 && state.batch?.counts?.signing === 0);
  $('redeliverBatchBtn').hidden = !completed;
  const zip = $('setupZip');
  if (zip && state.batch) {
    zip.hidden = state.batch.counts.signed < 1;
    zip.href = `/api/batch/batches/${state.batch.id}/download.zip`;
  }
}

$('start').addEventListener('click', () => {
  if (!canStartBatchSigning({ batch: state.batch, documents: state.documents, signatureMode: state.step2SigMode })) return;
  const i = state.documents.findIndex((d) => d.status === 'pending' || d.status === 'skipped');
  location.hash = `#/b/${state.batch.id}/q/${i < 0 ? 0 : i}`;
});

async function runBatchDelivery(redeliver) {
  const btn = redeliver ? $('redeliverBatchBtn') : $('completeBatchBtn');
  btn.disabled = true;
  msg($('setupMsg'), '');
  try {
    const endpoint = redeliver ? 'deliver' : 'complete';
    const data = await apiJson('POST', `/api/batch/batches/${state.batch.id}/${endpoint}`);
    state.batch = data.batch;
    syncStart();
    const count = (data.deliveries || []).length;
    const text = redeliver
      ? count
        ? `Re-delivery queued (${count} destination${count === 1 ? '' : 's'}).`
        : 'Batch completed; no enabled batch/org delivery destinations matched.'
      : count
        ? `Batch completed & locked. Queued ${count} delivery job${count === 1 ? '' : 's'}.`
        : 'Batch completed & locked. (No enabled batch/org delivery destinations configured.)';
    msg($('setupMsg'), text, 'ok');
  } catch (err) {
    if (!err.locked) msg($('setupMsg'), err.message);
  } finally {
    btn.disabled = false;
  }
}

$('completeBatchBtn').addEventListener('click', () => void runBatchDelivery(false));
$('redeliverBatchBtn').addEventListener('click', () => void runBatchDelivery(true));

$('setupZip').addEventListener('click', (e) => {
  e.preventDefault();
  downloadZip(state.batch.id);
});

// ---------- Signature pad ----------

const pad = mountSignaturePad($('pad'));
$('clearPad').addEventListener('click', () => pad.clear());
$('uploadSig').addEventListener('click', () => $('sigFile').click());
$('sigFile').addEventListener('change', async () => {
  const file = $('sigFile').files?.[0];
  $('sigFile').value = '';
  if (!file) return;
  try {
    const png = await imageFileToSignaturePng(file);
    pad.loadDataUrl(png);
    msg($('setupMsg'), '');
  } catch (err) {
    msg($('setupMsg'), err.message);
  }
});

// ---------- Queue ----------

async function showQueue(batchId, index) {
  show('queue');
  msg($('qMsg'), '');
  const { batch, documents } = await apiJson('GET', `/api/batch/batches/${batchId}`);
  state.batch = batch;
  state.documents = documents;
  if (!documents.length) {
    location.hash = `#/b/${batchId}`;
    return;
  }
  if (batch.hasSignature) {
    const res = await api('GET', `/api/batch/batches/${batchId}/signature.png`);
    if (state.sigUrl) URL.revokeObjectURL(state.sigUrl);
    state.sigUrl = URL.createObjectURL(await res.blob());
  }
  $('boxDate').textContent = formatBatchDatePreview(new Date(), batch.timezone);
  $('boxImg').src = state.sigUrl;
  $('boxImg').hidden = !state.sigUrl;
  await openDoc(Math.min(index, documents.length - 1));
}

async function openDoc(index) {
  state.index = index;
  state.doc = state.documents[index];
  const rawBox = state.doc.placement || state.batch.placement || DEFAULT_PLACEMENT;
  state.box = rawBox.date ? { ...rawBox, date: { ...rawBox.date } } : { ...rawBox };
  state.applyAll = !state.doc.placement;
  state.pageCount = state.doc.pageCount;
  state.pageIndex = pageOf(state.box, state.pageCount);
  $('progress').textContent = progressText(index, state.documents.length);
  $('qName').textContent = state.doc.filename;
  const badge = $('qStatus');
  badge.textContent = state.doc.status === 'signed' ? state.doc.serial || 'Signed' : state.doc.status === 'skipped' ? 'Skipped' : 'To sign';
  badge.className = state.doc.status === 'signed' ? 'badge' : 'badge';
  setPressed();
  positionBox();
  updateQueueButtons();
  $('stageMsg').hidden = true;
  $('qZip').hidden = state.batch.counts.signed < 1 && state.doc.status !== 'signed';
  await renderCurrent();
}

function setPressed() {
  $('applyAll').setAttribute('aria-pressed', String(state.applyAll));
  $('onlyThis').setAttribute('aria-pressed', String(!state.applyAll));
}

function updateQueueButtons() {
  const doc = state.doc;
  const signed = doc.status === 'signed';
  const done = showDoneButton(state.documents, state.index);
  const sigPg = pageOf(state.box, state.pageCount);
  const datePg = datePageOf(state.box, state.pageCount);
  $('sign').hidden = done;
  $('sign').disabled = signed || state.busy;
  $('sign').textContent = signed ? 'Signed' : 'Sign';
  $('qDone').hidden = !done;
  $('qDone').disabled = state.busy;
  $('skip').disabled = doc.status !== 'pending' || state.busy;
  $('skip').textContent = doc.status === 'skipped' ? 'Skipped' : 'Skip';
  $('docPrev').disabled = prevIndex(state.index) < 0;
  $('docNext').disabled = nextIndex(state.documents, state.index) < 0;
  $('pagePrev').disabled = state.pageIndex <= 0;
  $('pageNext').disabled = state.pageIndex >= state.pageCount - 1;
  $('pageLabel').textContent = `Page ${state.pageIndex + 1} of ${state.pageCount}`;
  if ($('moveDateHere')) {
    $('moveDateHere').hidden = signed || state.pageCount <= 1;
    $('moveDateHere').disabled = signed || state.busy;
  }
  if ($('pagePlacementHint')) {
    const split = !signed && state.pageCount > 1 && sigPg !== datePg;
    $('pagePlacementHint').hidden = !split;
    if (split) $('pagePlacementHint').textContent = `Sig p.${sigPg + 1} · Date p.${datePg + 1}`;
  }
  $('applyAll').disabled = signed;
  $('onlyThis').disabled = signed;
  $('serialBadge').hidden = signed || state.pageIndex !== 0 || state.batch.serialEnabled === false;
  $('serialBadge').textContent = 'SERIAL NO. DRAFT';
}

async function renderCurrent() {
  const gen = ++renderGen;
  $('stageMsg').hidden = true;
  try {
    const doc = state.doc;
    const kind = doc.status === 'signed' ? 'signed' : 'original';
    const key = `${doc.id}:${kind}:${doc.signedSha256 || ''}`;
    if (pdfKey !== key) {
      const res = await api('GET', `/api/batch/batches/${doc.batchId}/documents/${doc.id}/${kind}.pdf`);
      const data = new Uint8Array(await res.arrayBuffer());
      // pdf.js 6 closes a document through its loading task; PDFDocumentProxy has no destroy().
      if (pdfLoadingTask) await pdfLoadingTask.destroy().catch(() => {});
      pdfLoadingTask = pdfjs.getDocument({
          data,
          cMapUrl: '/vendor/pdfjs/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
          wasmUrl: '/vendor/pdfjs/wasm/',
          isEvalSupported: false,
        });
      pdfDoc = await pdfLoadingTask.promise;
      pdfKey = key;
    }
    if (gen !== renderGen) return;
    const page = await pdfDoc.getPage(state.pageIndex + 1);
    const base = page.getViewport({ scale: 1 });
    const stage = $('stage');
    if (stage.clientHeight < 50) await new Promise((resolve) => requestAnimationFrame(resolve));
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const cssScale = Math.min((stage.clientWidth - 16) / base.width, (stage.clientHeight - 16) / base.height);
    const viewport = page.getViewport({ scale: Math.max(cssScale, 0.2) * ratio });
    const canvas = $('page');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${viewport.width / ratio}px`;
    canvas.style.height = `${viewport.height / ratio}px`;
    $('sheet').style.width = canvas.style.width;
    $('sheet').style.height = canvas.style.height;
    await page.render({ canvas, viewport }).promise;
    if (gen !== renderGen) return;
    positionBox();
    updateQueueButtons();
  } catch (err) {
    if (err.locked || gen !== renderGen) return;
    $('stageMsg').hidden = false;
    $('stageMsg').textContent = err.message;
  }
}

function positionBox() {
  const editable = state.doc.status !== 'signed';
  const sigOnPage = editable && pageOf(state.box, state.pageCount) === state.pageIndex;
  const dateOnPageFlag = editable && datePageOf(state.box, state.pageCount) === state.pageIndex && (Boolean(state.box.date) || sigOnPage);
  const el = $('box');
  const dateEl = $('boxDate');
  el.hidden = !sigOnPage;
  dateEl.hidden = !dateOnPageFlag;
  if (sigOnPage) {
    el.style.left = `${state.box.x * 100}%`;
    el.style.top = `${state.box.y * 100}%`;
    el.style.width = `${state.box.w * 100}%`;
    el.style.height = `${state.box.h * 100}%`;
  }
  if (!dateOnPageFlag) return;
  if (state.box.date) {
    dateEl.className = 'sigdate';
    dateEl.style.left = `${state.box.date.x * 100}%`;
    dateEl.style.top = `${state.box.date.y * 100}%`;
    dateEl.style.height = `${state.box.date.h * 100}%`;
  } else {
    dateEl.className = 'sigdate beside';
    dateEl.style.left = `${(state.box.x + state.box.w) * 100}%`;
    dateEl.style.top = `${state.box.y * 100}%`;
    dateEl.style.height = `${state.box.h * 100}%`;
  }
}

async function persistBox() {
  const id = state.batch.id;
  const box = state.box;
  if (state.applyAll) {
    if (!sameBox(box, state.batch.placement)) {
      state.batch = (await apiJson('PUT', `/api/batch/batches/${id}/placement`, { json: { placement: box } })).batch;
    }
    if (state.doc.placement) {
      state.doc = (await apiJson('PUT', `/api/batch/batches/${id}/documents/${state.doc.id}/placement`, { json: { placement: null } })).document;
      state.documents[state.index] = state.doc;
    }
  } else if (!sameBox(box, state.doc.placement)) {
    state.doc = (await apiJson('PUT', `/api/batch/batches/${id}/documents/${state.doc.id}/placement`, { json: { placement: box } })).document;
    state.documents[state.index] = state.doc;
  }
}

let drag = null;
$('box').addEventListener('pointerdown', (e) => {
  if (e.target.id === 'handle' || state.doc.status === 'signed') return;
  drag = { kind: 'move', px: e.clientX, py: e.clientY, rect: $('sheet').getBoundingClientRect(), start: state.box };
  $('box').setPointerCapture(e.pointerId);
});
$('handle').addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  drag = { kind: 'resize', rect: $('sheet').getBoundingClientRect(), start: state.box };
  $('handle').setPointerCapture(e.pointerId);
});
function onDrag(e) {
  if (!drag) return;
  const { rect, start } = drag;
  if (drag.kind === 'move') {
    state.box = moveBox(start, (e.clientX - drag.px) / rect.width, (e.clientY - drag.py) / rect.height);
  } else {
    state.box = resizeBox(start, (e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height);
  }
  positionBox();
}
$('box').addEventListener('pointermove', onDrag);
$('handle').addEventListener('pointermove', onDrag);
async function endDrag() {
  if (!drag) return;
  drag = null;
  try {
    await persistBox();
  } catch (err) {
    msg($('qMsg'), err.message);
  }
}
$('box').addEventListener('pointerup', endDrag);
$('handle').addEventListener('pointerup', endDrag);

let tap = null;
$('sheet').addEventListener('pointerdown', (e) => {
  if (e.target.closest('.sigbox') || state.doc?.status === 'signed') return;
  tap = { x: e.clientX, y: e.clientY };
});
$('sheet').addEventListener('pointerup', async (e) => {
  if (!tap) return;
  const start = tap;
  tap = null;
  if ((e.clientX - start.x) ** 2 + (e.clientY - start.y) ** 2 > 36) return;
  const rect = $('sheet').getBoundingClientRect();
  state.box = placementOnPage(placeBoxAt(state.box, (e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height), state.pageIndex, state.pageCount);
  positionBox();
  try {
    await persistBox();
  } catch (err) {
    msg($('qMsg'), err.message);
  }
});

async function gotoPage(index) {
  if (index < 0 || index >= state.pageCount || index === state.pageIndex) return;
  state.pageIndex = index;
  positionBox();
  updateQueueButtons();
  await renderCurrent();
}
$('pagePrev').addEventListener('click', () => gotoPage(state.pageIndex - 1));
$('pageNext').addEventListener('click', () => gotoPage(state.pageIndex + 1));
$('moveDateHere')?.addEventListener('click', async () => {
  if (state.doc.status === 'signed') return;
  state.box = dateOnPage(state.box, state.pageIndex, state.pageCount);
  positionBox();
  updateQueueButtons();
  try {
    await persistBox();
  } catch (err) {
    msg($('qMsg'), err.message);
  }
});

function setScope(all) {
  if (state.doc.status === 'signed' || state.applyAll === all) return;
  state.applyAll = all;
  setPressed();
  persistBox().catch((err) => msg($('qMsg'), err.message));
}
$('applyAll').addEventListener('click', () => setScope(true));
$('onlyThis').addEventListener('click', () => setScope(false));

function go(index) {
  if (index < 0) return;
  location.hash = `#/b/${state.batch.id}/q/${index}`;
}
$('docPrev').addEventListener('click', () => go(prevIndex(state.index)));
$('docNext').addEventListener('click', () => go(nextIndex(state.documents, state.index)));
$('qClose').addEventListener('click', () => (location.hash = `#/b/${state.batch.id}`));
$('qDone').addEventListener('click', () => (location.hash = ''));

async function sign() {
  if (state.busy || state.doc.status === 'signed') return;
  if (!state.batch.hasSignature) return msg($('qMsg'), 'Add the signature on the batch page first.');
  state.busy = true;
  updateQueueButtons();
  msg($('qMsg'), '');
  try {
    await persistBox();
    let payload = { placement: state.box };
    if (state.perLetterPin) {
      const creds = await promptPinGate({ mode: 'per-letter' });
      if (!creds) return;
      payload = { ...payload, pin: creds.pin, requirePin: true, intentConfirmed: creds.intentConfirmed };
    } else if (!state.batchPinVerified) {
      const ok = await promptPinGate({ mode: 'sitting' });
      if (!ok) return;
    }

    let out;
    try {
      out = await apiJson('POST', `/api/batch/batches/${state.batch.id}/documents/${state.doc.id}/sign`, { json: payload });
    } catch (err) {
      if (!state.perLetterPin && (err.code === 'pin_required' || err.code === 'pin_locked' || err.code === 'pin_not_set')) {
        state.batchPinVerified = false;
        const ok = await promptPinGate({ mode: 'sitting', initialError: err.message });
        if (!ok) return;
        out = await apiJson('POST', `/api/batch/batches/${state.batch.id}/documents/${state.doc.id}/sign`, { json: payload });
      } else {
        throw err;
      }
    }

    state.documents[state.index] = out.document;
    state.batch.counts.signed += out.alreadySigned ? 0 : 1;
    pdfKey = '';
    const n = nextIndex(state.documents, state.index);
    if (n >= 0) go(n);
    else {
      await openDoc(state.index);
      const signedLabel = out.document.serial ? `Signed ${out.document.serial}.` : 'Signed.';
      msg($('qMsg'), `${signedLabel} That's the last document — tap Done to return to the menu, or download the ZIP.`, 'ok');
      $('qZip').hidden = false;
    }
  } catch (err) {
    if (!err.locked) msg($('qMsg'), err.message);
  } finally {
    state.busy = false;
    updateQueueButtons();
  }
}
$('sign').addEventListener('click', sign);

if ($('perLetterPin')) {
  $('perLetterPin').addEventListener('change', (e) => {
    state.perLetterPin = Boolean(e.target.checked);
  });
}

let pinGateResolve = null;
let pinGateMode = 'sitting';

function closePinGate(result = null) {
  const dlg = $('pinGate');
  if (typeof dlg.close === 'function') {
    if (dlg.open) dlg.close();
  } else {
    dlg.removeAttribute('open');
  }
  $('batchPinInput').value = '';
  msg($('batchPinMsg'), '');
  const resolve = pinGateResolve;
  pinGateResolve = null;
  if (resolve) resolve(result);
}

function promptPinGate({ mode = 'sitting', initialError = '' } = {}) {
  pinGateMode = mode;
  $('pinGateTitle').textContent = mode === 'per-letter' ? 'Confirm PIN for this document' : 'Unlock batch signing sitting';
  $('batchPinSubmit').textContent = mode === 'per-letter' ? 'Verify & sign' : 'Unlock & sign';
  $('batchIntentText').textContent =
    state.signingIntent || 'I intend to sign these batch documents and attest that my signature is authentic.';
  $('batchIntentConfirm').checked = false;
  $('batchPinInput').value = '';
  $('batchPinHint').hidden = Boolean(state.user?.hasPin);
  msg($('batchPinMsg'), initialError);
  const dlg = $('pinGate');
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
  $('batchPinInput').focus();
  return new Promise((resolve) => {
    pinGateResolve = resolve;
  });
}

$('pinGate').addEventListener('cancel', (e) => {
  e.preventDefault();
  if (!$('batchPinSubmit').disabled) closePinGate(null);
});
$('pinGate').addEventListener('click', (e) => {
  if (e.target === $('pinGate') && !$('batchPinSubmit').disabled) closePinGate(null);
});
$('batchPinCancel').addEventListener('click', () => closePinGate(null));

$('pinGateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  msg($('batchPinMsg'), '');
  const intentConfirmed = $('batchIntentConfirm').checked;
  const pin = $('batchPinInput').value.trim();
  if (!intentConfirmed) return msg($('batchPinMsg'), 'Confirm the signature intent statement first.');
  if (!pin) return msg($('batchPinMsg'), 'Enter your signing PIN.');

  if (pinGateMode === 'per-letter') {
    return closePinGate({ pin, intentConfirmed });
  }

  $('batchPinSubmit').disabled = true;
  try {
    await apiJson('POST', '/api/auth/verify-batch-pin', { json: { pin, intentConfirmed } });
    state.batchPinVerified = true;
    closePinGate(true);
  } catch (err) {
    if (err.locked) return closePinGate(null);
    msg($('batchPinMsg'), err.message);
    $('batchPinInput').value = '';
    $('batchPinInput').focus();
  } finally {
    $('batchPinSubmit').disabled = false;
  }
});

$('skip').addEventListener('click', async () => {
  if (state.busy || state.doc.status !== 'pending') return;
  state.busy = true;
  updateQueueButtons();
  try {
    const { document } = await apiJson('POST', `/api/batch/batches/${state.batch.id}/documents/${state.doc.id}/skip`);
    state.documents[state.index] = document;
    state.batch.counts.skipped += 1;
    const n = nextIndex(state.documents, state.index);
    if (n >= 0) go(n);
    else await openDoc(state.index);
  } catch (err) {
    if (!err.locked) msg($('qMsg'), err.message);
  } finally {
    state.busy = false;
    updateQueueButtons();
  }
});

async function downloadZip(id) {
  try {
    const res = await api('GET', `/api/batch/batches/${id}/download.zip`);
    if (!res.ok) return msg($('setupMsg'), (await res.json().catch(() => ({}))).error || 'Download failed');
    const blob = await res.blob();
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name ? name[1] : `batch-${id}.zip`;
    document.body.append(a);
    a.click();
    a.remove();
  } catch (err) {
    if (!err.locked) msg($('qMsg'), err.message);
  }
}
$('qZip').addEventListener('click', () => downloadZip(state.batch.id));

window.addEventListener('resize', () => {
  if (!$('queue').hidden) renderCurrent();
});

(async () => {
  const user = await requireAuth();
  if (!user) return;
  renderNav(user);
  try {
    const session = await apiJson('GET', '/api/batch/session');
    state.limits = session.limits;
    state.user = session.user || user;
    state.batchPinVerified = Boolean(session.batchPinVerified);
    state.signingIntent = session.signingIntent || '';
    state.defaultKind = session.defaultKind || 'generic';
    state.defaultSerialEnabled = session.defaultSerialEnabled !== false;
    state.defaultSerialPrefix = session.defaultSerialPrefix || 'DA-';
    state.pdfSigningEnabled = Boolean(session.pdfSigningEnabled);
    renderHintWithFormsLink($('batchIntroHint'), formatBatchIntroHint({ pdfSigningEnabled: state.pdfSigningEnabled }));
    if ($('batchKind')) $('batchKind').value = state.defaultKind;
    if ($('batchSerialEnabled')) $('batchSerialEnabled').checked = state.defaultSerialEnabled;
    if ($('batchSerialPrefix') && !$('batchSerialPrefix').value.trim()) {
      $('batchSerialPrefix').value = state.defaultSerialPrefix;
    }
    syncSerialPrefixField();
    route();
  } catch (err) {
    if (!err.locked) msg($('setupMsg'), 'Cannot reach the server – check the connection and try again.');
  }
})();
