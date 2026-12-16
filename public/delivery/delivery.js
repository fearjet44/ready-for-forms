import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import { formatAdminApiError, parseApiResponse } from '/admin/admin-logic.js';
import {
  adapterLabel,
  canRetryJob,
  jobStatusLabel,
  jobStatusPillKind,
  summarizeDestinationTarget,
  validateDestinationInput,
} from '/delivery/delivery-logic.js';

const $ = (id) => document.getElementById(id);

const CONTROLS = [
  'destName',
  'destAdapter',
  'destScope',
  'destFormId',
  'destEventFormSigned',
  'destEventBatchCompleted',
  'destEmailTo',
  'destSubjectPrefix',
  'destAttachPdf',
  'destWebhookUrl',
  'destWebhookTimeout',
  'destIncludeValues',
  'destIncludeDownloadUrl',
  'destS3Bucket',
  'destS3Region',
  'destS3Endpoint',
  'destS3Prefix',
  'destS3BatchMode',
  'destS3ForcePathStyle',
  'destS3IncludeJson',
  'destS3AccessKey',
  'destS3SecretKey',
  'destDropboxFolder',
  'destDropboxBatchMode',
  'destDropboxMode',
  'destDropboxAuthMode',
  'destDropboxIncludeJson',
  'destDropboxRefreshToken',
  'destDropboxAppKey',
  'destDropboxAppSecret',
  'destDropboxAccessToken',
  'saveDestBtn',
  'resetDestBtn',
  'refreshJobsBtn',
  'jobsStatusFilter',
  'jobsAdapterFilter',
  'jobsFormFilter',
  'jobsSearchBtn',
  'jobsResetBtn',
];

let ready = false;
let formsList = [];
let allowPrivateUrls = false;
let editingDestId = null;
let deleteTarget = null;
let deleteBusy = false;

function setMsg(el, kind, text, { scroll = false } = {}) {
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  if (kind === 'err') el.setAttribute('role', 'alert');
  else if (kind === 'ok') el.setAttribute('role', 'status');
  el.textContent = text;
  if (scroll && kind && text) el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
}

function setControlsEnabled(enabled) {
  for (const id of CONTROLS) {
    const el = $(id);
    if (el) el.disabled = !enabled;
  }
}

function clearFieldInvalid(id) {
  const el = $(id);
  if (!el) return;
  el.classList.remove('invalid');
  el.removeAttribute('aria-invalid');
}

