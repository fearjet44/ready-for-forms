import { authFetch, getLatestPlan, renderNav, requireAuth } from '/auth.js';
import { canContinueInstance, statusPillKind } from '/logic.js';
import {
  buildExportQuery,
  buildHistoryQuery,
  formatKpiSummary,
  formatLegCrew,
  formatLegTimes,
  formatRouteSummary,
  parseDownloadFilename,
} from '/logbook/logbook-logic.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

let currentUser = null;
let selectedTail = (params.get('tail') || '').trim().toUpperCase() || null;
let tailsList = [];

function setMsg(kind, text) {
  const el = $('logbookMsg');
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  if (kind === 'err') el.setAttribute('role', 'alert');
  else el.setAttribute('role', 'status');
  el.textContent = text;
}

function cell(text, className = '') {
  const td = document.createElement('td');
  if (className) td.className = className;
  td.textContent = text;
  return td;
}

function pillCell(text, kind) {
  const td = document.createElement('td');
  const span = document.createElement('span');
  span.className = `pill${kind ? ` ${kind}` : ''}`;
  span.textContent = text;
  td.append(span);
  return td;
}

// Synchronous bindings before init()
$('historyFilterForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (selectedTail) void loadHistory(selectedTail);
});

$('hResetBtn').addEventListener('click', () => {
  $('hFrom').value = '';
  $('hTo').value = '';
  $('hOrder').value = 'desc';
  $('hIncludeVoid').checked = false;
  if (selectedTail) void loadHistory(selectedTail);
});

$('exportPagesCsvBtn').addEventListener('click', () => {
  if (selectedTail) void downloadCsv('pages', { button: $('exportPagesCsvBtn') });
});

$('exportLegsCsvBtn').addEventListener('click', () => {
  if (selectedTail) void downloadCsv('legs', { button: $('exportLegsCsvBtn') });
});

$('exportFleetPagesCsvBtn').addEventListener('click', () => {
  void downloadCsv('pages', { fleet: true, button: $('exportFleetPagesCsvBtn') });
});

$('exportFleetLegsCsvBtn').addEventListener('click', () => {
  void downloadCsv('legs', { fleet: true, button: $('exportFleetLegsCsvBtn') });
});

function syncUrlTail(tail) {
  const url = new URL(location.href);
  if (tail) url.searchParams.set('tail', tail);
  else url.searchParams.delete('tail');
  history.replaceState(null, '', url.toString());
}

function renderTails() {
  const container = $('tailCards');
  container.replaceChildren();
  if (!tailsList.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'No aircraft tails recorded yet. Create a Tech Log Form 1 page to start a tail logbook.';
    container.append(empty);
    $('tailDetailSection').hidden = true;
    return;
  }

  for (const t of tailsList) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `tail-card${selectedTail === t.tail ? ' active' : ''}`;
    btn.setAttribute('aria-pressed', String(selectedTail === t.tail));

    const title = document.createElement('div');
    title.className = 'tail-card-id mono';
    title.textContent = t.tail;

    const hrs = document.createElement('div');
    hrs.className = 'tail-card-metric';
    hrs.textContent = t.airframeHoursTotal ? `${t.airframeHoursTotal} AF hrs · ${t.aircraftLandingsTotal || '—'} ldg` : 'No signed hours yet';

    const meta = document.createElement('div');
    meta.className = 'hint';
    meta.textContent = `${t.pageCount} page${t.pageCount === 1 ? '' : 's'} · ${t.latestSerial || 'No serials'}`;

    btn.append(title, hrs, meta);
    btn.addEventListener('click', () => selectTail(t.tail));
    container.append(btn);
  }
}

function renderKpis(summary) {
  const formatted = formatKpiSummary(summary);
  const items = [
    ['Airframe Hours', formatted.airframeHours],
    ['Aircraft Landings', formatted.landings],
    ['APU Hours', formatted.apuHours],
    ['VOR Due Date', formatted.vorDue],
    ['Latest Serial', formatted.latestSerial],
    ['Logbook Summary', formatted.counts],
  ];
  const grid = $('kpiGrid');
  grid.replaceChildren();
  for (const [label, value] of items) {
    const card = document.createElement('div');
    card.className = 'kpi-card';
    const lbl = document.createElement('div');
    lbl.className = 'micro';
    lbl.textContent = label;
    const val = document.createElement('div');
    val.className = 'kpi-val mono';
    val.textContent = value;
    card.append(lbl, val);
    grid.append(card);
  }
}

