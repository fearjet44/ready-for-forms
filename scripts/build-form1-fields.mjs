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

// Leg-grid rows: [row id, label, top, bottom, extra]
const LEG_ROWS = [
  ['date', 'Date', 161.1, 174.6, { section: 'duty' }],
  ['duty_stop', 'Duty Stop', 175.5, 190.8, { section: 'duty' }],
  ['duty_start', 'Duty Start', 191.7, 206.1, { section: 'duty' }],
  ['duty_total', 'Duty Total Time', 207.0, 220.3, { section: 'duty' }],
  ['regulation', 'Regulation (91/135)', 222.3, 235.8, { section: 'personnel', choice: [['91', 18.1], ['135', 36.1]] }],
  ['pic', 'PIC', 237.6, 252.0, { section: 'personnel' }],
  ['sic', 'SIC', 252.9, 267.3, { section: 'personnel' }],
  ['pf', 'Pilot Flying (P/S)', 268.2, 282.6, { section: 'personnel', choice: [['P', 18.6], ['S', 35.7]], cyOffset: 2.7 }],
  ['pax_cargo_count', '# Pax/Cargo', 283.5, 297.0, { section: 'personnel', x: [17.5, 35] }],
  ['pax_cargo_type', 'Pax or Cargo (P/C)', 283.5, 297.0, { section: 'personnel', choice: [['P', 14.2], ['C', 43.1]], cyOffset: 1.8 }],
  ['origin', 'Origin', 298.8, 313.2, { section: 'flight' }],
  ['destination', 'Destination', 314.1, 328.5, { section: 'flight' }],
  ['block_in', 'Block IN', 329.4, 343.8, { section: 'flight' }],
  ['block_out', 'Block OUT', 344.7, 359.1, { section: 'flight' }],
  ['block_total', 'Total Block', 360.0, 373.5, { section: 'flight' }],
  ['hobbs_in', 'Hobbs IN', 375.3, 388.8, { section: 'flight' }],
  ['hobbs_out', 'Hobbs OUT', 390.6, 405.0, { section: 'flight' }],
  ['flight_total', 'Total Flight', 405.9, 420.3, { section: 'flight' }],
  ['fuel_used', 'Fuel Used', 421.2, 435.6, { section: 'flight' }],
  ['fuel_remaining', 'Fuel Remaining', 436.5, 450.0, { section: 'flight' }],
  ['takeoffs_day', 'Takeoffs Day', 451.8, 465.3, { section: 'flight', x: [20.9, 34] }],
  ['takeoffs_night', 'Takeoffs Night', 451.8, 465.3, { section: 'flight', x: [40.6, 53] }],
  ['landings_day', 'Landings Day', 467.1, 480.6, { section: 'flight', x: [20.9, 34] }],
  ['landings_night', 'Landings Night', 467.1, 480.6, { section: 'flight', x: [40.6, 53] }],
  ['night_hours', 'Night Hours', 482.4, 496.8, { section: 'flight' }],
  ['ifr_hours', 'IFR Hours', 497.7, 512.1, { section: 'flight' }],
  ['approach_type', 'Approach Type (P/N/V)', 513.0, 526.5, { section: 'flight', choice: [['P', 16.7], ['N', 26.8], ['V', 37.4]] }],
  ['togw', 'TOGW', 528.3, 542.7, { section: 'flight' }],
  ['matogw', 'MATOGW', 543.6, 557.1, { section: 'flight' }],
  ['computed_cg', 'Computed CG', 558.9, 572.4, { section: 'flight' }],
  ['cg_fwd', 'CG Limit FWD', 574.2, 587.7, { section: 'flight', x: [1, 26] }],
  ['cg_aft', 'CG Limit AFT', 574.2, 587.7, { section: 'flight', x: [29.5, 53] }],
];

