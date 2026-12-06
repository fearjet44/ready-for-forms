import { authFetch, fetchAuthState, redirectToLogin, redirectToMfa, renderNav } from '/auth.js';

const $ = (id) => document.getElementById(id);

function setMsg(el, kind, text) {
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  el.textContent = text;
}

const authState = await fetchAuthState();
if (authState) {
  if (!authState.authenticated && authState.mfaRequired) redirectToMfa();
  else if (!authState.authenticated || !authState.user) redirectToLogin();
  else {
    const currentUser = authState.user;
    renderNav(currentUser);
    if (currentUser.role !== 'admin') {
      setMsg($('adminErr'), 'err', 'Administrator access is required for this page.');
    } else if (!authState.mfaConfigured) {
      setMsg($('adminErr'), 'err', 'MFA_KEY is not configured on the server; Administration stays locked until MFA is configured.');
    } else if (authState.mfaEnrollmentRequired || !authState.mfaVerified) {
      const errEl = $('adminErr');
      errEl.className = 'status show err';
      errEl.replaceChildren(
        document.createTextNode('Administrator accounts must enroll two-factor authentication (TOTP) before accessing admin controls. '),
        Object.assign(document.createElement('a'), { href: '/account.html#mfa', textContent: 'Set up TOTP MFA on Account →' }),
      );
    } else {
      await refreshAll();
      await verifyAuditChain();
    }
  }
}

async function refreshAll() {
  const [uRes, tRes] = await Promise.all([authFetch('/api/admin/users'), authFetch('/api/admin/tokens')]);
  const { users } = await uRes.json();
  const { tokens, scopes } = await tRes.json();
  renderUsers(users);
  renderTokenScopes(scopes);
  renderTokenUsers(users);
  renderTokens(tokens);
}

function renderUsers(users) {
  const body = $('usersBody');
  body.replaceChildren();
  for (const u of users) {
    const tr = document.createElement('tr');
    const roleSelect = document.createElement('select');
    for (const r of ['pilot', 'mechanic', 'viewer', 'admin']) {
      const opt = document.createElement('option');
      opt.value = r;
      opt.textContent = r;
      opt.selected = u.role === r;
      roleSelect.append(opt);
    }
    roleSelect.addEventListener('change', () => patchUser(u.id, { role: roleSelect.value }));

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'secondary small';
    toggleBtn.textContent = u.active ? 'Deactivate' : 'Reactivate';
    toggleBtn.addEventListener('click', () => patchUser(u.id, { active: !u.active }));

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'secondary small';
    resetBtn.textContent = 'Reset pw';
    resetBtn.addEventListener('click', async () => {
      const password = prompt(`Enter new password (10+ chars) for ${u.email}:`);
      if (password != null && password !== '') await patchUser(u.id, { password });
    });

    const isPinLocked = u.pinLockedUntil && new Date(u.pinLockedUntil).getTime() > Date.now();
    const unlockPinBtn = document.createElement('button');
    unlockPinBtn.type = 'button';
    unlockPinBtn.className = 'secondary small';
    unlockPinBtn.textContent = 'Unlock PIN';
    unlockPinBtn.hidden = !isPinLocked;
    unlockPinBtn.addEventListener('click', () => postUserAction(u.id, 'unlock-pin', {}, `Unlocked PIN for ${u.email}.`));

    const resetPinBtn = document.createElement('button');
    resetPinBtn.type = 'button';
    resetPinBtn.className = 'secondary small';
    resetPinBtn.textContent = 'Reset PIN';
    resetPinBtn.addEventListener('click', async () => {
      const pin = prompt(`Enter new 4–8 digit PIN for ${u.email} (leave blank to clear PIN):`);
      if (pin === null) return;
      await postUserAction(u.id, 'reset-pin', { pin }, pin.trim() ? `Updated PIN for ${u.email}.` : `Cleared PIN for ${u.email}.`);
    });

    const actTd = document.createElement('td');
    actTd.className = 'row-actions';
    actTd.append(toggleBtn, resetBtn, unlockPinBtn, resetPinBtn);

    const roleTd = document.createElement('td');
    roleTd.append(roleSelect);

    const pinLabel = isPinLocked ? 'Locked' : u.hasPin ? 'Set' : 'None';
    const pinKind = isPinLocked ? 'red' : u.hasPin ? 'green' : 'amber';

    tr.append(
      cell(u.displayName),
      cell(u.email, 'mono'),
      roleTd,
      pillCell(u.active ? 'Active' : 'Inactive', u.active ? 'green' : 'red'),
      pillCell(u.mfaEnabled ? 'Enabled' : 'Not set', u.mfaEnabled ? 'green' : 'amber'),
      pillCell(pinLabel, pinKind),
      cell(u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'Never', 'mono'),
      actTd,
    );
    body.append(tr);
  }
}

