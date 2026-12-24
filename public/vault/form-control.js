import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import { formatAdminApiError, parseApiResponse } from '/admin/admin-logic.js';
import { validateVoidSerialInput } from '/configure/configure-logic.js';
import {
  canRetryJob,
  adapterLabel,
  filterDestinationsForForm,
  jobStatusLabel,
  jobStatusPillKind,
  summarizeDestinationTarget,
  validateDestinationInput,
} from '/delivery/delivery-logic.js';
import {
  computeEffectiveNextNumber,
  expandPrefixTemplate,
  formatSerialPreview,
  validateFormSerialPolicyInput,
  validateSerialLineInput,
} from '/vault/vault-logic.js';

const $ = (id) => document.getElementById(id);

const CONTROLS = [
  'toggleFormActiveBtn',
  'copyFormBtn',
  'guestSigningToggle',
  'saveGuestSigningBtn',
  'modeSingle',
  'modeLines',
  'modeNone',
  'singlePrefix',
  'singlePadding',
  'singleStart',
  'lineSourceField',
  'lineSourcePicker',
  'linesScopeField',
  'linesScopeLabel',
  'linesAllowAdHoc',
  'linesPrefixTemplate',
  'linesPadding',
  'linesStart',
  'savePolicyBtn',
  'lineKey',
  'lineLabel',
  'linePrefix',
  'linePadding',
  'lineStart',
  'saveLineBtn',
  'resetLineFormBtn',
  'ledgerLineFilter',
  'ledgerStatusFilter',
  'ledgerQuery',
  'ledgerSearchBtn',
  'ledgerResetBtn',
  'fdName',
  'fdAdapter',
  'fdEmailTo',
  'fdWebhookUrl',
  'fdSaveBtn',
];

let ctrlReady = false;
let currentFormId = new URLSearchParams(location.search).get('form') || '';
let currentState = null;
let allowPrivateDeliveryUrls = false;
let linePrefixTouched = false;
let voidModalState = null;
let confirmModalState = null;
let publishModalState = null;

function setMsg(el, kind, text, { scroll = false } = {}) {
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  if (kind === 'err') el.setAttribute('role', 'alert');
  else if (kind === 'ok') el.setAttribute('role', 'status');
  el.textContent = text;
  if (scroll && kind && text) {
    el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }
}

function setControlsEnabled(enabled) {
  for (const id of CONTROLS) {
    const el = $(id);
    if (el) el.disabled = !enabled;
  }
}

function clearFieldInvalid(fieldId) {
  const el = $(fieldId);
  if (!el) return;
  el.classList.remove('invalid');
  el.removeAttribute('aria-invalid');
}

function markFieldInvalid(fieldId) {
  const el = $(fieldId);
  if (!el) return;
  el.classList.add('invalid');
  el.setAttribute('aria-invalid', 'true');
  el.focus?.();
}

function cell(text, cls = '') {
  const td = document.createElement('td');
  if (cls) td.className = cls;
  td.textContent = text;
  return td;
}

function pillCell(text, kind = '') {
  const td = document.createElement('td');
  const span = document.createElement('span');
  span.className = kind ? `pill ${kind}` : 'pill';
  span.textContent = text;
  td.append(span);
  return td;
}

function findLine(key) {
  const target = String(key || '').trim().toUpperCase();
  return (currentState?.lines || []).find((l) => (l.lineKey || l.scope).toUpperCase() === target) || null;
}

function updateSinglePreview() {
  const prefix = $('singlePrefix').value;
  const paddingRaw = $('singlePadding').value.trim();
  const startRaw = $('singleStart').value.trim();
  const padding = /^\d+$/.test(paddingRaw) ? Number(paddingRaw) : -1;
  const start = /^\d+$/.test(startRaw) ? Number(startRaw) : null;
  if (padding < 0 || padding > 12 || start === null) {
    $('singlePreview').textContent = 'Enter valid padding (0–12) and START number to preview.';
    return;
  }
  const existing = currentState?.singleCounter?.configured ? currentState.singleCounter : null;
  const effectiveNext = computeEffectiveNextNumber(start, existing ? existing.nextNumber : null);
  const preview = formatSerialPreview(prefix, padding, effectiveNext);
  $('singlePreview').textContent =
    existing && existing.nextNumber > start
      ? `Next serial stays "${preview}" (#${effectiveNext}) — lowering START never moves an existing counter backwards.`
      : `Next serial: "${preview}" (#${effectiveNext}).`;
}

function updateLinePreview() {
  const rawKey = $('lineKey').value.trim().toUpperCase();
  const prefix = $('linePrefix').value;
  const paddingRaw = $('linePadding').value.trim();
  const startRaw = $('lineStart').value.trim();
  const padding = /^\d+$/.test(paddingRaw) ? Number(paddingRaw) : -1;
  const start = /^\d+$/.test(startRaw) ? Number(startRaw) : null;
  if (!rawKey) {
    $('linePreview').textContent = 'Enter a line key to preview its next serial.';
    return;
  }
  if (padding < 0 || padding > 12 || start === null) {
    $('linePreview').textContent = 'Enter valid padding (0–12) and START number to preview.';
    return;
  }
  const existing = findLine(rawKey);
  const effectiveNext = computeEffectiveNextNumber(start, existing ? existing.nextNumber : null);
  const preview = formatSerialPreview(prefix, padding, effectiveNext);
  $('linePreview').textContent =
    existing && existing.nextNumber > start
      ? `${rawKey}: next serial stays "${preview}" (#${effectiveNext}) — lowering START never moves backwards.`
      : `${rawKey}: next serial "${preview}" (#${effectiveNext}).`;
}

function syncPolicySubsections() {
  const mode = $('modeSingle').checked ? 'single' : $('modeLines').checked ? 'lines' : 'none';
  $('singleConfigFields').hidden = mode !== 'single';
  $('linesConfigFields').hidden = mode !== 'lines';
  const isFieldSource = $('lineSourceField').checked;
  $('scopeFieldWrap').hidden = !isFieldSource;
  $('allowAdHocWrap').hidden = !isFieldSource;
  if (ctrlReady) {
    const hasInputs = ($('linesScopeField').options?.length || 0) > 0;
    $('lineSourceField').disabled = !hasInputs;
  }
}

