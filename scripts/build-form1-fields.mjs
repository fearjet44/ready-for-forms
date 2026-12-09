// Generates forms/tech-log-form1/form.json from the Form 1 grid geometry.
//
// The supplied Form 1 PDF (an Excel export) carries an /AcroForm dictionary with
// an empty /Fields array and no widget annotations, so there are no AcroForm
// field names to extract. Fields are therefore "overlay" fields: rects measured
// from the template's ruled lines (pdfplumber edges, PDF points). Page is
// 792x612 landscape; `top`/`bottom` below are distances from the top edge and
// are converted to PDF bottom-left coordinates.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const PAGE_HEIGHT = 612;
const LEG_COUNT = 8;
const LEG_LEFT = [118.8, 172.8, 226.8, 280.8, 334.8, 388.8, 442.8, 496.8];
const LEG_WIDTH = 53.1;

const rect = (x0, x1, top, bottom) => [r(x0), r(PAGE_HEIGHT - bottom), r(x1 - x0), r(bottom - top)];
const r = (n) => Math.round(n * 10) / 10;

// Printed option glyphs are ArialMT 7.2pt. An ellipse is centred on the glyph's ink: x is the
// middle of the option's advance box, y is half the cap height above the measured baseline.
const OPTION_CAP_HEIGHT = 0.716 * 7.2;
const OPTION_RY = 4.5;
const glyphCy = (baseline) => r(PAGE_HEIGHT - (baseline - OPTION_CAP_HEIGHT / 2));

// Leg-grid rows: [row id, label, top, bottom, extra]
// choice: { baseline, options: [[value, dx from leg left, rx]], multiple?, legShift? } where
// legShift moves the printed options of specific legs (Approach is set 0.9pt left in legs 7-8).
const LEG_ROWS = [
  ['date', 'Date', 161.1, 174.6, { section: 'duty' }],
  ['duty_stop', 'Duty Stop', 175.5, 190.8, { section: 'duty' }],
  ['duty_start', 'Duty Start', 191.7, 206.1, { section: 'duty' }],
  ['duty_total', 'Duty Total Time', 207.0, 220.3, { section: 'duty', calculated: { formula: (leg) => `TIME_DIFF(leg${leg}_duty_stop, leg${leg}_duty_start)`, format: 'TENTHS' } }],
  ['regulation', 'Regulation (91/135)', 222.3, 235.8, { section: 'personnel', choice: { baseline: 234.0, options: [['91', 17.3, 6.5], ['135', 35.3, 8.8]] } }],
  ['pic', 'PIC', 237.6, 252.0, { section: 'personnel', pickList: 'crew' }],
  ['sic', 'SIC', 252.9, 267.3, { section: 'personnel', pickList: 'crew' }],
  ['pf', 'Pilot Flying (P/S)', 268.2, 282.6, { section: 'personnel', choice: { baseline: 278.1, options: [['P', 18.6, OPTION_RY], ['S', 35.7, OPTION_RY]] } }],
  ['pax_count', '# Pax (P)', 283.5, 297.0, { section: 'personnel', widget: 'integer', min: 0, max: 999, fontSize: 8, x: [15.6, 35.1] }],
  ['cargo_only', 'Cargo only (C)', 283.5, 297.0, { section: 'personnel', widget: 'checkbox', x: [38.1, 48.1], circle: { baseline: 293.4, dx: 43.1 }, forcesZero: 'pax_count' }],
  ['origin', 'Origin', 298.8, 313.2, { section: 'flight' }],
  ['destination', 'Destination', 314.1, 328.5, { section: 'flight' }],
  ['block_in', 'Block IN', 329.4, 343.8, { section: 'flight' }],
  ['block_out', 'Block OUT', 344.7, 359.1, { section: 'flight' }],
  ['block_total', 'Total Block', 360.0, 373.5, { section: 'flight', calculated: { formula: (leg) => `TIME_DIFF(leg${leg}_block_in, leg${leg}_block_out)`, format: 'TENTHS' } }],
  ['hobbs_in', 'Hobbs IN', 375.3, 388.8, { section: 'flight' }],
  ['hobbs_out', 'Hobbs OUT', 390.6, 405.0, { section: 'flight' }],
  ['flight_total', 'Total Flight', 405.9, 420.3, { section: 'flight', calculated: { formula: (leg) => `leg${leg}_hobbs_in - leg${leg}_hobbs_out`, format: 'decimal', precision: 1 } }],
  ['fuel_used', 'Fuel Used', 421.2, 435.6, { section: 'flight' }],
  ['fuel_remaining', 'Fuel Remaining', 436.5, 450.0, { section: 'flight' }],
  ['takeoffs_day', 'Takeoffs Day', 451.8, 465.3, { section: 'flight', x: [20.9, 34] }],
  ['takeoffs_night', 'Takeoffs Night', 451.8, 465.3, { section: 'flight', x: [40.6, 53] }],
  ['landings_day', 'Landings Day', 467.1, 480.6, { section: 'flight', x: [20.9, 34] }],
  ['landings_night', 'Landings Night', 467.1, 480.6, { section: 'flight', x: [40.6, 53] }],
  ['night_hours', 'Night Hours', 482.4, 496.8, { section: 'flight' }],
  ['ifr_hours', 'IFR Hours', 497.7, 512.1, { section: 'flight' }],
  [
    'approach_type',
    'Approach Type (P/N/V)',
    513.0,
    526.5,
    {
      section: 'flight',
      choice: { baseline: 524.7, multiple: true, legShift: { 7: -0.9, 8: -0.9 }, options: [['P', 15.9, OPTION_RY], ['N', 26.0, OPTION_RY], ['V', 36.6, OPTION_RY]] },
    },
  ],
  ['togw', 'TOGW', 528.3, 542.7, { section: 'flight' }],
  ['matogw', 'MATOGW', 543.6, 557.1, { section: 'flight' }],
  ['computed_cg', 'Computed CG', 558.9, 572.4, { section: 'flight' }],
  ['cg_fwd', 'CG Limit FWD', 574.2, 587.7, { section: 'flight', x: [1, 26] }],
  ['cg_aft', 'CG Limit AFT', 574.2, 587.7, { section: 'flight', x: [29.5, 53] }],
];