function buildPageDetailRow(p) {
  const detailTr = document.createElement('tr');
  detailTr.className = 'leg-detail-row';
  detailTr.hidden = true;

  const td = document.createElement('td');
  td.colSpan = 7;

  const wrap = document.createElement('div');
  wrap.className = 'leg-detail-box';

  if (p.legs?.length) {
    const subWrap = document.createElement('div');
    subWrap.className = 'table-wrap';
    const tbl = document.createElement('table');
    tbl.className = 'admin-table leg-subtable';
    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    for (const h of ['Leg', 'Date', 'Route', 'Crew', 'Block / Flight', 'Cycles (T/O / Ldg)', 'Fuel Used']) {
      const th = document.createElement('th');
      th.textContent = h;
      htr.append(th);
    }
    thead.append(htr);
    const tbody = document.createElement('tbody');
    for (const leg of p.legs) {
      const ltr = document.createElement('tr');
      const toCount = (Number(leg.takeoffsDay || 0) + Number(leg.takeoffsNight || 0)) || '—';
      const ldgCount = (Number(leg.landingsDay || 0) + Number(leg.landingsNight || 0)) || '—';
      ltr.append(
        cell(String(leg.leg), 'mono'),
        cell(leg.date || '—', 'mono'),
        cell(`${leg.origin || '?'} → ${leg.destination || '?'}`, 'mono'),
        cell(formatLegCrew(leg)),
        cell(formatLegTimes(leg), 'mono'),
        cell(`${toCount} / ${ldgCount}`, 'mono'),
        cell(leg.fuelUsed || '—', 'mono'),
      );
      tbody.append(ltr);
    }
    tbl.append(thead, tbody);
    subWrap.append(tbl);
    wrap.append(subWrap);
  }

  const notes = [];
  if (p.vor?.dateOfCheck || p.vor?.checkType || p.vor?.dueDate) {
    notes.push(`VOR: ${[p.vor.dateOfCheck, p.vor.place, p.vor.checkType, p.vor.dueDate ? `due ${p.vor.dueDate}` : null].filter(Boolean).join(' · ')}`);
  }
  if (p.remarks) notes.push(`Remarks: ${p.remarks}`);
  if (p.voidReason) notes.push(`Void reason: ${p.voidReason}`);
  if (notes.length) {
    const pEl = document.createElement('div');
    pEl.className = 'hint';
    pEl.style.marginTop = '8px';
    pEl.textContent = notes.join(' | ');
    wrap.append(pEl);
  }

  td.append(wrap);
  detailTr.append(td);
  return detailTr;
}

function renderHistory(data) {
  $('selectedTailHeading').textContent = `${data.tail} Logbook`;
  $('newPageLink').href = `/fill.html?form=tech-log-form1&tail=${encodeURIComponent(data.tail)}`;
  renderKpis(data.summary || {});

  const body = $('historyBody');
  body.replaceChildren();
  const pages = data.pages || [];
  if (!pages.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'hint';
    td.textContent = 'No Tech Log pages match the current filters for this tail.';
    tr.append(td);
    body.append(tr);
    return;
  }

  const canContinue = canContinueInstance(currentUser, { soloNoRoles: getLatestPlan() === 'solo' });
  for (const p of pages) {
    const tr = document.createElement('tr');
    const serialText = p.serial ? (p.serialStatus === 'void' ? `${p.serial} (void)` : p.serial) : `Draft #${p.id}`;
    const when = p.signedAt || p.createdAt;
    const dateText = when ? new Date(when).toLocaleDateString() : '—';
    const routeText = `${formatRouteSummary(p.legs)} (${p.legCount} leg${p.legCount === 1 ? '' : 's'})`;
    const totalsText = `AF ${p.totals?.airframeHoursTotal || '—'} · Ldg ${p.totals?.aircraftLandingsTotal || '—'} · APU ${p.totals?.apuTotal || '—'}`;
    const relText = p.linkedRelease ? `${p.linkedRelease.status}${p.linkedRelease.serial ? ` (${p.linkedRelease.serial})` : ''}` : '—';

    const detailTr = buildPageDetailRow(p);

    const actTd = document.createElement('td');
    actTd.className = 'row-actions';

    const expandBtn = document.createElement('button');
    expandBtn.type = 'button';
    expandBtn.className = 'secondary small';
    expandBtn.textContent = 'Legs';
    expandBtn.setAttribute('aria-expanded', 'false');
    expandBtn.addEventListener('click', () => {
      const opening = detailTr.hidden;
      detailTr.hidden = !opening;
      expandBtn.setAttribute('aria-expanded', String(opening));
      expandBtn.textContent = opening ? 'Hide' : 'Legs';
    });
    actTd.append(expandBtn);

    if ((p.status === 'draft' || p.status === 'in_progress') && canContinue) {
      const contBtn = document.createElement('button');
      contBtn.type = 'button';
      contBtn.className = 'secondary small';
      contBtn.textContent = 'Continue';
      contBtn.addEventListener('click', () => {
        location.assign(`/fill.html?form=tech-log-form1&instance=${encodeURIComponent(p.id)}`);
      });
      actTd.append(contBtn);
    }

    if (p.hasPdf) {
      const pdfBtn = document.createElement('button');
      pdfBtn.type = 'button';
      pdfBtn.className = 'small';
      pdfBtn.textContent = 'PDF';
      pdfBtn.addEventListener('click', () => void downloadPdf(p.id));
      actTd.append(pdfBtn);
    }

    tr.append(
      cell(serialText, 'mono'),
      cell(dateText, 'mono'),
      pillCell(p.status, statusPillKind(p.status)),
      cell(routeText),
      cell(totalsText, 'mono'),
      cell(relText, 'mono'),
      actTd,
    );
    body.append(tr, detailTr);
  }
}