function resetLineForm() {
  linePrefixTouched = false;
  $('lineKey').value = '';
  $('lineLabel').value = '';
  const tpl = currentState?.serialConfig?.lines?.prefixTemplate ?? '';
  $('linePrefix').value = tpl.includes('{') ? '' : tpl;
  $('linePadding').value = String(currentState?.serialConfig?.lines?.padding ?? 5);
  $('lineStart').value = String(currentState?.serialConfig?.lines?.startNumber ?? 1);
  for (const id of ['lineKey', 'lineLabel', 'linePrefix', 'linePadding', 'lineStart']) clearFieldInvalid(id);
  updateLinePreview();
}

function loadLineIntoForm(line) {
  linePrefixTouched = true;
  $('lineKey').value = line.lineKey || line.scope;
  $('lineLabel').value = line.label || '';
  $('linePrefix').value = line.prefix;
  $('linePadding').value = String(line.padding);
  $('lineStart').value = String(line.startNumber);
  for (const id of ['lineKey', 'lineLabel', 'linePrefix', 'linePadding', 'lineStart']) clearFieldInvalid(id);
  updateLinePreview();
  $('lineStart').focus?.();
}

function renderLinesTable(state) {
  const body = $('serialLinesBody');
  body.replaceChildren();
  const lines = state.lines || [];
  if (!lines.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 10;
    td.className = 'hint';
    td.textContent = 'No serial lines configured yet. Add one below.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const l of lines) {
    const tr = document.createElement('tr');
    const actTd = document.createElement('td');
    actTd.className = 'row-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'secondary small';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => loadLineIntoForm(l));

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'secondary small';
    toggleBtn.textContent = l.active === false ? 'Activate' : 'Archive';
    toggleBtn.addEventListener('click', () => {
      void toggleLineActive(l, l.active === false, toggleBtn);
    });

    const serialsBtn = document.createElement('button');
    serialsBtn.type = 'button';
    serialsBtn.className = 'secondary small';
    serialsBtn.textContent = 'Serials';
    serialsBtn.addEventListener('click', () => {
      $('ledgerLineFilter').value = l.lineKey || l.scope;
      void refreshLedger();
      $('formLedgerCard').scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });

    actTd.append(editBtn, toggleBtn, serialsBtn);
    tr.append(
      cell(l.lineKey || l.scope, 'mono'),
      cell(l.label || l.lineKey || l.scope),
      cell(JSON.stringify(l.prefix), 'mono'),
      cell(String(l.padding), 'mono'),
      cell(String(l.startNumber), 'mono'),
      cell(String(l.nextNumber), 'mono'),
      cell(l.nextFormatted, 'mono'),
      cell(`${l.issuedCount} / ${l.voidCount}`, 'mono'),
      pillCell(l.active === false ? 'archived' : 'active', l.active === false ? '' : 'green'),
      actTd,
    );
    body.append(tr);
  }
}

function renderState(state, { resetLine = false } = {}) {
  currentState = state;
  const f = state.form;
  const cfg = state.serialConfig;

  document.title = `${f.title} Controls - Ready 4 Forms`;
  $('formControlTitle').textContent = f.title;
  $('formOriginMeta').textContent = [f.origin === 'bundled' ? 'Shipped Form' : 'Custom Form', f.category].filter(Boolean).join(' · ');
  $('formOverviewName').textContent = f.title;
  $('formOverviewDesc').textContent = f.description || `Form ID: ${f.id}`;
  $('formOverviewTech').textContent = `ID: ${f.id} · Version ${f.version} · Template SHA-256: ${String(f.templateSha256 || '').slice(0, 16)}…`;

  const badge = $('formActiveBadge');
  badge.textContent = f.active ? 'Active' : 'Inactive';
  badge.className = f.active ? 'pill green' : 'pill';
  $('toggleFormActiveBtn').textContent = f.active ? 'Deactivate Form' : 'Publish…';
  $('toggleFormActiveBtn').className = f.active ? 'secondary' : '';
  $('copyFormBtn').hidden = !f.active;

  $('openFormLink').hidden = !f.active;
  $('openFormLink').href = f.id === 'cdc-attachment-a' ? '/forms/cdc-attachment-a/' : `/fill.html?form=${encodeURIComponent(f.id)}`;
  $('openGuestLinksBtn').hidden = !(f.active && f.guestSigningEnabled);
  $('openGuestLinksBtn').href = `/guest-links/?form=${encodeURIComponent(f.id)}`;
  $('openBuilderLink').href = `/builder/?form=${encodeURIComponent(f.id)}`;
  const builderBtn = $('openBuilderLink')?.querySelector('button');
  if (builderBtn) builderBtn.textContent = f.active ? 'View in Builder' : 'Edit in Builder';
  $('openRecordsLink').href = `/records/?formId=${encodeURIComponent(f.id)}`;

  const guestSupported = f.guestSigningSupported !== false;
  const guestEnabled = Boolean(guestSupported && f.guestSigningEnabled);
  const guestBadge = $('guestSigningBadge');
  guestBadge.textContent = !guestSupported ? 'Multi-Stage Only' : guestEnabled ? 'Enabled' : 'Disabled';
  guestBadge.className = guestEnabled ? 'pill green' : 'pill';
  $('guestSigningUnsupportedNotice').hidden = guestSupported;
  $('guestSigningForm').hidden = !guestSupported;
  $('guestSigningToggle').checked = guestEnabled;
  $('manageGuestLinksLink').hidden = !guestEnabled;
  $('manageGuestLinksLink').href = `/guest-links/?form=${encodeURIComponent(f.id)}`;

  const modeBadge = $('serialModeBadge');
  if (cfg.mode === 'inherit') {
    modeBadge.textContent = 'Inherited';
    modeBadge.className = 'pill amber';
    $('serialInheritedNotice').hidden = false;
    $('serialInheritedNotice').replaceChildren(
      document.createTextNode(`This form shares a lockstep serial counter with `),
      Object.assign(document.createElement('a'), {
        href: `/vault/form.html?form=${encodeURIComponent(state.ownerForm?.id || '')}`,
        textContent: state.ownerForm?.title || state.ownerForm?.id || 'parent form',
      }),
      document.createTextNode('. Configure serial settings and lines on the parent form.'),
    );
    $('serialNoStampNotice').hidden = true;
    $('serialPolicyForm').hidden = true;
    $('serialLinesCard').hidden = true;
  } else if (!f.hasStamp) {
    modeBadge.textContent = 'No Serial Stamp';
    modeBadge.className = 'pill';
    $('serialInheritedNotice').hidden = true;
    $('serialNoStampNotice').hidden = false;
    $('serialNoStampNotice').replaceChildren(
      document.createTextNode('This form has no Serial Stamp box on its PDF template yet. '),
      Object.assign(document.createElement('a'), {
        href: `/builder/?form=${encodeURIComponent(f.id)}`,
        textContent: 'Place a Serial Stamp in Visual Builder →',
      }),
    );
    $('serialPolicyForm').hidden = true;
    $('serialLinesCard').hidden = true;
  } else {
    $('serialInheritedNotice').hidden = true;
    $('serialNoStampNotice').hidden = true;
    $('serialPolicyForm').hidden = false;
    modeBadge.textContent = cfg.mode === 'single' ? 'Single Sequential' : cfg.mode === 'lines' ? 'Multiple Lines' : 'Disabled';
    modeBadge.className = cfg.mode === 'none' ? 'pill' : 'pill green';

    $('modeSingle').checked = cfg.mode === 'single';
    $('modeLines').checked = cfg.mode === 'lines';
    $('modeNone').checked = cfg.mode === 'none';

    const sc = state.singleCounter || cfg.single || { prefix: '', padding: 5, startNumber: 1 };
    $('singlePrefix').value = sc.prefix ?? '';
    $('singlePadding').value = String(sc.padding ?? 5);
    $('singleStart').value = String(sc.startNumber ?? 1);
    $('singleStatusSummary').textContent = sc.configured
      ? `Active counter · Next serial: "${sc.nextFormatted}" (#${sc.nextNumber}) · Issued: ${sc.issuedCount}, Void: ${sc.voidCount}`
      : `Not initialized yet · First issue would be "${formatSerialPreview(sc.prefix, sc.padding, sc.startNumber)}" (#${sc.startNumber})`;
    updateSinglePreview();

    const fieldSel = $('linesScopeField');
    fieldSel.replaceChildren();
    for (const inf of state.inputFields || []) {
      const opt = document.createElement('option');
      opt.value = inf.name;
      opt.textContent = `${inf.label} (${inf.name})`;
      fieldSel.append(opt);
    }

    const linesCfg = cfg.lines || {};
    const effectiveSource = linesCfg.lineSource === 'field' && (state.inputFields || []).length > 0 ? 'field' : 'picker';
    $('lineSourceField').checked = effectiveSource === 'field';
    $('lineSourcePicker').checked = effectiveSource !== 'field';
    if (linesCfg.scopeField) fieldSel.value = linesCfg.scopeField;
    $('linesScopeLabel').value = linesCfg.scopeLabel || 'Serial Line';
    $('linesAllowAdHoc').checked = Boolean(linesCfg.allowAdHocLines);
    $('linesPrefixTemplate').value = linesCfg.prefixTemplate ?? '';
    $('linesPadding').value = String(linesCfg.padding ?? 5);
    $('linesStart').value = String(linesCfg.startNumber ?? 1);

    syncPolicySubsections();
    $('serialLinesCard').hidden = cfg.mode !== 'lines';
    renderLinesTable(state);
    if (resetLine) resetLineForm();
  }

  const lineFilter = $('ledgerLineFilter');
  const prevFilter = lineFilter.value;
  lineFilter.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: 'All lines' }));
  if (state.singleCounter?.configured) {
    lineFilter.append(Object.assign(document.createElement('option'), { value: 'default', textContent: 'Default (single counter)' }));
  }
  for (const l of state.lines || []) {
    const key = l.lineKey || l.scope;
    const label = l.label && l.label !== key ? `${key} — ${l.label}` : key;
    lineFilter.append(Object.assign(document.createElement('option'), { value: key, textContent: label }));
  }
  lineFilter.value = [...lineFilter.options].some((o) => o.value === prevFilter) ? prevFilter : '';
}

