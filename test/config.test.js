import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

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
});
