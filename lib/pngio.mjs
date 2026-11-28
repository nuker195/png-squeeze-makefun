// PNG reading and writing: just what this entry needs. The input is an 8-bit RGBA PNG (any filters, one zlib stream);
// the output is assembled from chunks with their CRC-32s.
import { inflateSync } from 'node:zlib';

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(bytes, start = 0, end = bytes.length, seed = 0) {
  let c = ~seed;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

export function adler32(bytes) {
  let a = 1;
  let b = 0;
  const n = bytes.length;
  for (let i = 0; i < n; ) {
    const end = Math.min(n, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

/** Undo one row's PNG filter in place: `cur` holds the filtered row, `prev` the previous decoded row or null. */
function unfilterRow(type, cur, prev, bpp) {
  const n = cur.length;
  switch (type) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) cur[i] = (cur[i] + cur[i - bpp]) & 255;
      return;
    case 2:
      if (prev) for (let i = 0; i < n; i++) cur[i] = (cur[i] + prev[i]) & 255;
      return;
    case 3:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev ? prev[i] : 0;
        cur[i] = (cur[i] + ((a + b) >>> 1)) & 255;
      }
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev ? prev[i] : 0;
        const c = prev && i >= bpp ? prev[i - bpp] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        cur[i] = (cur[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      return;
    default:
      throw new Error(`bad filter type ${type}`);
  }
}

/** Read an 8-bit, non-interlaced RGBA (colour type 6) PNG: {width, height, rgba}. */
export function readRgbaPng(file) {
  for (let i = 0; i < 8; i++) if (file[i] !== SIG[i]) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (pos < file.length) {
    const len = be32(file, pos);
    const type = String.fromCharCode(file[pos + 4], file[pos + 5], file[pos + 6], file[pos + 7]);
    const data = file.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = be32(data, 0);
      height = be32(data, 4);
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) throw new Error('expected 8-bit RGBA, not interlaced');
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const z = Buffer.concat(idat);
  const raw = inflateSync(z);
  const stride = width * 4;
  const rgba = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const cur = rgba.subarray(y * stride, (y + 1) * stride);
    cur.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    unfilterRow(raw[y * (stride + 1)], cur, y ? rgba.subarray((y - 1) * stride, y * stride) : null, 4);
  }
  return { width, height, rgba };
}

/** A PNG file from [type, data] chunks. */
export function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  out.set(SIG, 0);
  let pos = 8;
  for (const [type, d] of chunks) {
    const n = d.length;
    out[pos] = n >>> 24;
    out[pos + 1] = (n >>> 16) & 255;
    out[pos + 2] = (n >>> 8) & 255;
    out[pos + 3] = n & 255;
    for (let i = 0; i < 4; i++) out[pos + 4 + i] = type.charCodeAt(i);
    out.set(d, pos + 8);
    const c = crc32(out, pos + 4, pos + 8 + n);
    out[pos + 8 + n] = c >>> 24;
    out[pos + 9 + n] = (c >>> 16) & 255;
    out[pos + 10 + n] = (c >>> 8) & 255;
    out[pos + 11 + n] = c & 255;
    pos += 12 + n;
  }
  return out;
}

export function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  d[0] = width >>> 24;
  d[1] = (width >>> 16) & 255;
  d[2] = (width >>> 8) & 255;
  d[3] = width & 255;
  d[4] = height >>> 24;
  d[5] = (height >>> 16) & 255;
  d[6] = (height >>> 8) & 255;
  d[7] = height & 255;
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** The PNG of a form (colourType, plte, trns) whose IDAT holds `zlib`. */
export function encodePng(width, height, form, zlib) {
  const chunks = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
