const [cfg, { forms }] = await Promise.all([
  fetch('/api/config', { cache: 'no-store' }).then((r) => r.json()),
  fetch('/api/forms', { cache: 'no-store' }).then((r) => r.json()),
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
  p.textContent = f.description;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = `${f.fieldCount} fields - v${f.version}`;
  a.append(h, p, meta);
  list.append(a);
}