function renderLedgerRows(serials) {
  const body = $('serialLedgerBody');
  body.replaceChildren();
  if (!serials.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'hint';
    td.textContent = 'No serials match these filters yet.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const s of serials) {
    const tr = document.createElement('tr');
    const recTd = document.createElement('td');
    if (s.submissionId != null) {
      const a = document.createElement('a');
      a.href = `/records/?serial=${encodeURIComponent(s.formatted)}`;
      a.textContent = `${s.submissionFormId || 'record'} #${s.submissionId}${s.submissionTail ? ` (${s.submissionTail})` : ''}`;
      recTd.append(a);
    } else {
      recTd.className = 'hint';
      recTd.textContent = '—';
    }
    const voidTd = document.createElement('td');
    if (s.status === 'void') {
      voidTd.textContent = [s.voidReason || 'Voided', s.voidedByName ? `by ${s.voidedByName}` : ''].filter(Boolean).join(' · ');
    } else {
      voidTd.className = 'hint';
      voidTd.textContent = '—';
    }
    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    if (s.status === 'issued') {
      const voidBtn = document.createElement('button');
      voidBtn.type = 'button';
      voidBtn.className = 'danger small';
      voidBtn.textContent = 'Void';
      voidBtn.addEventListener('click', () => openVoidModal(s, voidBtn));
      actTd.append(voidBtn);
    } else {
      const span = document.createElement('span');
      span.className = 'hint';
      span.textContent = 'Voided';
      actTd.append(span);
    }
    const lineDisplay = s.scopeLabel && s.scopeLineKey && s.scopeLabel !== s.scopeLineKey
      ? `${s.scopeLineKey} (${s.scopeLabel})`
      : s.scopeLineKey || s.scope;
    tr.append(
      cell(s.formatted, 'mono'),
      cell(lineDisplay, 'mono'),
      pillCell(s.status, s.status === 'issued' ? 'green' : 'red'),
      cell(s.issuedAt ? new Date(s.issuedAt).toLocaleString() : '—'),
      recTd,
      voidTd,
      actTd,
    );
    body.append(tr);
  }
}

async function refreshControl({ resetLine = false } = {}) {
  const res = await authFetch(`/api/admin/forms/${encodeURIComponent(currentFormId)}/serial-control`);
  const parsed = await parseApiResponse(res);
  if (!parsed.ok || !parsed.isJson || !parsed.data?.form) {
    setMsg($('ctrlErr'), 'err', formatAdminApiError(parsed, `Could not load controls for "${currentFormId}"`));
    return false;
  }
  renderState(parsed.data, { resetLine });
  void refreshVersions();
  return true;
}