async function loadHistory(tail) {
  setMsg('', '');
  try {
    const qs = buildHistoryQuery({
      from: $('hFrom').value,
      to: $('hTo').value,
      includeVoid: $('hIncludeVoid').checked,
      order: $('hOrder').value,
    });
    const res = await authFetch(`/api/tech-log/tails/${encodeURIComponent(tail)}/history${qs}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setMsg('err', body.error || `Could not load logbook for ${tail}`);
      return;
    }
    $('tailDetailSection').hidden = false;
    renderHistory(body);
  } catch (err) {
    if (!err.authRequired) setMsg('err', err.message || 'Could not load logbook history');
  }
}

function selectTail(tail) {
  selectedTail = tail;
  syncUrlTail(tail);
  renderTails();
  void loadHistory(tail);
}

async function downloadPdf(id) {
  setMsg('', '');
  try {
    const res = await authFetch(`/api/records/${id}/pdf`);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return setMsg('err', body.error || 'Could not download PDF');
    }
    const filename = parseDownloadFilename(res.headers.get('content-disposition'), `tech-log-${id}.pdf`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    if (!err.authRequired) setMsg('err', err.message);
  }
}

async function downloadCsv(kind, { fleet = false, button = null } = {}) {
  setMsg('', '');
  if (button) button.disabled = true;
  try {
    const tail = fleet ? '' : selectedTail || '';
    const qs = buildExportQuery({
      tail,
      from: $('hFrom').value,
      to: $('hTo').value,
      includeVoid: $('hIncludeVoid').checked,
      order: $('hOrder').value,
    });
    const res = await authFetch(`/api/tech-log/export/${kind}.csv${qs}`);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return setMsg('err', body.error || `Could not export Tech Log ${kind} CSV`);
    }
    const filename = parseDownloadFilename(res.headers.get('content-disposition'), `tech-log-${kind}.csv`);
    const rowCount = res.headers.get('x-row-count');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const scopeText = tail || 'all tails';
    const countText = rowCount != null ? ` (${rowCount} row${rowCount === '1' ? '' : 's'})` : '';
    setMsg('ok', `Exported Tech Log ${kind} CSV for ${scopeText}${countText}.`);
  } catch (err) {
    if (!err.authRequired) setMsg('err', err.message || `Could not export Tech Log ${kind} CSV`);
  } finally {
    if (button) button.disabled = false;
  }
}

async function init() {
  const user = await requireAuth();
  if (!user) return;
  currentUser = user;
  renderNav(user);

  try {
    const res = await authFetch('/api/tech-log/tails');
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setMsg('err', body.error || 'Could not load fleet tails');
      return;
    }
    tailsList = body.tails || [];
    if (!selectedTail && tailsList.length) {
      selectedTail = tailsList[0].tail;
      syncUrlTail(selectedTail);
    } else if (selectedTail && !tailsList.some((t) => t.tail === selectedTail)) {
      tailsList = [
        {
          tail: selectedTail,
          pageCount: 0,
          openDraftCount: 0,
          voidCount: 0,
          totalLegs: 0,
          latestSerial: null,
          airframeHoursTotal: null,
          aircraftLandingsTotal: null,
          apuTotal: null,
        },
        ...tailsList,
      ];
    }
    renderTails();
    if (selectedTail) await loadHistory(selectedTail);
  } catch (err) {
    if (!err.authRequired) setMsg('err', err.message || 'Failed to initialize logbook');
  }
}

void init();
