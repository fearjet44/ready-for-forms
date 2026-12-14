import { crc32, deflateSync } from 'node:zlib';

const SIZE = 180;
let cached = null;
let cachedIco = null;

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/**
 * The iPad home-screen icon (apple-touch-icon), drawn in code so the repo carries no image
 * binary: a navy tile with a white signature stroke over a signing line.
 */
export function appIconPng() {
  if (cached) return cached;
  const px = Buffer.alloc(SIZE * SIZE * 3);
  const set = (x, y, [r, g, b]) => {
    if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
    const i = (y * SIZE + x) * 3;
    px[i] = r;
    px[i + 1] = g;
    px[i + 2] = b;
  };
  const navy = [0x14, 0x20, 0x33];
  const white = [0xff, 0xff, 0xff];
  const blue = [0x6d, 0x93, 0xff];
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) set(x, y, navy);
  const dot = (cx, cy, r, color) => {
    for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) if (x * x + y * y <= r * r) set(Math.round(cx + x), Math.round(cy + y), color);
  };
  for (let t = 0; t <= 1; t += 0.0015) {
    const x = 34 + t * 112;
    const y = 92 - Math.sin(t * Math.PI * 3) * 22 * (1 - t * 0.4) - t * 8;
    dot(x, y, 4, white);
  }
  for (let x = 30; x <= 150; x++) dot(x, 128, 2, blue);

  const raw = Buffer.alloc((SIZE * 3 + 1) * SIZE);
  for (let y = 0; y < SIZE; y++) px.copy(raw, y * (SIZE * 3 + 1) + 1, y * SIZE * 3, (y + 1) * SIZE * 3);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // truecolor RGB
  cached = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return cached;
}

/**
 * Standard ICO wrapper embedding the generated PNG icon so browsers requesting
 * `/favicon.ico` get a valid 200 image/x-icon response without committing binary assets.
 */
export function appFaviconIco() {
  if (cachedIco) return cachedIco;
  const png = appIconPng();
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(1, 4); // count: 1 image
  header[6] = SIZE < 256 ? SIZE : 0; // width
  header[7] = SIZE < 256 ? SIZE : 0; // height
  header[8] = 0; // color palette
  header[9] = 0; // reserved
  header.writeUInt16LE(1, 10); // color planes
  header.writeUInt16LE(32, 12); // bits per pixel
  header.writeUInt32LE(png.length, 14); // image bytes length
  header.writeUInt32LE(22, 18); // offset of image data
  cachedIco = Buffer.concat([header, png]);
  return cachedIco;
}
