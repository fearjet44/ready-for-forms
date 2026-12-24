import { authFetch, getLatestPlan, getLatestRoles, renderNav, requireAuth } from '/auth.js';
import { evaluateFormFormulas } from '/formulas.js';
import { SIGNATURE_IMAGE_ACCEPT, drawFittedImage, imageFileToSignaturePng } from '/sig-image.js';
import {
  submitLabel,
  fillPageLabels,
  validateRecipientList,
  toggleChoice,
  choiceSelected,
  wholeNumberOk,
  forcedValues,
  serialStampText,
  hasFormStages,
  isDraftableForm,
  isLinkedChildForm,
  serialNoteText,
  linkedRecordSummary,
  stageFieldMap,
  stageSignerHint,
  canContinueInstance,
  isElectiveSkipActive,
  evaluateFormRules,
  evaluateStageFormRules,
  melOverdueBannerText,
} from '/logic.js';
import { validateTechLogForm1 } from '/tech-log-validation.js';

const params = new URLSearchParams(location.search);
const formId = params.get('form');
const parentParam = params.get('parent');
const tailParam = (params.get('tail') || '').trim().toUpperCase();
let instanceId = params.get('instance');
const $ = (id) => document.getElementById(id);
let cfg = { defaultTo: '' };
let formDef = null;
let currentUser = null;
let instanceState = null;
let selectedParentId = parentParam && /^\d+$/.test(parentParam) ? Number(parentParam) : null;
let parentDetail = null;
let availableParents = [];
let lastUrl = null;
let signedSerial = null;
let pickLists = { crew: [], tails: [] };
let lastCarryForward = null;
let carrySeq = 0;
const autoFilledCarry = new Map();
const el = (tag, props = {}, ...children) => appendAll(Object.assign(document.createElement(tag), props), ...children);

function appendAll(node, ...children) {
  for (const c of children.flat(Infinity)) if (c != null) node.append(c);
  return node;
}

const signaturePads = new Map();

function updateSubmitLabel(config = cfg) {
  if (!isDraftableForm(formDef)) {
    const hasRecipients = Boolean(($('to')?.value || '').trim());
    $('send').textContent = submitLabel(config, { hasRecipients });
  }
}

function applyConfig(config) {
  updateSubmitLabel(config);
  $('mode').hidden = !(config && config.dryRun !== false);
}

