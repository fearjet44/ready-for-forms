import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadAuthConfig, loadBatchConfig, loadBotConfig, loadConfig } from '../src/config.js';

describe('config', () => {
  it('keeps DRY_RUN on even when a Postmark token is set, unless explicitly off', () => {
    assert.equal(loadConfig({ POSTMARK_SERVER_TOKEN: 't' }).dryRun, true);
    assert.equal(loadConfig({ POSTMARK_SERVER_TOKEN: 't', DRY_RUN: 'off' }).dryRun, false);
  });

  it('reads PORT, HOST default, DATABASE_URL, DB_PATH and OUT_DIR', () => {
    const c = loadConfig({ PORT: '10000', DATABASE_URL: 'postgres://u:p@h/db', DB_PATH: '/tmp/x.sqlite', OUT_DIR: '/tmp/out' });
    assert.equal(c.port, 10000);
    assert.equal(c.host, '0.0.0.0');
    assert.equal(c.db.databaseUrl, 'postgres://u:p@h/db');
    assert.equal(c.db.dbPath, '/tmp/x.sqlite');
    assert.equal(c.outDir, '/tmp/out');
  });

  it('trims DEFAULT_TO_EMAIL and MAIL_BCC', () => {
    const c = loadConfig({ DEFAULT_TO_EMAIL: ' fltdocs@example.com ', MAIL_BCC: ' archive@example.com ' });
    assert.equal(c.defaultTo, 'fltdocs@example.com');
    assert.equal(c.mailBcc, 'archive@example.com');
  });

  it('loads auth session, PIN, MFA_KEY, ADMIN_CLAIM_TOKEN, cookieSecure, self-registration, and bootstrap admin config', () => {
    assert.deepEqual(loadAuthConfig({}), {
      sessionHours: 12,
      cookieSecure: null,
      pinMaxAttempts: 5,
      pinLockoutMinutes: 15,
      batchPinMinutes: 60,
      mfaKey: null,
      mfaConfigured: false,
      mfaKeyInvalid: false,
      plan: null,
      adminMfaOptional: false,
      mfaIssuer: 'Ready 4 Forms',
      mfaPendingMinutes: 10,
      passwordResetMinutes: 30,
      claimLinkHours: 72,
      claimToken: '',
      welcomeName: '',
      selfRegistrationEnabled: false,
      selfRegistrationDefaultRole: 'viewer',
      selfRegistrationDefaultRoleInvalid: false,
      bootstrapAdmin: { email: '', password: '', displayName: 'Admin', pin: '' },
    });

    const validKey = Buffer.alloc(32, 7).toString('base64');
    const custom = loadAuthConfig({
      SESSION_HOURS: '24',
      COOKIE_SECURE: 'true',
      PIN_MAX_ATTEMPTS: '3',
      PIN_LOCKOUT_MINUTES: '30',
      BATCH_PIN_MINUTES: '45',
      MFA_KEY: ` ${validKey} `,
      MFA_ISSUER: 'AB Jets Ops',
      MFA_PENDING_MINUTES: '15',
      ADMIN_CLAIM_TOKEN: 'auto',
      SELF_REGISTRATION_ENABLED: 'true',
      SELF_REGISTRATION_DEFAULT_ROLE: ' Pilot ',
      ADMIN_EMAIL: ' chief@example.com ',
      ADMIN_PASSWORD: 'very-long-passphrase',
      ADMIN_NAME: 'Chief Pilot',
      ADMIN_PIN: '1234',
    });
    assert.deepEqual(custom, {
      sessionHours: 24,
      cookieSecure: true,
      pinMaxAttempts: 3,
      pinLockoutMinutes: 30,
      batchPinMinutes: 45,
      mfaKey: Buffer.alloc(32, 7),
      mfaConfigured: true,
      mfaKeyInvalid: false,
      plan: null,
      adminMfaOptional: false,
      mfaIssuer: 'AB Jets Ops',
      mfaPendingMinutes: 15,
      passwordResetMinutes: 30,
      claimLinkHours: 72,
      claimToken: 'auto',
      welcomeName: 'Chief Pilot',
      selfRegistrationEnabled: true,
      selfRegistrationDefaultRole: 'pilot',
      selfRegistrationDefaultRoleInvalid: false,
      bootstrapAdmin: { email: 'chief@example.com', password: 'very-long-passphrase', displayName: 'Chief Pilot', pin: '1234' },
    });

    const badMfa = loadAuthConfig({ MFA_KEY: 'too-short' });
    assert.equal(badMfa.mfaKey, null);
    assert.equal(badMfa.mfaConfigured, false);
    assert.equal(badMfa.mfaKeyInvalid, true);

    for (const [env, expectedRole, expectedInvalid] of [
      [{ SELF_REGISTRATION_ENABLED: '1', SELF_REGISTRATION_DEFAULT_ROLE: 'mechanic' }, 'mechanic', false],
      [{ SELF_REGISTRATION_ENABLED: '1', SELF_REGISTRATION_DEFAULT_ROLE: 'technician' }, 'technician', false],
      [{ SELF_REGISTRATION_ENABLED: '0', SELF_REGISTRATION_DEFAULT_ROLE: 'viewer' }, 'viewer', false],
      [{ SELF_REGISTRATION_ENABLED: 'true', SELF_REGISTRATION_DEFAULT_ROLE: 'admin' }, 'viewer', true],
      [{ SELF_REGISTRATION_ENABLED: 'true', SELF_REGISTRATION_DEFAULT_ROLE: 'ADMIN' }, 'viewer', true],
      [{ SELF_REGISTRATION_ENABLED: 'true', SELF_REGISTRATION_DEFAULT_ROLE: '123 bad!' }, 'viewer', true],
    ]) {
      const cfg = loadAuthConfig(env);
      assert.equal(cfg.selfRegistrationDefaultRole, expectedRole);
      assert.equal(cfg.selfRegistrationDefaultRoleInvalid, expectedInvalid);
    }
  });

  it('enables batch signing cleanly under unified auth and supports BOT_API_ENABLED', () => {
    assert.equal(loadBatchConfig({}).enabled, true);
    assert.deepEqual(loadBotConfig({ BOT_API_ENABLED: '1' }), { enabled: true, tokenSha256: '', port: 3001, invalid: false });
  });
});
