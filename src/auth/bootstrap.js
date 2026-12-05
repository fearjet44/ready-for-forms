/**
 * Create the initial admin user on boot when no users exist yet and ADMIN_EMAIL + ADMIN_PASSWORD
 * are provided in environment config. Once any user exists, these variables are ignored.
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

  logger.warn?.('[ready-for-forms] no users exist yet — run "npm run create-admin" or set ADMIN_EMAIL and ADMIN_PASSWORD');
  return null;
}