const refreshConfig = async () => {
  try {
    const r = await fetch('/api/config', { cache: 'no-store' });
    if (r.ok) applyConfig((cfg = await r.json()));
  } catch {
    // Config refresh is best-effort; the page keeps the config it already has.
  }
};
window.addEventListener('pageshow', (e) => { if (e.persisted) refreshConfig(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshConfig(); });

// Synchronous bindings before init()
$('preview').addEventListener('click', () => { if (formDef) void run('render'); });
$('send').addEventListener('click', () => { if (formDef) void run('submit'); });
$('saveDraft').addEventListener('click', () => { if (formDef) void saveDraft(); });
$('discardDraft').addEventListener('click', () => { if (formDef) void discardDraft(); });
$('to').addEventListener('input', () => {
  $('to').classList.remove('invalid');
  $('to').removeAttribute('aria-invalid');
  updateSubmitLabel(cfg);
});
$('to').addEventListener('change', () => {
  $('to').classList.remove('invalid');
  $('to').removeAttribute('aria-invalid');
  updateSubmitLabel(cfg);
});
$('form').addEventListener('change', (e) => {
  e.target?.classList?.remove('invalid');
  e.target?.removeAttribute?.('aria-invalid');
  if (formDef) recomputeFormulas();
  if (isDraftableForm(formDef) && instanceState) updateStageActionBar();
});
$('form').addEventListener('input', (e) => {
  e.target?.classList?.remove('invalid');
  e.target?.removeAttribute?.('aria-invalid');
  if (formDef) recomputeFormulas();
  if (isDraftableForm(formDef) && instanceState) updateStageActionBar();
});

async function init() {
  const user = await requireAuth();
  if (!user) return;
  currentUser = user;
  renderNav(user);

  let config;
  try {
    const r = await fetch('/api/config', { cache: 'no-store' });
    if (!r.ok) throw new Error();
    config = await r.json();
  } catch {
    return showStatus('err', 'Cannot reach the server – check the connection and try again.');
  }
  if (config) {
    cfg = config;
    $('to').value = config.defaultTo || '';
  }
  applyConfig(config);

  if (!formId) return showStatus('err', 'No form selected.');
  let def = await authFetch(`/api/forms/${encodeURIComponent(formId)}`).then((r) =>
    r.ok ? r.json() : Promise.reject(new Error('Form not found')),
  );
  if (instanceId) {
    const res = await authFetch(`/api/forms/${encodeURIComponent(formId)}/instances/${encodeURIComponent(instanceId)}`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Instance not found');
    instanceState = await res.json();
    const pinnedVer = instanceState?.instance?.formVersion;
    if (pinnedVer && pinnedVer !== (def.version || 1)) {
      def = await authFetch(
        `/api/forms/${encodeURIComponent(formId)}?version=${encodeURIComponent(pinnedVer)}`,
      ).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Form v${pinnedVer} not found`))));
    }
  }
  formDef = def;
  if ((def.fields || []).some((f) => f.pickList)) {
    try {
      const plRes = await authFetch('/api/pick-lists');
      if (plRes.ok) {
        pickLists = await plRes.json();
        renderPickDatalists();
      }
    } catch {
      // Best-effort pick-list load; the form renders without datalists on failure.
    }
  }

  document.title = `${def.title} - Ready 4 Forms`;
  $('title').textContent = def.title;
  const pageLabels = fillPageLabels(def);
  if ($('formKicker')) $('formKicker').textContent = pageLabels.kicker;
  if ($('sendKicker')) $('sendKicker').textContent = pageLabels.sendKicker;
  if ($('sendHeading')) $('sendHeading').textContent = pageLabels.sendHeading;
  updateSubmitLabel(cfg);
  if (def.grid) $('main').classList.add('wide');
  if (def.serial && def.serial.mode !== 'none') {
    $('serialStamp').hidden = false;
    showSerial(null);
  }
  const guestBtn = $('sendGuestLinkBtn');
  if (guestBtn && def.guestSigningEnabled && def.active !== false && canContinueInstance(user, { soloNoRoles: getLatestPlan() === 'solo' })) {
    guestBtn.href = `/guest-links/?form=${encodeURIComponent(formId)}`;
    guestBtn.hidden = false;
  }
  renderSerialLineSelector(def);
  renderSerialLineDatalist(def);

  if (def.active === false && !instanceId) {
    const ib = $('inactiveBanner');
    if (ib) {
      ib.hidden = false;
      ib.textContent = 'This form is currently inactive in the Forms Vault and cannot accept new submissions.';
    }
    $('send').disabled = true;
    $('saveDraft').disabled = true;
  } else if (instanceState?.versionSuperseded) {
    const ib = $('inactiveBanner');
    if (ib) {
      ib.hidden = false;
      ib.textContent = `Started on v${instanceState.instance.formVersion} · v${instanceState.activeFormVersion} is now active. Finish this draft on v${instanceState.instance.formVersion}; new submissions use v${instanceState.activeFormVersion}.`;
    }
  }

  if (isDraftableForm(def)) {
    if (!instanceId) {
      instanceState = hasFormStages(def) ? buildFreshStageState(def) : buildFreshSingleState(def);
      if (isLinkedChildForm(def)) {
        if (selectedParentId) {
          const pRes = await authFetch(`/api/forms/${encodeURIComponent(def.link.parentForm)}/instances/${encodeURIComponent(selectedParentId)}`);
          if (pRes.ok) parentDetail = await pRes.json();
        } else {
          const aRes = await authFetch(`/api/forms/${encodeURIComponent(def.link.parentForm)}/instances?availableForChild=${encodeURIComponent(formId)}`);
          if (aRes.ok) availableParents = (await aRes.json().catch(() => ({}))).instances || [];
        }
      }
    }
    if (hasFormStages(def)) renderStagedForm();
    else renderDraftableSingleForm();
    return;
  }

  if (def.signing) {
    $('signHint').hidden = false;
    const isSerialized = Boolean(def.serial && def.serial.mode !== 'none');
    $('signHint').textContent = isSerialized
      ? 'Submitting signs this form and issues its serial number. Preview PDF stays a DRAFT.'
      : 'Submitting executes your electronic signature and saves a verified signed record. Preview PDF does not sign or save a record.';
    $('signBlock').hidden = false;
    $('intentText').textContent = def.signing.intent || 'I intend to execute this electronic signature.';
    $('pinMissingHint').hidden = Boolean(user.hasPin);
  }
  const initialValues = !isDraftableForm(def) && tailParam && def.fields.some((f) => f.name === 'tail') ? { tail: tailParam } : {};
  renderSingleStageFields(def, { values: initialValues });
  if (def.carryForward) wireCarryForward({ autoTrigger: Boolean(initialValues[def.carryForward.scopeField]) });
}

function renderPickDatalists() {
  for (const key of ['crew', 'tails']) {
    const id = `picklist_${key}`;
    let dl = document.getElementById(id);
    if (!dl) {
      dl = document.createElement('datalist');
      dl.id = id;
      $('main').append(dl);
    }
    dl.replaceChildren(
      ...(pickLists[key] || []).map((val) => el('option', { value: val })),
    );
  }
}

function renderCarryForwardBanner(tail, cf, skippedManual = []) {
  const banner = $('carryForwardBanner');
  if (!banner) return;
  if (!tail || !formDef?.carryForward) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  banner.hidden = false;
  banner.replaceChildren();
  const logHref = `/logbook/?tail=${encodeURIComponent(tail)}`;

  if (!cf || !cf.found) {
    banner.append(
      el('span', { textContent: `First Tech Log page on record for ${tail} — enter starting To Date counters.` }),
      el('a', { className: 'secondary small', href: logHref, textContent: `View ${tail} logbook →` }),
    );
    return;
  }

  const when = cf.source?.signedAt ? ` (${new Date(cf.source.signedAt).toLocaleDateString()})` : '';
  const srcText = cf.source?.serial
    ? `Carried To Date forward from ${cf.source.serial}${when}.`
    : `Carried To Date forward from signed page #${cf.source?.submissionId}${when}.`;
  banner.append(el('span', { textContent: srcText }));

  const actions = el('div', { className: 'actions' });
  if (skippedManual.length > 0) {
    const applyBtn = el('button', { type: 'button', className: 'secondary small', textContent: 'Apply carried-forward values' });
    applyBtn.addEventListener('click', () => {
      for (const [fieldName, val] of Object.entries(cf.values || {})) {
        const inp = inputNamed(fieldName);
        if (inp && !inp.disabled) {
          inp.value = val;
          autoFilledCarry.set(fieldName, val);
        }
      }
      recomputeFormulas();
      renderCarryForwardBanner(tail, cf, []);
    });
    actions.append(applyBtn);
  }
  actions.append(el('a', { className: 'secondary small', href: logHref, textContent: `View ${tail} logbook →` }));
  banner.append(actions);
}

async function lookupCarryForward(rawScope) {
  if (!formDef?.carryForward) return;
  const tail = String(rawScope || '').trim().toUpperCase();
  if (!tail) {
    lastCarryForward = null;
    renderCarryForwardBanner('', null);
    return;
  }
  const seq = ++carrySeq;
  try {
    const res = await authFetch(`/api/forms/${encodeURIComponent(formId)}/carry-forward?tail=${encodeURIComponent(tail)}`);
    if (!res.ok || seq !== carrySeq) return;
    const cf = await res.json();
    if (seq !== carrySeq) return;
    lastCarryForward = cf;

    const skippedManual = [];
    const targetNames = Object.keys(formDef.carryForward.fields || {});
    for (const fieldName of targetNames) {
      const inp = inputNamed(fieldName);
      if (!inp || inp.disabled) continue;
      const nextVal = cf.found ? cf.values?.[fieldName] || '' : '';
      const curVal = inp.value.trim();
      const prevAuto = autoFilledCarry.get(fieldName);
      const isUnmodified = curVal === '' || (prevAuto !== undefined && curVal === prevAuto);
      if (isUnmodified) {
        inp.value = nextVal;
        autoFilledCarry.set(fieldName, nextVal);
      } else if (cf.found && nextVal && curVal !== nextVal) {
        skippedManual.push(fieldName);
      }
    }
    recomputeFormulas();
    renderCarryForwardBanner(tail, cf, skippedManual);
  } catch {
    // Carry-forward is best-effort; a failure here must not block the rest of the render.
  }
}

function wireCarryForward({ autoTrigger = false } = {}) {
  const scopeField = formDef?.carryForward?.scopeField;
  if (!scopeField) return;
  const inp = inputNamed(scopeField);
  if (!inp || inp.disabled) return;
  let lastLookedUp = '';
  const trigger = () => {
    const val = inp.value.trim().toUpperCase();
    if (val === lastLookedUp && lastCarryForward) return;
    lastLookedUp = val;
    void lookupCarryForward(val);
  };
  inp.addEventListener('change', trigger);
  inp.addEventListener('blur', trigger);
  if (autoTrigger && inp.value.trim()) trigger();
}

function buildFreshSingleState(def) {
  const s = def.signing || {};
  return {
    instance: null,
    parent: null,
    linked: [],
    stages: [
      {
        id: s.stageId || 'sign',
        index: 0,
        title: s.title || 'Sign-off',
        state: 'active',
        signature: s.field || null,
        roles: s.roles || null,
        deliver: true,
        requirePin: s.requirePin === true,
        intent: s.intent || null,
        allowSameSigner: true,
        skipIf: null,
        skipMode: null,
        fields: (def.fields || []).map((f) => f.name),
        signed: null,
        signaturePng: null,
      },
    ],
  };
}

function buildFreshStageState(def) {
  const map = stageFieldMap(def);
  return {
    instance: null,
    stages: def.stages.map((s, idx) => ({
      id: s.id,
      index: idx,
      title: s.title || s.id,
      state: idx === 0 ? 'active' : 'upcoming',
      signature: s.signature,
      roles: s.roles || null,
      deliver: s.deliver === true || idx === def.stages.length - 1,
      requirePin: s.requirePin === true,
      intent: s.intent || null,
      allowSameSigner: s.allowSameSigner !== false,
      skipIf: s.skipIf || null,
      skipMode: s.skipIf ? (map.get(s.skipIf.field) === idx ? 'elective' : 'auto') : null,
      fields: def.fields.filter((f) => map.get(f.name) === idx).map((f) => f.name),
      signed: null,
      signaturePng: null,
    })),
  };
}

/**
 * Group a section's fields by PDF page when the form's fields span more than one page (#71).
 * Returns null for single-page forms so the layout stays unchanged. Field order within a page is kept.
 */
function multiPageFieldGroups(def, fields) {
  const pageOf = (f) => (Number.isInteger(f.page) && f.page >= 0 ? f.page : 0);
  const allPages = new Set((def.fields || []).filter((f) => !f.grid).map(pageOf));
  if (allPages.size < 2) return null;
  const groups = new Map();
  for (const f of fields) {
    const p = pageOf(f);
    if (!groups.has(p)) groups.set(p, []);
    groups.get(p).push(f);
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([page, fs]) => ({ page, fields: fs }));
}

function renderSingleStageFields(def, { values = {}, disabled = false, signaturePng = null, lockTail = false } = {}) {
  const form = $('form');
  form.replaceChildren();
  signaturePads.clear();
  const gridFields = def.fields.filter((f) => f.grid);
  const sections = def.sections || [{ id: undefined, title: 'Fields' }];
  for (const section of sections) {
    const fields = def.fields.filter((f) => !f.grid && f.section === section.id);
    if (!fields.length) continue;
    const card = appendAll(el('section', { className: 'card' }), el('h2', { textContent: section.title }));
    const renderOne = (f) => {
      if (f.widget === 'signature' && disabled && signaturePng) {
        return appendAll(
          el('div', { className: 'field full' }),
          el('label', { textContent: f.label }),
          el('img', { className: 'sig-preview-img', src: signaturePng, alt: `${f.label} (signed)` }),
        );
      }
      const fieldLocked = disabled || (lockTail && f.name === 'tail');
      return renderField(f, { value: values[f.name], disabled: fieldLocked });
    };
    // Multi-page forms: show which PDF page each field is on (#71).
    const pages = multiPageFieldGroups(def, fields);
    if (pages) {
      for (const group of pages) {
        card.append(
          el('h3', { className: 'fill-page-heading', textContent: `Page ${group.page + 1}` }),
          appendAll(el('div', { className: 'fields' }), group.fields.map(renderOne)),
        );
      }
    } else {
      card.append(appendAll(el('div', { className: 'fields' }), fields.map(renderOne)));
    }
    form.append(card);
  }
  if (gridFields.length) form.append(renderGrid(def, gridFields, { values, disabled }));
  if (!disabled) {
    for (const f of def.fields) if (f.whenChecked) wireWhenChecked(f);
    recomputeFormulas();
  }
}

function prefillFromParent(def, parentInst) {
  if (!parentInst || !isLinkedChildForm(def)) return {};
  const out = {};
  const src = parentInst.data || {};
  for (const [parentField, childField] of Object.entries(def.link.copyFromParent || {})) {
    if (src[parentField] !== undefined) out[childField] = src[parentField];
  }
  if (out.tail === undefined && parentInst.tail) out.tail = parentInst.tail;
  return out;
}

function renderLinkedCard() {
  const card = $('linkedCard');
  if (!card) return;
  card.replaceChildren();
  const def = formDef;
  const instance = instanceState?.instance || null;
  const isChild = isLinkedChildForm(def);
  const childDefs = def?.linkedForms || [];
  if (!isChild && !childDefs.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  if (isChild) {
    const parent = instanceState?.parent || parentDetail?.instance || null;
    card.append(el('div', { className: 'micro', textContent: 'Linked Parent Form' }));
    if (parent) {
      const row = appendAll(
        el('div', { className: 'title-row', style: 'margin-top: 4px' }),
        appendAll(
          el('div'),
          el('strong', { textContent: linkedRecordSummary(parent) }),
          el('div', { className: 'hint', textContent: 'Serial number is shared in lockstep with this parent page.' }),
        ),
        el('a', {
          className: 'secondary small',
          href: `/fill.html?form=${encodeURIComponent(parent.formId)}&instance=${encodeURIComponent(parent.id)}`,
          textContent: `Open ${parent.formTitle || parent.formId} →`,
        }),
      );
      card.append(row);
    } else if (!instanceId) {
      const wrap = el('div', { className: 'field full', style: 'margin-top: 6px' });
      const sel = el('select', { id: 'parentSelect' });
      sel.append(el('option', { value: '', textContent: 'Start new Tech Log Form 1 automatically' }));
      for (const p of availableParents) {
        sel.append(
          el('option', {
            value: String(p.id),
            textContent: `${p.formTitle || p.formId} #${p.id}${p.tail ? ` (${p.tail})` : ''} · ${p.serial || 'DRAFT'} (${p.status})`,
          }),
        );
      }
      sel.addEventListener('change', async () => {
        selectedParentId = sel.value ? Number(sel.value) : null;
        parentDetail = null;
        if (selectedParentId) {
          const r = await authFetch(`/api/forms/${encodeURIComponent(def.link.parentForm)}/instances/${encodeURIComponent(selectedParentId)}`);
          if (r.ok) {
            parentDetail = await r.json();
            const pre = prefillFromParent(def, parentDetail.instance);
            for (const [k, v] of Object.entries(pre)) {
              const inp = inputNamed(k);
              if (inp && !inp.value) inp.value = v;
            }
            if (parentDetail.instance?.serial) showSerial(parentDetail.instance.serial, { inherited: true, signed: false });
            else showSerial(null);
          }
        } else {
          showSerial(null);
        }
      });
      wrap.append(el('label', { htmlFor: 'parentSelect', textContent: 'Link to Tech Log Form 1' }), sel);
      card.append(wrap);
    }
  }

  if (childDefs.length) {
    card.append(el('div', { className: 'micro', textContent: 'Linked Forms' }));
    const linked = instanceState?.linked || [];
    const list = el('div', { style: 'display: grid; gap: 8px; margin-top: 8px' });
    for (const ch of linked) {
      const openHref =
        ch.status === 'draft' || ch.status === 'in_progress'
          ? `/fill.html?form=${encodeURIComponent(ch.formId)}&instance=${encodeURIComponent(ch.id)}`
          : `/records/?serial=${encodeURIComponent(ch.serial || '')}`;
      list.append(
        appendAll(
          el('div', { className: 'title-row' }),
          el('span', { textContent: linkedRecordSummary(ch) }),
          el('a', { className: 'secondary small', href: openHref, textContent: ch.status === 'draft' ? 'Continue →' : 'View →' }),
        ),
      );
    }
    const notVoid = !instance || instance.status !== 'void';
    for (const childDef of childDefs) {
      const activeExists = linked.some((ch) => ch.formId === childDef.id && ch.status !== 'void');
      if (notVoid && !(childDef.cardinality === 'one' && activeExists)) {
        const btn = el('button', { type: 'button', className: 'secondary small', textContent: `+ New ${childDef.title}` });
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            if (!instanceId) {
              const ok = await saveDraft();
              if (!ok || !instanceId) return;
            }
            location.assign(`/fill.html?form=${encodeURIComponent(childDef.id)}&parent=${encodeURIComponent(instanceId)}`);
          } finally {
            btn.disabled = false;
          }
        });
        list.append(appendAll(el('div'), btn));
      }
    }
    card.append(list);
  }
}

function renderDraftableSingleForm() {
  const def = formDef;
  const { instance, stages } = instanceState;
  const stage = stages[0];
  const open = !instance || instance.status === 'draft' || instance.status === 'in_progress';
  const baseData = instance ? instance.data || {} : prefillFromParent(def, parentDetail?.instance);
  const savedData =
    !instance && !isLinkedChildForm(def) && tailParam && def.fields.some((f) => f.name === 'tail') && !baseData.tail
      ? { ...baseData, tail: tailParam }
      : baseData;
  const parentSerial = instance?.serial || parentDetail?.instance?.serial || null;
  const isChild = isLinkedChildForm(def);

  if (parentSerial) showSerial(parentSerial, { inherited: isChild || open, signed: Boolean(instance && !open) });
  else if (def.serial && def.serial.mode !== 'none') showSerial(null);
  renderSerialLineSelector(def, { savedLine: savedData.__serialLine, locked: !open || instance?.serialStatus === 'issued' });

  $('intentConfirm').checked = false;
  $('stageStepper').hidden = true;
  renderLinkedCard();

  const parentTail = instanceState?.parent?.tail || parentDetail?.instance?.tail || null;
  const lockTail = Boolean(instance?.serialStatus === 'issued' || (isChild && parentTail));
  renderSingleStageFields(def, {
    values: savedData,
    disabled: !open,
    signaturePng: stage?.signaturePng || null,
    lockTail,
  });
  if (open && def.carryForward) {
    const hasCarryTargetAlready = Object.keys(def.carryForward.fields || {}).some((k) => Boolean(savedData[k]));
    wireCarryForward({ autoTrigger: Boolean(savedData[def.carryForward.scopeField]) && !hasCarryTargetAlready });
  } else {
    renderCarryForwardBanner('', null);
  }
  updateStageActionBar();
}

function renderStagedForm() {
  const def = formDef;
  const { instance, stages } = instanceState;
  const map = stageFieldMap(def);
  const savedData = instance?.data || {};

  signaturePads.clear();
  $('form').replaceChildren();
  $('intentConfirm').checked = false;

  if (instance?.serial) showSerial(instance.serial, { inherited: isLinkedChildForm(def), signed: Boolean(instance && instance.status !== 'draft' && instance.status !== 'in_progress') });
  else if (def.serial && def.serial.mode !== 'none') showSerial(null);
  renderSerialLineSelector(def, {
    savedLine: savedData.__serialLine,
    locked: Boolean(instance?.serialStatus === 'issued' || (instance && instance.status !== 'draft' && instance.status !== 'in_progress')),
  });
  renderLinkedCard();

  const open = !instance || instance.status === 'draft' || instance.status === 'in_progress';
  const overdueMsg = open ? melOverdueBannerText(savedData, instanceState.settings || {}) : '';
  const banner = $('overdueBanner');
  if (banner) {
    banner.hidden = !overdueMsg;
    banner.textContent = overdueMsg;
  }

  const stepper = $('stageStepper');
  stepper.replaceChildren();
  stepper.hidden = false;
  for (const s of stages) {
    const cls =
      s.state === 'signed' ? 'done' : s.state === 'skipped' ? 'skipped' : s.state === 'active' ? 'active' : 'upcoming';
    const meta =
      s.state === 'signed' && s.signed
        ? `Signed by ${s.signed.signerName} · ${new Date(s.signed.signedAt).toLocaleString()}`
        : s.state === 'skipped' && s.signed
          ? `Skipped by ${s.signed.signerName} · ${new Date(s.signed.signedAt).toLocaleString()}`
          : s.state === 'active'
            ? 'Active stage'
            : 'Locked until previous stage';
    const num = s.state === 'signed' ? '✓' : s.state === 'skipped' ? '—' : String(s.index + 1);
    stepper.append(
      appendAll(
        el('div', { className: `stage-step ${cls}` }),
        el('div', { className: 'stage-step-num', textContent: num }),
        appendAll(
          el('div'),
          el('div', { className: 'stage-step-title', textContent: `Stage ${s.index + 1}: ${s.title}` }),
          el('div', { className: 'stage-step-meta', textContent: meta }),
        ),
      ),
    );
  }

  const sections = def.sections || [{ id: undefined, title: 'Fields' }];
  for (const s of stages) {
    const stageFields = def.fields.filter((f) => map.get(f.name) === s.index);
    const locked = s.state !== 'active';

    if (s.state === 'upcoming') {
      const details = el('details', { className: 'card stage-upcoming-card' });
      const summary = appendAll(
        el('summary'),
        el('span', { textContent: `Stage ${s.index + 1}: ${s.title}` }),
        el('span', { className: 'pill amber', textContent: `Unlocks after Stage ${s.index}` }),
      );
      const body = el('div', { className: 'fields', style: 'margin-top: 12px' });
      for (const f of stageFields.filter((x) => !x.grid)) body.append(renderField(f, { value: savedData[f.name], disabled: true }));
      details.append(summary, body);
      $('form').append(details);
      continue;
    }

    if (s.state === 'skipped') {
      const details = el('details', { className: 'card stage-skipped-card' });
      const skippedLabel = s.signed?.signerName ? `Skipped · ${s.signed.signerName}` : 'Skipped';
      const summary = appendAll(
        el('summary'),
        el('span', { textContent: `Stage ${s.index + 1}: ${s.title}` }),
        el('span', { className: 'pill', textContent: skippedLabel }),
      );
      const body = el('div', { className: 'fields', style: 'margin-top: 12px' });
      for (const f of stageFields.filter((x) => !x.grid && x.widget !== 'signature')) {
        body.append(renderField(f, { value: savedData[f.name], disabled: true }));
      }
      details.append(summary, body);
      $('form').append(details);
      continue;
    }

    const card = el('section', { className: `card${s.state === 'signed' ? ' stage-locked-card' : ''}` });
    const headerRow = appendAll(
      el('div', { className: 'title-row', style: 'margin-bottom: 10px' }),
      appendAll(
        el('div'),
        el('div', { className: 'micro', textContent: `Stage ${s.index + 1} of ${stages.length}` }),
        el('h2', { style: 'margin: 0', textContent: s.title }),
      ),
      el('span', {
        className: `pill ${s.state === 'signed' ? 'green' : 'amber'}`,
        textContent: s.state === 'signed' ? `Signed by ${s.signed.signerName}` : 'Active',
      }),
    );
    card.append(headerRow);

    const nonGrid = stageFields.filter((f) => !f.grid);
    if (sections.length > 1) {
      for (const sec of sections) {
        const sub = nonGrid.filter((f) => f.section === sec.id);
        if (!sub.length) continue;
        if (sec.title) card.append(el('h3', { style: 'margin: 12px 0 8px', textContent: sec.title }));
        card.append(appendAll(el('div', { className: 'fields' }), sub.map((f) => renderStageField(f, s, savedData, locked))));
      }
    } else {
      card.append(appendAll(el('div', { className: 'fields' }), nonGrid.map((f) => renderStageField(f, s, savedData, locked))));
    }
    const gridFields = stageFields.filter((f) => f.grid);
    if (gridFields.length) card.append(renderGrid(def, gridFields, { values: savedData, disabled: locked }));
    $('form').append(card);
  }

  for (const f of def.fields) {
    if (f.whenChecked && map.get(f.name) === (stages.find((s) => s.state === 'active')?.index ?? -1)) {
      wireWhenChecked(f);
    }
  }

  recomputeFormulas();
  updateStageActionBar();
}

function renderStageField(f, stage, savedData, locked) {
  if (f.widget === 'signature' && locked && stage.signaturePng) {
    const wrap = el('div', { className: 'field full' });
    wrap.append(
      el('label', { textContent: f.label }),
      el('img', { className: 'sig-preview-img', src: stage.signaturePng, alt: `${f.label} (locked)` }),
    );
    return wrap;
  }
  return renderField(f, { value: savedData[f.name], disabled: locked });
}

function updateStageActionBar() {
  const { instance, stages } = instanceState;
  const active = stages.find((s) => s.state === 'active') || null;
  const open = !instance || instance.status === 'draft' || instance.status === 'in_progress';

  if (!open || !active) {
    $('sendHeading').textContent = `Instance ${instance?.status || 'closed'}`;
    $('toRow').hidden = true;
    $('signBlock').hidden = true;
    $('saveDraft').hidden = true;
    $('discardDraft').hidden = true;
    $('preview').hidden = true;
    $('send').hidden = true;
    $('signHint').hidden = false;
    $('signHint').textContent = instance?.status === 'void'
      ? `This record was voided${instance.voidReason ? `: ${instance.voidReason}` : '.'}`
      : 'All stages are signed.';
    return;
  }

  const activeValues = collectValues({ activeStageIndex: active.index });
  const skipping = isElectiveSkipActive(active, activeValues, formDef?.fields || []);
  const isFinal = active.index === stages.length - 1;
  const delivers = !skipping && (isFinal || active.deliver);
  $('sendHeading').textContent = `Stage ${active.index + 1}: ${active.title}`;
  $('toRow').hidden = !delivers;
  $('saveDraft').hidden = false;
  $('saveDraft').textContent = instance?.status === 'in_progress' ? 'Save progress' : 'Save draft';

  const soloNoRoles = getLatestPlan() === 'solo';
  const canDiscard = instance?.status === 'draft' && !instance?.serial && (instance.userId === currentUser?.id || soloNoRoles || currentUser?.role === 'admin');
  $('discardDraft').hidden = !canDiscard;

  const showIntent = !skipping && Boolean(active.intent);
  const needsSignBlock = Boolean(showIntent || active.requirePin);
  $('signBlock').hidden = !needsSignBlock;
  $('intentRow').hidden = !showIntent;
  $('intentText').textContent = showIntent ? active.intent || '' : '';
  $('pinRow').hidden = !active.requirePin;
  $('pinMissingHint').hidden = !active.requirePin || Boolean(currentUser?.hasPin);

  const rolesList = getLatestRoles();
  const roleLabels = Array.isArray(rolesList) ? Object.fromEntries(rolesList.map((r) => [r.slug, r.label])) : null;
  const hint = stageSignerHint(active, currentUser, stages, { soloNoRoles, roleLabels });
  $('signHint').hidden = hint.canSign;
  $('signHint').textContent = hint.reason;
  $('send').hidden = false;
  $('send').disabled = !hint.canSign;
  $('sendHeading').textContent = hasFormStages(formDef) ? `Stage ${active.index + 1}: ${active.title}` : active.title;
  $('send').textContent = skipping
    ? `Skip Stage ${active.index + 1}: ${active.title}`
    : hasFormStages(formDef)
      ? `Sign Stage ${active.index + 1}: ${active.title}`
      : active.title || 'Sign & Create PDF';
  $('preview').hidden = false;
}

function renderSerialLineSelector(def, { savedLine = '', locked = false } = {}) {
  const row = $('serialLineRow');
  const sel = $('serialLineSelect');
  const lbl = $('serialLineLabel');
  if (!row || !sel || !lbl) return;
  const show = Boolean(def?.serial?.mode === 'lines' && def?.serial?.lineSource === 'picker');
  row.hidden = !show;
  if (!show) return;
  const labelText = def.serial.scopeLabel || 'Serial Line';
  lbl.textContent = labelText;
  const activeLines = def.serial.activeLines || [];
  sel.replaceChildren(
    el('option', { value: '', textContent: activeLines.length ? `Select ${labelText}…` : `No active ${labelText} lines configured` }),
    ...activeLines.map((l) =>
      el('option', {
        value: l.lineKey,
        textContent: l.label && l.label !== l.lineKey ? `${l.label} (${l.nextFormatted})` : `${l.lineKey} (${l.nextFormatted})`,
      }),
    ),
  );
  if (savedLine) {
    if (![...sel.options].some((o) => o.value === savedLine)) {
      sel.append(el('option', { value: savedLine, textContent: savedLine }));
    }
    sel.value = savedLine;
  }
  sel.disabled = locked || Boolean(signedSerial);
}

function renderSerialLineDatalist(def) {
  if (def?.serial?.mode !== 'lines' || def?.serial?.lineSource !== 'field' || !def?.serial?.scopeField) return;
  const lines = def.serial.activeLines || [];
  if (!lines.length) return;
  let dl = document.getElementById('serial_lines_list');
  if (!dl) {
    dl = document.createElement('datalist');
    dl.id = 'serial_lines_list';
    $('main').append(dl);
  }
  dl.replaceChildren(...lines.map((l) => el('option', { value: l.lineKey, label: l.label || l.lineKey })));
}

function selectedSerialLine() {
  const row = $('serialLineRow');
  const sel = $('serialLineSelect');
  if (!row || row.hidden || !sel) return undefined;
  const v = sel.value.trim();
  return v || undefined;
}

function showSerial(serial, { inherited = false, signed = false } = {}) {
  signedSerial = serial;
  $('serialValue').textContent = serialStampText(serial);
  $('serialStamp').classList.toggle('draft', !serial);
  $('serialNote').textContent = serialNoteText({ serial, inherited, signed });
}

function recomputeFormulas() {
  if (!formDef?.fields?.some((f) => f.type === 'calculated' && typeof f.formula === 'string')) return;
  const open = !instanceState?.instance || instanceState.instance.status === 'draft' || instanceState.instance.status === 'in_progress';
  if (!open) return;

  const activeStage = hasFormStages(formDef) ? instanceState?.stages?.find((s) => s.state === 'active') : null;
  const map = hasFormStages(formDef) ? stageFieldMap(formDef) : null;
  const lockedPlain =
    activeStage && instanceState?.instance?.data
      ? Object.fromEntries(
          Object.entries(instanceState.instance.data).filter(
            ([k, v]) => map.get(k) < activeStage.index && !(v && typeof v === 'object' && v.signed === true),
          ),
        )
      : {};
  const current = collectValues({ activeStageIndex: activeStage ? activeStage.index : null });
  const computed = evaluateFormFormulas(formDef, { ...lockedPlain, ...current }, {
    allowedFields: activeStage ? activeStage.fields : null,
  });

  for (const f of formDef.fields) {
    if (f.type !== 'calculated' || typeof f.formula !== 'string') continue;
    if (activeStage && map.get(f.name) !== activeStage.index) continue;
    const inp = inputNamed(f.name);
    if (inp) inp.value = computed[f.name] ?? '';
  }
}

const inputNamed = (name) => $('form').querySelector(`[name="${CSS.escape(name)}"]`);

function wireWhenChecked(f) {
  const box = inputNamed(f.name);
  if (!box) return;
  const apply = () => {
    for (const { name, value, locked } of forcedValues(f, box.checked)) {
      const target = inputNamed(name);
      if (!target) continue;
      if (locked || target.disabled) target.value = value;
      target.disabled = locked;
      target.classList.remove('invalid');
    }
  };
  box.addEventListener('change', apply);
  if (box.checked) apply();
}

function renderChoice(f, { compact = false, value = '', disabled = false } = {}) {
  const hidden = el('input', { type: 'hidden', name: f.name, value: value || '', disabled });
  const values = f.options.map((o) => o.value);
  const group = el('div', { className: `choice${compact ? ' compact' : ''}`, role: f.multiple ? 'group' : 'radiogroup', ariaLabel: f.label });
  const buttons = f.options.map((o) =>
    el('button', { type: 'button', className: 'opt', textContent: o.label || o.value, role: f.multiple ? 'checkbox' : 'radio', ariaChecked: 'false', disabled }),
  );
  const sync = () => buttons.forEach((b, i) => b.setAttribute('aria-checked', String(choiceSelected(hidden.value, values[i]))));
  buttons.forEach((b, i) =>
    b.addEventListener('click', () => {
      if (disabled) return;
      hidden.value = toggleChoice(hidden.value, values[i], { multiple: Boolean(f.multiple), options: values });
      sync();
    }),
  );
  sync();
  return appendAll(group, hidden, buttons);
}

function integerInput(f, props = {}) {
  const input = el('input', { type: 'text', inputMode: 'numeric', pattern: '[0-9]*', name: f.name, autocomplete: 'off', ...props });
  input.addEventListener('input', () => input.classList.toggle('invalid', !wholeNumberOk(input.value, f)));
  return input;
}

function renderField(f, { value = undefined, disabled = false } = {}) {
  const id = `f_${f.name}`;
  const isCalc = f.type === 'calculated';
  const fieldDisabled = disabled || isCalc;
  const label = el('label', { htmlFor: id }, f.label, f.required ? el('span', { className: 'req', textContent: ' *' }) : null);
  const wrap = el('div', { className: `field${f.widget === 'multiline' || f.widget === 'signature' ? ' full' : ''}` });

  if (f.widget === 'checkbox') {
    const input = el('input', { type: 'checkbox', id, name: f.name, checked: Boolean(value), disabled: fieldDisabled });
    return appendAll(wrap, el('label', { className: 'check' }, input, el('span', { textContent: f.label })));
  }
  if (f.widget === 'signature') return appendAll(wrap, label, signaturePad(f, id, { disabled: fieldDisabled }));
  if (f.widget === 'multiline') return appendAll(wrap, label, el('textarea', { id, name: f.name, value: value ?? '', disabled: fieldDisabled }));
  if (f.widget === 'select') {
    const opts = f.options.map((o) => (typeof o === 'object' ? o : { value: o, label: o }));
    const sel = appendAll(el('select', { id, name: f.name, disabled: fieldDisabled }), opts.map((o) => el('option', { value: o.value, textContent: o.label || o.value || '—' })));
    if (value != null) sel.value = String(value);
    return appendAll(wrap, label, sel);
  }
  if (f.widget === 'radio') {
    return appendAll(
      wrap,
      label,
      f.options.map((o) => el('label', { className: 'check' }, el('input', { type: 'radio', name: f.name, value: o.value, checked: value === o.value, disabled: fieldDisabled }), el('span', { textContent: o.label || o.value }))),
    );
  }

  if (f.widget === 'choice') return appendAll(wrap, label, renderChoice(f, { value: value ?? '', disabled: fieldDisabled }));
  if (f.widget === 'integer') return appendAll(wrap, label, integerInput(f, { id, value: value ?? '', disabled: fieldDisabled }));

  const input = el('input', {
    type: f.widget === 'date' && !isCalc ? 'date' : 'text',
    id,
    name: f.name,
    value: value ?? '',
    autocomplete: 'off',
    disabled: fieldDisabled,
    ...(isCalc ? { className: 'calc-field', readOnly: true, placeholder: 'Calculated automatically' } : {}),
  });
  if (f.pickList && !fieldDisabled) input.setAttribute('list', `picklist_${f.pickList}`);
  else if (!fieldDisabled && formDef?.serial?.mode === 'lines' && formDef?.serial?.lineSource === 'field' && formDef?.serial?.scopeField === f.name && (formDef?.serial?.activeLines || []).length > 0) {
    input.setAttribute('list', 'serial_lines_list');
  }
  return appendAll(wrap, label, input);
}

function renderGrid(def, fields, { values = {}, disabled = false } = {}) {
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
      if (!f) {
        tr.append(el('td'));
        continue;
      }
      const val = values[f.name];
      const isCalc = f.type === 'calculated';
      const cellDisabled = disabled || isCalc;
      let cell;
      if (f.widget === 'choice') cell = renderChoice(f, { compact: true });
      else if (f.widget === 'integer') cell = integerInput(f, { ariaLabel: f.label, value: val ?? '', disabled: cellDisabled });
      else if (f.widget === 'checkbox') {
        cell = el('label', { className: 'cell-check' }, el('input', { type: 'checkbox', name: f.name, ariaLabel: f.label, checked: Boolean(val), disabled: cellDisabled }));
      } else {
        cell = el('input', {
          type: 'text',
          name: f.name,
          autocomplete: 'off',
          ariaLabel: f.label,
          value: val ?? '',
          disabled: cellDisabled,
          ...(isCalc ? { className: 'calc-field', readOnly: true, placeholder: 'Auto' } : {}),
        });
        if (f.pickList && !cellDisabled) cell.setAttribute('list', `picklist_${f.pickList}`);
      }
      if (f.widget === 'choice' && (val != null || cellDisabled)) {
        const hidden = cell.querySelector('input[type="hidden"]');
        if (val != null) hidden.value = String(val);
        hidden.disabled = cellDisabled;
        for (const [idx, b] of [...cell.querySelectorAll('button.opt')].entries()) {
          b.disabled = cellDisabled;
          b.setAttribute('aria-checked', String(choiceSelected(hidden.value, f.options[idx].value)));
        }
      }
      tr.append(appendAll(el('td'), cell));
    }
    body.append(tr);
  }
  return appendAll(
    el('section', { className: 'card' }),
    el('h2', { textContent: 'Legs' }),
    appendAll(el('div', { className: 'grid-wrap' }), appendAll(el('table', { className: 'legs' }), appendAll(el('thead'), head), body)),
  );
}

