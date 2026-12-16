import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import { formatAdminApiError, parseApiResponse } from '/admin/admin-logic.js';
import { filterVaultCatalog } from '/vault/vault-logic.js';

const $ = (id) => document.getElementById(id);

const CONTROLS = ['vaultQuery', 'vaultStatusFilter', 'vaultOriginFilter'];

let vaultReady = false;
let currentVault = null;
let confirmModalState = null;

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

function makeBadge(text, cls = '') {
  const s = document.createElement('span');
  s.className = cls ? `pill ${cls}` : 'pill';
  s.textContent = text;
  return s;
}

function makeLinkBtn(label, href, cls = 'secondary small') {
  const a = document.createElement('a');
  a.href = href;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = cls;
  btn.textContent = label;
  a.append(btn);
  return a;
}

function buildFormCard(item, { mode }) {
  const card = document.createElement('div');
  card.className = 'card';

  const head = document.createElement('div');
  head.className = 'card-head-row';
  const titleWrap = document.createElement('div');
  const micro = document.createElement('div');
  micro.className = 'micro';
  micro.textContent = [item.origin === 'bundled' ? 'Shipped' : 'Custom', item.category].filter(Boolean).join(' · ');
  const h = document.createElement('h2');
  h.textContent = item.title;
  titleWrap.append(micro, h);

  const badge =
    item.status === 'staged'
      ? makeBadge('Staged PDF', 'amber')
      : item.active
        ? makeBadge('Active', 'green')
        : makeBadge('Inactive');
  const badges = document.createElement('div');
  badges.style.display = 'flex';
  badges.style.gap = '6px';
  badges.style.flexWrap = 'wrap';
  badges.style.alignItems = 'center';
  badges.append(badge);
  if (item.guestSigningEnabled) {
    badges.append(makeBadge('Guest Links', 'amber'));
  }
  head.append(titleWrap, badges);

  const desc = document.createElement('div');
  desc.className = 'card-desc';
  desc.textContent = item.description || (item.status === 'staged' ? 'Uploaded blank PDF awaiting field placement in Visual Builder.' : `Form ID: ${item.id}`);

  const meta = document.createElement('div');
  meta.className = 'meta mono';
  const parts = [
    item.id,
    `v${item.version}`,
    `${item.fieldCount} fields`,
    item.serialSummary,
    `${item.submissionCount || 0} records`,
  ];
  meta.textContent = parts.join(' · ');

  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.style.marginTop = '12px';

  if (item.status === 'staged') {
    actions.append(makeLinkBtn('Finish setup in Builder →', `/builder/?form=${encodeURIComponent(item.id)}`, 'small'));
  } else {
    actions.append(makeLinkBtn('Serials & Controls', `/vault/form.html?form=${encodeURIComponent(item.id)}`, 'small'));
    if (item.active && item.ui) {
      actions.append(makeLinkBtn('Open Form', item.ui, 'secondary small'));
    }
    actions.append(makeLinkBtn('Edit in Builder', `/builder/?form=${encodeURIComponent(item.id)}`, 'secondary small'));

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = item.active ? 'secondary small' : 'small';
    toggleBtn.textContent = item.active ? (mode === 'active' ? 'Remove from Active' : 'Deactivate') : 'Add to Active Forms';
    toggleBtn.addEventListener('click', () => {
      void toggleFormActive(item, !item.active, toggleBtn);
    });
    actions.append(toggleBtn);
  }

  card.append(head, desc, meta, actions);
  return card;
}

function renderVault() {
  if (!currentVault) return;
  const query = $('vaultQuery').value;
  const status = $('vaultStatusFilter').value;
  const origin = $('vaultOriginFilter').value;

  const counts = currentVault.counts || {};
  const summaryParts = [`${counts.active || 0} active`, `${counts.inactive || 0} inactive`];
  if (counts.staged) summaryParts.push(`${counts.staged} staged`);
  summaryParts.push(`${counts.total || 0} total`);
  $('vaultSummaryBadge').textContent = summaryParts.join(' · ');
  $('activeCountBadge').textContent = `${currentVault.activeForms?.length || 0} active`;

  const showActiveSection = status === 'all' || status === 'active';
  const showInactiveSection = status !== 'active';
  if ($('activeFormsSection')) $('activeFormsSection').hidden = !showActiveSection;
  if ($('vaultCatalogSection')) $('vaultCatalogSection').hidden = !showInactiveSection;

  const activeWrap = $('activeFormsList');
  activeWrap.replaceChildren();
  const activeFiltered = filterVaultCatalog(currentVault.activeForms || [], { query, origin });
  if (!activeFiltered.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = (currentVault.activeForms || []).length
      ? 'No active forms match the current search filter.'
      : 'No forms are active yet. Activate a form below to publish it.';
    activeWrap.append(empty);
  } else {
    for (const item of activeFiltered) {
      activeWrap.append(buildFormCard(item, { mode: 'active' }));
    }
  }

  const catalogWrap = $('vaultCatalogList');
  catalogWrap.replaceChildren();
  const nonActiveCatalog = (currentVault.catalog || []).filter((item) => !item.active);
  const filteredCatalog = filterVaultCatalog(nonActiveCatalog, { query, status, origin });
  $('catalogCountBadge').textContent = `${filteredCatalog.length} shown`;
  if (!filteredCatalog.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = nonActiveCatalog.length
      ? 'No inactive or staged forms match those filters.'
      : 'All forms in the Vault are currently active.';
    catalogWrap.append(empty);
  } else {
    for (const item of filteredCatalog) {
      catalogWrap.append(buildFormCard(item, { mode: 'catalog' }));
    }
  }
}

