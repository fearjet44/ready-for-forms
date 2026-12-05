import { authFetch, renderNav, requireAuth } from '/auth.js';

const $ = (id) => document.getElementById(id);

function setMsg(el, kind, text) {
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  el.textContent = text;
}

const currentUser = await requireAuth();
if (currentUser) {
  renderNav(currentUser);
  await loadFormsFilter();
  await loadRecords();
}

async function loadFormsFilter() {
  try {
    const res = await authFetch('/api/forms');
    if (!res.ok) return;
    const { forms } = await res.json();
    const sel = $('fForm');
    for (const f of forms || []) {
      const opt = document.createElement('option');
      opt.value = f.id;
      opt.textContent = f.title;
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

    if (r.hasPdf) {
      const pdfBtn = document.createElement('button');
      pdfBtn.type = 'button';
      pdfBtn.className = 'small';
      pdfBtn.textContent = 'PDF';
      pdfBtn.addEventListener('click', () => downloadPdf(r.id));
      actTd.append(pdfBtn);
    }

    const shortHash = r.pdfSha256 ? `${r.pdfSha256.slice(0, 12)}…` : '—';
    const serialText = r.serial ? (r.serialStatus === 'void' ? `${r.serial} (void)` : r.serial) : '—';
    const statusKind = r.status === 'submitted' || r.status === 'emailed' ? 'green' : r.status === 'void' ? 'red' : 'amber';

    tr.append(
      cell(String(r.id), 'mono'),
      cell(r.createdAt ? new Date(r.createdAt).toLocaleString() : '—', 'mono'),
      cell(r.formTitle || r.formId),
      cell(r.tail || '—', 'mono'),
      cell(serialText, 'mono'),
      cell(r.signerName || '—'),
      pillCell(r.status, statusKind),
      codeCell(shortHash, r.pdfSha256 || ''),
      actTd,
    );
    body.append(tr);
  }
}

async function openDetail(id) {
  setMsg($('recordsMsg'), '', '');
  try {
    const res = await authFetch(`/api/records/${id}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return setMsg($('recordsMsg'), 'err', body.error || 'Could not load record');
    renderDetail(body.record, body.audit || []);
  } catch (err) {
    if (!err.authRequired) setMsg($('recordsMsg'), 'err', err.message);
  }
}

function renderDetail(record, audit) {
  $('detailTitle').textContent = `Record #${record.id} — ${record.formTitle || record.formId}`;
  const dlBtn = $('detailDownloadBtn');
  dlBtn.hidden = !record.hasPdf;
  dlBtn.onclick = record.hasPdf ? () => downloadPdf(record.id) : null;

  const meta = $('detailMeta');
  meta.replaceChildren();
  const pairs = [
    ['Status', record.status],
    ['Tail', record.tail || '—'],
    ['Serial', record.serial ? `${record.serial}${record.serialStatus === 'void' ? ' (void)' : ''}` : '—'],
    ['Signer', record.signerName || '—'],
    ['Signed at', record.signedAt ? new Date(record.signedAt).toLocaleString() : '—'],
    ['PDF SHA-256', record.pdfSha256 || '—'],
    ['Signature SHA-256', record.signatureSha256 || '—'],
    ['PDF retained', record.hasPdf ? 'Yes (immutable)' : 'No (retainPdf=false)'],
    ['Intent', record.signatureIntent || '—'],
  ];
  for (const [label, value] of pairs) {
    const box = document.createElement('div');
    box.className = label === 'Intent' || label === 'PDF SHA-256' || label === 'Signature SHA-256' ? 'field full' : 'field';
    const lbl = document.createElement('label');
    lbl.textContent = label;
    const val = document.createElement('div');
    val.className =
      label === 'PDF SHA-256' || label === 'Signature SHA-256' || label === 'Serial' || label === 'Tail' || label === 'Signed at'
        ? 'readonly-val mono'
        : 'readonly-val';
    val.style.wordBreak = 'break-all';
    val.textContent = value;
    box.append(lbl, val);
    meta.append(box);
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

async function downloadPdf(id) {
  setMsg($('recordsMsg'), '', '');
  try {
    const res = await authFetch(`/api/records/${id}/pdf`);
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

$('closeDetailBtn').addEventListener('click', () => {
  $('detailCard').hidden = true;
});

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
