import { authFetch, renderNav, requireAuth } from '/auth.js';
import { instanceProgressText } from '/logic.js';

async function init() {
  const user = await requireAuth();
  if (!user) return;
  renderNav(user);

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
      user.role === 'admin'
        ? 'Open the Forms Vault to activate shipped or custom forms for your organization.'
        : 'Ask an administrator to activate forms in the Forms Vault.';
    card.append(h, p);
    if (user.role === 'admin') {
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