function renderVersionHistory(data) {
  const versions = data?.versions || [];
  $('versionCountBadge').textContent = `${versions.length} version${versions.length === 1 ? '' : 's'}`;
  const body = $('versionHistoryBody');
  body.replaceChildren();
  if (!versions.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'hint';
    td.textContent = 'No published version history yet.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const v of versions) {
    const tr = document.createElement('tr');
    const whenParts = [];
    if (v.publishedAt) whenParts.push(`Published ${new Date(v.publishedAt).toLocaleString()}`);
    if (v.retiredAt) whenParts.push(`Retired ${new Date(v.retiredAt).toLocaleString()}`);

    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    const viewA = document.createElement('a');
    viewA.href = `/builder/?form=${encodeURIComponent(currentFormId)}&version=${encodeURIComponent(v.version)}`;
    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'secondary small';
    viewBtn.textContent = 'View';
    viewA.append(viewBtn);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'secondary small';
    copyBtn.textContent = 'Copy to draft';
    copyBtn.addEventListener('click', () => {
      void performCopyToDraft(v.version, copyBtn);
    });
    actTd.append(viewA, copyBtn);

    const pillKind = v.status === 'active' ? 'green' : '';
    tr.append(
      cell(`v${v.version}`, 'mono'),
      pillCell(v.status, pillKind),
      cell(v.title || currentFormId),
      cell(String(v.fieldCount ?? 0), 'mono'),
      cell(String(v.submissionCount ?? 0), 'mono'),
      cell(whenParts.join(' · ') || '—'),
      actTd,
    );
    body.append(tr);
  }
}

async function refreshVersions() {
  try {
    const res = await authFetch(`/api/admin/vault/forms/${encodeURIComponent(currentFormId)}/versions`);
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !Array.isArray(parsed.data?.versions)) {
      $('versionCountBadge').textContent = '—';
      return false;
    }
    renderVersionHistory(parsed.data);
    return true;
  } catch {
    return false;
  }
}

