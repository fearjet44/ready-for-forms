import { authFetch, renderNav, requireAuth } from '/auth.js';

const user = await requireAuth();
if (user) {
  renderNav(user);
  const [cfg, { forms }] = await Promise.all([
    authFetch('/api/config').then((r) => r.json()),
    authFetch('/api/forms').then((r) => r.json()),
  ]);
  document.getElementById('mode').hidden = !cfg.dryRun;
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
    meta.textContent = `${f.fieldCount} fields · v${f.version} →`;
    a.append(h, p, meta);
    list.append(a);
  }
}
