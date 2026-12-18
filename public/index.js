import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';
import { formatBatchCardLinkTitle, instanceProgressText } from '/logic.js';

const $ = (id) => document.getElementById(id);

function showHomeAgentMsg(kind, text) {
  const el = $('homeAgentMsg');
  if (!el) return;
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  el.textContent = text;
}

$('homeQuickAgentBtn')?.addEventListener('click', async () => {
  showHomeAgentMsg('', '');
  $('homeQuickAgentBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/agent-invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Owner AI Agent', ttlMinutes: 15 }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.agent_prompt) {
      showHomeAgentMsg('err', body.error || 'Could not generate agent setup prompt');
      return;
    }
    $('homeInviteMeta').textContent = `Single-use invite (${body.invite.codePrefix}...) expires ${new Date(body.invite.expiresAt).toLocaleString()}:`;
    $('homeInvitePromptText').value = body.agent_prompt;
    $('homeInviteReveal').hidden = false;
    let copied = false;
    try {
      await navigator.clipboard?.writeText(body.agent_prompt);
      copied = Boolean(navigator.clipboard?.writeText);
    } catch {
      copied = false;
    }
    showHomeAgentMsg(
      'ok',
      copied ? 'Setup prompt generated and copied to clipboard.' : 'Setup prompt generated — copy and paste it into your agent.',
    );
  } catch (err) {
    if (!err.authRequired) showHomeAgentMsg('err', err.message);
  } finally {
    $('homeQuickAgentBtn').disabled = false;
  }
});

$('homeCopyPromptBtn')?.addEventListener('click', () => {
  navigator.clipboard?.writeText($('homeInvitePromptText').value || '').catch(() => {});
});

$('dismissAgentWelcomeBtn')?.addEventListener('click', () => {
  try {
    localStorage.setItem('r4f_hide_agent_welcome', '1');
  } catch {
    // Ignore storage errors in locked-down browsers.
  }
  const card = $('agentWelcomeCard');
  if (card) card.hidden = true;
});

async function init() {
  const authState = await fetchAuthState();
  if (!authState) return;
  if (!authState.authenticated && authState.mfaRequired) {
    redirectToMfa();
    return;
  }
  if (!authState.authenticated || !authState.user) {
    redirectToLogin();
    return;
  }
  const user = authState.user;
  const isSolo = authState.plan === 'solo';
  renderNav(user);
  if ($('batchSection')) $('batchSection').hidden = !authState.features?.batch;
  if (authState.labels) {
    if ($('batchCardEyebrow') && authState.labels.batchEyebrow) $('batchCardEyebrow').textContent = authState.labels.batchEyebrow;
    if ($('batchCardTitle') && authState.labels.batchTitle) $('batchCardTitle').textContent = authState.labels.batchTitle;
    if ($('batchCardLinkTitle')) {
      $('batchCardLinkTitle').textContent = formatBatchCardLinkTitle({
        batchTitle: authState.labels.batchTitle || $('batchCardTitle')?.textContent || '',
      });
    }
    if ($('batchCardDesc') && authState.labels.batchDescription) $('batchCardDesc').textContent = authState.labels.batchDescription;
  }

  let hideWelcome = false;
  try {
    hideWelcome = localStorage.getItem('r4f_hide_agent_welcome') === '1';
  } catch {
    hideWelcome = false;
  }
  if ((isSolo || user.role === 'admin') && (authState.mfaVerified || authState.adminMfaWaived) && !hideWelcome) {
    authFetch('/api/admin/tokens')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || !Array.isArray(data.tokens)) return;
        const now = Date.now();
        const activeTokens = data.tokens.filter((t) => !t.revokedAt && (!t.expiresAt || new Date(t.expiresAt).getTime() > now));
        const card = $('agentWelcomeCard');
        if (card && activeTokens.length === 0) card.hidden = false;
      })
      .catch(() => {});
  }

  const [cfg, { forms }, openRes] = await Promise.all([
    authFetch('/api/config').then((r) => r.json()),
    authFetch('/api/forms').then((r) => r.json()),
    authFetch('/api/instances').catch(() => null),
  ]);

  document.getElementById('mode').hidden = !cfg.dryRun;

  if (openRes && openRes.ok) {
    const { instances = [] } = await openRes.json().catch(() => ({}));
    if (instances.length > 0) {
      document.getElementById('openSection').hidden = false;
      const openList = document.getElementById('openInstances');
      for (const inst of instances) {
        const a = document.createElement('a');
        a.className = 'card';
        a.href = `/fill.html?form=${encodeURIComponent(inst.formId)}&instance=${encodeURIComponent(inst.id)}`;
        const h = document.createElement('h2');
        h.textContent = inst.tail ? `${inst.formTitle} — ${inst.tail}` : inst.formTitle;
        const p = document.createElement('div');
        p.className = 'card-desc';
        const linkHint = inst.parentSubmissionId != null ? ` · Linked to #${inst.parentSubmissionId}` : '';
        p.textContent = `${inst.serial || 'DRAFT'} · ${instanceProgressText(inst)}${linkHint}`;
        const meta = document.createElement('div');
        meta.className = 'meta';
        meta.textContent = 'Continue →';
        a.append(h, p, meta);
        openList.append(a);
      }
    }
  }

  const list = document.getElementById('forms');
  if (!forms.length) {
    const card = document.createElement('div');
    card.className = 'card';
    const h = document.createElement('h2');
    h.textContent = 'No active forms distributed yet';
    const p = document.createElement('div');
    p.className = 'card-desc';
    p.textContent =
      isSolo || user.role === 'admin'
        ? 'Open the Forms Vault to activate shipped or custom forms for your organization.'
        : 'Ask an administrator to activate forms in the Forms Vault.';
    card.append(h, p);
    if (isSolo || user.role === 'admin') {
      const a = document.createElement('a');
      a.href = '/vault/';
      a.className = 'meta';
      a.textContent = 'Open Forms Vault →';
      card.append(a);
    }
    list.append(card);
  }
  for (const f of forms) {
    const a = document.createElement('a');
    a.className = 'card';
    a.href = f.ui;
    const h = document.createElement('h2');
    h.textContent = f.title;
    const p = document.createElement('div');
    p.className = 'card-desc';
    p.textContent = f.description;
    const meta = document.createElement('div');
    meta.className = 'meta';
    const stageSuffix = f.stageCount > 1 ? ` · ${f.stageCount} stages` : f.drafts ? ' · drafts' : '';
    const linkSuffix = f.link ? ' · Linked' : '';
    meta.textContent = `${f.fieldCount} fields · v${f.version}${stageSuffix}${linkSuffix} →`;
    a.append(h, p, meta);
    list.append(a);
  }
}

void init();