function signaturePad(f, id, { disabled = false } = {}) {
  const canvas = el('canvas', { id, className: 'sigpad' });
  const ctx = canvas.getContext('2d');
  let drawing = false;
  let dirty = false;
  let uploadedPng = '';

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
    dirty = Boolean(uploadedPng);
    if (uploadedPng) {
      const img = new Image();
      img.onload = () => drawFittedImage(ctx, img, width, height);
      img.src = uploadedPng;
    }
  };
  const pos = (e) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  if (!disabled) {
    canvas.addEventListener('pointerdown', (e) => {
      if (uploadedPng) uploadedPng = '';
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
  }
  requestAnimationFrame(resize);

  const fileInput = el('input', { type: 'file', accept: SIGNATURE_IMAGE_ACCEPT, hidden: true, disabled });
  const upload = el('button', { type: 'button', className: 'link', textContent: 'Upload image', disabled });
  const clear = el('button', { type: 'button', className: 'link', textContent: 'Clear', disabled });
  upload.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    try {
      uploadedPng = await imageFileToSignaturePng(file);
      dirty = true;
      resize();
      showStatus(null);
    } catch (err) {
      showStatus('err', err.message);
    }
  });
  clear.addEventListener('click', () => {
    uploadedPng = '';
    fileInput.value = '';
    resize();
  });
  if (!disabled) signaturePads.set(f.name, () => uploadedPng || (dirty ? canvas.toDataURL('image/png') : ''));
  return appendAll(
    el('div'),
    canvas,
    fileInput,
    appendAll(
      el('div', { className: 'sig-actions' }),
      el('span', { textContent: disabled ? 'Locked until this stage is active' : 'Sign with finger, Apple Pencil, or image file' }),
      disabled ? null : appendAll(el('span', { className: 'sig-btns' }), upload, clear),
    ),
  );
}

