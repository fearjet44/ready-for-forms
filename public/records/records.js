import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import { formatAdminApiError, parseApiResponse } from '/admin/admin-logic.js';
import { canVoidSerial, MAX_VOID_REASON_LENGTH, validateVoidSerialInput } from '/configure/configure-logic.js';
import { canContinueInstance, displayRecordStatus, isUnserializedVoidable, statusPillKind } from '/logic.js';

const $ = (id) => document.getElementById(id);

let canVoid = false;
let currentUser = null;
let soloNoRoles = false;
let activeDetailId = null;
let voidModalState = null;

function setMsg(el, kind, text, { scroll = false } = {}) {
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  if (kind === 'err') el.setAttribute('role', 'alert');
  else if (kind === 'ok') el.setAttribute('role', 'status');
  el.textContent = text;
  if (scroll && kind && text) {
    el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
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

function isVoidableRecord(r) {
  return Boolean(canVoid && r?.serial && r?.serialStatus === 'issued' && r?.serialScope && r?.serialNumber != null);
}

function canVoidAnyRecord(r) {
  return isVoidableRecord(r) || isUnserializedVoidable(r, { canVoid });
}

function openVoidModal(record, triggerEl = null) {
  const hasSerial = isVoidableRecord(record);
  voidModalState = {
    mode: hasSerial ? 'serial' : 'submission',
    scope: record.serialScope,
    number: record.serialNumber,
    formatted: record.serial,
    submissionId: record.id,
    triggerEl,
    busy: false,
  };
  $('voidModalForm').reset();
  clearFieldInvalid('voidReason');
  setMsg($('voidModalMsg'), '', '');
  $('voidModalTitle').textContent = hasSerial ? `Void serial ${record.serial}` : `Void record #${record.id}`;
  $('voidModalDesc').textContent = hasSerial
    ? `Scope: ${record.serialScope} (#${record.serialNumber}). Record #${record.id} and any linked forms sharing this serial will also be marked void.`
    : `Form: ${record.formTitle || record.formId}. This record will be permanently marked void.`;
  $('voidModalSubmitBtn').textContent = hasSerial ? 'Void serial permanently' : 'Void record permanently';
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

async function loadFormsFilter() {
  try {
    const res = await authFetch('/api/forms?includeInactive=1');
    if (!res.ok) return;
    const { forms } = await res.json();
    const sel = $('fForm');
    for (const f of forms || []) {
      const opt = document.createElement('option');
      opt.value = f.id;
      opt.textContent = f.active === false ? `${f.title} (Inactive)` : f.title;
      sel.append(opt);
    }
  } catch (err) {
    if (!err.authRequired) setMsg($('recordsMsg'), 'err', err.message);
  }
}

async function loadRecords() {
  const msg = $('recordsMsg');
  const btn = $('searchBtn');
  setMsg(msg, '', '');
  btn.disabled = true;
  try {
    const params = new URLSearchParams();
    for (const [key, id] of [
      ['formId', 'fForm'],
      ['tail', 'fTail'],
      ['serial', 'fSerial'],
      ['status', 'fStatus'],
      ['from', 'fFrom'],
      ['to', 'fTo'],
    ]) {
      const val = $(id).value.trim();
      if (val) params.set(key, val);
    }
    const qs = params.toString();
    const res = await authFetch(`/api/records${qs ? `?${qs}` : ''}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setMsg(msg, 'err', body.error || 'Could not load records');
      return;
    }
    renderRecords(body.records || []);
  } catch (err) {
    if (!err.authRequired) setMsg(msg, 'err', err.message);
  } finally {
    btn.disabled = false;
  }
}

function renderRecords(records) {
  $('resultsMeta').textContent = `${records.length} record${records.length === 1 ? '' : 's'}`;
  const body = $('recordsBody');
  body.replaceChildren();
  if (!records.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 9;
    td.className = 'hint';
    td.textContent = 'No matching submissions found.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const r of records) {
    const tr = document.createElement('tr');
    const actTd = document.createElement('td');
    actTd.className = 'row-actions';

    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'secondary small';
    viewBtn.textContent = 'Details';
    viewBtn.addEventListener('click', () => openDetail(r.id));
    actTd.append(viewBtn);

    if ((r.status === 'draft' || r.status === 'in_progress') && canContinueInstance(currentUser, { soloNoRoles })) {
      const contBtn = document.createElement('button');
      contBtn.type = 'button';
      contBtn.className = 'secondary small';
      contBtn.textContent = 'Continue';
      contBtn.addEventListener('click', () => {
        location.assign(`/fill.html?form=${encodeURIComponent(r.formId)}&instance=${encodeURIComponent(r.id)}`);
      });
      actTd.append(contBtn);
    }

    if (r.hasPdf) {
      const pdfBtn = document.createElement('button');
      pdfBtn.type = 'button';
      pdfBtn.className = 'small';
      pdfBtn.textContent = 'PDF';
      pdfBtn.addEventListener('click', () => downloadPdf(r.id));
      actTd.append(pdfBtn);
    }

    if (canVoidAnyRecord(r)) {
      const voidBtn = document.createElement('button');
      voidBtn.type = 'button';
      voidBtn.className = 'danger small';
      voidBtn.textContent = 'Void';
      voidBtn.addEventListener('click', () => openVoidModal(r, voidBtn));
      actTd.append(voidBtn);
    }

    const shortHash = r.pdfSha256 ? `${r.pdfSha256.slice(0, 12)}…` : '—';
    const serialText = r.serial ? (r.serialStatus === 'void' ? `${r.serial} (void)` : r.serial) : '—';
    const statusKind = statusPillKind(r.status);

    tr.append(
      cell(String(r.id), 'mono'),
      cell(r.createdAt ? new Date(r.createdAt).toLocaleString() : '—', 'mono'),
      cell(r.formTitle || r.formId),
      cell(r.tail || '—', 'mono'),
      cell(serialText, 'mono'),
      cell(r.signerName || '—'),
      pillCell(displayRecordStatus(r), statusKind),
      codeCell(shortHash, r.pdfSha256 || ''),
      actTd,
    );
    body.append(tr);
  }
}

async function openDetail(id) {
  setMsg($('recordsMsg'), '', '');
  try {
    const [res, verifyRes] = await Promise.all([
      authFetch(`/api/records/${id}`),
      authFetch(`/api/records/${id}/verify`).catch(() => null),
    ]);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return setMsg($('recordsMsg'), 'err', body.error || 'Could not load record');
    const verifyReport = verifyRes && verifyRes.ok ? await verifyRes.json().catch(() => null) : null;
    renderDetail(body.record, body.audit || [], body.stages || [], body.stageVerification || null, {
      parent: body.parent || null,
      linked: body.linked || [],
      verifyReport,
    });
  } catch (err) {
    if (!err.authRequired) setMsg($('recordsMsg'), 'err', err.message);
  }
}

function formatCertificationSummary(cert) {
  if (!cert || !cert.certified) return 'Uncertified (legacy PDF)';
  if (!cert.valid) return `Invalid (${cert.error || 'tampered or broken signature'})`;
  const parts = ['Certified Valid'];
  if (cert.docMdpPermission === 1) parts.push('DocMDP: no changes allowed');
  if (cert.signerName) parts.push(`Signer: ${cert.signerName}`);
  if (cert.hasTimestamp && cert.hasLtvDss) parts.push('TSA + LTV');
  else if (cert.hasTimestamp) parts.push('TSA timestamped');
  else if (cert.hasLtvDss) parts.push('LTV DSS embedded');
  return parts.join(' • ');
}

function renderDetail(
  record,
  audit,
  stages = [],
  stageVerification = null,
  { parent = null, linked = [], verifyReport = null } = {},
) {
  activeDetailId = record.id;
  $('detailTitle').textContent = `Record #${record.id} — ${record.formTitle || record.formId}`;
  $('detailVerifyBtn').onclick = () => {
    $('verifyRecordId').value = String(record.id);
    $('verifyCard').scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    $('verifyFile').focus?.();
  };
  const dlBtn = $('detailDownloadBtn');
  dlBtn.hidden = !record.hasPdf;
  dlBtn.onclick = record.hasPdf ? () => downloadPdf(record.id) : null;

  const voidBtn = $('detailVoidBtn');
  const voidable = canVoidAnyRecord(record);
  voidBtn.hidden = !voidable;
  voidBtn.textContent = isVoidableRecord(record) ? 'Void serial' : 'Void record';
  voidBtn.onclick = voidable ? () => openVoidModal(record, voidBtn) : null;

  const meta = $('detailMeta');
  meta.replaceChildren();
  const voidReasonVal = record.voidReason || record.serialVoidReason;
  const voidedAtVal = record.voidedAt || record.serialVoidedAt;
  const pairs = [
    ['Status', displayRecordStatus(record)],
    ['Identifier', record.tail || '—'],
    ['Serial', record.serial ? `${record.serial}${record.serialStatus === 'void' ? ' (void)' : ''}` : '—'],
    ...(record.serialStatus === 'void' || record.status === 'void'
      ? [
          ['Void reason', voidReasonVal || '—'],
          ['Voided at', voidedAtVal ? new Date(voidedAtVal).toLocaleString() : '—'],
        ]
      : []),
    ['Signer', record.signerName || '—'],
    ['Signed at', record.signedAt ? new Date(record.signedAt).toLocaleString() : '—'],
    ['PDF SHA-256 (server record)', record.pdfSha256 || '—'],
    ...(verifyReport?.pdfCertification ? [['Certificate of Trust', formatCertificationSummary(verifyReport.pdfCertification)]] : []),
    ['Signature SHA-256', record.signatureSha256 || '—'],
    ['PDF retained', record.hasPdf ? 'Yes (immutable)' : 'No (retainPdf=false)'],
    ['Intent', record.signatureIntent || '—'],
  ];
  for (const [label, value] of pairs) {
    const box = document.createElement('div');
    box.className =
      label === 'Intent' ||
      label.startsWith('PDF SHA-256') ||
      label === 'Certificate of Trust' ||
      label === 'Signature SHA-256' ||
      label === 'Void reason'
        ? 'field full'
        : 'field';
    const lbl = document.createElement('label');
    lbl.textContent = label;
    const val = document.createElement('div');
    val.className =
      label.startsWith('PDF SHA-256') ||
      label === 'Signature SHA-256' ||
      label === 'Serial' ||
      label === 'Identifier' ||
      label === 'Signed at' ||
      label === 'Voided at'
        ? 'readonly-val mono'
        : 'readonly-val';
    val.style.wordBreak = 'break-all';
    val.textContent = value;
    box.append(lbl, val);
    meta.append(box);
  }

  const linkedSection = $('detailLinkedSection');
  const linkedBody = $('detailLinkedBody');
  linkedBody.replaceChildren();
  const related = parent ? [parent] : linked;
  if (related.length > 0) {
    linkedSection.hidden = false;
    $('detailLinkedTitle').textContent = parent ? 'Linked Parent Record' : 'Linked Child Forms';
    for (const rel of related) {
      const tr = document.createElement('tr');
      const actTd = document.createElement('td');
      actTd.className = 'row-actions';
      const viewBtn = document.createElement('button');
      viewBtn.type = 'button';
      viewBtn.className = 'secondary small';
      viewBtn.textContent = 'Details';
      viewBtn.addEventListener('click', () => openDetail(rel.id));
      actTd.append(viewBtn);
      if ((rel.status === 'draft' || rel.status === 'in_progress') && canContinueInstance(currentUser, { soloNoRoles })) {
        const contBtn = document.createElement('button');
        contBtn.type = 'button';
        contBtn.className = 'secondary small';
        contBtn.textContent = 'Continue';
        contBtn.addEventListener('click', () => {
          location.assign(`/fill.html?form=${encodeURIComponent(rel.formId)}&instance=${encodeURIComponent(rel.id)}`);
        });
        actTd.append(contBtn);
      }
      if (rel.hasPdf) {
        const pdfBtn = document.createElement('button');
        pdfBtn.type = 'button';
        pdfBtn.className = 'small';
        pdfBtn.textContent = 'PDF';
        pdfBtn.addEventListener('click', () => downloadPdf(rel.id));
        actTd.append(pdfBtn);
      }
      tr.append(
        cell(String(rel.id), 'mono'),
        cell(rel.formTitle || rel.formId),
        cell(rel.tail || '—', 'mono'),
        cell(rel.serial ? `${rel.serial}${rel.serialStatus === 'void' ? ' (void)' : ''}` : '—', 'mono'),
        pillCell(displayRecordStatus(rel), statusPillKind(rel.status)),
        actTd,
      );
      linkedBody.append(tr);
    }
  } else {
    linkedSection.hidden = true;
  }

  const stagesSection = $('detailStagesSection');
  const stagesBody = $('detailStagesBody');
  stagesBody.replaceChildren();
  if (stages.length > 0) {
    stagesSection.hidden = false;
    const badge = $('detailStageBadge');
    const verified = stageVerification ? stageVerification.ok !== false : true;
    badge.className = `pill ${verified ? 'green' : 'red'}`;
    badge.textContent = verified ? 'Verified' : 'Tampered';
    for (const s of stages) {
      const tr = document.createElement('tr');
      const actTd = document.createElement('td');
      actTd.className = 'row-actions';
      if (s.hasPdf) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'small';
        btn.textContent = 'PDF';
        btn.addEventListener('click', () => downloadPdf(record.id, s.stageIndex));
        actTd.append(btn);
      } else {
        actTd.textContent = '—';
      }
      const stageTd = document.createElement('td');
      stageTd.className = 'mono';
      stageTd.textContent = `#${s.stageIndex + 1} (${s.stageId})`;
      if (s.kind === 'skipped') {
        const sk = document.createElement('span');
        sk.className = 'pill';
        sk.style.marginLeft = '6px';
        sk.textContent = 'Skipped';
        stageTd.append(sk);
      }
      tr.append(
        stageTd,
        cell(s.signerName || '—'),
        cell(s.signedAt ? new Date(s.signedAt).toLocaleString() : '—', 'mono'),
        codeCell(s.fieldsHash ? `${s.fieldsHash.slice(0, 10)}…` : '—', s.fieldsHash || ''),
        codeCell(s.prevHash ? `${s.prevHash.slice(0, 10)}…` : '—', s.prevHash || ''),
        codeCell(s.stageHash ? `${s.stageHash.slice(0, 10)}…` : '—', s.stageHash || ''),
        codeCell(s.pdfSha256 ? `${s.pdfSha256.slice(0, 10)}…` : '—', s.pdfSha256 || ''),
        actTd,
      );
      stagesBody.append(tr);
    }
  } else {
    stagesSection.hidden = true;
  }

  const auditBody = $('detailAuditBody');
  auditBody.replaceChildren();
  for (const a of audit) {
    const tr = document.createElement('tr');
    tr.append(
      cell(String(a.id), 'mono'),
      cell(a.occurredAt ? new Date(a.occurredAt).toLocaleString() : '—', 'mono'),
      cell(a.action, 'mono'),
      cell(a.actorUserId != null ? String(a.actorUserId) : '—', 'mono'),
      codeCell(JSON.stringify(a.details || {})),
    );
    auditBody.append(tr);
  }

  $('detailCard').hidden = false;
  $('detailCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function downloadPdf(id, stageIndex = null) {
  setMsg($('recordsMsg'), '', '');
  try {
    const path = stageIndex == null ? `/api/records/${id}/pdf` : `/api/records/${id}/stages/${stageIndex}/pdf`;
    const res = await authFetch(path);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return setMsg($('recordsMsg'), 'err', body.error || 'Could not download PDF');
    }
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    const match = /filename\*=UTF-8''([^;]+)|filename="([^"]+)"/i.exec(cd);
    const filename = match ? decodeURIComponent(match[1] || match[2]) : `record-${id}.pdf`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (err) {
    if (!err.authRequired) setMsg($('recordsMsg'), 'err', err.message);
  }
}

$('filterForm').addEventListener('submit', (e) => {
  e.preventDefault();
  loadRecords();
});

$('clearBtn').addEventListener('click', () => {
  $('filterForm').reset();
  loadRecords();
});

function renderVerificationReport(report) {
  const resultEl = $('verifyResult');
  const matchBadge = $('verifyMatchBadge');
  const certBadge = $('verifyCertBadge');
  const metaEl = $('verifyMeta');
  const openBtn = $('verifyOpenRecordBtn');
  const batchAuditSec = $('verifyBatchAuditSection');
  const batchAuditBody = $('verifyBatchAuditBody');

  resultEl.hidden = false;
  metaEl.replaceChildren();
  batchAuditBody.replaceChildren();
  batchAuditSec.hidden = true;
  openBtn.hidden = true;
  openBtn.onclick = null;

  if (report.matched) {
    matchBadge.className = 'pill green';
    matchBadge.textContent =
      report.matchKind === 'batch_document'
        ? `Match: Batch Document #${report.batchDocument.id}`
        : report.matchScope === 'stage'
          ? `Match: Record #${report.record.id} (Stage #${report.matchedStageIndex + 1})`
          : `Match: Record #${report.record.id}`;
  } else {
    matchBadge.className = 'pill red';
    matchBadge.textContent = 'No Server Record Match';
  }

  const cert = report.pdfCertification;
  if (!cert || !cert.certified) {
    certBadge.className = 'pill';
    certBadge.textContent = 'Uncertified (Legacy PDF)';
  } else if (cert.valid) {
    certBadge.className = 'pill green';
    certBadge.textContent = cert.hasLtvDss ? 'PAdES Valid (LTV)' : cert.hasTimestamp ? 'PAdES Valid (TSA)' : 'PAdES Certified Valid';
  } else {
    certBadge.className = 'pill red';
    certBadge.textContent = 'PAdES Signature Invalid';
  }

  const rows = [
    ['Uploaded PDF SHA-256', report.uploadedSha256 || '—', true, true],
    ['Certificate of Trust', formatCertificationSummary(cert), false, true],
  ];
  if (report.record) {
    rows.push(
      ['Server Record', `#${report.record.id} — ${report.record.formTitle || report.record.formId}`, false, false],
      ['Serial', report.record.serial || '—', true, false],
      ['Signer', report.record.signerName || '—', false, false],
      ['Recorded PDF SHA-256', report.record.pdfSha256 || '—', true, true],
    );
    openBtn.hidden = false;
    openBtn.onclick = () => {
      renderDetail(report.record, report.audit || [], report.stages || [], report.stageVerification || null, {
        verifyReport: report,
      });
    };
  } else if (report.batchDocument) {
    const bd = report.batchDocument;
    rows.push(
      ['Batch', `${bd.batchName || `Batch #${bd.batchId}`} (#${bd.batchId})`, false, false],
      ['Document', bd.filename || `#${bd.id}`, false, false],
      ['Serial', bd.serial || '—', true, false],
      ['Signer', bd.signerName || '—', false, false],
      ['Signed at', bd.signedAt ? new Date(bd.signedAt).toLocaleString() : '—', true, false],
    );
    if (report.audit?.length) {
      batchAuditSec.hidden = false;
      for (const a of report.audit) {
        const tr = document.createElement('tr');
        tr.append(
          cell(String(a.id), 'mono'),
          cell(a.occurredAt ? new Date(a.occurredAt).toLocaleString() : '—', 'mono'),
          cell(a.action, 'mono'),
          cell(a.actorUserId != null ? String(a.actorUserId) : '—', 'mono'),
          codeCell(JSON.stringify(a.details || {})),
        );
        batchAuditBody.append(tr);
      }
    }
  }

  for (const [label, value, mono, full] of rows) {
    const box = document.createElement('div');
    box.className = full ? 'field full' : 'field';
    const lbl = document.createElement('label');
    lbl.textContent = label;
    const val = document.createElement('div');
    val.className = mono ? 'readonly-val mono' : 'readonly-val';
    val.style.wordBreak = 'break-all';
    val.textContent = value;
    box.append(lbl, val);
    metaEl.append(box);
  }
}

$('verifyClearBtn').addEventListener('click', () => {
  $('verifyFileForm').reset();
  clearFieldInvalid('verifyRecordId');
  setMsg($('verifyMsg'), '', '');
  $('verifyResult').hidden = true;
});

$('verifyRecordId').addEventListener('input', () => clearFieldInvalid('verifyRecordId'));

$('verifyFileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('verifyMsg'), '', '');
  clearFieldInvalid('verifyRecordId');
  const fileInput = $('verifyFile');
  const fileObj = fileInput.files?.[0] || null;
  if (!fileObj) {
    markFieldInvalid('verifyFile');
    return setMsg($('verifyMsg'), 'err', 'Select a PDF file to verify.');
  }
  const rawId = $('verifyRecordId').value.trim();
  if (rawId && (!/^\d{1,12}$/.test(rawId) || Number(rawId) < 1)) {
    markFieldInvalid('verifyRecordId');
    return setMsg($('verifyMsg'), 'err', 'Record ID must be a positive integer.');
  }
  const btn = $('verifyFileBtn');
  btn.disabled = true;
  try {
    const bytes = await fileObj.arrayBuffer();
    const qs = rawId ? `?recordId=${encodeURIComponent(rawId)}` : '';
    const res = await authFetch(`/api/records/verify-file${qs}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: bytes,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      $('verifyResult').hidden = true;
      return setMsg($('verifyMsg'), 'err', body.error || 'Verification failed.');
    }
    renderVerificationReport(body);
    if (body.matched && body.pdfCertification?.valid !== false) {
      setMsg($('verifyMsg'), 'ok', 'Verified: the uploaded PDF matches the server record.');
    } else if (body.matched) {
      setMsg($('verifyMsg'), 'err', 'Hash matches server record, but the embedded PAdES digital signature is invalid.');
    } else {
      setMsg($('verifyMsg'), 'err', 'No matching server record found for this PDF.');
    }
    if (body.matched && body.record) {
      renderDetail(body.record, body.audit || [], body.stages || [], body.stageVerification || null, {
        verifyReport: body,
      });
    }
  } catch (err) {
    if (!err.authRequired) setMsg($('verifyMsg'), 'err', err.message || 'Verification failed.');
  } finally {
    btn.disabled = false;
  }
});

$('closeDetailBtn').addEventListener('click', () => {
  activeDetailId = null;
  $('detailCard').hidden = true;
});

$('voidReason').addEventListener('input', () => clearFieldInvalid('voidReason'));

$('voidModalForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!voidModalState || voidModalState.busy) return;
  setMsg($('voidModalMsg'), '', '');
  clearFieldInvalid('voidReason');

  let endpoint;
  let payload;
  if (voidModalState.mode === 'serial') {
    const check = validateVoidSerialInput({
      scope: voidModalState.scope,
      number: voidModalState.number,
      reason: $('voidReason').value,
    });
    if (!check.ok) {
      markFieldInvalid(check.field);
      setMsg($('voidModalMsg'), 'err', check.message);
      return;
    }
    endpoint = '/api/admin/serials/void';
    payload = check.value;
  } else {
    const reason = String($('voidReason').value || '').trim();
    if (!reason) {
      markFieldInvalid('voidReason');
      setMsg($('voidModalMsg'), 'err', 'A void reason is required.');
      return;
    }
    if (reason.length > MAX_VOID_REASON_LENGTH) {
      markFieldInvalid('voidReason');
      setMsg($('voidModalMsg'), 'err', `Void reason must be ${MAX_VOID_REASON_LENGTH} characters or fewer.`);
      return;
    }
    endpoint = `/api/admin/submissions/${voidModalState.submissionId}/void`;
    payload = { reason };
  }

  const refreshId = activeDetailId;
  voidModalState.busy = true;
  $('voidModalSubmitBtn').disabled = true;
  $('voidModalCancelBtn').disabled = true;
  try {
    const res = await authFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || (!parsed.data?.serial && !parsed.data?.submission)) {
      setMsg($('voidModalMsg'), 'err', formatAdminApiError(parsed, 'Could not void record'));
      return;
    }
    const v = parsed.data.serial;
    const sub = parsed.data.submission;
    const linkedSubs = parsed.data.linkedSubmissions || [];
    closeVoidModal();
    await loadRecords();
    if (refreshId != null && !$('detailCard').hidden) {
      await openDetail(refreshId);
    }
    const linkedNote = linkedSubs.length ? ` (plus ${linkedSubs.length} linked form${linkedSubs.length === 1 ? '' : 's'})` : '';
    const okMsg = v
      ? `Voided serial ${v.formatted} permanently${linkedNote}. Reason: "${v.voidReason}".`
      : `Voided record #${sub.id} permanently. Reason: "${sub.voidReason}".`;
    setMsg($('recordsMsg'), 'ok', okMsg, { scroll: true });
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

function applySearchParamsFromUrl() {
  const params = new URLSearchParams(location.search);
  for (const [key, id] of [
    ['formId', 'fForm'],
    ['tail', 'fTail'],
    ['serial', 'fSerial'],
    ['status', 'fStatus'],
    ['from', 'fFrom'],
    ['to', 'fTo'],
  ]) {
    const val = params.get(key);
    if (val) $(id).value = val;
  }
  const recParam = (params.get('record') || '').trim();
  if (/^\d{1,12}$/.test(recParam) && Number(recParam) >= 1) {
    $('verifyRecordId').value = recParam;
    return Number(recParam);
  }
  return null;
}

async function init() {
  try {
    const authState = await fetchAuthState();
    if (!authState) {
      setMsg($('recordsMsg'), 'err', 'Unable to verify your session. Reload this page and sign in again.');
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

    canVoid = canVoidSerial(authState);
    soloNoRoles = authState.plan === 'solo';
    currentUser = authState.user;
    renderNav(authState.user);
    await loadFormsFilter();
    const deepRecordId = applySearchParamsFromUrl();
    await loadRecords();
    if (deepRecordId != null) {
      await openDetail(deepRecordId);
    }
  } catch (err) {
    setMsg($('recordsMsg'), 'err', err.message || 'Could not load records.');
  }
}

void init();

function cell(text, className = '') {
  const td = document.createElement('td');
  if (className) td.className = className;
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

function codeCell(text, title = '') {
  const td = document.createElement('td');
  const code = document.createElement('code');
  code.textContent = text;
  if (title) code.title = title;
  td.append(code);
  return td;
}