function markFieldInvalid(id) {
  const el = $(id);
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

function syncFormFields() {
  const adapter = $('destAdapter').value;
  $('emailConfigFields').hidden = adapter !== 'email';
  $('webhookConfigFields').hidden = adapter !== 'webhook';
  $('s3ConfigFields').hidden = adapter !== 's3';
  $('dropboxConfigFields').hidden = adapter !== 'dropbox';

  const dbxAuth = $('destDropboxAuthMode').value;
  $('dbxRefreshWrap').hidden = dbxAuth !== 'refresh_token';
  $('dbxAppKeyWrap').hidden = dbxAuth !== 'refresh_token';
  $('dbxAppSecretWrap').hidden = dbxAuth !== 'refresh_token';
  $('dbxAccessWrap').hidden = dbxAuth !== 'access_token';

  const scope = $('destScope').value;
  $('destFormWrap').hidden = scope !== 'form';
  if (scope === 'form') {
    $('destEventFormSigned').checked = true;
    $('destEventBatchCompleted').checked = false;
  } else if (scope === 'batch') {
    $('destEventFormSigned').checked = false;
    $('destEventBatchCompleted').checked = true;
  }
  if (ready) {
    $('destAdapter').disabled = editingDestId != null;
    $('destScope').disabled = editingDestId != null;
    $('destFormId').disabled = editingDestId != null || scope !== 'form';
    $('destEventFormSigned').disabled = scope === 'batch';
    $('destEventBatchCompleted').disabled = scope === 'form';
  }
}

function resetDestForm() {
  editingDestId = null;
  $('destFormHeading').textContent = 'Add delivery destination';
  $('saveDestBtn').textContent = 'Save destination';
  $('resetDestBtn').hidden = true;
  $('destName').value = '';
  $('destAdapter').value = 'email';
  $('destScope').value = 'org';
  if (formsList.length) $('destFormId').value = formsList[0].id;
  $('destEventFormSigned').checked = true;
  $('destEventBatchCompleted').checked = false;
  $('destEmailTo').value = '';
  $('destSubjectPrefix').value = '';
  $('destAttachPdf').checked = true;
  $('destWebhookUrl').value = '';
  $('destWebhookTimeout').value = '10000';
  $('destIncludeValues').checked = true;
  $('destIncludeDownloadUrl').checked = true;
  $('destS3Bucket').value = '';
  $('destS3Region').value = 'us-east-1';
  $('destS3Endpoint').value = '';
  $('destS3Prefix').value = 'ready-for-forms/{year}/{month}';
  $('destS3BatchMode').value = 'individual';
  $('destS3ForcePathStyle').checked = false;
  $('destS3IncludeJson').checked = true;
  $('destS3AccessKey').value = '';
  $('destS3SecretKey').value = '';
  $('destDropboxFolder').value = '/Ready 4 Forms/{year}/{month}';
  $('destDropboxBatchMode').value = 'individual';
  $('destDropboxMode').value = 'overwrite';
  $('destDropboxAuthMode').value = 'refresh_token';
  $('destDropboxIncludeJson').checked = false;
  $('destDropboxRefreshToken').value = '';
  $('destDropboxAppKey').value = '';
  $('destDropboxAppSecret').value = '';
  $('destDropboxAccessToken').value = '';
  for (const id of [
    'destName',
    'destEmailTo',
    'destSubjectPrefix',
    'destWebhookUrl',
    'destWebhookTimeout',
    'destS3Bucket',
    'destS3Region',
    'destS3Endpoint',
    'destS3Prefix',
    'destS3AccessKey',
    'destS3SecretKey',
    'destDropboxFolder',
    'destDropboxRefreshToken',
    'destDropboxAppKey',
    'destDropboxAppSecret',
    'destDropboxAccessToken',
  ]) {
    clearFieldInvalid(id);
  }
  syncFormFields();
}

function loadDestIntoForm(dest) {
  editingDestId = dest.id;
  $('destFormHeading').textContent = `Edit destination #${dest.id}`;
  $('saveDestBtn').textContent = 'Update destination';
  $('resetDestBtn').hidden = false;
  $('destName').value = dest.name;
  $('destAdapter').value = dest.adapter;
  $('destScope').value = dest.scopeType;
  if (dest.formId) $('destFormId').value = dest.formId;
  $('destEventFormSigned').checked = dest.events?.includes('form.signed');
  $('destEventBatchCompleted').checked = dest.events?.includes('batch.completed');
  if (dest.adapter === 'email') {
    $('destEmailTo').value = (dest.config?.to || []).join(', ');
    $('destSubjectPrefix').value = dest.config?.subjectPrefix || '';
    $('destAttachPdf').checked = dest.config?.attachPdf !== false;
  } else if (dest.adapter === 'webhook') {
    $('destWebhookUrl').value = dest.config?.url || '';
    $('destWebhookTimeout').value = String(dest.config?.timeoutMs || 10000);
    $('destIncludeValues').checked = dest.config?.includeValues !== false;
    $('destIncludeDownloadUrl').checked = dest.config?.includeDownloadUrl !== false;
  } else if (dest.adapter === 's3') {
    $('destS3Bucket').value = dest.config?.bucket || '';
    $('destS3Region').value = dest.config?.region || 'us-east-1';
    $('destS3Endpoint').value = dest.config?.endpoint || '';
    $('destS3Prefix').value = dest.config?.prefix || 'ready-for-forms/{year}/{month}';
    $('destS3BatchMode').value = dest.config?.batchFileMode || 'individual';
    $('destS3ForcePathStyle').checked = Boolean(dest.config?.forcePathStyle);
    $('destS3IncludeJson').checked = dest.config?.includeJson !== false;
    $('destS3AccessKey').value = '';
    $('destS3SecretKey').value = '';
  } else if (dest.adapter === 'dropbox') {
    $('destDropboxFolder').value = dest.config?.folderPath || '/Ready 4 Forms/{year}/{month}';
    $('destDropboxBatchMode').value = dest.config?.batchFileMode || 'individual';
    $('destDropboxMode').value = dest.config?.mode || 'overwrite';
    $('destDropboxIncludeJson').checked = dest.config?.includeJson === true;
    $('destDropboxAuthMode').value = String(dest.secretHint || '').startsWith('token:') ? 'access_token' : 'refresh_token';
    $('destDropboxRefreshToken').value = '';
    $('destDropboxAppKey').value = '';
    $('destDropboxAppSecret').value = '';
    $('destDropboxAccessToken').value = '';
  }
  syncFormFields();
  $('destName').focus?.();
}

function openSecretModal(secret, name) {
  $('secretModalTitle').textContent = `Signing secret for ${name}`;
  $('secretModalValue').textContent = secret;
  setMsg($('secretModalMsg'), '', '');
  const dlg = $('secretModal');
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
}

function closeSecretModal() {
  const dlg = $('secretModal');
  if (typeof dlg.close === 'function') {
    if (dlg.open) dlg.close();
  } else {
    dlg.removeAttribute('open');
  }
  $('secretModalValue').textContent = '';
}

function openDeleteModal(dest) {
  deleteTarget = dest;
  $('deleteModalTitle').textContent = `Delete "${dest.name}"?`;
  $('deleteModalDesc').textContent = 'Existing outbox delivery history stays in the log, but future events will no longer route to this destination.';
  setMsg($('deleteModalMsg'), '', '');
  const dlg = $('deleteDestModal');
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
}

function closeDeleteModal() {
  deleteTarget = null;
  const dlg = $('deleteDestModal');
  if (typeof dlg.close === 'function') {
    if (dlg.open) dlg.close();
  } else {
    dlg.removeAttribute('open');
  }
}

function renderDestinations(list) {
  const body = $('destinationsBody');
  body.replaceChildren();
  if (!list.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'hint';
    td.textContent = 'No delivery destinations configured yet. Add one below.';
    tr.append(td);
    body.append(tr);
    return;
  }

  for (const d of list) {
    const tr = document.createElement('tr');
    const scopeText = d.scopeType === 'form' ? `form: ${d.formId}` : d.scopeType;
    const targetText =
      d.secretHint
        ? `${summarizeDestinationTarget(d)} (${d.secretHint})`
        : summarizeDestinationTarget(d);

    const actTd = document.createElement('td');
    actTd.className = 'row-actions';

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'secondary small';
    testBtn.textContent = 'Test';
    testBtn.addEventListener('click', () => void runTestDelivery(d, testBtn));

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'secondary small';
    toggleBtn.textContent = d.enabled ? 'Disable' : 'Enable';
    toggleBtn.addEventListener('click', () => void toggleDestEnabled(d, toggleBtn));

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'secondary small';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => loadDestIntoForm(d));

    actTd.append(testBtn, toggleBtn, editBtn);

    if (d.adapter === 'webhook') {
      const rotBtn = document.createElement('button');
      rotBtn.type = 'button';
      rotBtn.className = 'secondary small';
      rotBtn.textContent = 'Rotate Secret';
      rotBtn.addEventListener('click', () => void rotateSecret(d, rotBtn));
      actTd.append(rotBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger small';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => openDeleteModal(d));
    actTd.append(delBtn);

    tr.append(
      cell(d.name),
      cell(adapterLabel(d.adapter)),
      cell(scopeText, 'mono'),
      cell((d.events || []).join(', '), 'mono'),
      cell(targetText, 'mono'),
      pillCell(d.enabled ? 'enabled' : 'disabled', d.enabled ? 'green' : ''),
      actTd,
    );
    body.append(tr);
  }
}

function renderJobs(jobs, counts) {
  $('kpiPending').textContent = String((counts?.pending ?? 0) + (counts?.processing ?? 0));
  $('kpiSucceeded').textContent = String(counts?.succeeded ?? 0);
  $('kpiFailed').textContent = String(counts?.failed ?? 0);
  $('kpiDead').textContent = String(counts?.dead ?? 0);

  const body = $('jobsBody');
  body.replaceChildren();
  if (!jobs.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'hint';
    td.textContent = 'No delivery jobs match this filter.';
    tr.append(td);
    body.append(tr);
    return;
  }

  for (const j of jobs) {
    const tr = document.createElement('tr');
    const target =
      j.entityType === 'submission'
        ? `record #${j.entityId}${j.formId ? ` (${j.formId})` : ''}`
        : j.entityType === 'batch'
          ? `batch #${j.entityId}`
          : `dest #${j.entityId}`;
    const detailParts = [];
    if (j.responseStatus != null) detailParts.push(`HTTP ${j.responseStatus}`);
    if (j.lastError) detailParts.push(j.lastError);
    else if (j.status === 'succeeded') detailParts.push(j.payloadMeta?.dryRun ? 'dry-run saved' : 'delivered');
    else if (j.status === 'pending' && j.nextAttemptAt) detailParts.push('queued');

    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    if (canRetryJob(j)) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'secondary small';
      retryBtn.textContent = 'Retry';
      retryBtn.addEventListener('click', () => void runRetryJob(j, retryBtn));
      actTd.append(retryBtn);
    }

    tr.append(
      cell(`#${j.id}`, 'mono'),
      cell(`${j.destinationName} (${adapterLabel(j.adapter)})`),
      cell(j.eventType, 'mono'),
      cell(target, 'mono'),
      cell(`${j.attempts}/${j.maxAttempts}`, 'mono'),
      pillCell(jobStatusLabel(j.status), jobStatusPillKind(j.status)),
      cell(detailParts.join(' · ') || '—'),
      actTd,
    );
    body.append(tr);
  }
}

async function refreshDestinations() {
  const res = await authFetch('/api/admin/delivery/destinations');
  const parsed = await parseApiResponse(res);
  if (!parsed.ok || !parsed.isJson) {
    setMsg($('deliveryErr'), 'err', formatAdminApiError(parsed, 'Failed to load delivery destinations'));
    return;
  }
  const data = parsed.data;
  formsList = data.forms || [];
  allowPrivateUrls = Boolean(data.allowPrivateUrls);

  const infoParts = [
    data.dryRun ? 'Mail mode: DRY_RUN=1 (email deliveries save attachments to disk without sending).' : data.mailReady ? 'Mail transport: ready.' : 'Mail transport: incomplete server config.',
    `Webhook private/HTTP URLs: ${allowPrivateUrls ? 'allowed' : 'blocked (HTTPS public hosts only)'}.`,
    `Download link TTL: ${data.downloadTtlMinutes} min.`,
  ];
  $('deliveryInfo').textContent = infoParts.join(' ');

  const destFormSelect = $('destFormId');
  const jobsFormSelect = $('jobsFormFilter');
  const prevDestForm = destFormSelect.value;
  const prevJobsForm = jobsFormSelect.value;
  destFormSelect.replaceChildren();
  jobsFormSelect.replaceChildren(new Option('All forms / batches', ''));
  for (const f of formsList) {
    destFormSelect.append(new Option(`${f.title} (${f.id})`, f.id));
    jobsFormSelect.append(new Option(`${f.title} (${f.id})`, f.id));
  }
  if (prevDestForm && formsList.some((f) => f.id === prevDestForm)) destFormSelect.value = prevDestForm;
  if (prevJobsForm && formsList.some((f) => f.id === prevJobsForm)) jobsFormSelect.value = prevJobsForm;

  renderDestinations(data.destinations || []);
  syncFormFields();
}

async function refreshJobs() {
  const params = new URLSearchParams();
  if ($('jobsStatusFilter').value) params.set('status', $('jobsStatusFilter').value);
  if ($('jobsAdapterFilter').value) params.set('adapter', $('jobsAdapterFilter').value);
  if ($('jobsFormFilter').value) params.set('formId', $('jobsFormFilter').value);
  const res = await authFetch(`/api/admin/delivery/jobs?${params.toString()}`);
  const parsed = await parseApiResponse(res);
  if (!parsed.ok || !parsed.isJson) {
    setMsg($('jobsMsg'), 'err', formatAdminApiError(parsed, 'Failed to load delivery jobs'));
    return;
  }
  renderJobs(parsed.data.jobs || [], parsed.data.counts || {});
}

async function runTestDelivery(dest, btn) {
  setMsg($('destTableMsg'), '', '');
  btn.disabled = true;
  try {
    const res = await authFetch(`/api/admin/delivery/destinations/${dest.id}/test`, { method: 'POST' });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.job) {
      setMsg($('destTableMsg'), 'err', formatAdminApiError(parsed, 'Test delivery failed'));
      return;
    }
    const job = parsed.data.job;
    await refreshJobs();
    if (job.status === 'succeeded') {
      setMsg($('destTableMsg'), 'ok', `Test delivery to "${dest.name}" succeeded (job #${job.id}).`);
    } else {
      setMsg($('destTableMsg'), 'err', `Test delivery to "${dest.name}" ${job.status}: ${job.lastError || 'failed'}.`);
    }
  } catch (err) {
    if (!err.authRequired) setMsg($('destTableMsg'), 'err', err.message);
  } finally {
    if (ready) btn.disabled = false;
  }
}

