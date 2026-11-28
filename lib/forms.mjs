// The lossless forms an RGBA image can be written in (palette, grey, grey+alpha, RGB, RGBA, with a tRNS colour key
// where one fits) and the PNG row filters, with the per-row filter heuristics this entry screens.
import { deflateSync } from 'node:zlib';

function words(rgba) {
  const a = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(a.buffer, a.byteOffset, a.length >>> 2);
}

/** What the image holds: all opaque? all grey? its colours (with counts and first appearance) when at most 256. */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = words(rgba);
  let opaque = true;
  let grey = true;
  const index = new Map();
  const list = [];
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = u32[i];
      const k = index.get(w);
      if (k === undefined) {
        if (list.length === 256) many = true;
        else {
          index.set(w, list.length);
          list.push({ word: w, rgba: [rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]], count: 1, first: i });
        }
      } else list[k].count++;
    }
  }
  return { opaque, grey, colours: many ? null : list };
}

/** The single fully transparent value that can stand in for an alpha channel through tRNS, or null. */
export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

export function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const n = rgba.length >>> 2;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  if (ct === 0) for (let i = 0, d = 0; i < n; i++, d += 4) out[i] = rgba[d];
  else if (ct === 4)
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    }
  else
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  return out;
}

const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

/**
 * Palette orders. Transparent entries always go first (so tRNS stays short); the rest by the named order:
 * 'count' (most used first), 'luminance', 'first' (order of first appearance in the image), 'adjacent' (a greedy
 * walk that puts colours which sit next to each other in the image next to each other in the palette).
 */
function orderColours(colours, order, rgba, width) {
  const transparent = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.first - y.first);
  const opaque = colours.filter((c) => c.rgba[3] === 255);
  let rest;
  if (order === 'count') rest = opaque.sort((x, y) => y.count - x.count || x.first - y.first);
  else if (order === 'luminance') rest = opaque.sort((x, y) => lum(x) - lum(y) || x.first - y.first);
  else if (order === 'first') rest = opaque.sort((x, y) => x.first - y.first);
  else rest = adjacentOrder(colours, opaque, rgba, width);
  return [...transparent, ...rest];
}

/** Greedy chain over the colour adjacency graph (horizontal and vertical neighbours), heaviest edges first. */
function adjacentOrder(colours, opaque, rgba, width) {
  const n = colours.length;
  const idx = new Map(colours.map((c, i) => [c.word, i]));
  const u32 = words(rgba);
  const W = new Float64Array(n * n);
  const px = u32.length;
  for (let i = 0; i < px; i++) {
    const a = idx.get(u32[i]);
    if (i % width) {
      const b = idx.get(u32[i - 1]);
      if (a !== b) {
        W[a * n + b]++;
        W[b * n + a]++;
      }
    }
    if (i >= width) {
      const b = idx.get(u32[i - width]);
      if (a !== b) {
        W[a * n + b]++;
        W[b * n + a]++;
      }
    }
  }
  const isOpaque = new Uint8Array(n);
  for (const c of opaque) isOpaque[idx.get(c.word)] = 1;
  // Start from the most used opaque colour; repeatedly append the unused colour most strongly tied to the chain's end.
  const used = new Uint8Array(n);
  const out = [];
  let cur = -1;
  let best = -1;
  for (let i = 0; i < n; i++) if (isOpaque[i] && (cur < 0 || colours[i].count > best)) (cur = i), (best = colours[i].count);
  while (cur >= 0) {
    used[cur] = 1;
    out.push(colours[cur]);
    let next = -1;
    let w = -1;
    for (let j = 0; j < n; j++) {
      if (used[j] || !isOpaque[j]) continue;
      const v = W[cur * n + j] * 1e9 + colours[j].count;
      if (v > w) (w = v), (next = j);
    }
    cur = next;
  }
  return out;
}

