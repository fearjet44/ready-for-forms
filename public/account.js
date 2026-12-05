import { authFetch, renderNav, requireAuth } from '/auth.js';

const $ = (id) => document.getElementById(id);
const user = await requireAuth();
if (user) {
  renderNav(user);
  const items = [
    ['Name', user.displayName],
    ['Email', user.email],
    ['Role', user.role],
    ['Signing PIN', user.hasPin ? 'Configured' : 'Not configured yet (available in next release)'],
    ['Last sign-in', user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : 'Current session'],
  ];
  const wrap = $('profileInfo');
  for (const [k, v] of items) {
    const box = document.createElement('div');
    box.className = 'field';
    const lbl = document.createElement('label');
    lbl.textContent = k;
    const val = document.createElement('div');
    val.className = 'readonly-val';
    val.textContent = v;
    box.append(lbl, val);
    wrap.append(box);
  }
}

function showMsg(kind, text) {
  const el = $('pwMsg');
  el.className = `status${kind ? ` show ${kind}` : ''}`;
  el.textContent = text;
}

$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showMsg('', '');
  const currentPassword = $('currentPassword').value;
  const newPassword = $('newPassword').value;
  const confirmPassword = $('confirmPassword').value;
  if (!currentPassword || !newPassword) return showMsg('err', 'Enter your current and new password.');
  if (newPassword !== confirmPassword) return showMsg('err', 'New passwords do not match.');

  $('pwBtn').disabled = true;
  try {
    const res = await authFetch('/api/auth/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return showMsg('err', body.error || 'Could not update password');
    $('pwForm').reset();
    showMsg('ok', 'Password updated.');
  } catch (err) {
    if (!err.authRequired) showMsg('err', err.message);
  } finally {
    $('pwBtn').disabled = false;
  }
});