async function performCopyToDraft(version = null, triggerEl = null) {
  if (!ctrlReady) return;
  setMsg($('ctrlMsg'), '', '');
  if (triggerEl) triggerEl.disabled = true;
  try {
    const res = await authFetch(`/api/admin/vault/forms/${encodeURIComponent(currentFormId)}/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(version != null ? { version } : {}),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.draftId) {
      setMsg($('ctrlMsg'), 'err', formatAdminApiError(parsed, 'Could not create editable draft copy'), { scroll: true });
      return;
    }
    location.assign(`/builder/?form=${encodeURIComponent(parsed.data.draftId)}`);
  } catch (err) {
    if (!err.authRequired) setMsg($('ctrlMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (triggerEl && ctrlReady) triggerEl.disabled = false;
  }
}

async function refreshLedger() {
  const params = new URLSearchParams();
  if ($('ledgerLineFilter').value) params.set('lineKey', $('ledgerLineFilter').value);
  if ($('ledgerStatusFilter').value) params.set('status', $('ledgerStatusFilter').value);
  if ($('ledgerQuery').value.trim()) params.set('q', $('ledgerQuery').value.trim());
  params.set('limit', '100');

  const res = await authFetch(`/api/admin/forms/${encodeURIComponent(currentFormId)}/serials?${params.toString()}`);
  const parsed = await parseApiResponse(res);
  if (!parsed.ok || !parsed.isJson || !Array.isArray(parsed.data?.serials)) {
    setMsg($('ledgerMsg'), 'err', formatAdminApiError(parsed, 'Could not load form serial ledger'));
    return false;
  }
  renderLedgerRows(parsed.data.serials);
  return true;
}

async function toggleLineActive(line, active, triggerEl) {
  if (!ctrlReady) return;
  setMsg($('lineMsg'), '', '');
  triggerEl.disabled = true;
  try {
    const key = line.lineKey || line.scope;
    const res = await authFetch(`/api/admin/forms/${encodeURIComponent(currentFormId)}/serial-lines/${encodeURIComponent(key)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.control) {
      setMsg($('lineMsg'), 'err', formatAdminApiError(parsed, 'Could not update line status'), { scroll: true });
      return;
    }
    renderState(parsed.data.control);
    setMsg($('lineMsg'), 'ok', active ? `Reactivated serial line ${key}.` : `Archived serial line ${key}.`, { scroll: true });
  } catch (err) {
    if (!err.authRequired) setMsg($('lineMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (ctrlReady) triggerEl.disabled = false;
  }
}

function openConfirmModal({ title, desc, submitLabel, submitClass = '', action, triggerEl = null }) {
  confirmModalState = { action, triggerEl, busy: false };
  $('vaultModalTitle').textContent = title;
  $('vaultModalDesc').textContent = desc;
  const submitBtn = $('vaultModalSubmitBtn');
  submitBtn.textContent = submitLabel;
  submitBtn.className = submitClass;
  submitBtn.disabled = false;
  $('vaultModalCancelBtn').disabled = false;
  setMsg($('vaultModalMsg'), '', '');
  const dlg = $('vaultConfirmModal');
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
  submitBtn.focus?.();
}

function closeConfirmModal({ restoreFocus = true } = {}) {
  const prev = confirmModalState?.triggerEl;
  confirmModalState = null;
  const dlg = $('vaultConfirmModal');
  if (typeof dlg.close === 'function') {
    if (dlg.open) dlg.close();
  } else {
    dlg.removeAttribute('open');
  }
  setMsg($('vaultModalMsg'), '', '');
  if (restoreFocus) prev?.focus?.();
}

async function performToggleFormActive(active, extra = {}) {
  setMsg($('ctrlMsg'), '', '');
  const endpoint = `/api/admin/vault/forms/${encodeURIComponent(currentFormId)}/${active ? 'activate' : 'deactivate'}`;
  $('toggleFormActiveBtn').disabled = true;
  try {
    const res = await authFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(extra),
    });
    const parsed = await parseApiResponse(res);
    if (res.status === 409 && parsed.isJson) {
      if (parsed.data?.code === 'parent_form_inactive') {
        openConfirmModal({
          title: 'Activate parent form too?',
          desc: `This form links to "${parsed.data.parentFormTitle || parsed.data.parentFormId}", which is currently inactive. Activate both forms together?`,
          submitLabel: 'Activate both forms',
          triggerEl: $('toggleFormActiveBtn'),
          action: () => performToggleFormActive(true, { includeParent: true }),
        });
        return false;
      }
      if (parsed.data?.code === 'active_linked_children') {
        const names = (parsed.data.linkedChildren || []).map((c) => c.title || c.id).join(', ');
        openConfirmModal({
          title: 'Deactivate linked forms too?',
          desc: `Deactivating this form will also deactivate active linked form(s): ${names}.`,
          submitLabel: 'Deactivate all linked forms',
          submitClass: 'danger',
          triggerEl: $('toggleFormActiveBtn'),
          action: () => performToggleFormActive(false, { cascade: true }),
        });
        return false;
      }
    }
    if (!parsed.ok || !parsed.isJson || !parsed.data?.form) {
      setMsg($('ctrlMsg'), 'err', formatAdminApiError(parsed, 'Could not update form distribution status'), { scroll: true });
      return false;
    }
    await refreshControl();
    setMsg(
      $('ctrlMsg'),
      'ok',
      active ? 'Form activated and distributed to Active Forms.' : 'Form moved out of Active Forms.',
      { scroll: true },
    );
    return true;
  } catch (err) {
    if (!err.authRequired) setMsg($('ctrlMsg'), 'err', err.message, { scroll: true });
    return false;
  } finally {
    if (ctrlReady) $('toggleFormActiveBtn').disabled = false;
  }
}

function openVoidModal(serialObj, triggerEl = null) {
  voidModalState = { serial: serialObj, triggerEl, busy: false };
  $('voidModalForm').reset();
  clearFieldInvalid('voidReason');
  setMsg($('voidModalMsg'), '', '');
  $('voidModalTitle').textContent = `Void serial ${serialObj.formatted}`;
  $('voidModalDesc').textContent = `Scope: ${serialObj.scope} (#${serialObj.number}). Voiding will permanently mark this serial and any linked record void.`;
  $('voidModalSubmitBtn').disabled = false;
  $('voidModalCancelBtn').disabled = false;
  const dlg = $('voidSerialModal');
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
  $('voidReason').focus?.();
}

function closeVoidModal({ restoreFocus = true } = {}) {
  const prev = voidModalState?.triggerEl;
  voidModalState = null;
  const dlg = $('voidSerialModal');
  if (typeof dlg.close === 'function') {
    if (dlg.open) dlg.close();
  } else {
    dlg.removeAttribute('open');
  }
  $('voidModalForm').reset();
  clearFieldInvalid('voidReason');
  setMsg($('voidModalMsg'), '', '');
  if (restoreFocus) prev?.focus?.();
}

function updatePublishImpact() {
  if (!publishModalState || !currentState) return;
  const isReplace = $('vaultPublishModeReplace').checked;
  $('vaultPublishTargetWrap').hidden = !isReplace;
  const targetId = $('vaultPublishTarget').value;
  const target = (publishModalState.activeTargets || []).find((f) => f.id === targetId);
  if (isReplace && target) {
    const nextVer = Number(target.version || 1) + 1;
    $('vaultPublishImpact').textContent = `Publishes "${currentState.form.title}" as v${nextVer} of "${target.title}". v${target.version || 1} is retired to version history; existing records keep v${target.version || 1}.`;
  } else {
    $('vaultPublishImpact').textContent = `Activates "${currentState.form.title}" as a standalone form on the Forms page.`;
  }
}

async function openPublishModal() {
  if (!ctrlReady || !currentState) return;
  setMsg($('ctrlMsg'), '', '');
  let activeTargets = [];
  try {
    const vRes = await authFetch('/api/admin/vault');
    const vParsed = await parseApiResponse(vRes);
    if (vParsed.ok && vParsed.isJson && Array.isArray(vParsed.data?.activeForms)) {
      activeTargets = vParsed.data.activeForms.filter((f) => f.id !== currentFormId);
    }
  } catch {
    // Best-effort target list; the modal opens with an empty target list on failure.
  }
  const f = currentState.form;
  publishModalState = { activeTargets, triggerEl: $('toggleFormActiveBtn'), busy: false };
  const targetSel = $('vaultPublishTarget');
  targetSel.replaceChildren();
  for (const t of activeTargets) {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = `${t.title} (${t.id} · v${t.version || 1})`;
    targetSel.append(opt);
  }
  const hasTargets = activeTargets.length > 0;
  $('vaultPublishModeReplace').disabled = !hasTargets;
  $('vaultPublishReplaceOption').hidden = !hasTargets;
  const matchedParent = f.copiedFromFormId && activeTargets.some((t) => t.id === f.copiedFromFormId);
  if (matchedParent) {
    targetSel.value = f.copiedFromFormId;
    $('vaultPublishModeReplace').checked = true;
    $('vaultPublishModeNew').checked = false;
  } else {
    $('vaultPublishModeNew').checked = true;
    $('vaultPublishModeReplace').checked = false;
  }
  $('vaultPublishTitle').textContent = `Publish "${f.title}"`;
  $('vaultPublishDesc').textContent = f.copiedFromFormId
    ? `This draft was copied from ${f.copiedFromFormId}${f.copiedFromVersion ? ` v${f.copiedFromVersion}` : ''}. Choose whether to publish it as a new form or replace the existing version.`
    : `Choose whether "${f.title}" becomes a new active form or replaces an existing active form.`;
  setMsg($('vaultPublishMsg'), '', '');
  $('vaultPublishSubmitBtn').disabled = false;
  $('vaultPublishCancelBtn').disabled = false;
  updatePublishImpact();
  const dlg = $('vaultPublishModal');
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
  $('vaultPublishSubmitBtn').focus?.();
}

function closePublishModal({ restoreFocus = true } = {}) {
  const prev = publishModalState?.triggerEl;
  publishModalState = null;
  const dlg = $('vaultPublishModal');
  if (typeof dlg.close === 'function') {
    if (dlg.open) dlg.close();
  } else {
    dlg.removeAttribute('open');
  }
  setMsg($('vaultPublishMsg'), '', '');
  if (restoreFocus) prev?.focus?.();
}

// Synchronous event listener bindings before async init().
$('toggleFormActiveBtn').addEventListener('click', () => {
  if (!ctrlReady || !currentState) return;
  if (currentState.form.active) {
    void performToggleFormActive(false);
  } else {
    void openPublishModal();
  }
});

$('copyFormBtn').addEventListener('click', () => {
  if (!ctrlReady || !currentState) return;
  void performCopyToDraft(null, $('copyFormBtn'));
});

$('guestSigningForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('guestSigningMsg'), '', '');
  if (!ctrlReady || !currentState) return;
  const enabled = Boolean($('guestSigningToggle').checked);
  $('saveGuestSigningBtn').disabled = true;
  try {
    const res = await authFetch(`/api/admin/forms/${encodeURIComponent(currentFormId)}/guest-signing`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.form) {
      setMsg($('guestSigningMsg'), 'err', formatAdminApiError(parsed, 'Could not save guest signing setting'), { scroll: true });
      return;
    }
    renderState(parsed.data);
    setMsg(
      $('guestSigningMsg'),
      'ok',
      enabled
        ? 'Guest signing links enabled for this form. Operators can now send single-use links.'
        : 'Guest signing links disabled for this form. Existing unused guest links are blocked.',
      { scroll: true },
    );
  } catch (err) {
    if (!err.authRequired) setMsg($('guestSigningMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (ctrlReady) $('saveGuestSigningBtn').disabled = false;
  }
});

for (const id of ['modeSingle', 'modeLines', 'modeNone', 'lineSourceField', 'lineSourcePicker']) {
  $(id).addEventListener('change', syncPolicySubsections);
}

for (const id of ['singlePrefix', 'singlePadding', 'singleStart']) {
  $(id).addEventListener('input', () => {
    clearFieldInvalid(id);
    updateSinglePreview();
  });
}

for (const id of ['linePadding', 'lineStart']) {
  $(id).addEventListener('input', () => {
    clearFieldInvalid(id);
    updateLinePreview();
  });
}

$('linePrefix').addEventListener('input', () => {
  linePrefixTouched = true;
  clearFieldInvalid('linePrefix');
  updateLinePreview();
});

$('lineKey').addEventListener('input', () => {
  clearFieldInvalid('lineKey');
  const raw = $('lineKey').value.trim().toUpperCase();
  const existing = raw ? findLine(raw) : null;
  if (!linePrefixTouched) {
    if (existing) {
      $('lineLabel').value = existing.label || '';
      $('linePrefix').value = existing.prefix;
      $('linePadding').value = String(existing.padding);
      $('lineStart').value = String(existing.startNumber);
    } else if (raw) {
      const tpl = currentState?.serialConfig?.lines?.prefixTemplate ?? '';
      $('linePrefix').value = expandPrefixTemplate(tpl, raw);
    } else {
      $('linePrefix').value = '';
    }
  }
  updateLinePreview();
});

$('resetLineFormBtn').addEventListener('click', () => {
  if (!ctrlReady) return;
  resetLineForm();
  setMsg($('lineMsg'), '', '');
});

$('serialPolicyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('policyMsg'), '', '');
  for (const id of [
    'singlePrefix',
    'singlePadding',
    'singleStart',
    'linesScopeField',
    'linesScopeLabel',
    'linesPrefixTemplate',
    'linesPadding',
    'linesStart',
  ]) {
    clearFieldInvalid(id);
  }
  if (!ctrlReady || !currentState) return;

  const mode = $('modeSingle').checked ? 'single' : $('modeLines').checked ? 'lines' : 'none';
  const lineSource = $('lineSourceField').checked ? 'field' : 'picker';
  const check = validateFormSerialPolicyInput({
    mode,
    single: {
      prefix: $('singlePrefix').value,
      padding: $('singlePadding').value,
      startNumber: $('singleStart').value,
    },
    lines: {
      lineSource,
      scopeField: $('linesScopeField').value,
      scopeLabel: $('linesScopeLabel').value,
      allowAdHocLines: $('linesAllowAdHoc').checked,
      prefixTemplate: $('linesPrefixTemplate').value,
      padding: $('linesPadding').value,
      startNumber: $('linesStart').value,
    },
    availableFieldNames: (currentState.inputFields || []).map((f) => f.name),
  });

  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('policyMsg'), 'err', check.message, { scroll: true });
    return;
  }

  $('savePolicyBtn').disabled = true;
  try {
    const res = await authFetch(`/api/admin/forms/${encodeURIComponent(currentFormId)}/serial-config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.serialConfig) {
      setMsg($('policyMsg'), 'err', formatAdminApiError(parsed, 'Could not save serial policy'), { scroll: true });
      return;
    }
    renderState(parsed.data, { resetLine: true });
    await refreshLedger();
    setMsg($('policyMsg'), 'ok', 'Saved per-form serial policy.', { scroll: true });
  } catch (err) {
    if (!err.authRequired) setMsg($('policyMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (ctrlReady) $('savePolicyBtn').disabled = false;
  }
});

$('serialLineForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('lineMsg'), '', '');
  for (const id of ['lineKey', 'lineLabel', 'linePrefix', 'linePadding', 'lineStart']) clearFieldInvalid(id);
  if (!ctrlReady) return;

  const check = validateSerialLineInput({
    lineKey: $('lineKey').value,
    label: $('lineLabel').value,
    prefix: $('linePrefix').value,
    padding: $('linePadding').value,
    startNumber: $('lineStart').value,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('lineMsg'), 'err', check.message, { scroll: true });
    return;
  }

  $('saveLineBtn').disabled = true;
  try {
    const res = await authFetch(`/api/admin/forms/${encodeURIComponent(currentFormId)}/serial-lines`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.line) {
      setMsg($('lineMsg'), 'err', formatAdminApiError(parsed, 'Could not save serial line'), { scroll: true });
      return;
    }
    renderState(parsed.data.control, { resetLine: true });
    const l = parsed.data.line;
    const keptText = parsed.data.counterKept
      ? ` Lowering START did not move the counter backwards; next serial remains "${l.nextFormatted}" (#${l.nextNumber}).`
      : ` Next serial: "${l.nextFormatted}" (#${l.nextNumber}).`;
    setMsg($('lineMsg'), 'ok', `Saved line ${l.lineKey}.${keptText}`, { scroll: true });
  } catch (err) {
    if (!err.authRequired) setMsg($('lineMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (ctrlReady) $('saveLineBtn').disabled = false;
  }
});

$('ledgerFilterForm').addEventListener('submit', (e) => {
  e.preventDefault();
  setMsg($('ledgerMsg'), '', '');
  if (!ctrlReady) return;
  void refreshLedger();
});

$('ledgerResetBtn').addEventListener('click', () => {
  if (!ctrlReady) return;
  $('ledgerLineFilter').value = '';
  $('ledgerStatusFilter').value = '';
  $('ledgerQuery').value = '';
  setMsg($('ledgerMsg'), '', '');
  void refreshLedger();
});

$('voidReason').addEventListener('input', () => clearFieldInvalid('voidReason'));

function syncFormDeliveryFields() {
  const adapter = $('fdAdapter').value;
  $('fdEmailWrap').hidden = adapter !== 'email';
  $('fdWebhookWrap').hidden = adapter !== 'webhook';
}

function renderFormDeliveryDests(destinations) {
  const body = $('formDeliveryDestsBody');
  body.replaceChildren();
  const matching = filterDestinationsForForm(destinations, currentFormId);
  if (!matching.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'hint';
    td.textContent = 'No delivery destinations match this form yet.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const d of matching) {
    const tr = document.createElement('tr');
    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'secondary small';
    testBtn.textContent = 'Test';
    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true;
      setMsg($('fdMsg'), '', '');
      try {
        const res = await authFetch(`/api/admin/delivery/destinations/${d.id}/test`, { method: 'POST' });
        const parsed = await parseApiResponse(res);
        if (!parsed.ok || !parsed.isJson || !parsed.data?.job) {
          setMsg($('fdMsg'), 'err', formatAdminApiError(parsed, 'Test delivery failed'));
          return;
        }
        await refreshFormDelivery();
        const j = parsed.data.job;
        setMsg(
          $('fdMsg'),
          j.status === 'succeeded' ? 'ok' : 'err',
          j.status === 'succeeded' ? `Test delivery to "${d.name}" succeeded.` : `Test delivery ${j.status}: ${j.lastError || 'failed'}.`,
        );
      } finally {
        if (ctrlReady) testBtn.disabled = false;
      }
    });
    actTd.append(testBtn);
    tr.append(
      cell(d.name),
      cell(adapterLabel(d.adapter)),
      cell(d.scopeType === 'org' ? 'org-wide' : 'this form', 'mono'),
      cell(summarizeDestinationTarget(d), 'mono'),
      pillCell(d.enabled ? 'enabled' : 'disabled', d.enabled ? 'green' : ''),
      actTd,
    );
    body.append(tr);
  }
}

function renderFormDeliveryJobs(jobs) {
  const body = $('formDeliveryJobsBody');
  body.replaceChildren();
  if (!jobs.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'hint';
    td.textContent = 'No deliveries recorded for this form yet.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const j of jobs) {
    const tr = document.createElement('tr');
    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    if (canRetryJob(j)) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'secondary small';
      retryBtn.textContent = 'Retry';
      retryBtn.addEventListener('click', async () => {
        retryBtn.disabled = true;
        try {
          const res = await authFetch(`/api/admin/delivery/jobs/${j.id}/retry`, { method: 'POST' });
          const parsed = await parseApiResponse(res);
          if (parsed.ok) {
            await refreshFormDelivery();
            setMsg($('fdMsg'), 'ok', `Delivery job #${j.id} queued for retry.`);
          } else {
            setMsg($('fdMsg'), 'err', formatAdminApiError(parsed, 'Retry failed'));
          }
        } finally {
          if (ctrlReady) retryBtn.disabled = false;
        }
      });
      actTd.append(retryBtn);
    }
    const target = j.entityType === 'submission' ? `record #${j.entityId}` : `dest #${j.entityId}`;
    const details = [j.responseStatus != null ? `HTTP ${j.responseStatus}` : null, j.lastError || (j.status === 'succeeded' ? 'delivered' : null)]
      .filter(Boolean)
      .join(' · ');
    tr.append(
      cell(`#${j.id}`, 'mono'),
      cell(`${j.destinationName} (${adapterLabel(j.adapter)})`),
      cell(target, 'mono'),
      cell(`${j.attempts}/${j.maxAttempts}`, 'mono'),
      pillCell(jobStatusLabel(j.status), jobStatusPillKind(j.status)),
      cell(details || '—'),
      actTd,
    );
    body.append(tr);
  }
}