async function toggleDestEnabled(dest, btn) {
  setMsg($('destTableMsg'), '', '');
  btn.disabled = true;
  try {
    const res = await authFetch(`/api/admin/delivery/destinations/${dest.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !dest.enabled }),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson) {
      setMsg($('destTableMsg'), 'err', formatAdminApiError(parsed, 'Failed to update destination'));
      return;
    }
    await refreshDestinations();
    setMsg($('destTableMsg'), 'ok', `${dest.name} is now ${!dest.enabled ? 'enabled' : 'disabled'}.`);
  } catch (err) {
    if (!err.authRequired) setMsg($('destTableMsg'), 'err', err.message);
  } finally {
    if (ready) btn.disabled = false;
  }
}

async function rotateSecret(dest, btn) {
  setMsg($('destTableMsg'), '', '');
  btn.disabled = true;
  try {
    const res = await authFetch(`/api/admin/delivery/destinations/${dest.id}/rotate-secret`, { method: 'POST' });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.signingSecret) {
      setMsg($('destTableMsg'), 'err', formatAdminApiError(parsed, 'Failed to rotate webhook secret'));
      return;
    }
    await refreshDestinations();
    openSecretModal(parsed.data.signingSecret, dest.name);
  } catch (err) {
    if (!err.authRequired) setMsg($('destTableMsg'), 'err', err.message);
  } finally {
    if (ready) btn.disabled = false;
  }
}

async function runRetryJob(job, btn) {
  setMsg($('jobsMsg'), '', '');
  btn.disabled = true;
  try {
    const res = await authFetch(`/api/admin/delivery/jobs/${job.id}/retry`, { method: 'POST' });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson) {
      setMsg($('jobsMsg'), 'err', formatAdminApiError(parsed, 'Could not retry job'));
      return;
    }
    await refreshJobs();
    setMsg($('jobsMsg'), 'ok', `Job #${job.id} queued for immediate retry.`);
  } catch (err) {
    if (!err.authRequired) setMsg($('jobsMsg'), 'err', err.message);
  } finally {
    if (ready) btn.disabled = false;
  }
}

$('destAdapter').addEventListener('change', () => syncFormFields());
$('destScope').addEventListener('change', () => syncFormFields());
$('destDropboxAuthMode').addEventListener('change', () => syncFormFields());
$('resetDestBtn').addEventListener('click', () => {
  setMsg($('destFormMsg'), '', '');
  resetDestForm();
});
$('refreshJobsBtn').addEventListener('click', () => {
  if (!ready) return;
  void refreshJobs();
});

$('destinationForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!ready) return;
  setMsg($('destFormMsg'), '', '');
  for (const id of [
    'destName',
    'destEmailTo',
    'destSubjectPrefix',
    'destWebhookUrl',
    'destWebhookTimeout',
    'destS3Bucket',
    'destS3Region',
    'destS3Endpoint',
    'destS3Prefix',
    'destS3AccessKey',
    'destS3SecretKey',
    'destDropboxFolder',
    'destDropboxRefreshToken',
    'destDropboxAppKey',
    'destDropboxAppSecret',
    'destDropboxAccessToken',
  ]) {
    clearFieldInvalid(id);
  }

  const events = [];
  if ($('destEventFormSigned').checked) events.push('form.signed');
  if ($('destEventBatchCompleted').checked) events.push('batch.completed');

  const adapter = $('destAdapter').value;
  let config;
  let credentials = null;
  if (adapter === 'email') {
    config = {
      to: $('destEmailTo').value,
      subjectPrefix: $('destSubjectPrefix').value,
      attachPdf: $('destAttachPdf').checked,
      includeSummary: true,
    };
  } else if (adapter === 'webhook') {
    config = {
      url: $('destWebhookUrl').value,
      timeoutMs: $('destWebhookTimeout').value,
      includeValues: $('destIncludeValues').checked,
      includeDownloadUrl: $('destIncludeDownloadUrl').checked,
    };
  } else if (adapter === 's3') {
    config = {
      bucket: $('destS3Bucket').value,
      region: $('destS3Region').value,
      endpoint: $('destS3Endpoint').value,
      prefix: $('destS3Prefix').value,
      batchFileMode: $('destS3BatchMode').value,
      forcePathStyle: $('destS3ForcePathStyle').checked,
      includeJson: $('destS3IncludeJson').checked,
    };
    credentials = {
      accessKeyId: $('destS3AccessKey').value,
      secretAccessKey: $('destS3SecretKey').value,
    };
  } else if (adapter === 'dropbox') {
    config = {
      folderPath: $('destDropboxFolder').value,
      batchFileMode: $('destDropboxBatchMode').value,
      mode: $('destDropboxMode').value,
      includeJson: $('destDropboxIncludeJson').checked,
    };
    credentials = {
      authMode: $('destDropboxAuthMode').value,
      refreshToken: $('destDropboxRefreshToken').value,
      appKey: $('destDropboxAppKey').value,
      appSecret: $('destDropboxAppSecret').value,
      accessToken: $('destDropboxAccessToken').value,
    };
  }

  const check = validateDestinationInput({
    name: $('destName').value,
    adapter,
    scopeType: $('destScope').value,
    formId: $('destFormId').value,
    events,
    isEdit: editingDestId != null,
    allowPrivateUrls,
    config,
    credentials,
  });

  if (!check.ok) {
    markFieldInvalid(check.field);
    setMsg($('destFormMsg'), 'err', check.message, { scroll: true });
    return;
  }

  $('saveDestBtn').disabled = true;
  try {
    const isEdit = editingDestId != null;
    const url = isEdit ? `/api/admin/delivery/destinations/${editingDestId}` : '/api/admin/delivery/destinations';
    const method = isEdit ? 'PATCH' : 'POST';
    const payload = isEdit
      ? {
          name: check.value.name,
          events: check.value.events,
          config: check.value.config,
          ...(check.value.credentials ? { credentials: check.value.credentials } : {}),
        }
      : check.value;
    const res = await authFetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson || !parsed.data?.destination) {
      setMsg($('destFormMsg'), 'err', formatAdminApiError(parsed, 'Could not save destination'), { scroll: true });
      return;
    }
    const createdDest = parsed.data.destination;
    const signingSecret = parsed.data.signingSecret;
    resetDestForm();
    await refreshDestinations();
    setMsg($('destFormMsg'), 'ok', `${isEdit ? 'Updated' : 'Created'} destination "${createdDest.name}".`, { scroll: true });
    if (signingSecret) openSecretModal(signingSecret, createdDest.name);
  } catch (err) {
    if (!err.authRequired) setMsg($('destFormMsg'), 'err', err.message, { scroll: true });
  } finally {
    if (ready) $('saveDestBtn').disabled = false;
  }
});

