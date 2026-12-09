// Generate the clean US Letter portrait AcroForm template for Aircraft Release & Acceptance.
// Usage: node scripts/build-release-template.mjs
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const OUT = path.resolve('forms/aircraft-release/template.pdf');
const W = 612;
const H = 792;
const M = 36;
const CONTENT_W = W - M * 2; // 540 pt

const NAVY = rgb(0.08, 0.16, 0.30);
const BORDER = rgb(0.55, 0.60, 0.68);
const LIGHT_BG = rgb(0.95, 0.96, 0.98);
const WHITE = rgb(1, 1, 1);
const TEXT = rgb(0.10, 0.12, 0.16);
const MUTED = rgb(0.35, 0.40, 0.48);

const doc = await PDFDocument.create();
const page = doc.addPage([W, H]);
const font = await doc.embedFont(StandardFonts.Helvetica);
const bold = await doc.embedFont(StandardFonts.HelveticaBold);
const form = doc.getForm();

// Header banner (y = 708..768)
page.drawRectangle({ x: M, y: 708, width: CONTENT_W, height: 60, color: NAVY });
page.drawText('AIRCRAFT RELEASE & ACCEPTANCE', { x: M + 14, y: 742, size: 15, font: bold, color: WHITE });
page.drawText('Flight Release & Airworthiness Acceptance — Linked to Tech Log Form 1', {
  x: M + 14,
  y: 724,
  size: 8.5,
  font,
  color: rgb(0.82, 0.87, 0.95),
});
// White background behind serial stamp [448, 728, 128, 22]
page.drawRectangle({ x: 446, y: 726, width: 132, height: 26, color: WHITE });

let y = 696;

function sectionHeader(title) {
  y -= 18;
  page.drawRectangle({ x: M, y, width: CONTENT_W, height: 18, color: LIGHT_BG, borderColor: BORDER, borderWidth: 0.75 });
  page.drawText(title, { x: M + 8, y: y + 5, size: 9, font: bold, color: NAVY });
  y -= 4;
}

function textBox(name, x, topY, w, h, label, { multiline = false } = {}) {
  page.drawText(label, { x, y: topY - 10, size: 7.5, font: bold, color: MUTED });
  const fieldY = topY - 13 - h;
  page.drawRectangle({ x, y: fieldY, width: w, height: h, borderColor: BORDER, borderWidth: 0.75, color: WHITE });
  const tf = form.createTextField(name);
  if (multiline) tf.enableMultiline();
  tf.addToPage(page, { x: x + 2, y: fieldY + 1, width: w - 4, height: h - 2, borderWidth: 0 });
  tf.setFontSize(multiline ? 9 : 10);
}

function checkRow(name, x, topY, label) {
  const boxSize = 11;
  const cbY = topY - boxSize;
  page.drawRectangle({ x, y: cbY, width: boxSize, height: boxSize, borderColor: BORDER, borderWidth: 0.85, color: WHITE });
  const cb = form.createCheckBox(name);
  cb.addToPage(page, { x, y: cbY, width: boxSize, height: boxSize, borderWidth: 0 });
  page.drawText(label, { x: x + 17, y: cbY + 2.5, size: 8.5, font, color: TEXT });
}

// Section 1: Flight & Crew Assignment
sectionHeader('1. FLIGHT & CREW ASSIGNMENT');
const col3 = (CONTENT_W - 20) / 3; // ~173.33
textBox('tail', M, y, col3, 20, 'AIRCRAFT TAIL #');
textBox('flight_date', M + col3 + 10, y, col3, 20, 'FLIGHT DATE (YYYY-MM-DD)');
textBox('regulation', M + (col3 + 10) * 2, y, col3, 20, 'OPERATION (91 / 135)');
y -= 38;

textBox('trip_number', M, y, col3, 20, 'TRIP / DISPATCH #');
textBox('origin', M + col3 + 10, y, col3, 20, 'ORIGIN (ICAO)');
textBox('destination', M + (col3 + 10) * 2, y, col3, 20, 'DESTINATION (ICAO)');
y -= 38;

textBox('pic', M, y, col3, 20, 'PIC');
textBox('sic', M + col3 + 10, y, col3, 20, 'SIC');
textBox('dispatcher', M + (col3 + 10) * 2, y, col3, 20, 'RELEASED BY (DISPATCH / MX)');
y -= 42;

// Section 2: Airworthiness, Discrepancy & MEL Review
sectionHeader('2. AIRWORTHINESS, DISCREPANCY & MEL REVIEW');
y -= 4;
const half = CONTENT_W / 2;
checkRow('discrepancies_reviewed', M + 4, y, 'Aircraft logbook & open discrepancies reviewed');
checkRow('mel_reviewed', M + half, y, 'Open MEL / CDL deferrals & limitations reviewed');
y -= 18;
checkRow('weather_notams_reviewed', M + 4, y, 'Weather, NOTAMs & TFRs reviewed for route');
checkRow('weight_balance_verified', M + half, y, 'Weight & balance and performance verified');
y -= 10;

textBox('open_mel_items', M, y, CONTENT_W, 48, 'OPEN MEL / DEFERRED ITEMS & OPERATIONAL LIMITATIONS (OR "NONE")', { multiline: true });
y -= 66;

// Section 3: Fuel & Servicing
sectionHeader('3. FUEL & SERVICING');
const col4 = (CONTENT_W - 30) / 4; // 127.5
textBox('fuel_on_board', M, y, col4, 20, 'FUEL ON BOARD (LBS)');
textBox('fuel_required', M + col4 + 10, y, col4, 20, 'FUEL REQUIRED (LBS)');
textBox('fuel_added', M + (col4 + 10) * 2, y, col4, 20, 'FUEL ADDED (GAL / LBS)');
textBox('anti_ice_fluid', M + (col4 + 10) * 3, y, col4, 20, 'DE-ICE / ANTI-ICE');
y -= 42;

// Section 4: Release Notes & Remarks
sectionHeader('4. RELEASE NOTES & REMARKS');
textBox('remarks', M, y, CONTENT_W, 56, 'REMARKS / SPECIAL INSTRUCTIONS', { multiline: true });
y -= 76;

// Section 5: Pilot Acceptance
sectionHeader('5. PILOT IN COMMAND ACCEPTANCE');
y -= 14;
page.drawText('I have reviewed the flight release, aircraft airworthiness status, open discrepancies/MEL items, weather, and', {
  x: M + 4,
  y,
  size: 8.5,
  font,
  color: TEXT,
});
y -= 12;
page.drawText('performance calculations, and I accept this aircraft as airworthy for the planned flight.', {
  x: M + 4,
  y,
  size: 8.5,
  font,
  color: TEXT,
});
y -= 10;

textBox('accept_signature', M, y, 360, 48, 'PIC ACCEPTANCE SIGNATURE');
textBox('accept_date', M + 372, y, CONTENT_W - 372, 22, 'ACCEPTANCE DATE');

page.drawText('Ready 4 Forms · Aircraft Release & Acceptance (v1) · Shares lockstep serial with Tech Log Form 1', {
  x: M,
  y: 24,
  size: 7.5,
  font,
  color: MUTED,
});

doc.setTitle('Aircraft Release & Acceptance');
doc.setProducer('Ready 4 Forms');
const bytes = Buffer.from(await doc.save());
mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, bytes);
const sha256 = createHash('sha256').update(bytes).digest('hex');
console.log(`Generated ${OUT} (${bytes.length} bytes, sha256=${sha256})`);