async function patchUser(id, patch) {
  setMsg($('userMsg'), '', '');
  try {
    const res = await authFetch(`/api/admin/users/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setMsg($('userMsg'), 'err', body.error || 'Update failed');
      await refreshAll();
      return;
    }
    setMsg($('userMsg'), 'ok', 'User updated.');
    await refreshAll();
  } catch (err) {
    if (!err.authRequired) setMsg($('userMsg'), 'err', err.message);
  }
}

async function postUserAction(id, action, payload, okMessage) {
  setMsg($('userMsg'), '', '');
  try {
    const res = await authFetch(`/api/admin/users/${id}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setMsg($('userMsg'), 'err', body.error || 'Action failed');
      await refreshAll();
      return;
    }
    setMsg($('userMsg'), 'ok', okMessage);
    await refreshAll();
  } catch (err) {
    if (!err.authRequired) setMsg($('userMsg'), 'err', err.message);
  }
}

$('createUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('userMsg'), '', '');
  $('createUserBtn').disabled = true;
  try {
    const pin = $('uPin').value.trim();
    const res = await authFetch('/api/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: $('uEmail').value.trim(),
        displayName: $('uName').value.trim(),
        role: $('uRole').value,
        password: $('uPassword').value,
        ...(pin ? { pin } : {}),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return setMsg($('userMsg'), 'err', body.error || 'Could not create user');
    $('createUserForm').reset();
    setMsg($('userMsg'), 'ok', `Created user ${body.user.email}.`);
    await refreshAll();
  } catch (err) {
    if (!err.authRequired) setMsg($('userMsg'), 'err', err.message);
  } finally {
    $('createUserBtn').disabled = false;
  }
});

let scopesRendered = false;
function renderTokenScopes(scopes) {
  if (scopesRendered) return;
  scopesRendered = true;
  const wrap = $('tScopes');
  for (const s of scopes) {
    const lbl = document.createElement('label');
    lbl.className = 'check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = s;
    const span = document.createElement('span');
    span.textContent = s;
    lbl.append(cb, span);
    wrap.append(lbl);
  }
}

function renderTokenUsers(users) {
  const sel = $('tUser');
  const prev = sel.value;
  sel.replaceChildren();
  for (const u of users.filter((x) => x.active)) {
    const opt = document.createElement('option');
    opt.value = String(u.id);
    opt.textContent = `${u.displayName} (${u.email})`;
    sel.append(opt);
  }
  if (prev) sel.value = prev;
}