$('jobsFilterForm').addEventListener('submit', (e) => {
  e.preventDefault();
  setMsg($('jobsMsg'), '', '');
  if (!ready) return;
  void refreshJobs();
});

$('jobsResetBtn').addEventListener('click', () => {
  if (!ready) return;
  $('jobsStatusFilter').value = '';
  $('jobsAdapterFilter').value = '';
  $('jobsFormFilter').value = '';
  setMsg($('jobsMsg'), '', '');
  void refreshJobs();
});

$('copySecretBtn').addEventListener('click', async () => {
  const val = $('secretModalValue').textContent;
  try {
    await navigator.clipboard.writeText(val);
    setMsg($('secretModalMsg'), 'ok', 'Copied signing secret to clipboard.');
  } catch {
    setMsg($('secretModalMsg'), 'err', 'Clipboard access unavailable; select and copy manually.');
  }
});
$('closeSecretModalBtn').addEventListener('click', () => closeSecretModal());
$('secretModal').addEventListener('click', (e) => {
  if (e.target === $('secretModal')) closeSecretModal();
});
$('secretModal').addEventListener('cancel', (e) => {
  e.preventDefault();
  closeSecretModal();
});

$('deleteDestForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!deleteTarget || deleteBusy) return;
  deleteBusy = true;
  $('deleteModalSubmitBtn').disabled = true;
  $('deleteModalCancelBtn').disabled = true;
  try {
    const res = await authFetch(`/api/admin/delivery/destinations/${deleteTarget.id}`, { method: 'DELETE' });
    const parsed = await parseApiResponse(res);
    if (!parsed.ok || !parsed.isJson) {
      setMsg($('deleteModalMsg'), 'err', formatAdminApiError(parsed, 'Failed to delete destination'));
      return;
    }
    const removedName = deleteTarget.name;
    closeDeleteModal();
    if (editingDestId != null) resetDestForm();
    await Promise.all([refreshDestinations(), refreshJobs()]);
    setMsg($('destTableMsg'), 'ok', `Deleted destination "${removedName}".`);
  } catch (err) {
    if (!err.authRequired) setMsg($('deleteModalMsg'), 'err', err.message);
  } finally {
    deleteBusy = false;
    $('deleteModalSubmitBtn').disabled = false;
    $('deleteModalCancelBtn').disabled = false;
  }
});
$('deleteModalCancelBtn').addEventListener('click', () => closeDeleteModal());
$('deleteDestModal').addEventListener('click', (e) => {
  if (e.target === $('deleteDestModal') && !deleteBusy) closeDeleteModal();
});
$('deleteDestModal').addEventListener('cancel', (e) => {
  e.preventDefault();
  if (!deleteBusy) closeDeleteModal();
});

