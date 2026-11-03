const params = new URLSearchParams(location.search);
const formId = params.get('form');
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => appendAll(Object.assign(document.createElement(tag), props), ...children);

function appendAll(node, ...children) {
  for (const c of children.flat(Infinity)) if (c != null) node.append(c);
  return node;
}

const signaturePads = new Map();

async function main() {
  if (!formId) return showStatus('err', 'No form selected.');
  const [cfg, def] = await Promise.all([
    fetch('/api/config').then((r) => r.json()),
    fetch(`/api/forms/${encodeURIComponent(formId)}`).then((r) => (r.ok ? r.json() : Promise.reject(new Error('Form not found')))),
  ]);

  document.title = `${def.title} - Ready 4 Forms`;
  $('title').textContent = def.title;
  $('mode').hidden = !cfg.dryRun;
  if (cfg.defaultRecipient) {
    $('default-wrap').hidden = false;
    $('default-addr').textContent = cfg.defaultRecipient;
  }
  if (def.grid) $('main').classList.add('wide');

  const form = $('form');
  const gridFields = def.fields.filter((f) => f.grid);
  const sections = def.sections || [{ id: undefined, title: 'Fields' }];

  for (const section of sections) {
    const fields = def.fields.filter((f) => !f.grid && f.section === section.id);
    if (!fields.length) continue;
    form.append(appendAll(el('section', { className: 'card' }), el('h2', { textContent: section.title }), appendAll(el('div', { className: 'fields' }), fields.map(renderField))));
  }
  if (gridFields.length) form.append(renderGrid(def, gridFields));

  $('preview').addEventListener('click', () => run('render'));
  $('send').addEventListener('click', () => run('submit'));
}

function renderField(f) {
  const id = `f_${f.name}`;
  const label = el('label', { htmlFor: id }, f.label, f.required ? el('span', { className: 'req', textContent: ' *' }) : null);
  const wrap = el('div', { className: `field${f.widget === 'multiline' || f.widget === 'signature' ? ' full' : ''}` });

  if (f.widget === 'checkbox') {
    const input = el('input', { type: 'checkbox', id, name: f.name });
    return appendAll(wrap, el('label', { className: 'check' }, input, el('span', { textContent: f.label })));
  }
  if (f.widget === 'signature') return appendAll(wrap, label, signaturePad(f, id));
  if (f.widget === 'multiline') return appendAll(wrap, label, el('textarea', { id, name: f.name }));

  const input = el('input', { type: f.widget === 'date' ? 'date' : 'text', id, name: f.name, autocomplete: 'off' });
  if (f.widget === 'choice') input.placeholder = f.options.map((o) => o.value).join(' / ');
  return appendAll(wrap, label, input);
}

function renderGrid(def, fields) {
  const byKey = new Map(fields.map((f) => [`${f.grid.row}:${f.grid.leg}`, f]));
  const legs = def.grid.legs;
  const head = appendAll(el('tr'), el('th', { textContent: '' }), Array.from({ length: legs }, (_, i) => el('th', { textContent: `Leg ${i + 1}` })));
  const body = el('tbody');
  let lastSection;
  for (const row of def.grid.rows) {
    if (row.section !== lastSection) {
      const title = def.sections.find((s) => s.id === row.section)?.title || row.section;
      body.append(appendAll(el('tr', { className: 'section' }), el('th', { colSpan: legs + 1, textContent: title })));
      lastSection = row.section;
    }
    const tr = appendAll(el('tr'), el('th', { scope: 'row', textContent: row.label }));
    for (let leg = 1; leg <= legs; leg++) {
      const f = byKey.get(`${row.row}:${leg}`);
      const input = el('input', { type: 'text', name: f.name, autocomplete: 'off', ariaLabel: f.label });
      if (f.widget === 'choice') input.placeholder = f.options.map((o) => o.value).join('/');
      tr.append(appendAll(el('td'), input));
    }
    body.append(tr);
  }
  return appendAll(
    el('section', { className: 'card' }),
    el('h2', { textContent: 'Legs' }),
    appendAll(el('div', { className: 'grid-wrap' }), appendAll(el('table', { className: 'legs' }), appendAll(el('thead'), head), body)),
  );
}

function signaturePad(f, id) {
  const canvas = el('canvas', { id, className: 'sigpad' });
  const ctx = canvas.getContext('2d');
  let drawing = false;
  let dirty = false;

  const resize = () => {
    const ratio = window.devicePixelRatio || 1;
    const { width, height } = canvas.getBoundingClientRect();
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#0b1a5c';
    dirty = false;
  };
  const pos = (e) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  canvas.addEventListener('pointerdown', (e) => {
    drawing = true;
    canvas.setPointerCapture(e.pointerId);
    ctx.beginPath();
    ctx.moveTo(...pos(e));
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    ctx.lineTo(...pos(e));
    ctx.stroke();
    dirty = true;
  });
  const end = () => (drawing = false);
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  requestAnimationFrame(resize);

  const clear = el('button', { type: 'button', className: 'link', textContent: 'Clear' });
  clear.addEventListener('click', resize);
  signaturePads.set(f.name, () => (dirty ? canvas.toDataURL('image/png') : ''));
  return appendAll(el('div'), canvas, appendAll(el('div', { className: 'sig-actions' }), el('span', { textContent: 'Sign with finger or Apple Pencil' }), clear));
}

function collectValues() {
  const values = {};
  for (const input of $('form').querySelectorAll('input, textarea')) {
    if (input.type === 'checkbox') values[input.name] = input.checked;
    else if (input.value.trim()) values[input.name] = input.value;
  }
  for (const [name, get] of signaturePads) {
    const v = get();
    if (v) values[name] = v;
  }
  return values;
}

async function run(action) {
  const buttons = [$('preview'), $('send')];
  buttons.forEach((b) => (b.disabled = true));
  showStatus(null);
  try {
    const body = { values: collectValues() };
    if (action === 'submit') {
      body.recipients = $('recipients').value;
      body.includeDefaultRecipient = $('include-default').checked;
    }
    const res = await fetch(`/api/forms/${encodeURIComponent(formId)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Request failed (${res.status})`);
    }
    if (action === 'render') {
      const url = URL.createObjectURL(await res.blob());
      window.open(url, '_blank');
      showStatus('ok', 'Preview opened in a new tab.');
    } else {
      const out = await res.json();
      showStatus('ok', out.dryRun ? `DRY RUN: not sent. Would email ${out.to.join(', ')}.` : `Sent to ${out.to.join(', ')}.`);
    }
  } catch (err) {
    showStatus('err', err.message);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

function showStatus(kind, text = '') {
  const s = $('status');
  s.className = `status${kind ? ` show ${kind}` : ''}`;
  s.textContent = text;
}

main().catch((err) => showStatus('err', err.message));
