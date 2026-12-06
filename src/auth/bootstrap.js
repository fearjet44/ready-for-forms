import crypto from 'node:crypto';

/**
 * Create the initial admin user on boot when no users exist yet and ADMIN_EMAIL + ADMIN_PASSWORD
 * are provided in environment config. Once any user exists, these variables are ignored.
 * If no bootstrap credentials are set and ADMIN_CLAIM_TOKEN=auto, generate a one-time claim token.
 */
export async function bootstrapAdminIfEmpty({ repo, authService, config, logger = console }) {
  if ((await repo.countUsers()) > 0) return null;

  const boot = config.auth?.bootstrapAdmin || {};
  const email = String(boot.email || '').trim();
  const password = String(boot.password || '');
  const displayName = String(boot.displayName || '').trim() || 'Admin';
  const pin = boot.pin ? String(boot.pin).trim() : undefined;

  if (email && password) {
    const user = await authService.createUser({ email, displayName, role: 'admin', password, pin });
    await repo.appendAudit({
      actorUserId: user.id,
      action: 'user.bootstrap',
      entityType: 'user',
      entityId: String(user.id),
      details: { role: 'admin', hasPin: user.hasPin },
    });
    logger.log?.(`[ready-for-forms] bootstrapped initial admin user (${user.email})`);
    return user;
  }

  if (String(config.auth?.claimToken || '').toLowerCase() === 'auto') {
    const claimToken = crypto.randomBytes(24).toString('base64url');
    authService?.setClaimToken?.(claimToken);
    logger.warn?.(`[ready-for-forms] fresh install: visit /login.html to claim admin seat (claim token: ${claimToken})`);
    return { claimToken };
  }

  logger.warn?.('[ready-for-forms] no users exist yet — open /login.html to claim the admin seat (or run "npm run create-admin")');
  return null;
}
