import { sendMail } from '../mail/deliver.js';
import { StorageError } from '../storage/serials.js';
import { generateClaimLinkToken, hashToken } from './crypto.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Build the plain-text welcome email for first-boot administrator setup.
 * Explains two-factor setup (email code by default, or a passkey / authenticator app) and matches the claim page's PIN wording.
 */
export function buildWelcomeEmail({ recipientName = '', claimUrl, ttlHours = 72, expiresAt, mfaOptional = false }) {
  const cleanName = String(recipientName ?? '').trim();
  const greeting = cleanName ? `Hi ${cleanName},` : 'Hello,';
  return [
    greeting,
    '',
    'Your Ready 4 Forms workspace is ready to claim.',
    '',
    'Open this single-use setup link to create your administrator account:',
    claimUrl,
    '',
    'What to expect during setup:',
    '- Email and password: Choose your administrator sign-in email and a strong password (at least 10 characters).',
    '- Name and signing PIN: Enter your name and an optional 4–8 digit signing PIN (can be set later on your Account page, required before signing PIN-protected forms).',
    mfaOptional
      ? '- Verify your email: During setup, you will confirm your email address with a 6-digit code.'
      : '- Two-factor authentication (2FA): During setup, you will verify your email with a 6-digit code, which turns on Email 2FA (the default). You can switch to a passkey or an authenticator app (TOTP, such as Apple Passwords, 1Password, Google Authenticator, or Authy) instead. Save your recovery codes; 2FA unlocks Administration.',
    ...(mfaOptional
      ? ['- Two-factor authentication (2FA), optional: On Solo plans, 2FA is optional. You can turn on an email code, a passkey, or an authenticator app (TOTP) later from your Account page.']
      : []),
    '',
    `This single-use link expires in ${ttlHours} hours (${expiresAt}).`,
  ].join('\n');
}

/**
 * Mint a single-use expiring claim link token and email it to the initial administrator.
 * Never logs or audits the raw token or claim URL.
 */
export async function sendAdminWelcomeEmail({
  repo,
  config,
  email,
  displayName = '',
  reason = 'first_boot',
  isResend = false,
  send = null,
  clock = () => new Date(),
  logger = console,
} = {}) {
  const cleanEmail = String(email ?? '').trim();
  if (!EMAIL_RE.test(cleanEmail)) {
    throw new StorageError('Enter a valid ADMIN_EMAIL address before sending a welcome link', {
      code: 'invalid_email',
      status: 400,
    });
  }

  if ((await repo.countUsers()) > 0) {
    throw new StorageError('Administrator seat has already been claimed', {
      code: 'already_claimed',
      status: 409,
    });
  }

  const publicUrl = String(config?.delivery?.publicUrl || '').trim().replace(/\/+$/, '');
  if (!publicUrl) {
    if (!isResend) return { sent: false, skipped: 'missing_public_url' };
    throw new StorageError('PUBLIC_URL must be configured to build a workspace claim link', {
      code: 'missing_public_url',
      status: 400,
    });
  }

  const mailReady = Boolean(send) || (!config?.dryRun && !(config?.missing && config.missing.length > 0));
  if (!mailReady) {
    if (!isResend) return { sent: false, skipped: 'mail_unconfigured' };
    throw new StorageError('Live email delivery is not configured (check DRY_RUN, MAIL_FROM, and mail provider env vars)', {
      code: 'mail_unconfigured',
      status: 400,
    });
  }

  const cleanName = String(displayName ?? '').trim();
  const ttlHours = config?.auth?.claimLinkHours || 72;
  const now = clock();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlHours * 3600_000).toISOString();
  const rawToken = generateClaimLinkToken();
  const created = await repo.createAdminClaimToken({
    recipientEmail: cleanEmail,
    recipientName: cleanName || null,
    tokenSha256: hashToken(rawToken),
    expiresAt,
    reason,
    nowIso,
  });

  const claimUrl = `${publicUrl}/login.html?claim=${encodeURIComponent(rawToken)}`;
  const text = buildWelcomeEmail({
    recipientName: cleanName,
    claimUrl,
    ttlHours,
    expiresAt,
    mfaOptional: Boolean(config?.auth?.adminMfaOptional),
  });
  const sender = send || sendMail;

  try {
    await sender(config, {
      to: [cleanEmail],
      subject: 'Welcome to Ready 4 Forms — claim your workspace',
      text,
      skipBcc: true,
    });
  } catch (err) {
    await repo.revokeAdminClaimToken(created.id, clock().toISOString()).catch(() => {});
    logger?.warn?.(`[ready-for-forms] admin welcome email failed: ${err?.message || 'unknown error'}`);
    if (isResend) throw err;
    return { sent: false, error: err?.message || 'send failed' };
  }

  await repo.markAdminClaimTokenSent({
    id: created.id,
    sentAt: clock().toISOString(),
    auditAction: isResend ? 'admin.welcome_resent' : 'admin.welcome_sent',
    recipientEmail: cleanEmail,
    expiresAt,
    reason,
  });
  logger?.log?.(`[ready-for-forms] sent admin welcome email to ${cleanEmail} (expires ${expiresAt})`);
  return { sent: true, recipient: cleanEmail, expiresAt };
}
