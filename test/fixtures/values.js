// Fake people and aircraft only. Never put real crew, passenger or tail data here.
import { deflateSync } from 'node:zlib';

/** Build a small valid PNG (transparent background, a dark zig-zag stroke) as a data URL. */
export function fakeSignaturePng(width = 120, height = 30) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 4; // grayscale + alpha
  const stride = width * 2 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let x = 0; x < width; x++) {
    const phase = x % 20;
    const yc = Math.round(4 + ((phase < 10 ? phase : 20 - phase) / 10) * (height - 9));
    for (let y = yc; y < yc + 3; y++) raw[y * stride + 1 + x * 2 + 1] = 255;
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

/** CDC Attachment A values (fake), in the shape the cdc-attachment-a handler validates. */
export const cdcValues = () => ({
  tail: 'N123AB',
  date: '2026-11-03',
  depAirport: 'MYNN',
  arrAirport: 'KPBI',
  role: 'Passenger',
  printedName: 'Jane Testpassenger',
  option: 'self',
  behalfOf: '',
  signDate: '2026-11-03',
  affirm: true,
  signature: fakeSignaturePng(),
});

export const form1Values = () => ({
  tail: 'N123AB',
  airframe_hours_to_date: '4521.3',
  aircraft_landings_to_date: '3110',
  vor_date_of_check: '2026-10-20',
  vor_place: 'KTEB',
  vor_check_type: 'VOT',
  vor_brg_error_1: '+1',
  vor_brg_error_2: '-2',
  pic_holds: '2026-09-14',
  apu_to_date: '1802.4',
  remarks: 'Fake remarks for testing only. Left pack valve cycled normally after reset. '.repeat(3),
  return_signature: fakeSignaturePng(),
  return_date: '2026-11-03',
  leg1_date: '2026-11-03',
  leg1_duty_start: '06:30',
  leg1_duty_stop: '15:45',
  leg1_regulation: '135',
  leg1_pic: 'A. Testpilot',
  leg1_sic: 'B. Samplecopilot',
  leg1_pf: 'P',
  leg1_pax_count: '4',
  leg1_origin: 'KTEB',
  leg1_destination: 'KPBI',
  leg1_block_out: '08:02',
  leg1_block_in: '10:41',
  leg1_hobbs_out: '4521.3',
  leg1_hobbs_in: '4523.8',
  leg1_fuel_used: '5200',
  leg1_fuel_remaining: '6100',
  leg1_takeoffs_day: '1',
  leg1_landings_day: '1',
  leg1_approach_type: 'V',
  leg1_togw: '43100',
  leg1_matogw: '47600',
  leg1_computed_cg: '28.4',
  leg1_cg_fwd: '19.0',
  leg1_cg_aft: '35.0',
  leg8_origin: 'KPBI',
  leg8_destination: 'KTEB',
  leg8_regulation: '91',
  leg8_pf: 'S',
  leg8_cargo_only: true,
  leg8_approach_type: 'P N',
  leg8_takeoffs_night: '1',
  leg8_landings_night: '1',
});