async function refreshFormDelivery() {
  const [dRes, jRes] = await Promise.all([
    authFetch('/api/admin/delivery/destinations'),
    authFetch(`/api/admin/delivery/jobs?formId=${encodeURIComponent(currentFormId)}&limit=25`),
  ]);
  const [dParsed, jParsed] = await Promise.all([parseApiResponse(dRes), parseApiResponse(jRes)]);
  if (dParsed.ok && dParsed.isJson) {
    allowPrivateDeliveryUrls = Boolean(dParsed.data.allowPrivateUrls);
    renderFormDeliveryDests(dParsed.data.destinations || []);
  }
  if (jParsed.ok && jParsed.isJson) {
    renderFormDeliveryJobs(jParsed.data.jobs || []);
  }
}

$('fdAdapter').addEventListener('change', () => syncFormDeliveryFields());

$('formDeliveryForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!ctrlReady) return;
  setMsg($('fdMsg'), '', '');
  $('formDeliverySecretBanner').hidden = true;
  for (const id of ['fdName', 'fdEmailTo', 'fdWebhookUrl']) clearFieldInvalid(id);

  const adapter = $('fdAdapter').value;
  const check = validateDestinationInput({
    name: $('fdName').value,
    adapter,
    scopeType: 'form',
    formId: currentFormId,
    events: ['form.signed'],
    allowPrivateUrls: allowPrivateDeliveryUrls,
    config: adapter === 'email' ? { to: $('fdEmailTo').value } : { url: $('fdWebhookUrl').value },
  });
  if (!check.ok) {
    const fieldMap = { destName: 'fdName', destEmailTo: 'fdEmailTo', destWebhookUrl: 'fdWebhookUrl' };
    markFieldInvalid(fieldMap[check.field] || 'fdName');
    setMsg($('fdMsg'), 'err', check.message);
    return;
  }

  $('fdSaveBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/delivery/destinations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.destination) {
      setMsg($('fdMsg'), 'err', formatAdminApiError(parsed, 'Failed to add destination'));
      return;
    }
    $('fdName').value = '';
    $('fdEmailTo').value = '';
    $('fdWebhookUrl').value = '';
    if (parsed.data.signingSecret) {
      $('formDeliverySecretBanner').textContent = `Signing secret (copy once): ${parsed.data.signingSecret}`;
      $('formDeliverySecretBanner').hidden = false;
    }
    await refreshFormDelivery();
    setMsg($('fdMsg'), 'ok', `Added "${parsed.data.destination.name}" for ${currentFormId}.`);
  } catch (err) {
    if (!err.authRequired) setMsg($('fdMsg'), 'err', err.message);
  } finally {
    if (ctrlReady) $('fdSaveBtn').disabled = false;
  }
});