function renderTokens(tokens) {
  const body = $('tokensBody');
  body.replaceChildren();
  for (const t of tokens) {
    const tr = document.createElement('tr');
    const expired = t.expiresAt && new Date(t.expiresAt).getTime() <= Date.now();
    const status = t.revokedAt ? 'Revoked' : expired ? 'Expired' : 'Active';

    const actTd = document.createElement('td');
    if (!t.revokedAt) {
      const revBtn = document.createElement('button');
      revBtn.type = 'button';
      revBtn.className = 'secondary small';
      revBtn.textContent = 'Revoke';
      revBtn.addEventListener('click', async () => {
        const res = await authFetch(`/api/admin/tokens/${t.id}/revoke`, { method: 'POST' });
        if (res.ok) await refreshAll();
      });
      actTd.append(revBtn);
    }

    const tokenKind = t.revokedAt ? 'red' : expired ? 'amber' : 'green';
    tr.append(
      cell(t.name),
      cell(`${t.tokenPrefix}...`, 'mono'),
      cell(t.userDisplayName || t.userEmail || String(t.userId)),
      cell((t.scopes || []).join(', '), 'mono'),
      cell(t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : 'Never', 'mono'),
      pillCell(status, tokenKind),
      actTd,
    );
    body.append(tr);
  }
}

$('createTokenForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setMsg($('tokenMsg'), '', '');
  const scopes = [...$('tScopes').querySelectorAll('input:checked')].map((x) => x.value);
  const expiresRaw = $('tExpires').value.trim();
  $('createTokenBtn').disabled = true;
  try {
    const res = await authFetch('/api/admin/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: $('tName').value.trim(),
        userId: Number($('tUser').value),
        scopes,
        expiresInDays: expiresRaw ? Number(expiresRaw) : null,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return setMsg($('tokenMsg'), 'err', body.error || 'Could not create token');
    $('tokenPlaintext').textContent = body.token;
    $('tokenReveal').hidden = false;
    $('createTokenForm').reset();
    setMsg($('tokenMsg'), 'ok', `Created token ${body.record.name}.`);
    await refreshAll();
  } catch (err) {
    if (!err.authRequired) setMsg($('tokenMsg'), 'err', err.message);
  } finally {
    $('createTokenBtn').disabled = false;
  }
});

$('copyTokenBtn').addEventListener('click', () => {
  navigator.clipboard?.writeText($('tokenPlaintext').textContent || '').catch(() => {});
});

async function verifyAuditChain() {
  const btn = $('verifyAuditBtn');
  const msg = $('auditVerifyMsg');
  const summary = $('auditVerifySummary');
  btn.disabled = true;
  setMsg(msg, '', '');
  summary.hidden = true;
  summary.textContent = '';
  try {
    const res = await authFetch('/api/audit/verify');
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setMsg(msg, 'err', body.error || 'Audit verification failed');
      return;
    }
    if (body.ok) {
      const legacyPart = body.legacy ? `, ${body.legacy} legacy pre-chain` : '';
      setMsg(
        msg,
        'ok',
        body.total === 0
          ? 'Audit chain verified — 0 entries.'
          : `Audit chain verified — ${body.chained} chained${legacyPart} (${body.total} total).`,
      );
      if (body.headHash) {
        summary.textContent = `Head #${body.headId}: ${body.headHash}`;
        summary.hidden = false;
      }
      return;
    }
    const b = body.brokenAt || {};
    setMsg(
      msg,
      'err',
      `Audit chain integrity failure at entry #${b.id} (${b.reason}) — ${body.chained} chained verified before failure (${body.total} total).`,
    );
    const parts = [];
    if ('expectedPrevHash' in b) parts.push(`expected prevHash=${b.expectedPrevHash ?? 'null'}, actual=${b.actualPrevHash ?? 'null'}`);
    if ('expectedEntryHash' in b) parts.push(`expected entryHash=${b.expectedEntryHash}, actual=${b.actualEntryHash ?? 'null'}`);
    if (parts.length) {
      summary.textContent = parts.join(' | ');
      summary.hidden = false;
    }
  } catch (err) {
    if (!err.authRequired) setMsg(msg, 'err', err.message);
  } finally {
    btn.disabled = false;
  }
}

$('verifyAuditBtn').addEventListener('click', () => verifyAuditChain());

function cell(text, className = '') {
  const td = document.createElement('td');
  if (className) td.className = className;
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
