/**
 * Zero-dependency QR Code generator (Byte mode, Error Correction Level M, Versions 1–10)
 * emitting clean SVG data URLs compatible with strict CSP (`img-src 'self' data: blob:`).
 */

// [totalDataCodewords, ecCodewordsPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignCenters]
const VERSION_TABLE = [
  null,
  [16, 10, 1, 16, 0, 0, []],
  [28, 16, 1, 28, 0, 0, [6, 18]],
  [44, 26, 1, 44, 0, 0, [6, 22]],
  [64, 18, 2, 32, 0, 0, [6, 26]],
  [86, 24, 2, 43, 0, 0, [6, 30]],
  [108, 16, 4, 27, 0, 0, [6, 34]],
  [124, 18, 4, 31, 0, 0, [6, 22, 38]],
  [154, 22, 2, 38, 2, 39, [6, 24, 42]],
  [182, 22, 3, 36, 2, 37, [6, 26, 46]],
  [216, 26, 4, 43, 1, 44, [6, 28, 50]],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

function rsGeneratorPoly(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) {
      res[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return res;
}

function selectVersion(byteLen) {
  for (let v = 1; v < VERSION_TABLE.length; v++) {
    const dataCodewords = VERSION_TABLE[v][0];
    const countBits = v >= 10 ? 16 : 8;
    const totalBits = 4 + countBits + byteLen * 8;
    if (totalBits <= dataCodewords * 8) return v;
  }
  throw new Error(`QR payload too long (${byteLen} bytes)`);
}

function encodeCodewords(bytes, version) {
  const [totalData, ecLen, g1Blocks, g1Data, g2Blocks, g2Data] = VERSION_TABLE[version];
  const bitBuf = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bitBuf.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = totalData * 8;
  const term = Math.min(4, maxBits - bitBuf.length);
  pushBits(0, term);
  while (bitBuf.length % 8 !== 0) bitBuf.push(0);

  const data = [];
  for (let i = 0; i < bitBuf.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bitBuf[i + j];
    data.push(byte);
  }
  for (let i = 0; data.length < totalData; i++) {
    data.push(i % 2 === 0 ? 0xec : 0x11);
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let off = 0;
  for (let i = 0; i < g1Blocks; i++) {
    const blk = data.slice(off, off + g1Data);
    off += g1Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, ecLen));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const blk = data.slice(off, off + g2Data);
    off += g2Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, ecLen));
  }

  const out = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const ec of ecBlocks) out.push(ec[i]);
  }
  return out;
}

function bchFormatBits(ecBits, mask) {
  const data = (ecBits << 3) | mask;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if ((rem >>> (i + 12)) & 1) rem ^= 0x1f25 << i;
  }
  return (version << 12) | rem;
}

function createEmptyGrid(size) {
  return {
    size,
    modules: Array.from({ length: size }, () => new Uint8Array(size)),
    isFunc: Array.from({ length: size }, () => new Uint8Array(size)),
  };
}

function setFunc(grid, x, y, val) {
  if (x < 0 || y < 0 || x >= grid.size || y >= grid.size) return;
  grid.modules[y][x] = val ? 1 : 0;
  grid.isFunc[y][x] = 1;
}

function drawFinder(grid, cx, cy) {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      setFunc(grid, cx + dx, cy + dy, dist !== 2 && dist !== 4);
    }
  }
}

function drawAlignment(grid, cx, cy) {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      setFunc(grid, cx + dx, cy + dy, dist !== 1);
    }
  }
}

function drawFunctionPatterns(grid, version) {
  const size = grid.size;
  for (let i = 0; i < size; i++) {
    setFunc(grid, 6, i, i % 2 === 0);
    setFunc(grid, i, 6, i % 2 === 0);
  }
  drawFinder(grid, 3, 3);
  drawFinder(grid, size - 4, 3);
  drawFinder(grid, 3, size - 4);

  const centers = VERSION_TABLE[version][6];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) {
        continue;
      }
      drawAlignment(grid, centers[i], centers[j]);
    }
  }

  // Reserve format & dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(grid, 8, i, 0);
      setFunc(grid, i, 8, 0);
    }
    if (i < 8) {
      setFunc(grid, size - 1 - i, 8, 0);
      setFunc(grid, 8, size - 1 - i, 0);
    }
  }
  setFunc(grid, 8, size - 8, 1);

  if (version >= 7) {
    const bits = bchVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (bits >>> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(grid, a, b, bit);
      setFunc(grid, b, a, bit);
    }
  }
}

