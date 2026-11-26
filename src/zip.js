import { crc32, deflateRawSync } from 'node:zlib';

const UTF8_FLAG = 0x0800;
const MAX_ENTRIES = 0xffff;
const MAX_BYTES = 0xffffffff;

function dosDateTime(d) {
  const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2);
  const date = ((Math.max(d.getUTCFullYear(), 1980) - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  return { time, date };
}

/**
 * Minimal streaming ZIP writer (deflate or store, UTF-8 names, no ZIP64). `file()` returns the
 * bytes for one entry, so a caller can write each entry as it is produced and keep only one
 * file in memory; `end()` returns the central directory.
 */
export function createZipWriter() {
  const central = [];
  let offset = 0;

  return {
    file(name, data, mtime = new Date()) {
      if (central.length >= MAX_ENTRIES) throw new Error('Too many ZIP entries');
      const raw = Buffer.from(data);
      const deflated = deflateRawSync(raw);
      const stored = deflated.length >= raw.length;
      const body = stored ? raw : deflated;
      if (raw.length > MAX_BYTES || offset + body.length > MAX_BYTES) throw new Error('ZIP too large');
      const nameBytes = Buffer.from(name, 'utf8');
      const { time, date } = dosDateTime(mtime);
      const crc = crc32(raw);
      const method = stored ? 0 : 8;

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(UTF8_FLAG, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(raw.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      local.writeUInt16LE(0, 28);

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(UTF8_FLAG, 8);
      cd.writeUInt16LE(method, 10);
      cd.writeUInt16LE(time, 12);
      cd.writeUInt16LE(date, 14);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(body.length, 20);
      cd.writeUInt32LE(raw.length, 24);
      cd.writeUInt16LE(nameBytes.length, 28);
      cd.writeUInt32LE(offset, 42);
      central.push(Buffer.concat([cd, nameBytes]));

      const chunk = Buffer.concat([local, nameBytes, body]);
      offset += chunk.length;
      return chunk;
    },

    end() {
      const dir = Buffer.concat(central);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(central.length, 8);
      eocd.writeUInt16LE(central.length, 10);
      eocd.writeUInt32LE(dir.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([dir, eocd]);
    },
  };
}