function paletteForm(rgba, width, colours, order) {
  const entries = orderColours(colours, order, rgba, width);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent ? Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]) : null;
  const u32 = words(rgba);
  const indices = new Uint8Array(u32.length);
  for (let i = 0; i < u32.length; i++) indices[i] = index.get(u32[i]);
  return { name: `palette-${order}`, colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** Every form worth trying for the image. */
export function formsOf(rgba, width) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours) for (const order of ['count', 'luminance', 'first', 'adjacent']) forms.push(paletteForm(rgba, width, colours, order));
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 255, 0, key & 255);
  }
  // A palette of a colour image beats its RGB form by far; only grey images try both.
  if (!colours || grey) forms.push({ name: `ct${ct}`, colourType: ct, bpp: [1, 0, 3, 0, 2, 0, 4][ct], samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

/** Filter one row: out[i] = cur[i] - predictor. */
export function filterRow(type, cur, prev, bpp, out, o) {
  const n = cur.length;
  switch (type) {
    case 0:
      out.set(cur, o);
      return;
    case 1:
      for (let i = 0; i < bpp; i++) out[o + i] = cur[i];
      for (let i = bpp; i < n; i++) out[o + i] = cur[i] - cur[i - bpp];
      return;
    case 2:
      if (!prev) out.set(cur, o);
      else for (let i = 0; i < n; i++) out[o + i] = cur[i] - prev[i];
      return;
    case 3:
      if (!prev) {
        for (let i = 0; i < bpp; i++) out[o + i] = cur[i];
        for (let i = bpp; i < n; i++) out[o + i] = cur[i] - (cur[i - bpp] >>> 1);
      } else {
        for (let i = 0; i < bpp; i++) out[o + i] = cur[i] - (prev[i] >>> 1);
        for (let i = bpp; i < n; i++) out[o + i] = cur[i] - ((cur[i - bpp] + prev[i]) >>> 1);
      }
      return;
    case 4:
      if (!prev) {
        for (let i = 0; i < bpp; i++) out[o + i] = cur[i];
        for (let i = bpp; i < n; i++) out[o + i] = cur[i] - cur[i - bpp];
      } else {
        for (let i = 0; i < bpp; i++) out[o + i] = cur[i] - prev[i];
        for (let i = bpp; i < n; i++) {
          const a = cur[i - bpp];
          const b = prev[i];
          const c = prev[i - bpp];
          const pa = b > c ? b - c : c - b;
          const pb = a > c ? a - c : c - a;
          const p2 = a + b - c - c;
          const pc = p2 < 0 ? -p2 : p2;
          out[o + i] = cur[i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
        }
      }
  }
}

/** Raw (filtered) data for a per-row list of filter types. */
export function applyFilters(samples, width, height, bpp, types) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    raw[at] = types[y];
    filterRow(types[y], samples.subarray(y * stride, (y + 1) * stride), y ? samples.subarray((y - 1) * stride, y * stride) : null, bpp, raw, at + 1);
  }
  return raw;
}

/** Each of the five filters applied to every row: rows[t] is the filtered image under filter t (no filter bytes). */
function allFiltered(samples, width, height, bpp) {
  const stride = width * bpp;
  const rows = [];
  for (let t = 0; t < 5; t++) {
    const buf = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) filterRow(t, samples.subarray(y * stride, (y + 1) * stride), y ? samples.subarray((y - 1) * stride, y * stride) : null, bpp, buf, y * stride);
    rows.push(buf);
  }
  return rows;
}

const LOG2 = (() => {
  const t = new Float64Array(65536 * 4 + 1);
  for (let i = 1; i < t.length; i++) t[i] = Math.log2(i);
  return t;
})();

/**
 * Per-row filter choices by several heuristics. Returns {name: types[]}.
 *  - minsum: the smallest sum of |signed byte| (PNG spec's heuristic)
 *  - entropy: the smallest order-0 entropy of the row alone
 *  - global: rows chosen to minimise cost under the image-wide byte statistics of the previous choice, iterated
 *  - brute: each filter compressed by zlib after the preceding 32 KiB of chosen data; the smallest kept
 */
export function filterChoices(samples, width, height, bpp, { brute = true, bruteLevel = 4 } = {}) {
  const stride = width * bpp;
  const F = allFiltered(samples, width, height, bpp);
  const out = {};
  for (let t = 0; t < 5; t++) out[`f${t}`] = new Uint8Array(height).fill(t);

  const minsum = new Uint8Array(height);
  const entropy = new Uint8Array(height);
  const hist = new Uint32Array(256);
  for (let y = 0; y < height; y++) {
    let bestS = Infinity;
    let bestE = Infinity;
    for (let t = 0; t < 5; t++) {
      const r = F[t];
      let s = 0;
      hist.fill(0);
      for (let i = y * stride, e = i + stride; i < e; i++) {
        const v = r[i];
        s += v < 128 ? v : 256 - v;
        hist[v]++;
      }
      let ent = 0;
      for (let v = 0; v < 256; v++) if (hist[v]) ent -= hist[v] * (LOG2[hist[v]] - LOG2[stride]);
      if (s < bestS) (bestS = s), (minsum[y] = t);
      if (ent < bestE) (bestE = ent), (entropy[y] = t);
    }
  }
  out.minsum = minsum;
  out.entropy = entropy;

  // global: iterate costs from the whole image's byte statistics.
  let types = minsum.slice();
  for (let it = 0; it < 3; it++) {
    const h = new Float64Array(256).fill(0.5);
    for (let y = 0; y < height; y++) {
      const r = F[types[y]];
      for (let i = y * stride, e = i + stride; i < e; i++) h[r[i]]++;
    }
    let total = 0;
    for (let v = 0; v < 256; v++) total += h[v];
    const cost = new Float64Array(256);
    for (let v = 0; v < 256; v++) cost[v] = -Math.log2(h[v] / total);
    const next = new Uint8Array(height);
    for (let y = 0; y < height; y++) {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const r = F[t];
        let c = 0;
        for (let i = y * stride, e = i + stride; i < e; i++) c += cost[r[i]];
        if (c < best) (best = c), (next[y] = t);
      }
    }
    types = next;
  }
  out.global = types;

  if (brute) {
    const CONTEXT = 32768;
    const raw = new Uint8Array(height * (stride + 1));
    const trial = new Uint8Array(stride + 1);
    const bt = new Uint8Array(height);
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      const dict = raw.subarray(Math.max(0, at - CONTEXT), at);
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        trial[0] = t;
        trial.set(F[t].subarray(y * stride, (y + 1) * stride), 1);
        const opts = dict.length ? { level: bruteLevel, memLevel: 9, dictionary: dict } : { level: bruteLevel, memLevel: 9 };
        const c = deflateSync(trial, opts).length;
        if (c < best) (best = c), (bt[y] = t);
      }
      raw[at] = bt[y];
      raw.set(F[bt[y]].subarray(y * stride, (y + 1) * stride), at + 1);
    }
    out.brute = bt;
  }
  return out;
}
