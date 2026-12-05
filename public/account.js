import { authFetch, renderNav, requireAuth } from '/auth.js';

const $ = (id) => document.getElementById(id);

function formatPinStatus(u) {
  if (u.pinLockedUntil && new Date(u.pinLockedUntil).getTime() > Date.now()) {
    return `Locked until ${new Date(u.pinLockedUntil).toLocaleString()} (contact an admin to unlock)`;
  }
  return u.hasPin ? 'Configured' : 'Not set (required before signing)';
}

function renderProfile(u) {
  const items = [
    ['Name', u.displayName],
    ['Email', u.email],
    ['Role', u.role],
    ['Signing PIN', formatPinStatus(u)],
    ['Last sign-in', u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'Current session'],
  ];
  const wrap = $('profileInfo');
  wrap.replaceChildren();
  for (const [k, v] of items) {
    const box = document.createElement('div');
    box.className = 'field';
    const lbl = document.createElement('label');
    lbl.textContent = k;
    const val = document.createElement('div');
    val.className = k === 'Role' || k === 'Last sign-in' ? 'readonly-val mono' : 'readonly-val';
    val.textContent = v;
    box.append(lbl, val);
    wrap.append(box);
  }
}

const user = await requireAuth();
if (user) {
  renderNav(user);
  renderProfile(user);
}

function showMsg(el, kind, text) {
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  el.textContent = text;
}

$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('pwMsg'), '', '');
  const currentPassword = $('currentPassword').value;
  const newPassword = $('newPassword').value;
  const confirmPassword = $('confirmPassword').value;
  if (!currentPassword || !newPassword) return showMsg($('pwMsg'), 'err', 'Enter your current and new password.');
  if (newPassword !== confirmPassword) return showMsg($('pwMsg'), 'err', 'New passwords do not match.');

  $('pwBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('pwMsg'), 'err', body.error || 'Could not update password');
    $('pwForm').reset();
    showMsg($('pwMsg'), 'ok', 'Password updated.');
  } catch (err) {
    if (!err.authRequired) showMsg($('pwMsg'), 'err', err.message);
  } finally {
    $('pwBtn').disabled = false;
  }
});

$('pinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg($('pinMsg'), '', '');
  const currentPassword = $('pinCurrentPassword').value;
  const pin = $('newPin').value.trim();
  const confirmPin = $('confirmPin').value.trim();
  if (!currentPassword) return showMsg($('pinMsg'), 'err', 'Enter your current password.');
  if (!/^\d{4,8}$/.test(pin)) return showMsg($('pinMsg'), 'err', 'Signing PIN must be 4–8 numeric digits.');
  if (pin !== confirmPin) return showMsg($('pinMsg'), 'err', 'Signing PINs do not match.');

  $('pinBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, pin }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg($('pinMsg'), 'err', body.error || 'Could not save signing PIN');
    $('pinForm').reset();
    if (body.user) renderProfile(body.user);
    showMsg($('pinMsg'), 'ok', 'Signing PIN saved.');
  } catch (err) {
    if (!err.authRequired) showMsg($('pinMsg'), 'err', err.message);
  } finally {
    $('pinBtn').disabled = false;
  }
});