// Header / right-panel fields: [name, label, section, x0, x1, top, bottom, extra]
const HEADER = [
  ['tail', 'Aircraft N#', 'aircraft', 48.6, 117.0, 84.6, 99.0, { align: 'center', fontSize: 9, pickList: 'tails' }],
  ['airframe_hours_to_date', 'Airframe Hours - To Date', 'aircraft', 118.8, 171.9, 114.6, 129.6],
  ['airframe_hours_this_page', 'Airframe Hours - This Page', 'aircraft', 118.8, 171.9, 130.5, 144.9, { type: 'calculated', formula: 'SUM(leg*_flight_total)', format: 'decimal', precision: 1 }],
  ['airframe_hours_total', 'Airframe Hours - Total', 'aircraft', 118.8, 171.9, 145.8, 159.3, { type: 'calculated', formula: 'airframe_hours_to_date + airframe_hours_this_page', format: 'decimal', precision: 1 }],
  ['aircraft_landings_to_date', 'Aircraft Landings - To Date', 'aircraft', 172.8, 225.9, 114.6, 129.6],
  ['aircraft_landings_this_page', 'Aircraft Landings - This Page', 'aircraft', 172.8, 225.9, 130.5, 144.9, { type: 'calculated', formula: 'SUM(leg*_landings_day, leg*_landings_night)', format: 'decimal', precision: 0 }],
  ['aircraft_landings_total', 'Aircraft Landings - Total', 'aircraft', 172.8, 225.9, 145.8, 159.3, { type: 'calculated', formula: 'aircraft_landings_to_date + aircraft_landings_this_page', format: 'decimal', precision: 0 }],
  ['vor_date_of_check', 'VOR Ck - Date of Check', 'vor', 280.8, 441.0, 84.6, 99.0],
  ['vor_place', 'VOR Ck - Place', 'vor', 280.8, 358.0, 99.9, 114.3],
  ['vor_check_type', 'VOR Ck - Type', 'vor', 363.0, 441.0, 99.9, 114.3],
  ['vor_brg_error_1', 'VOR Ck - BRG Error #1', 'vor', 296.5, 358.5, 114.6, 129.6],
  ['vor_brg_error_2', 'VOR Ck - BRG Error #2', 'vor', 372.0, 441.0, 114.6, 129.6],
  ['vor_new_due_date', 'VOR Ck - New Due Date', 'vor', 280.8, 441.0, 130.5, 144.9],
  ['vor_due_date', 'VOR Ck - Due Date', 'vor', 280.8, 441.0, 145.8, 159.3],
  ['pic_holds', 'Holding - PIC Holds', 'holding', 496.8, 549.0, 84.6, 99.0],
  ['sic_holds', 'Holding - SIC Holds', 'holding', 496.8, 549.0, 99.9, 114.3],
  ['apu_to_date', 'APU - To Date', 'apu', 496.8, 549.0, 114.6, 129.6],
  ['apu_this_page', 'APU - This Page', 'apu', 496.8, 549.0, 130.5, 144.9],
  ['apu_total', 'APU - Total', 'apu', 496.8, 549.0, 145.8, 159.3, { type: 'calculated', formula: 'apu_to_date + apu_this_page', format: 'decimal', precision: 1 }],
  ['remarks', 'Remarks', 'remarks', 552.0, 745.5, 176.4, 388.8, { widget: 'multiline', lines: 14, fontSize: 8 }],
  // The printed Accepting block (signature 596-745 x 434-463, date 608-746 x 467-481) is left
  // blank on purpose: aircraft acceptance becomes its own Release form (see issue #29).
  ['return_signature', 'Returning - Signature', 'signoff', 596.0, 745.0, 525.0, 556.0, { widget: 'signature' }],
  ['return_date', 'Returning - Date', 'signoff', 608.0, 746.0, 558.9, 572.4],
  ['entered_by', 'Flight & Duty Info entered into computer by', 'signoff', 707.0, 746.0, 574.2, 589.5],
];

