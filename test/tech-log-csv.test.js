import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import {
  buildTechLogExportFilename,
  csvCell,
  TECH_LOG_LEG_COLUMNS,
  TECH_LOG_PAGE_COLUMNS,
  techLogLegsCsv,
  techLogPagesCsv,
} from '../src/forms/tech-log-csv.js';
import { sha256 } from '../src/storage/repository.js';
import { buildExportQuery, parseDownloadFilename } from '../public/logbook/logbook-logic.js';
import { batchBackends } from './batch/backends.js';
import { fakeSignaturePng, form1Values } from './fixtures/values.js';
import { createAuthClient, loginAdminWithMfa, seedMfaAdmin, seedUser, silentLogger, TEST_MFA_KEY } from './helpers.js';

const registry = loadRegistry(new URL('../forms/', import.meta.url).pathname);

/** Minimal strict RFC 4180 parser (handles UTF-8 BOM, CRLF, quotes, embedded newlines/commas). */
function parseCsv(raw) {
  const text = String(raw).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new Error('Unterminated quoted CSV field');
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (!rows.length) return { headers: [], records: [] };
  const [headers, ...body] = rows;
  const records = body.map((r) => {
    const obj = {};
    for (let idx = 0; idx < headers.length; idx++) {
      obj[headers[idx]] = r[idx] ?? '';
    }
    return obj;
  });
  return { headers, records };
}

const releaseValues = (over = {}) => ({
  tail: 'N123AB',
  flight_date: '2026-11-03',
  regulation: '135',
  origin: 'KTEB',
  destination: 'KPBI',
  pic: 'A. Testpilot',
  discrepancies_reviewed: true,
  mel_reviewed: true,
  weather_notams_reviewed: true,
  weight_balance_verified: true,
  fuel_on_board: '11500',
  accept_signature: fakeSignaturePng(),
  accept_date: '2026-11-03',
  ...over,
});

