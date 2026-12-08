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
        p.textContent = `${inst.serial || 'DRAFT'} · ${instanceProgressText(inst)}`;
        const meta = document.createElement('div');
        meta.className = 'meta';
        meta.textContent = 'Continue →';
        a.append(h, p, meta);
        openList.append(a);
      }
    }
  }

  const list = document.getElementById('forms');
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
    const stageSuffix = f.stageCount > 1 ? ` · ${f.stageCount} stages` : '';
    meta.textContent = `${f.fieldCount} fields · v${f.version}${stageSuffix} →`;
    a.append(h, p, meta);
    list.append(a);
  }
}

void init();