const fields = [];
for (const [name, label, section, x0, x1, top, bottom, extra = {}] of HEADER) {
  fields.push({
    name,
    label,
    type: extra.type || 'input',
    widget: extra.widget || 'text',
    source: 'overlay',
    section,
    page: 0,
    rect: rect(x0, x1, top, bottom),
    ...(extra.formula !== undefined ? { formula: extra.formula } : {}),
    ...(extra.format !== undefined ? { format: extra.format } : {}),
    ...(extra.precision !== undefined ? { precision: extra.precision } : {}),
    ...(extra.lines ? { lines: extra.lines } : {}),
    ...(extra.fontSize ? { fontSize: extra.fontSize } : {}),
    ...(extra.align ? { align: extra.align } : {}),
    ...(extra.pickList ? { pickList: extra.pickList } : {}),
  });
}

for (let leg = 1; leg <= LEG_COUNT; leg++) {
  const left = LEG_LEFT[leg - 1];
  for (const [row, label, top, bottom, extra] of LEG_ROWS) {
    const [dx0, dx1] = extra.x || [0, LEG_WIDTH];
    const calc = extra.calculated;
    const field = {
      name: `leg${leg}_${row}`,
      label: `Leg ${leg} - ${label}`,
      type: calc ? 'calculated' : 'input',
      widget: extra.choice ? 'choice' : extra.widget || 'text',
      source: 'overlay',
      section: extra.section,
      grid: { leg, row },
      page: 0,
      rect: rect(left + dx0, left + dx1, top, bottom),
      align: 'center',
      ...(extra.pickList ? { pickList: extra.pickList } : {}),
      ...(calc ? { formula: calc.formula(leg), format: calc.format, ...(calc.precision !== undefined ? { precision: calc.precision } : {}) } : {}),
    };
    if (extra.widget === 'integer') Object.assign(field, { min: extra.min, max: extra.max, fontSize: extra.fontSize });
    if (extra.circle) field.circle = { cx: r(left + extra.circle.dx), cy: glyphCy(extra.circle.baseline), rx: OPTION_RY, ry: OPTION_RY };
    if (extra.forcesZero) field.whenChecked = { [`leg${leg}_${extra.forcesZero}`]: '0' };
    if (extra.choice) {
      const shift = extra.choice.legShift?.[leg] || 0;
      if (extra.choice.multiple) field.multiple = true;
      field.options = extra.choice.options.map(([value, dx, rx]) => ({
        value,
        cx: r(left + dx + shift),
        cy: glyphCy(extra.choice.baseline),
        rx,
        ry: OPTION_RY,
      }));
    }
    fields.push(field);
  }
}

