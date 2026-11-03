// Ported from AB-Jets/cdc-attestation scripts/sample.js: dry-run CDC samples with FAKE data into OUT_DIR
// (default ./out). Sends nothing. Draws a synthetic squiggle signature.
import zlib from 'node:zlib';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { deliver, parseEmails } from '../src/mail/deliver.js';
import { sample } from '../test/cdc-attachment-a/fixtures.js';

function squigglePng(w = 600, h = 150) {
  const px = Buffer.alloc(w * h * 4); // transparent RGBA
  for (let x = 20; x < w - 20; x++) {
    const y = Math.round(h / 2 + 40 * Math.sin(x / 25) * Math.cos(x / 90));
    for (let dy = -2; dy <= 2; dy++) px[((y + dy) * w + x) * 4 + 3] = 255;
  }
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const crcT = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
  });
  const crc = (b) => {
    let c = -1;
    for (const v of b) c = crcT[(c ^ v) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
  const chunk = (t, d) => {
    const l = Buffer.alloc(4);
    l.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([l, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return 'data:image/png;base64,' + png.toString('base64');
}

const cfg = loadConfig({ DRY_RUN: '1', OUT_DIR: process.env.OUT_DIR });
const form = loadRegistry(cfg.formsDir).get('cdc-attachment-a');
const signature = squigglePng();
for (const extra of [
  { printedName: 'Sample Crewmember' },
  { printedName: 'Sample Guardian', option: 'behalf', behalfOf: 'Sample Minor', tail: '', date: '', depAirport: '', arrAirport: '', role: 'Passenger' },
]) {
  const { to, ...values } = { ...sample(), ...extra, signature };
  const v = form.handler.validate(form, values);
  if (!v.ok) throw new Error(v.errors.join());
  const pdf = await form.handler.buildPdf(form, v.data);
  console.log(await deliver(cfg, { ...form.handler.message(form, v.data), to: parseEmails(to) }, pdf));
}