function collectValues({ activeStageIndex = null } = {}) {
  const map = activeStageIndex != null ? stageFieldMap(formDef) : null;
  const calc = new Set((formDef?.fields || []).filter((f) => f.type === 'calculated').map((f) => f.name));
  const allow = (name) => !calc.has(name) && (map == null || map.get(name) === activeStageIndex);
  const values = {};
  for (const input of $('form').querySelectorAll('input, textarea, select')) {
    if (!input.name || !allow(input.name)) continue;
    if (input.type === 'checkbox') values[input.name] = input.checked;
    else if (input.type === 'radio') {
      if (input.checked) values[input.name] = input.value;
    } else if (input.value.trim()) values[input.name] = input.value;
  }
  for (const [name, get] of signaturePads) {
    if (!allow(name)) continue;
    const v = get();
    if (v) values[name] = v;
  }
  return values;
}

function syncUrlInstance(id) {
  instanceId = String(id);
  const url = new URL(location.href);
  url.searchParams.set('instance', instanceId);
  history.replaceState(null, '', url.toString());
}

async function saveDraft() {
  const active = instanceState?.stages.find((s) => s.state === 'active');
  if (!active) return false;
  const btns = [$('saveDraft'), $('discardDraft'), $('preview'), $('send')];
  btns.forEach((b) => (b.disabled = true));
  showStatus(null);
  try {
    const values = collectValues({ activeStageIndex: hasFormStages(formDef) ? active.index : null });
    const serialLine = selectedSerialLine();
    const createPayload = {
      values,
      ...(selectedParentId ? { parentSubmissionId: selectedParentId } : {}),
      ...(serialLine ? { serialLine } : {}),
    };
    const res = instanceId
      ? await authFetch(`/api/forms/${encodeURIComponent(formId)}/instances/${encodeURIComponent(instanceId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ values, ...(serialLine !== undefined ? { serialLine } : {}) }),
        })
      : await authFetch(`/api/forms/${encodeURIComponent(formId)}/instances`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(createPayload),
        });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || `Request failed (${res.status})`);
    instanceState = j;
    syncUrlInstance(j.instance.id);
    for (const f of (formDef?.fields || []).filter((x) => x.type === 'calculated')) {
      const inp = inputNamed(f.name);
      if (inp) inp.value = j.instance.data?.[f.name] ?? '';
    }
    renderLinkedCard();
    updateStageActionBar();
    showStatus('ok', `Saved ${j.instance.status === 'in_progress' ? 'progress' : 'draft'} (#${j.instance.id}).`);
    return true;
  } catch (err) {
    showStatus('err', err.message);
    return false;
  } finally {
    btns.forEach((b) => (b.disabled = false));
    updateStageActionBar();
  }
}

async function discardDraft() {
  if (!instanceId) return;
  const btns = [$('saveDraft'), $('discardDraft'), $('preview'), $('send')];
  btns.forEach((b) => (b.disabled = true));
  showStatus(null);
  try {
    const res = await authFetch(`/api/forms/${encodeURIComponent(formId)}/instances/${encodeURIComponent(instanceId)}/discard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || `Request failed (${res.status})`);
    instanceState.instance = j.instance;
    updateStageActionBar();
    showStatus('ok', `Draft #${j.instance.id} discarded.`);
  } catch (err) {
    showStatus('err', err.message);
    btns.forEach((b) => (b.disabled = false));
    updateStageActionBar();
  }
}

async function run(action) {
  if (isDraftableForm(formDef)) return runStaged(action);
  const buttons = [$('preview'), $('send')];
  buttons.forEach((b) => (b.disabled = true));
  showStatus(null);
  try {
    const body = { values: collectValues() };
    const serialLine = selectedSerialLine();
    if (serialLine) body.serialLine = serialLine;
    if (action === 'submit') {
      const ruleErrors = evaluateFormRules(formDef, body.values);
      if (ruleErrors.length) throw new Error(`Check: ${ruleErrors.join(', ')}`);
      if (formDef?.hooks === 'tech-log-form1') {
        const techCheck = validateTechLogForm1(body.values);
        if (!techCheck.ok) {
          markValidationIssues(techCheck.issues);
          throw new Error(`Check: ${techCheck.errors.join(', ')}`);
        }
      }
      const toCheck = validateRecipientList($('to').value);
      if (!toCheck.ok) {
        $('to').classList.add('invalid');
        $('to').setAttribute('aria-invalid', 'true');
        $('to').focus?.();
        throw new Error(toCheck.message);
      }
      body.to = $('to').value;
      if (formDef?.signing) {
        if (formDef.signing.intent && !$('intentConfirm').checked) {
          throw new Error('Confirm the signature intent statement before signing.');
        }
        const pin = $('signPin').value.trim();
        if (formDef.signing.requirePin && !pin) {
          throw new Error('Enter your signing PIN.');
        }
        body.intentConfirmed = Boolean($('intentConfirm').checked);
        if (pin) body.pin = pin;
      }
    }
    const res = await authFetch(`/api/forms/${encodeURIComponent(formId)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 429) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || 'Too many submissions');
    }
    if (action === 'render') {
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      window.open(url, '_blank');
      return showStatus('ok', 'Preview opened in a new tab.');
    }
    const j = await res.json();
    if (j.pdfBase64) setPdfDownload(j.pdfBase64, j.filename);
    if (j.serial) {
      showSerial(j.serial);
      if ($('serialLineSelect')) $('serialLineSelect').disabled = true;
    }
    if (!res.ok) throw new Error(j.error || `Request failed (${res.status})`);
    const signed = j.serial ? `Signed – serial ${j.serial}. Reload the page to start a new one.\n` : '';
    showStatus('ok', signed + deliverySummary(j));
  } catch (err) {
    showStatus('err', err.message);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
    if (action === 'submit' && $('signPin')) $('signPin').value = '';
    // A signed page has its number; signing again would issue a second one.
    if (!hasFormStages(formDef)) {
      if (signedSerial) $('send').disabled = true;
    }
  }
}

async function runStaged(action) {
  const active = instanceState?.stages.find((s) => s.state === 'active');
  if (!active) return;
  const buttons = [$('saveDraft'), $('discardDraft'), $('preview'), $('send')];
  buttons.forEach((b) => (b.disabled = true));
  showStatus(null);
  try {
    const values = collectValues({ activeStageIndex: hasFormStages(formDef) ? active.index : null });
    const serialLine = selectedSerialLine();
    if (action === 'render') {
      if (!instanceId) {
        const createBody = {
          values,
          ...(selectedParentId ? { parentSubmissionId: selectedParentId } : {}),
          ...(serialLine ? { serialLine } : {}),
        };
        const created = await authFetch(`/api/forms/${encodeURIComponent(formId)}/instances`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(createBody),
        });
        const cj = await created.json().catch(() => ({}));
        if (!created.ok) throw new Error(cj.error || `Request failed (${created.status})`);
        instanceState = cj;
        syncUrlInstance(cj.instance.id);
        renderLinkedCard();
      }
      const res = await authFetch(`/api/forms/${encodeURIComponent(formId)}/instances/${encodeURIComponent(instanceId)}/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
      window.open(URL.createObjectURL(await res.blob()), '_blank');
      updateStageActionBar();
      return showStatus('ok', 'Preview opened in a new tab.');
    }

    const skipping = isElectiveSkipActive(active, values, formDef?.fields || []);
    if (!skipping) {
      const map = stageFieldMap(formDef);
      const lockedPlain = Object.fromEntries(
        Object.entries(instanceState.instance?.data || {}).filter(
          ([k, v]) => (hasFormStages(formDef) ? map.get(k) < active.index : false) && !(v && typeof v === 'object' && v.signed === true),
        ),
      );
      const ruleErrors = hasFormStages(formDef)
        ? evaluateStageFormRules(formDef, active.index, { ...lockedPlain, ...values })
        : evaluateFormRules(formDef, values);
      if (ruleErrors.length) throw new Error(`Check: ${ruleErrors.join(', ')}`);
      if (formDef?.hooks === 'tech-log-form1') {
        const techCheck = validateTechLogForm1({ ...lockedPlain, ...values });
        if (!techCheck.ok) {
          markValidationIssues(techCheck.issues);
          throw new Error(`Check: ${techCheck.errors.join(', ')}`);
        }
      }
    }
    if (!skipping && active.intent && !$('intentConfirm').checked) {
      throw new Error('Confirm the signature intent statement before signing.');
    }
    const pin = $('signPin').value.trim();
    if (active.requirePin && !pin) throw new Error('Enter your signing PIN.');

    const body = skipping ? { values } : { values, intentConfirmed: Boolean($('intentConfirm').checked) };
    if (serialLine && !skipping) body.serialLine = serialLine;
    if (pin) body.pin = pin;
    if (!skipping && (active.deliver || active.index === instanceState.stages.length - 1)) {
      const toCheck = validateRecipientList($('to').value);
      if (!toCheck.ok) {
        $('to').classList.add('invalid');
        $('to').setAttribute('aria-invalid', 'true');
        $('to').focus?.();
        throw new Error(toCheck.message);
      }
      body.to = $('to').value;
    }
    if (!instanceId && !skipping) {
      body.sign = true;
      if (selectedParentId) body.parentSubmissionId = selectedParentId;
    }

    const endpoint = skipping
      ? `/api/forms/${encodeURIComponent(formId)}/instances/${encodeURIComponent(instanceId)}/stages/${encodeURIComponent(active.id)}/skip`
      : instanceId
        ? `/api/forms/${encodeURIComponent(formId)}/instances/${encodeURIComponent(instanceId)}/stages/${encodeURIComponent(active.id)}/sign`
        : `/api/forms/${encodeURIComponent(formId)}/instances`;
    const res = await authFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await res.json().catch(() => ({}));
    if (j.pdfBase64) setPdfDownload(j.pdfBase64, j.filename || `${formId}-stage-${active.index + 1}.pdf`);
    if (j.serial) showSerial(j.serial, { inherited: isLinkedChildForm(formDef), signed: true });
    if (!res.ok) throw new Error(j.error || `Request failed (${res.status})`);

    syncUrlInstance(j.submissionId);
    const detail = await authFetch(`/api/forms/${encodeURIComponent(formId)}/instances/${encodeURIComponent(instanceId)}`);
    if (detail.ok) instanceState = await detail.json();
    if (hasFormStages(formDef)) renderStagedForm();
    else renderDraftableSingleForm();
    if (skipping) {
      const cascaded = j.autoSkipped?.length ? ` (also skipped: ${j.autoSkipped.map((x) => x.stageId).join(', ')})` : '';
      showStatus('ok', `Skipped Stage ${active.index + 1} (${active.title})${cascaded}. Next stage unlocked.`);
    } else {
      const prefix = hasFormStages(formDef)
        ? `Signed Stage ${active.index + 1} (${active.title})${j.serial ? ` · Serial ${j.serial}` : ''}.`
        : `Signed${j.serial ? ` · Serial ${j.serial}` : ''}.`;
      showStatus('ok', j.delivered ? `${prefix}\n${deliverySummary(j)}` : `${prefix} Next stage unlocked.`);
    }
  } catch (err) {
    showStatus('err', err.message);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
    if ($('signPin')) $('signPin').value = '';
    if (isDraftableForm(formDef) && instanceState) updateStageActionBar();
  }
}

function setPdfDownload(pdfBase64, filename) {
  if (lastUrl) URL.revokeObjectURL(lastUrl);
  const bin = Uint8Array.from(atob(pdfBase64), (ch) => ch.charCodeAt(0));
  lastUrl = URL.createObjectURL(new Blob([bin], { type: 'application/pdf' }));
  $('dl').href = lastUrl;
  $('dl').download = filename;
  $('dl').hidden = false;
}

function deliverySummary(j) {
  if (j.dryRun) return `DRY RUN – nothing sent. Would email: ${(j.wouldEmail || []).join(', ') || '(none)'}\nSubject: ${j.subject}`;
  if (j.emailed && j.emailed.length) return `Sent to ${j.emailed.join(', ')}\nSubject: ${j.subject}`;
  return 'PDF ready – not emailed (no address). Download it below.';
}

function markValidationIssues(issues = []) {
  for (const el of $('form').querySelectorAll('.invalid')) {
    el.classList.remove('invalid');
    el.removeAttribute('aria-invalid');
  }
  let firstInvalid = null;
  for (const issue of issues) {
    for (const name of issue.fields || []) {
      const inp = inputNamed(name);
      if (!inp) continue;
      inp.classList.add('invalid');
      inp.setAttribute('aria-invalid', 'true');
      if (!firstInvalid) firstInvalid = inp;
    }
  }
  firstInvalid?.focus?.();
}

function showStatus(kind, text = '') {
  const s = $('status');
  s.className = `status${kind ? ` show ${kind}` : ''}`;
  s.textContent = text;
}

void init();