async function refreshVault() {
  const res = await authFetch('/api/admin/vault');
  const parsed = await parseApiResponse(res);
  if (!parsed.ok || !parsed.isJson || !parsed.data?.catalog) {
    setMsg($('vaultErr'), 'err', formatAdminApiError(parsed, 'Could not load Forms Vault'));
    return false;
  }
  currentVault = parsed.data;
  renderVault();
  return true;
}

async function performToggleActive(item, active, extra = {}, triggerEl = null) {
  setMsg($('vaultMsg'), '', '');
  const endpoint = `/api/admin/vault/forms/${encodeURIComponent(item.id)}/${active ? 'activate' : 'deactivate'}`;
  if (triggerEl) triggerEl.disabled = true;
  try {
    const res = await authFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(extra),
    });
    const parsed = await parseApiResponse(res);
    if (res.status === 409 && parsed.isJson) {
      const code = parsed.data?.code;
      if (code === 'parent_form_inactive') {
        openConfirmModal({
          title: 'Activate parent form too?',
          desc: `"${item.title}" links to "${parsed.data.parentFormTitle || parsed.data.parentFormId}", which is currently inactive. Activate both forms together?`,
          submitLabel: 'Activate both forms',
          triggerEl,
          action: () => performToggleActive(item, true, { includeParent: true }, triggerEl),
        });
        return false;
      }
      if (code === 'active_linked_children') {
        const names = (parsed.data.linkedChildren || []).map((c) => c.title || c.id).join(', ');
        openConfirmModal({
          title: 'Deactivate linked forms too?',
          desc: `Deactivating "${item.title}" will also deactivate active linked form(s): ${names}.`,
          submitLabel: 'Deactivate all linked forms',
          submitClass: 'danger',
          triggerEl,
          action: () => performToggleActive(item, false, { cascade: true }, triggerEl),
        });
        return false;
      }
    }
    if (!parsed.ok || !parsed.isJson || !parsed.data?.vault) {
      setMsg($('vaultMsg'), 'err', formatAdminApiError(parsed, 'Could not update form status'), { scroll: true });
      return false;
    }
    currentVault = parsed.data.vault;
    renderVault();
    const count = parsed.data.affectedForms?.length || 1;
    const suffix = count > 1 ? ` (updated ${count} linked forms)` : '';
    setMsg(
      $('vaultMsg'),
      'ok',
      active ? `Activated "${item.title}" in Active Forms${suffix}.` : `Moved "${item.title}" out of Active Forms${suffix}.`,
      { scroll: true },
    );
    return true;
  } catch (err) {
    if (!err.authRequired) setMsg($('vaultMsg'), 'err', err.message, { scroll: true });
    return false;
  } finally {
    if (triggerEl && vaultReady) triggerEl.disabled = false;
  }
}

async function toggleFormActive(item, active, triggerEl) {
  if (!vaultReady) return;
  await performToggleActive(item, active, {}, triggerEl);
}

// Synchronous listener bindings before async init().
$('vaultFilterForm').addEventListener('submit', (e) => {
  e.preventDefault();
  renderVault();
});
$('vaultQuery').addEventListener('input', () => renderVault());
$('vaultStatusFilter').addEventListener('change', () => renderVault());
$('vaultOriginFilter').addEventListener('change', () => renderVault());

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

async function init() {
  try {
    const authState = await fetchAuthState();
    if (!authState) {
      setMsg($('vaultErr'), 'err', 'Unable to verify your session. Reload and sign in again.');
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
    if (authState.user.role !== 'admin') {
      setMsg($('vaultErr'), 'err', 'Administrator access is required for the Forms Vault.');
      return;
    }
    if (!authState.mfaConfigured) {
      setMsg($('vaultErr'), 'err', 'MFA_KEY is not configured on the server; Forms Vault stays locked until MFA is configured.');
      return;
    }
    if (authState.mfaEnrollmentRequired || !authState.mfaVerified) {
      const errEl = $('vaultErr');
      errEl.className = 'status show err';
      errEl.replaceChildren(
        document.createTextNode('Administrator accounts must enroll two-factor authentication (TOTP) before accessing the Forms Vault. '),
        Object.assign(document.createElement('a'), { href: '/account.html#mfa', textContent: 'Set up TOTP MFA on Account →' }),
      );
      return;
    }

    vaultReady = true;
    setControlsEnabled(true);
    await refreshVault();
  } catch (err) {
    setMsg($('vaultErr'), 'err', err.message || 'Failed to load Forms Vault.');
  }
}

void init();