$('voidModalForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!voidModalState || voidModalState.busy) return;
  setMsg($('voidModalMsg'), '', '');
  clearFieldInvalid('voidReason');

  const check = validateVoidSerialInput({
    scope: voidModalState.serial.scope,
    number: voidModalState.serial.number,
    reason: $('voidReason').value,
  });
  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('voidModalMsg'), 'err', check.message);
    return;
  }

  voidModalState.busy = true;
  $('voidModalSubmitBtn').disabled = true;
  $('voidModalCancelBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/serials/void', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(check.value),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.serial) {
      setMsg($('voidModalMsg'), 'err', formatAdminApiError(parsed, 'Could not void serial'));
      return;
    }
    const v = parsed.data.serial;
    await Promise.all([refreshControl(), refreshLedger()]);
    closeVoidModal();
    setMsg($('ledgerMsg'), 'ok', `Voided serial ${v.formatted} permanently. Reason: "${v.voidReason}".`, { scroll: true });
  } catch (err) {
    if (!err.authRequired) setMsg($('voidModalMsg'), 'err', err.message || 'Could not void serial');
  } finally {
    if (voidModalState) {
      voidModalState.busy = false;
      $('voidModalSubmitBtn').disabled = false;
      $('voidModalCancelBtn').disabled = false;
    }
  }
});