const def = {
  id: 'tech-log-form1',
  title: 'Tech Log - Form 1 (Challenger)',
  description: 'Aircraft times and cycles, duty times, personnel and up to 8 flight legs on one landscape page.',
  version: 2,
  template: 'template.pdf',
  templateSha256: createHash('sha256').update(readFileSync(new URL('../forms/tech-log-form1/template.pdf', import.meta.url))).digest('hex'),
  flatten: true,
  retainPdf: true,
  drafts: true,
  hooks: 'tech-log-form1',
  carryForward: {
    scopeField: 'tail',
    fields: {
      airframe_hours_to_date: 'airframe_hours_total',
      aircraft_landings_to_date: 'aircraft_landings_total',
      apu_to_date: 'apu_total',
    },
  },
  acroForm: {
    fieldCount: 0,
    note: 'Template has an /AcroForm dictionary with an empty /Fields array and no widget annotations; all fields are overlays measured from the printed grid.',
  },
  email: {
    subject: 'Tech Log Form 1 - {tail} - {serial} - {leg1_date}',
    body: 'Attached is Tech Log Form 1 {serial} for {tail}.',
    filename: 'tech-log-form1-{tail}-{serial}-{leg1_date}.pdf',
  },
  signing: {
    field: 'return_signature',
    requirePin: true,
    intent: 'I certify that the flight and aircraft times, cycles, and entries on this Tech Log Form 1 are accurate and complete, and I intend to execute this electronic signature.',
  },
  serial: {
    scopeField: 'tail',
    prefix: '{tail:3} ',
    padding: 6,
    startNumber: 1,
    // Top margin, right-aligned with the outer border of the grid.
    stamp: { page: 0, rect: [601.4, 562, 160, 24] },
  },
  grid: {
    legs: LEG_COUNT,
    rows: LEG_ROWS.map(([row, label, , , extra]) => ({ row, label, section: extra.section })),
  },
  sections: [
    { id: 'aircraft', title: 'Aircraft Times and Cycles' },
    { id: 'vor', title: 'VOR Op Check' },
    { id: 'holding', title: 'Holding' },
    { id: 'apu', title: 'APU' },
    { id: 'duty', title: 'Duty Times' },
    { id: 'personnel', title: 'Personnel' },
    { id: 'flight', title: 'Flight Information' },
    { id: 'remarks', title: 'Remarks' },
    { id: 'signoff', title: 'Return sign-off' },
  ],
  fields,
};

const out = new URL('../forms/tech-log-form1/form.json', import.meta.url);
// One field per line keeps the field list reviewable in diffs.
const { fields: _fields, ...head } = def;
const headJson = JSON.stringify(head, null, 2).replace(/\n}$/, '');
const fieldsJson = fields.map((f) => `    ${JSON.stringify(f)}`).join(',\n');
writeFileSync(out, `${headJson},\n  "fields": [\n${fieldsJson}\n  ]\n}\n`);
console.log(`wrote ${out.pathname} with ${fields.length} fields`);