async function init() {
  try {
    const authState = await fetchAuthState();
    if (!authState) {
      setMsg($('deliveryErr'), 'err', 'Unable to verify your session. Reload and sign in again.');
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
      setMsg($('deliveryErr'), 'err', 'Administrator access is required for Delivery Destinations.');
      return;
    }
    if (!authState.mfaConfigured && !authState.adminMfaWaived) {
      setMsg($('deliveryErr'), 'err', 'MFA_KEY is not configured on the server; Delivery controls stay locked until MFA is configured.');
      return;
    }
    if (!authState.adminMfaWaived && (authState.mfaEnrollmentRequired || !authState.mfaVerified)) {
      const errEl = $('deliveryErr');
      errEl.className = 'status show err';
      errEl.replaceChildren(
        document.createTextNode('Administrator accounts must enroll two-factor authentication (email code, passkey, or authenticator app) before accessing Delivery controls. '),
        Object.assign(document.createElement('a'), { href: '/account.html#mfa', textContent: 'Set up 2FA on Account →' }),
      );
      return;
    }

    ready = true;
    setControlsEnabled(true);
    syncFormFields();
    await Promise.all([refreshDestinations(), refreshJobs()]);
  } catch (err) {
    setMsg($('deliveryErr'), 'err', err.message || 'Failed to load delivery controls.');
  }
}

void init();