function placeCodewords(grid, codewords) {
  const size = grid.size;
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (grid.isFunc[y][x]) continue;
        const byteIdx = bitIdx >>> 3;
        const bit = byteIdx < codewords.length ? (codewords[byteIdx] >>> (7 - (bitIdx & 7))) & 1 : 0;
        grid.modules[y][x] = bit;
        bitIdx++;
      }
    }
    upward = !upward;
  }
}

function applyFormat(grid, mask) {
  const size = grid.size;
  const bits = bchFormatBits(0b00, mask); // EC level M = 00
  for (let i = 0; i < 15; i++) {
    const bit = (bits >>> i) & 1;
    if (i < 6) grid.modules[8][i] = bit;
    else if (i < 8) grid.modules[8][i + 1] = bit;
    else grid.modules[8][size - 15 + i] = bit;

    if (i < 8) grid.modules[size - 1 - i][8] = bit;
    else if (i < 9) grid.modules[15 - i][8] = bit;
    else grid.modules[14 - i][8] = bit;
  }
}

function maskBit(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return false;
  }
}

function cloneWithMask(base, mask) {
  const size = base.size;
  const modules = base.modules.map((row, y) => {
    const out = new Uint8Array(row);
    for (let x = 0; x < size; x++) {
      if (!base.isFunc[y][x] && maskBit(mask, x, y)) out[x] ^= 1;
    }
    return out;
  });
  const grid = { size, modules, isFunc: base.isFunc };
  applyFormat(grid, mask);
  return grid;
}

function penaltyScore(grid) {
  const size = grid.size;
  const m = grid.modules;
  let score = 0;

  // Rule 1: horizontal & vertical runs >= 5
  for (let y = 0; y < size; y++) {
    let runColor = m[y][0];
    let runLen = 1;
    for (let x = 1; x < size; x++) {
      if (m[y][x] === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = m[y][x];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let x = 0; x < size; x++) {
    let runColor = m[0][x];
    let runLen = 1;
    for (let y = 1; y < size; y++) {
      if (m[y][x] === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = m[y][x];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = m[y][x];
      if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) score += 3;
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns
  const matchFinderSeq = (arr, i) =>
    arr[i] === 1 && arr[i + 1] === 0 && arr[i + 2] === 1 && arr[i + 3] === 1 && arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x <= size - 11; x++) {
      if (
        (m[y][x] === 0 && m[y][x + 1] === 0 && m[y][x + 2] === 0 && m[y][x + 3] === 0 && matchFinderSeq(m[y], x + 4)) ||
        (matchFinderSeq(m[y], x) && m[y][x + 7] === 0 && m[y][x + 8] === 0 && m[y][x + 9] === 0 && m[y][x + 10] === 0)
      ) {
        score += 40;
      }
    }
  }
  for (let x = 0; x < size; x++) {
    for (let y = 0; y <= size - 11; y++) {
      const colMatch = (off) =>
        m[y + off][x] === 1 && m[y + off + 1][x] === 0 && m[y + off + 2][x] === 1 && m[y + off + 3][x] === 1 && m[y + off + 4][x] === 1 && m[y + off + 5][x] === 0 && m[y + off + 6][x] === 1;
      if (
        (m[y][x] === 0 && m[y + 1][x] === 0 && m[y + 2][x] === 0 && m[y + 3][x] === 0 && colMatch(4)) ||
        (colMatch(0) && m[y + 7][x] === 0 && m[y + 8][x] === 0 && m[y + 9][x] === 0 && m[y + 10][x] === 0)
      ) {
        score += 40;
      }
    }
  }

  // Rule 4: dark module balance
  let dark = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (m[y][x]) dark++;
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text ?? ''), 'utf8');
  const version = selectVersion(bytes.length);
  const size = version * 4 + 17;
  const codewords = encodeCodewords(bytes, version);

  const base = createEmptyGrid(size);
  drawFunctionPatterns(base, version);
  placeCodewords(base, codewords);

  let best = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = cloneWithMask(base, mask);
    const s = penaltyScore(candidate);
    if (s < bestScore) {
      bestScore = s;
      best = candidate;
    }
  }
  return { size, version, modules: best.modules };
}

export function qrToSvg(text, { margin = 4, scale = 4 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const dim = (size + margin * 2) * scale;
  let d = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (modules[y][x]) {
        d += `M${(x + margin) * scale},${(y + margin) * scale}h${scale}v${scale}h-${scale}z`;
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path d="${d}" fill="#0f172a"/>` +
    `</svg>`
  );
}

export function qrToDataUrl(text, opts) {
  const svg = qrToSvg(text, opts);
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