describe('Tech Log CSV formatter & UI helper unit checks', () => {
  it('applies RFC 4180 quoting and neutralizes spreadsheet formula injection without corrupting signed numbers', () => {
    assert.equal(csvCell(null), '');
    assert.equal(csvCell(undefined), '');
    assert.equal(csvCell('KTEB, KPBI'), '"KTEB, KPBI"');
    assert.equal(csvCell('He said "ok"'), '"He said ""ok"""');
    assert.equal(csvCell('line1\nline2'), '"line1\nline2"');

    // Numeric signed values stay numeric when text=false, whereas text=true neutralizes all trigger prefixes
    assert.equal(csvCell('-2'), '-2');
    assert.equal(csvCell('+3.5'), '+3.5');
    assert.equal(csvCell('4523.8'), '4523.8');
    assert.equal(csvCell('-2', { text: true }), "'-2");
    assert.equal(csvCell('+B1', { text: true }), "'+B1");

    // Non-numeric formula payloads are neutralized even when text=false
    assert.equal(csvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
    assert.equal(csvCell('+CMD|calc!A0'), "'+CMD|calc!A0");
    assert.equal(csvCell('-1+1'), "'-1+1");
    assert.equal(csvCell('@SUM(1,1)'), '"\'@SUM(1,1)"');
    assert.equal(csvCell('\t123'), "'\t123");
    assert.equal(csvCell('\r123'), '"\'\r123"');
    assert.equal(csvCell('=CMD|\' /C calc\'!A0', { text: true }), "'=CMD|' /C calc'!A0");
  });

  it('formats Tech Log pages & legs CSV with BOM, CRLF, headers, signer/serial/sha256, release & void columns', () => {
    const emptyPages = techLogPagesCsv([]);
    assert.equal(emptyPages.rowCount, 0);
    assert.ok(emptyPages.csv.startsWith('\uFEFF'));
    assert.ok(emptyPages.csv.endsWith('\r\n'));
    assert.deepEqual(parseCsv(emptyPages.csv), {
      headers: [...TECH_LOG_PAGE_COLUMNS],
      records: [],
    });

    const emptyLegs = techLogLegsCsv([]);
    assert.equal(emptyLegs.rowCount, 0);
    assert.deepEqual(parseCsv(emptyLegs.csv), {
      headers: [...TECH_LOG_LEG_COLUMNS],
      records: [],
    });

    const samplePage = {
      id: 42,
      formId: 'tech-log-form1',
      tail: 'N123AB',
      serial: '3AB 000007',
      serialStatus: 'issued',
      status: 'submitted',
      signerName: 'A. Testpilot',
      signedAt: '2026-11-04T15:30:45.123Z',
      createdAt: '2026-11-04T15:00:00.000Z',
      pdfSha256: 'abc123sha256',
      voidReason: null,
      voidedAt: null,
      totals: {
        airframeHoursToDate: '4523.8',
        airframeHoursThisPage: '2.2',
        airframeHoursTotal: '4526.0',
        aircraftLandingsToDate: '3112',
        aircraftLandingsThisPage: '1',
        aircraftLandingsTotal: '3113',
        apuToDate: '1802.4',
        apuThisPage: '1.1',
        apuTotal: '1803.5',
        picHolds: '0',
        sicHolds: '0',
      },
      vor: {
        dateOfCheck: '2026-10-20',
        place: 'KTEB',
        checkType: 'VOT',
        brgError1: '-2',
        brgError2: '1',
        newDueDate: '2026-11-19',
        dueDate: '2026-11-19',
      },
      returnDate: '2026-11-04',
      enteredBy: 'C. Logbook',
      remarks: '=CMD|calc!A0',
      legCount: 2,
      legs: [
        {
          leg: 1,
          date: '2026-11-04',
          dutyStart: '07:00',
          dutyStop: '12:00',
          dutyTotal: '5.0',
          regulation: '135',
          pic: 'A. Testpilot',
          sic: 'B. Samplecopilot',
          pf: 'P',
          paxCount: '3',
          cargoOnly: false,
          origin: 'KTEB',
          destination: 'KPBI',
          blockOut: '08:00',
          blockIn: '10:30',
          blockTotal: '2.5',
          hobbsOut: '4523.8',
          hobbsIn: '4526.0',
          flightTotal: '2.2',
          fuelUsed: '4100',
          fuelRemaining: '6200',
          takeoffsDay: '1',
          takeoffsNight: '0',
          landingsDay: '1',
          landingsNight: '0',
          nightHours: '0.0',
          ifrHours: '2.0',
          approachType: 'P',
          togw: '36500',
          matogw: '48200',
          computedCg: '24.5',
          cgFwd: '19.0',
          cgAft: '30.5',
        },
        {
          leg: 2,
          date: '2026-11-04',
          cargoOnly: true,
          paxCount: '0',
          origin: 'KPBI',
          destination: 'KTEB',
        },
      ],
      linkedRelease: {
        id: 43,
        serial: '3AB 000007',
        status: 'submitted',
        signerName: 'A. Testpilot',
        signedAt: '2026-11-04T15:31:00.000Z',
      },
    };

    const pagesRes = techLogPagesCsv([samplePage]);
    assert.equal(pagesRes.rowCount, 1);
    const parsedPages = parseCsv(pagesRes.csv);
    assert.deepEqual(parsedPages.headers, [...TECH_LOG_PAGE_COLUMNS]);
    assert.equal(parsedPages.headers.length, 38);
    const pRow = parsedPages.records[0];
    assert.equal(pRow.submission_id, '42');
    assert.equal(pRow.tail, 'N123AB');
    assert.equal(pRow.serial, '3AB 000007');
    assert.equal(pRow.signer_name, 'A. Testpilot');
    assert.equal(pRow.signed_at_utc, '2026-11-04T15:30:45Z');
    assert.equal(pRow.pdf_sha256, 'abc123sha256');
    assert.equal(pRow.vor_brg_error_1, '-2');
    assert.equal(pRow.remarks, "'=CMD|calc!A0");
    assert.equal(pRow.linked_release_id, '43');
    assert.equal(pRow.linked_release_serial, '3AB 000007');
    assert.equal(pRow.linked_release_signed_at_utc, '2026-11-04T15:31:00Z');

    const legsRes = techLogLegsCsv([samplePage]);
    assert.equal(legsRes.rowCount, 2);
    const parsedLegs = parseCsv(legsRes.csv);
    assert.deepEqual(parsedLegs.headers, [...TECH_LOG_LEG_COLUMNS]);
    assert.equal(parsedLegs.headers.length, 41);
    assert.equal(parsedLegs.records[0].serial, '3AB 000007');
    assert.equal(parsedLegs.records[0].signer_name, 'A. Testpilot');
    assert.equal(parsedLegs.records[0].pdf_sha256, 'abc123sha256');
    assert.equal(parsedLegs.records[0].cargo_only, 'false');
    assert.equal(parsedLegs.records[0].origin, 'KTEB');
    assert.equal(parsedLegs.records[1].leg, '2');
    assert.equal(parsedLegs.records[1].cargo_only, 'true');
    assert.equal(parsedLegs.records[1].pdf_sha256, 'abc123sha256');
  });

  it('builds safe filenames, export queries, and parses Content-Disposition filenames', () => {
    const now = new Date('2026-11-05T12:00:00Z');
    assert.equal(buildTechLogExportFilename({ kind: 'pages', now }), 'tech-log-pages-all-2026-11-05.csv');
    assert.equal(
      buildTechLogExportFilename({
        kind: 'legs',
        tail: 'n123ab',
        from: '2026-11-01T00:00:00.000Z',
        to: '2026-11-30T23:59:59.999Z',
        now,
      }),
      'tech-log-legs-N123AB-2026-11-01_to_2026-11-30.csv',
    );
    assert.equal(
      buildTechLogExportFilename({ kind: 'pages', tail: 'N999ZZ', from: '2026-11-01', now }),
      'tech-log-pages-N999ZZ-2026-11-01_to_end.csv',
    );

    assert.equal(
      buildExportQuery({ tail: ' n123ab ', from: '2026-11-01', to: '2026-11-30', includeVoid: true, includeDrafts: true, order: 'desc' }),
      '?tail=N123AB&from=2026-11-01&to=2026-11-30&includeVoid=1&includeDrafts=1&order=desc',
    );
    assert.equal(buildExportQuery({}), '');

    assert.equal(
      parseDownloadFilename('attachment; filename="fallback.csv"; filename*=UTF-8\'\'tech-log-pages-N123AB-2026-11-01_to_2026-11-30.csv', 'x.csv'),
      'tech-log-pages-N123AB-2026-11-01_to_2026-11-30.csv',
    );
    assert.equal(parseDownloadFilename('attachment; filename="quoted.csv"', 'x.csv'), 'quoted.csv');
    assert.equal(parseDownloadFilename('', 'x.csv'), 'x.csv');
  });

  it('verifies /logbook/ CSV export controls & synchronous bindings without inline scripts or native dialogs', async () => {
    const [html, js] = await Promise.all([
      readFile(new URL('../public/logbook/index.html', import.meta.url), 'utf8'),
      readFile(new URL('../public/logbook/logbook.js', import.meta.url), 'utf8'),
    ]);

    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
    assert.match(html, /id="exportFleetPagesCsvBtn"/);
    assert.match(html, /id="exportFleetLegsCsvBtn"/);
    assert.match(html, /id="exportPagesCsvBtn"/);
    assert.match(html, /id="exportLegsCsvBtn"/);

    assert.doesNotMatch(js, /(?:window\.)?(?:prompt|alert|confirm)\s*\(/);
    const initPos = js.indexOf('void init();');
    for (const id of ['exportPagesCsvBtn', 'exportLegsCsvBtn', 'exportFleetPagesCsvBtn', 'exportFleetLegsCsvBtn']) {
      const bindPos = js.indexOf(`$('${id}').addEventListener('click'`);
      assert.ok(bindPos !== -1 && bindPos < initPos, `${id} click listener must bind before init()`);
    }
  });
});

for (const backend of batchBackends()) {
  describe(`Tech Log CSV export E2E [${backend.name}]`, () => {
    let store;
    let repo;
    let server;
    let base;
    let outDir;
    let adminMfa;
    let adminC;
    let pilotC;
    let viewerC;
    let formsReadToken;
    let recordsReadToken;
    let ipCounter = 1;
    const nextIp = () => ({ 'X-Forwarded-For': `10.98.0.${ipCounter++}` });

    before(async () => {
      store = backend.create();
      repo = await store.open();
      outDir = mkdtempSync(path.join(tmpdir(), 'r4f-csv-'));
      const config = { ...loadConfig({ MFA_KEY: TEST_MFA_KEY }), outDir };
      for (const f of registry.list()) await repo.upsertForm(f);
      adminMfa = await seedMfaAdmin(repo, {
        email: 'admin@example.com',
        displayName: 'Chief Pilot',
        password: 'admin-long-passphrase',
        pin: '1111',
      });
      await seedUser(repo, { email: 'pilot@example.com', displayName: 'A. Testpilot', role: 'pilot', pin: '5678' });
      const viewer = await seedUser(repo, { email: 'viewer@example.com', displayName: 'Records Viewer', role: 'viewer' });

      server = createServer({ config, registry, repo, logger: silentLogger });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${server.address().port}`;

      adminC = createAuthClient(base);
      await loginAdminWithMfa(adminC, adminMfa.email, 'admin-long-passphrase', adminMfa.mfaSecret);

      pilotC = createAuthClient(base);
      assert.equal((await pilotC.login('pilot@example.com', 'long-test-passphrase')).status, 200);

      viewerC = createAuthClient(base);
      assert.equal((await viewerC.login('viewer@example.com', 'long-test-passphrase')).status, 200);

      const formsTokRes = await adminC.post('/api/admin/tokens', {
        userId: viewer.id,
        name: 'Forms Only Token',
        scopes: ['forms:read'],
      });
      assert.equal(formsTokRes.status, 201);
      formsReadToken = (await formsTokRes.json()).token;

      const recTokRes = await adminC.post('/api/admin/tokens', {
        userId: viewer.id,
        name: 'CSV Export Token',
        scopes: ['records:read'],
      });
      assert.equal(recTokRes.status, 201);
      recordsReadToken = (await recTokRes.json()).token;
    });

    after(async () => {
      await new Promise((r) => server.close(r));
      await repo.close();
      await store.dispose();
      rmSync(outDir, { recursive: true, force: true });
    });

    it('exports filterable Tech Log pages & legs CSVs with auth/scope enforcement, SHA-256 matching, injection safety & audit chain', async () => {
      // Auth & token scope checks
      assert.equal((await fetch(`${base}/api/tech-log/export/pages.csv`)).status, 401);
      assert.equal((await fetch(`${base}/api/tech-log/export/legs.csv`)).status, 401);

      const formsTokRes = await fetch(`${base}/api/tech-log/export/pages.csv`, {
        headers: { Authorization: `Bearer ${formsReadToken}` },
      });
      assert.equal(formsTokRes.status, 403);

      // N123AB Page 1 (2 legs) + linked signed Aircraft Release
      const p1Res = await pilotC.post('/api/forms/tech-log-form1/submit', {
        values: form1Values({ tail: 'N123AB' }),
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(p1Res.status, 200);
      const p1 = await p1Res.json();

      const relRes = await pilotC.post('/api/forms/aircraft-release/submit', {
        parentSubmissionId: p1.submissionId,
        values: releaseValues({ tail: 'N123AB' }),
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(relRes.status, 200);
      const rel = await relRes.json();

      // Ensure signedAt strictly advances between Page 1 and Page 2 for deterministic date-range slicing
      await sleep(20);

      // N123AB Page 2 via draft+sign (1 leg, carry-forward, formula-injection remark, -2 VOR error)
      const p2Inputs = {
        tail: 'N123AB',
        apu_this_page: '1.1',
        vor_brg_error_1: '-2',
        remarks: "=CMD|' /C calc'!A0",
        leg1_date: '2026-11-04',
        leg1_origin: 'KPBI',
        leg1_destination: 'KTEB',
        leg1_block_out: '09:00',
        leg1_block_in: '11:30',
        leg1_hobbs_out: '4523.8',
        leg1_hobbs_in: '4526.0',
        leg1_takeoffs_day: '1',
        leg1_landings_day: '1',
        leg1_pic: 'A. Testpilot',
      };
      const p2Draft = await (await pilotC.post('/api/forms/tech-log-form1/instances', { values: p2Inputs })).json();
      const p2Res = await pilotC.post(`/api/forms/tech-log-form1/instances/${p2Draft.instance.id}/stages/sign/sign`, {
        values: { ...p2Inputs, return_signature: fakeSignaturePng(), return_date: '2026-11-04' },
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(p2Res.status, 200);
      const p2 = await p2Res.json();

      // N123AB open draft (excluded by default, included when includeDrafts=1)
      const openDraftRes = await pilotC.post('/api/forms/tech-log-form1/instances', {
        values: { tail: 'N123AB', leg1_origin: 'KTEB', leg1_destination: 'KACK' },
      });
      assert.equal(openDraftRes.status, 201);

      // N123AB discarded unsigned draft (never appears even with includeVoid=1 or includeDrafts=1)
      const discRes = await pilotC.post('/api/forms/tech-log-form1/instances', {
        values: { tail: 'N123AB', leg1_origin: 'KTEB' },
      });
      assert.equal(discRes.status, 201);
      const disc = await discRes.json();
      assert.equal((await pilotC.post(`/api/forms/tech-log-form1/instances/${disc.instance.id}/discard`, {})).status, 200);

      // N123AB Page 3 voided serialized page
      const p3Res = await pilotC.post('/api/forms/tech-log-form1/submit', {
        values: {
          tail: 'N123AB',
          airframe_hours_to_date: '4526.0',
          aircraft_landings_to_date: '3113',
          apu_to_date: '1803.5',
          leg1_origin: 'KTEB',
          leg1_destination: 'KBOS',
          leg1_hobbs_out: '4526.0',
          leg1_hobbs_in: '4527.0',
          return_signature: fakeSignaturePng(),
        },
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(p3Res.status, 200);
      const p3 = await p3Res.json();
      assert.equal(
        (await adminC.post('/api/admin/serials/void', { scope: 'N123AB', number: 3, reason: 'Spoiled entry' })).status,
        200,
      );

      // Second tail: N999ZZ (1 signed page, 1 leg)
      const z1Res = await pilotC.post('/api/forms/tech-log-form1/submit', {
        values: {
          tail: 'N999ZZ',
          airframe_hours_to_date: '100.0',
          aircraft_landings_to_date: '50',
          apu_to_date: '25.0',
          leg1_date: '2026-11-05',
          leg1_origin: 'KSMO',
          leg1_destination: 'KLAS',
          leg1_hobbs_out: '100.0',
          leg1_hobbs_in: '101.2',
          leg1_takeoffs_day: '1',
          leg1_landings_day: '1',
          leg1_pic: 'A. Testpilot',
          return_signature: fakeSignaturePng(),
        },
        pin: '5678',
        intentConfirmed: true,
        headers: nextIp(),
      });
      assert.equal(z1Res.status, 200);
      const z1 = await z1Res.json();

      // Lookup canonical record metadata to cross-check serial, signer, and pdfSha256
      const p1Record = (await (await viewerC.get(`/api/records/${p1.submissionId}`)).json()).record;
      const p2Record = (await (await viewerC.get(`/api/records/${p2.submissionId}`)).json()).record;
      const z1Record = (await (await viewerC.get(`/api/records/${z1.submissionId}`)).json()).record;

      // 1. Fleet-wide pages CSV export (viewer session)
      const fleetPagesRes = await viewerC.get('/api/tech-log/export/pages.csv');
      assert.equal(fleetPagesRes.status, 200);
      assert.equal(fleetPagesRes.headers.get('content-type'), 'text/csv; charset=utf-8');
      assert.match(fleetPagesRes.headers.get('content-disposition'), /^attachment; filename="tech-log-pages-all-/);
      assert.equal(fleetPagesRes.headers.get('x-row-count'), '3');
      const fleetPagesBuf = Buffer.from(await fleetPagesRes.arrayBuffer());
      assert.equal(fleetPagesRes.headers.get('x-export-sha256'), sha256(fleetPagesBuf));

      const fleetPagesParsed = parseCsv(fleetPagesBuf.toString('utf8'));
      assert.deepEqual(fleetPagesParsed.headers, [...TECH_LOG_PAGE_COLUMNS]);
      assert.deepEqual(
        fleetPagesParsed.records.map((r) => r.serial),
        [p1Record.serial, p2Record.serial, z1Record.serial],
      );
      assert.equal(fleetPagesParsed.records[0].signer_name, p1Record.signerName);
      assert.equal(fleetPagesParsed.records[0].pdf_sha256, p1Record.pdfSha256);
      assert.equal(fleetPagesParsed.records[0].linked_release_id, String(rel.submissionId));
      assert.equal(fleetPagesParsed.records[0].linked_release_serial, rel.serial);
      assert.equal(fleetPagesParsed.records[1].remarks, "'=CMD|' /C calc'!A0");
      assert.equal(fleetPagesParsed.records[1].vor_brg_error_1, '-2');

      // 2. Per-tail filter (case-insensitive) via records:read API token
      const tailPagesRes = await fetch(`${base}/api/tech-log/export/pages.csv?tail=n123ab`, {
        headers: { Authorization: `Bearer ${recordsReadToken}` },
      });
      assert.equal(tailPagesRes.status, 200);
      assert.equal(tailPagesRes.headers.get('x-row-count'), '2');
      assert.match(tailPagesRes.headers.get('content-disposition'), /tech-log-pages-N123AB-/);
      const tailPagesParsed = parseCsv(await tailPagesRes.text());
      assert.deepEqual(
        tailPagesParsed.records.map((r) => r.serial),
        [p1Record.serial, p2Record.serial],
      );

      // 3. Date range filters on N123AB
      const toP1Res = await viewerC.get(`/api/tech-log/export/pages.csv?tail=N123AB&to=${encodeURIComponent(p1Record.signedAt)}`);
      assert.equal(toP1Res.status, 200);
      assert.equal(toP1Res.headers.get('x-row-count'), '1');
      assert.equal(parseCsv(await toP1Res.text()).records[0].serial, p1Record.serial);

      const fromP2Res = await viewerC.get(`/api/tech-log/export/pages.csv?tail=N123AB&from=${encodeURIComponent(p2Record.signedAt)}`);
      assert.equal(fromP2Res.status, 200);
      assert.equal(fromP2Res.headers.get('x-row-count'), '1');
      assert.equal(parseCsv(await fromP2Res.text()).records[0].serial, p2Record.serial);

      const emptyRangeRes = await viewerC.get('/api/tech-log/export/pages.csv?tail=N123AB&from=2020-01-01&to=2020-12-31');
      assert.equal(emptyRangeRes.status, 200);
      assert.equal(emptyRangeRes.headers.get('x-row-count'), '0');
      const emptyRangeParsed = parseCsv(await emptyRangeRes.text());
      assert.deepEqual(emptyRangeParsed.headers, [...TECH_LOG_PAGE_COLUMNS]);
      assert.equal(emptyRangeParsed.records.length, 0);

      // 4. includeVoid=1, includeDrafts=1, and order=desc
      const voidRes = await viewerC.get('/api/tech-log/export/pages.csv?tail=N123AB&includeVoid=1&order=desc');
      assert.equal(voidRes.status, 200);
      assert.equal(voidRes.headers.get('x-row-count'), '3');
      const voidParsed = parseCsv(await voidRes.text());
      assert.deepEqual(
        voidParsed.records.map((r) => r.serial),
        [p3.serial, p2Record.serial, p1Record.serial],
      );
      assert.equal(voidParsed.records[0].void_reason, 'Spoiled entry');

      const draftRes = await viewerC.get('/api/tech-log/export/pages.csv?tail=N123AB&includeDrafts=1');
      assert.equal(draftRes.status, 200);
      assert.equal(draftRes.headers.get('x-row-count'), '3');
      const draftParsed = parseCsv(await draftRes.text());
      assert.ok(draftParsed.records.some((r) => r.status === 'draft' && r.serial === ''));
      assert.ok(!draftParsed.records.some((r) => r.submission_id === String(disc.instance.id)));

      // 5. Invalid query parameters fail closed with 400
      for (const badQs of ['from=bad-date', 'to=2026-02-31', 'status=bogus', 'order=sideways', 'tail=BAD/TAIL']) {
        const badRes = await viewerC.get(`/api/tech-log/export/pages.csv?${badQs}`);
        assert.equal(badRes.status, 400, `expected 400 for ${badQs}`);
      }

      // 6. Legs CSV exports (fleet, per-tail, date range, includeVoid=1)
      const fleetLegsRes = await viewerC.get('/api/tech-log/export/legs.csv');
      assert.equal(fleetLegsRes.status, 200);
      assert.equal(fleetLegsRes.headers.get('x-row-count'), '4');
      assert.match(fleetLegsRes.headers.get('content-disposition'), /^attachment; filename="tech-log-legs-all-/);
      const fleetLegsParsed = parseCsv(await fleetLegsRes.text());
      assert.deepEqual(fleetLegsParsed.headers, [...TECH_LOG_LEG_COLUMNS]);
      assert.equal(fleetLegsParsed.records[0].serial, p1Record.serial);
      assert.equal(fleetLegsParsed.records[0].signer_name, p1Record.signerName);
      assert.equal(fleetLegsParsed.records[0].pdf_sha256, p1Record.pdfSha256);
      assert.equal(fleetLegsParsed.records[1].serial, p1Record.serial);
      assert.equal(fleetLegsParsed.records[2].serial, p2Record.serial);
      assert.equal(fleetLegsParsed.records[2].pdf_sha256, p2Record.pdfSha256);
      assert.equal(fleetLegsParsed.records[3].serial, z1Record.serial);
      assert.equal(fleetLegsParsed.records[3].pdf_sha256, z1Record.pdfSha256);

      const tailLegsRes = await viewerC.get('/api/tech-log/export/legs.csv?tail=N123AB');
      assert.equal(tailLegsRes.status, 200);
      assert.equal(tailLegsRes.headers.get('x-row-count'), '3');

      const toP1LegsRes = await viewerC.get(`/api/tech-log/export/legs.csv?tail=N123AB&to=${encodeURIComponent(p1Record.signedAt)}`);
      assert.equal(toP1LegsRes.status, 200);
      assert.equal(toP1LegsRes.headers.get('x-row-count'), '2');

      const voidLegsRes = await viewerC.get('/api/tech-log/export/legs.csv?tail=N123AB&includeVoid=1');
      assert.equal(voidLegsRes.status, 200);
      assert.equal(voidLegsRes.headers.get('x-row-count'), '4');

      // 7. Audit trail & hash chain verification
      const audits = await repo.listAudit({ entityType: 'form', limit: 30 });
      const exportAudits = audits.filter((a) => a.action === 'tech_log.csv.export');
      assert.ok(exportAudits.length >= 6);
      assert.ok(
        exportAudits.some((a) => a.details.kind === 'pages' && a.details.tail === 'N123AB' && a.details.via === 'api-token'),
      );
      assert.ok(
        exportAudits.some((a) => a.details.kind === 'legs' && a.details.tail === null && a.details.rowCount === 4),
      );

      const verifyRes = await adminC.get('/api/audit/verify');
      assert.equal(verifyRes.status, 200);
      assert.equal((await verifyRes.json()).ok, true);
    });
  });
}