// Header / right-panel fields: [name, label, section, x0, x1, top, bottom, extra]
const HEADER = [
  ['tail', 'Aircraft N#', 'aircraft', 48.6, 117.0, 84.6, 99.0, { align: 'center', fontSize: 9 }],
  ['airframe_hours_to_date', 'Airframe Hours - To Date', 'aircraft', 118.8, 171.9, 114.6, 129.6],
  ['airframe_hours_this_page', 'Airframe Hours - This Page', 'aircraft', 118.8, 171.9, 130.5, 144.9],
  ['airframe_hours_total', 'Airframe Hours - Total', 'aircraft', 118.8, 171.9, 145.8, 159.3],
  ['aircraft_landings_to_date', 'Aircraft Landings - To Date', 'aircraft', 172.8, 225.9, 114.6, 129.6],
  ['aircraft_landings_this_page', 'Aircraft Landings - This Page', 'aircraft', 172.8, 225.9, 130.5, 144.9],
  ['aircraft_landings_total', 'Aircraft Landings - Total', 'aircraft', 172.8, 225.9, 145.8, 159.3],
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
  ['apu_total', 'APU - Total', 'apu', 496.8, 549.0, 145.8, 159.3],
  ['remarks', 'Remarks', 'remarks', 552.0, 745.5, 176.4, 388.8, { widget: 'multiline', lines: 14, fontSize: 8 }],
  ['accept_signature', 'Accepting - Signature', 'signoff', 596.0, 745.0, 434.0, 463.0, { fontSize: 10 }],
  ['accept_date', 'Accepting - Date', 'signoff', 608.0, 746.0, 467.1, 480.6],
  ['return_signature', 'Returning - Signature', 'signoff', 596.0, 745.0, 525.0, 556.0, { fontSize: 10 }],
  ['return_date', 'Returning - Date', 'signoff', 608.0, 746.0, 558.9, 572.4],
  ['entered_by', 'Flight & Duty Info entered into computer by', 'signoff', 707.0, 746.0, 574.2, 589.5],
];

const fields = [];
for (const [name, label, section, x0, x1, top, bottom, extra = {}] of HEADER) {
  fields.push({
    name,
    label,
    type: 'input',
    widget: extra.widget || 'text',
    source: 'overlay',
    section,
    page: 0,
    rect: rect(x0, x1, top, bottom),
    ...(extra.lines ? { lines: extra.lines } : {}),
    ...(extra.fontSize ? { fontSize: extra.fontSize } : {}),
    ...(extra.align ? { align: extra.align } : {}),
  });
}

for (let leg = 1; leg <= LEG_COUNT; leg++) {
  const left = LEG_LEFT[leg - 1];
  for (const [row, label, top, bottom, extra] of LEG_ROWS) {
    const [dx0, dx1] = extra.x || [0, LEG_WIDTH];
    const field = {
      name: `leg${leg}_${row}`,
      label: `Leg ${leg} - ${label}`,
      type: 'input',
      widget: extra.choice ? 'choice' : 'text',
      source: 'overlay',
      section: extra.section,
      grid: { leg, row },
      page: 0,
      rect: rect(left + dx0, left + dx1, top, bottom),
      align: 'center',
    };
    if (extra.choice) {
      const cy = PAGE_HEIGHT - (top + bottom) / 2 + (extra.cyOffset || 0);
      field.options = extra.choice.map(([value, dx]) => ({
        value,
        cx: r(left + dx),
        cy: r(cy),
        rx: value.length > 1 ? 8.5 : 5,
        ry: 5,
      }));
    }
    fields.push(field);
  }
}

const def = {
  id: 'tech-log-form1',
  title: 'Tech Log - Form 1 (Challenger)',
  description: 'Aircraft times and cycles, duty times, personnel and up to 8 flight legs on one landscape page.',
  version: 1,
  template: 'template.pdf',
  templateSha256: createHash('sha256').update(readFileSync(new URL('../forms/tech-log-form1/template.pdf', import.meta.url))).digest('hex'),
  flatten: false,
  acroForm: {
    fieldCount: 0,
    note: 'Template has an /AcroForm dictionary with an empty /Fields array and no widget annotations; all fields are overlays measured from the printed grid.',
  },
  email: {
    subject: 'Tech Log Form 1 - {tail} - {leg1_date}',
    body: 'Attached is Tech Log Form 1 for {tail}.',
    filename: 'tech-log-form1-{tail}-{leg1_date}.pdf',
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
    { id: 'signoff', title: 'Accept / Return' },
  ],
  fields,
};

const out = new URL('../forms/tech-log-form1/form.json', import.meta.url);
// One field per line keeps the 281-field file reviewable in diffs.
const { fields: _fields, ...head } = def;
const headJson = JSON.stringify(head, null, 2).replace(/\n}$/, '');
const fieldsJson = fields.map((f) => `    ${JSON.stringify(f)}`).join(',\n');
writeFileSync(out, `${headJson},\n  "fields": [\n${fieldsJson}\n  ]\n}\n`);
console.log(`wrote ${out.pathname} with ${fields.length} fields`);