$('voidModalCancelBtn').addEventListener('click', () => closeVoidModal());
$('voidSerialModal').addEventListener('click', (e) => {
  if (e.target === $('voidSerialModal') && !voidModalState?.busy) closeVoidModal();
});
$('voidSerialModal').addEventListener('cancel', (e) => {
  e.preventDefault();
  if (voidModalState && !voidModalState.busy) closeVoidModal();
});

$('vaultConfirmForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!confirmModalState || confirmModalState.busy) return;
  confirmModalState.busy = true;
  $('vaultModalSubmitBtn').disabled = true;
  $('vaultModalCancelBtn').disabled = true;
  try {
    const ok = await confirmModalState.action();
    if (ok) closeConfirmModal();
  } finally {
    if (confirmModalState) {
      confirmModalState.busy = false;
      $('vaultModalSubmitBtn').disabled = false;
      $('vaultModalCancelBtn').disabled = false;
    }
  }
});

$('vaultModalCancelBtn').addEventListener('click', () => closeConfirmModal());
$('vaultConfirmModal').addEventListener('click', (e) => {
  if (e.target === $('vaultConfirmModal') && !confirmModalState?.busy) closeConfirmModal();
});
$('vaultConfirmModal').addEventListener('cancel', (e) => {
  e.preventDefault();
  if (confirmModalState && !confirmModalState.busy) closeConfirmModal();
});

$('vaultPublishModeNew').addEventListener('change', () => updatePublishImpact());
$('vaultPublishModeReplace').addEventListener('change', () => updatePublishImpact());
$('vaultPublishTarget').addEventListener('change', () => updatePublishImpact());
$('vaultPublishForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!publishModalState || publishModalState.busy || !currentState) return;
  const mode = $('vaultPublishModeReplace').checked ? 'replace' : 'new';
  const replaceFormId = mode === 'replace' ? $('vaultPublishTarget').value : null;
  if (mode === 'replace' && !replaceFormId) {
    setMsg($('vaultPublishMsg'), 'err', 'Select the active form to replace.');
    return;
  }
  publishModalState.busy = true;
  $('vaultPublishSubmitBtn').disabled = true;
  $('vaultPublishCancelBtn').disabled = true;
  setMsg($('vaultPublishMsg'), '', '');
  try {
    const res = await authFetch(`/api/admin/vault/forms/${encodeURIComponent(currentFormId)}/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, replaceFormId }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.form) {
      setMsg($('vaultPublishMsg'), 'err', formatAdminApiError(parsed, 'Could not publish form'));
      return;
    }
    closePublishModal({ restoreFocus: false });
    if (parsed.data.mode === 'replace' && parsed.data.replacedFormId && parsed.data.replacedFormId !== currentFormId) {
      location.assign(`/vault/form.html?form=${encodeURIComponent(parsed.data.replacedFormId)}`);
      return;
    }
    await refreshControl();
    setMsg($('ctrlMsg'), 'ok', 'Form published to Active Forms.', { scroll: true });
  } catch (err) {
    if (!err.authRequired) setMsg($('vaultPublishMsg'), 'err', err.message);
  } finally {
    if (publishModalState) {
      publishModalState.busy = false;
      $('vaultPublishSubmitBtn').disabled = false;
      $('vaultPublishCancelBtn').disabled = false;
    }
  }
});
$('vaultPublishCancelBtn').addEventListener('click', () => closePublishModal());
$('vaultPublishModal').addEventListener('click', (e) => {
  if (e.target === $('vaultPublishModal') && !publishModalState?.busy) closePublishModal();
});
$('vaultPublishModal').addEventListener('cancel', (e) => {
  e.preventDefault();
  if (publishModalState && !publishModalState.busy) closePublishModal();
});

async function init() {
  try {
    const authState = await fetchAuthState();
    if (!authState) {
      setMsg($('ctrlErr'), 'err', 'Unable to verify your session. Reload and sign in again.');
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

    renderNav(authState.user);
    if (authState.plan !== 'solo' && authState.user.role !== 'admin') {
      setMsg($('ctrlErr'), 'err', 'Administrator access is required for per-form controls.');
      return;
    }
    if (!authState.mfaConfigured && !authState.adminMfaWaived) {
      setMsg($('ctrlErr'), 'err', 'MFA_KEY is not configured on the server; Form Controls stay locked until MFA is configured.');
      return;
    }
    if (!authState.adminMfaWaived && (authState.mfaEnrollmentRequired || !authState.mfaVerified)) {
      const errEl = $('ctrlErr');
      errEl.className = 'status show err';
      errEl.replaceChildren(
        document.createTextNode('Administrator accounts must enroll two-factor authentication (email code, passkey, or authenticator app) before accessing Form Controls. '),
        Object.assign(document.createElement('a'), { href: '/account.html#mfa', textContent: 'Set up 2FA on Account →' }),
      );
      return;
    }

    if (!currentFormId) {
      setMsg($('ctrlErr'), 'err', 'No form specified. Open a form from the Forms Vault (/vault/).');
      return;
    }

    ctrlReady = true;
    setControlsEnabled(true);
    syncFormDeliveryFields();
    const ok = await refreshControl({ resetLine: true });
    if (ok) await Promise.all([refreshLedger(), refreshFormDelivery()]);
  } catch (err) {
    setMsg($('ctrlErr'), 'err', err.message || 'Failed to load form controls.');
  }
}

void init();
