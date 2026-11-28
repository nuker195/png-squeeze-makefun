// An optimal-parsing deflate encoder (RFC 1951) with a zlib wrapper (RFC 1950), written for this entry.
//
//   - matches: a binary-tree match finder (hash3 + hash4 heads, one binary tree of suffixes per hash4 bucket, as in
//     LZMA's BT4 / libdeflate's bt_matchfinder), which gives every position its matches in increasing length, each at
//     its nearest distance; all of them are cached once and reused by every pass;
//   - parsing: a shortest-path pass over the cached matches under a cost model (bits per symbol from the previous
//     pass's statistics), iterated, keeping the cheapest parse by exact block size;
//   - blocks: the parse is split into blocks where separate Huffman codes pay for their headers (recursive split
//     search over the symbol stream), and each block is then optimised again under its own statistics;
//   - codes: length-limited Huffman codes by package-merge, the dynamic header's code-length run-length coding
//     chosen among all 8 uses of codes 16, 17 and 18, and a run-friendly variant of the counts tried too.
// Everything is deterministic: the work done depends on the input alone.

import { adler32 } from './pngio.mjs';

const MAX_LEN = 258;
const WSIZE = 32768;
const WMASK = WSIZE - 1;
const INIT = -0x40000000;

// ---- static tables ----
const LEN_SYM = new Uint16Array(MAX_LEN + 1);
const LEN_EXTRA = new Uint8Array(MAX_LEN + 1);
const LEN_EXTRA_VAL = new Uint16Array(MAX_LEN + 1);
const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
for (let s = 0; s < 29; s++) {
  const hi = s === 28 ? 258 : s === 27 ? 257 : LBASE[s + 1] - 1;
  for (let l = LBASE[s]; l <= hi && l <= MAX_LEN; l++) {
    LEN_SYM[l] = 257 + s;
    LEN_EXTRA[l] = LEXT[s];
    LEN_EXTRA_VAL[l] = l - LBASE[s];
  }
}
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const DIST_SYM = new Uint8Array(WSIZE + 1);
for (let s = 0; s < 30; s++) {
  const hi = s === 29 ? WSIZE : DBASE[s + 1] - 1;
  for (let d = DBASE[s]; d <= hi; d++) DIST_SYM[d] = s;
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// ---- match finding ----

/**
 * Every position's matches, in increasing length, each at the nearest distance found for it: entries of position i
 * are packed[start[i] .. start[i+1]) as (len << 16) | dist. Where a match reaches `nice`, the positions it covers are
 * stepped over (inserted into the trees, but given no matches), as their best choice is to stay inside it.
 */
export function findMatches(data, n, { nice = 258, depth = 64, skipDepth = depth } = {}) {
  const H3B = 15;
  const H4B = 16;
  const h3 = new Int32Array(1 << H3B).fill(INIT);
  const h4 = new Int32Array(1 << H4B).fill(INIT);
  const child = new Int32Array(2 * WSIZE).fill(INIT);
  const start = new Int32Array(n + 1);
  let cap = Math.max(1024, n * 2);
  let packed = new Uint32Array(cap);
  let m = 0;
  const pad = new Uint8Array(n + 8);
  pad.set(data.subarray(0, n));
  const d = pad;
  let i = 0;
  while (i < n) {
    start[i] = m;
    const remaining = n - i;
    if (remaining < 4) {
      i++;
      continue;
    }
    if (m + 300 > cap) {
      cap = Math.ceil(cap * 1.5) + 1024;
      const p2 = new Uint32Array(cap);
      p2.set(packed.subarray(0, m));
      packed = p2;
    }
    const maxLen = remaining < MAX_LEN ? remaining : MAX_LEN;
    const niceLen = nice < maxLen ? nice : maxLen;
    const cutoff = i - WSIZE;
    const seq3 = d[i] | (d[i + 1] << 8) | (d[i + 2] << 16);
    const seq4 = (seq3 | (d[i + 3] << 24)) >>> 0;
    const hash3 = Math.imul(seq3, 0x1e35a7bd) >>> (32 - H3B);
    const hash4 = Math.imul(seq4, 0x1e35a7bd) >>> (32 - H4B);
    let bestLen = 2;
    const c3 = h3[hash3];
    h3[hash3] = i;
    if (c3 > cutoff && d[c3] === d[i] && d[c3 + 1] === d[i + 1] && d[c3 + 2] === d[i + 2]) {
      packed[m++] = (3 << 16) | (i - c3);
      bestLen = 3;
    }
    let cur = h4[hash4];
    h4[hash4] = i;
    let ltSlot = 2 * (i & WMASK);
    let gtSlot = ltSlot + 1;
    if (cur <= cutoff) {
      child[ltSlot] = INIT;
      child[gtSlot] = INIT;
      i++;
      continue;
    }
    let bestLt = 0;
    let bestGt = 0;
    let len = 0;
    let left = depth;
    let reached = 0;
    for (;;) {
      if (d[cur + len] === d[i + len]) {
        len++;
        while (len < maxLen && d[cur + len] === d[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          packed[m++] = (len << 16) | (i - cur);
          if (len >= niceLen) {
            const cs = 2 * (cur & WMASK);
            child[ltSlot] = child[cs];
            child[gtSlot] = child[cs + 1];
            reached = len;
            break;
          }
        }
      }
      if (d[cur + len] < d[i + len] || len === maxLen) {
        child[ltSlot] = cur;
        ltSlot = 2 * (cur & WMASK) + 1;
        cur = child[ltSlot];
        bestLt = len;
        if (bestGt < len) len = bestGt;
      } else {
        child[gtSlot] = cur;
        gtSlot = 2 * (cur & WMASK);
        cur = child[gtSlot];
        bestGt = len;
        if (bestLt < len) len = bestLt;
      }
      if (cur <= cutoff || --left === 0) {
        child[ltSlot] = INIT;
        child[gtSlot] = INIT;
        break;
      }
    }
    i++;
    if (reached >= nice) {
      // Step over the positions inside the long match: keep the trees up to date, record nothing.
      const end = i - 1 + reached;
      while (i < end && i < n) {
        start[i] = m;
        skipInsert(d, i, n, h3, h4, child, nice, skipDepth, H3B, H4B);
        i++;
      }
    }
  }
  start[n] = m;
  return { start, packed: packed.subarray(0, m) };
}

function skipInsert(d, i, n, h3, h4, child, nice, depth, H3B, H4B) {
  const remaining = n - i;
  if (remaining < 4) return;
  const maxLen = remaining < MAX_LEN ? remaining : MAX_LEN;
  const niceLen = nice < maxLen ? nice : maxLen;
  const cutoff = i - WSIZE;
  const seq3 = d[i] | (d[i + 1] << 8) | (d[i + 2] << 16);
  const seq4 = (seq3 | (d[i + 3] << 24)) >>> 0;
  h3[Math.imul(seq3, 0x1e35a7bd) >>> (32 - H3B)] = i;
  const hash4 = Math.imul(seq4, 0x1e35a7bd) >>> (32 - H4B);
  let cur = h4[hash4];
  h4[hash4] = i;
  let ltSlot = 2 * (i & WMASK);
  let gtSlot = ltSlot + 1;
  if (cur <= cutoff) {
    child[ltSlot] = INIT;
    child[gtSlot] = INIT;
    return;
  }
  let bestLt = 0;
  let bestGt = 0;
  let len = 0;
  let left = depth;
  for (;;) {
    if (d[cur + len] === d[i + len]) {
      len++;
      while (len < maxLen && d[cur + len] === d[i + len]) len++;
      if (len >= niceLen) {
        const cs = 2 * (cur & WMASK);
        child[ltSlot] = child[cs];
        child[gtSlot] = child[cs + 1];
        return;
      }
    }
    if (d[cur + len] < d[i + len]) {
      child[ltSlot] = cur;
      ltSlot = 2 * (cur & WMASK) + 1;
      cur = child[ltSlot];
      bestLt = len;
      if (bestGt < len) len = bestGt;
    } else {
      child[gtSlot] = cur;
      gtSlot = 2 * (cur & WMASK);
      cur = child[gtSlot];
      bestGt = len;
      if (bestLt < len) len = bestLt;
    }
    if (cur <= cutoff || --left === 0) {
      child[ltSlot] = INIT;
      child[gtSlot] = INIT;
      return;
    }
  }
}

// ---- Huffman codes ----

/** Length-limited Huffman code lengths by package-merge. `lengths` (out) gets a length for every symbol, 0 if unused. */
export function huffmanLengths(freqs, nsym, maxBits, lengths) {
  lengths.fill(0, 0, nsym);
  const syms = [];
  for (let s = 0; s < nsym; s++) if (freqs[s] > 0) syms.push(s);
  const m = syms.length;
  if (m === 0) return;
  if (m === 1) {
    lengths[syms[0]] = 1;
    return;
  }
  syms.sort((a, b) => freqs[a] - freqs[b] || a - b);
  // Nodes: leaves 0..m-1, then packages. weight, left, right (left = -1 for a leaf).
  const W = [];
  const Lc = [];
  const Rc = [];
  for (let k = 0; k < m; k++) {
    W.push(freqs[syms[k]]);
    Lc.push(-1);
    Rc.push(k);
  }
  let prev = null;
  for (let level = 0; level < maxBits; level++) {
    const list = [];
    let a = 0;
    let b = 0;
    const pk = [];
    if (prev) {
      for (let k = 0; k + 1 < prev.length; k += 2) {
        W.push(W[prev[k]] + W[prev[k + 1]]);
        Lc.push(prev[k]);
        Rc.push(prev[k + 1]);
        pk.push(W.length - 1);
      }
    }
    while (a < m || b < pk.length) {
      if (b >= pk.length || (a < m && W[a] <= W[pk[b]])) list.push(a++);
      else list.push(pk[b++]);
    }
    prev = list;
  }
  const count = new Int32Array(m);
  const stack = [];
  for (let k = 0; k < 2 * m - 2; k++) stack.push(prev[k]);
  while (stack.length) {
    const x = stack.pop();
    if (Lc[x] === -1) count[Rc[x]]++;
    else {
      stack.push(Lc[x]);
      stack.push(Rc[x]);
    }
  }
  for (let k = 0; k < m; k++) lengths[syms[k]] = count[k];
}

/** Canonical codes, bit-reversed for LSB-first output. */
function codesOf(lengths, nsym) {
  const blCount = new Uint16Array(16);
  for (let s = 0; s < nsym; s++) blCount[lengths[s]]++;
  blCount[0] = 0;
  const next = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Uint16Array(nsym);
  for (let s = 0; s < nsym; s++) {
    const l = lengths[s];
    if (!l) continue;
    let c = next[l]++;
    let r = 0;
    for (let k = 0; k < l; k++) {
      r = (r << 1) | (c & 1);
      c >>= 1;
    }
    codes[s] = r;
  }
  return codes;
}

/** zopfli's trick: smooth the counts so the code lengths come out in runs the header codes cheaply. */
function rleFriendly(counts, length) {
  const c = Array.from(counts.subarray(0, length));
  let len = length;
  while (len > 0 && c[len - 1] === 0) len--;
  if (len === 0) return Int32Array.from(c);
  const good = new Uint8Array(len);
  let symbol = c[0];
  let stride = 0;
  for (let i = 0; i < len + 1; i++) {
    if (i === len || c[i] !== symbol) {
      if ((symbol === 0 && stride >= 5) || (symbol !== 0 && stride >= 7)) for (let k = 0; k < stride; k++) good[i - k - 1] = 1;
      stride = 1;
      if (i !== len) symbol = c[i];
    } else stride++;
  }
  stride = 0;
  let limit = c[0];
  let sum = 0;
  for (let i = 0; i < len + 1; i++) {
    if (i === len || good[i] || Math.abs(c[i] - limit) >= 4) {
      if (stride >= 4 || (stride >= 3 && sum === 0)) {
        let v = Math.floor((sum + Math.floor(stride / 2)) / stride);
        if (v < 1) v = 1;
        if (sum === 0) v = 0;
        for (let k = 0; k < stride; k++) c[i - k - 1] = v;
      }
      stride = 0;
      sum = 0;
      if (i < len - 3) limit = Math.floor((c[i] + c[i + 1] + c[i + 2] + c[i + 3] + 2) / 4);
      else if (i < len) limit = c[i];
      else limit = 0;
    }
    stride++;
    if (i !== len) sum += c[i];
  }
  const out = new Int32Array(length);
  for (let i = 0; i < length; i++) out[i] = c[i];
  for (let i = 0; i < length; i++) if (counts[i] > 0 && out[i] === 0) out[i] = 1;
  return out;
}

// ---- dynamic header ----

/** The run-length coded code lengths of a header: {syms, extras, bits}, the cheapest of the 8 uses of 16/17/18. */
function headerOf(llLen, hlit, dLen, hdist) {
  const all = new Uint8Array(hlit + hdist);
  all.set(llLen.subarray(0, hlit), 0);
  all.set(dLen.subarray(0, hdist), hlit);
  let best = null;
  for (let mode = 0; mode < 8; mode++) {
    const use16 = mode & 1;
    const use17 = mode & 2;
    const use18 = mode & 4;
    const syms = [];
    const extras = [];
    const N = all.length;
    for (let i = 0; i < N; ) {
      const v = all[i];
      let run = 1;
      while (i + run < N && all[i + run] === v) run++;
      let left = run;
      if (v === 0 && (use17 || use18)) {
        while (left >= 3) {
          if (left >= 11 && use18) {
            const r = Math.min(left, 138);
            syms.push(18);
            extras.push(r - 11);
            left -= r;
          } else if (use17) {
            const r = Math.min(left, 10);
            syms.push(17);
            extras.push(r - 3);
            left -= r;
          } else break;
        }
      } else if (v !== 0 && use16 && run >= 4) {
        syms.push(v);
        extras.push(0);
        left--;
        while (left >= 3) {
          const r = Math.min(left, 6);
          syms.push(16);
          extras.push(r - 3);
          left -= r;
        }
      }
      while (left > 0) {
        syms.push(v);
        extras.push(0);
        left--;
      }
      i += run;
    }
    const f = new Uint32Array(19);
    for (const s of syms) f[s]++;
    const cl = new Uint8Array(19);
    huffmanLengths(f, 19, 7, cl);
    let hclen = 19;
    while (hclen > 4 && cl[CL_ORDER[hclen - 1]] === 0) hclen--;
    let bits = 14 + 3 * hclen;
    for (let s = 0; s < 19; s++) bits += f[s] * cl[s];
    bits += f[16] * 2 + f[17] * 3 + f[18] * 7;
    if (!best || bits < best.bits) best = { syms, extras, cl, hclen, bits };
  }
  return best;
}

// ---- symbol statistics and block costs ----

function trimmed(len, min, nsym) {
  let n = nsym;
  while (n > min && len[n - 1] === 0) n--;
  return n;
}

/** Huffman lengths for a block's counts (with the run-friendly variant tried), and the block's exact size in bits. */
function blockCodes(ll, dc) {
  const llc = ll.slice();
  llc[256] = 1;
  let dcc = dc;
  let any = false;
  for (let s = 0; s < 30; s++) if (dc[s]) any = true;
  if (!any) {
    dcc = new Uint32Array(30);
    dcc[0] = 1;
    dcc[1] = 1;
  }
  let best = null;
  for (let variant = 0; variant < 2; variant++) {
    const a = variant ? rleFriendly(llc, 286) : llc;
    const b = variant ? rleFriendly(dcc, 30) : dcc;
    const llLen = new Uint8Array(286);
    const dLen = new Uint8Array(30);
    huffmanLengths(a, 286, 15, llLen);
    huffmanLengths(b, 30, 15, dLen);
    if (!any) {
      dLen.fill(0);
      dLen[0] = 1;
      dLen[1] = 1;
    } else {
      // A lone distance code gets a partner, as some decoders want two.
      let used = 0;
      for (let s = 0; s < 30; s++) if (dLen[s]) used++;
      if (used === 1) {
        if (dLen[0]) dLen[1] = 1;
        else dLen[0] = 1;
      }
    }
    const hlit = trimmed(llLen, 257, 286);
    const hdist = trimmed(dLen, 1, 30);
    const header = headerOf(llLen, hlit, dLen, hdist);
    let bits = 3 + header.bits;
    for (let s = 0; s < 286; s++) if (llc[s]) bits += llc[s] * (llLen[s] + (s > 256 ? LEXT[s - 257] : 0));
    for (let s = 0; s < 30; s++) if (dc[s]) bits += dc[s] * (dLen[s] + DEXT[s]);
    if (!best || bits < best.bits) best = { llLen, dLen, hlit, hdist, header, bits };
  }
  return best;
}

/** Symbol counts of seq[a, b). */
function countsOf(seq, a, b) {
  const ll = new Uint32Array(286);
  const dc = new Uint32Array(30);
  const { lit, dist } = seq;
  for (let k = a; k < b; k++) {
    const dd = dist[k];
    if (dd === 0) ll[lit[k]]++;
    else {
      ll[LEN_SYM[lit[k]]]++;
      dc[DIST_SYM[dd]]++;
    }
  }
  return { ll, dc };
}

// ---- optimal parsing ----

/** Bits per literal/length symbol and per distance symbol from counts (entropy, zero counts priced as one). */
function costsFromCounts(ll, dc) {
  const litCost = new Float64Array(286);
  const distSymCost = new Float64Array(30);
  let t = 1;
  for (let s = 0; s < 286; s++) t += ll[s];
  const lt = Math.log2(t);
  for (let s = 0; s < 286; s++) litCost[s] = ll[s] ? lt - Math.log2(ll[s]) : lt + 1;
  let td = 0;
  for (let s = 0; s < 30; s++) td += dc[s];
  const ld = Math.log2(Math.max(1, td));
  for (let s = 0; s < 30; s++) distSymCost[s] = dc[s] ? ld - Math.log2(dc[s]) : ld + 1;
  return model(litCost, distSymCost);
}

function model(litCost, distSymCost) {
  const lenCost = new Float64Array(MAX_LEN + 1);
  for (let l = 3; l <= MAX_LEN; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_EXTRA[l];
  const dsc = new Float64Array(30);
  for (let s = 0; s < 30; s++) dsc[s] = distSymCost[s] + DEXT[s];
  return { litCost, lenCost, dsc };
}

/** The cheapest parse of data[a, b) under a cost model, over the cached matches. Appends to out (lit, dist). */
function shortestPath(data, a, b, matches, cm, scratch, out) {
  const { start, packed } = matches;
  const n = b - a;
  const cost = scratch.cost;
  const fromLen = scratch.len;
  const fromDist = scratch.dist;
  cost[0] = 0;
  for (let j = 1; j <= n; j++) cost[j] = 1e300;
  const { litCost, lenCost, dsc } = cm;
  for (let j = 0; j < n; j++) {
    const i = a + j;
    const c = cost[j];
    const cl = c + litCost[data[i]];
    if (cl < cost[j + 1]) {
      cost[j + 1] = cl;
      fromLen[j + 1] = 1;
    }
    const e = start[i + 1];
    let k = start[i];
    if (k === e) continue;
    const limit = n - j;
    let prevLen = 2;
    for (; k < e; k++) {
      const p = packed[k];
      let len = p >>> 16;
      const dist = p & 0xffff;
      if (len > limit) len = limit;
      if (len <= prevLen) break;
      const base = c + dsc[DIST_SYM[dist]];
      for (let L = prevLen + 1; L <= len; L++) {
        const v = base + lenCost[L];
        if (v < cost[j + L]) {
          cost[j + L] = v;
          fromLen[j + L] = L;
          fromDist[j + L] = dist;
        }
      }
      prevLen = len;
    }
  }
  // Walk back.
  const stackLen = scratch.stackLen;
  const stackDist = scratch.stackDist;
  let sp = 0;
  for (let j = n; j > 0; ) {
    const L = fromLen[j];
    if (L === 1) {
      stackLen[sp] = data[a + j - 1];
      stackDist[sp] = 0;
      j--;
    } else {
      stackLen[sp] = L;
      stackDist[sp] = fromDist[j];
      j -= L;
    }
    sp++;
  }
  out.ensure(sp);
  for (let k = sp - 1; k >= 0; k--) {
    out.lit[out.n] = stackLen[k];
    out.dist[out.n] = stackDist[k];
    out.n++;
  }
}

class Seq {
  constructor(cap) {
    this.lit = new Uint16Array(cap);
    this.dist = new Uint16Array(cap);
    this.n = 0;
  }
  ensure(extra) {
    if (this.n + extra <= this.lit.length) return;
    const cap = Math.max(this.n + extra, this.lit.length * 2);
    const l = new Uint16Array(cap);
    const d = new Uint16Array(cap);
    l.set(this.lit.subarray(0, this.n));
    d.set(this.dist.subarray(0, this.n));
    this.lit = l;
    this.dist = d;
  }
}

/** A greedy parse (longest match at each position, one step of lazy look-ahead) to seed the cost model. */
function greedy(data, a, b, matches, out) {
  const { start, packed } = matches;
  const longest = (i) => {
    const s = start[i];
    const e = start[i + 1];
    if (s === e) return 0;
    let len = packed[e - 1] >>> 16;
    if (len > b - i) len = b - i;
    return len >= 3 ? len : 0;
  };
  let i = a;
  out.ensure(b - a);
  while (i < b) {
    const len = longest(i);
    if (len >= 3 && longest(i + 1) <= len) {
      // the longest entry's distance (clamped lengths keep their distance)
      out.lit[out.n] = len;
      out.dist[out.n] = packed[start[i + 1] - 1] & 0xffff;
      out.n++;
      i += len;
    } else {
      out.lit[out.n] = data[i];
      out.dist[out.n] = 0;
      out.n++;
      i++;
    }
  }
}

// ---- block splitting over a parse ----

/** Prefix histograms every STEP symbols, so a range's counts cost at most 2*STEP symbol reads. */
const STEP = 512;
function checkpoints(seq) {
  const nck = Math.floor(seq.n / STEP) + 1;
  const ll = new Uint32Array(nck * 286);
  const dc = new Uint32Array(nck * 30);
  const rl = new Uint32Array(286);
  const rd = new Uint32Array(30);
  for (let c = 0; c < nck; c++) {
    if (c > 0) {
      for (let k = (c - 1) * STEP; k < c * STEP; k++) {
        const dd = seq.dist[k];
        if (dd === 0) rl[seq.lit[k]]++;
        else {
          rl[LEN_SYM[seq.lit[k]]]++;
          rd[DIST_SYM[dd]]++;
        }
      }
    }
    ll.set(rl, c * 286);
    dc.set(rd, c * 30);
  }
  return { ll, dc };
}

function rangeCounts(seq, ck, a, b) {
  const ll = new Uint32Array(286);
  const dc = new Uint32Array(30);
  const ca = Math.ceil(a / STEP);
  const cb = Math.floor(b / STEP);
  if (ca < cb) {
    for (let s = 0; s < 286; s++) ll[s] = ck.ll[cb * 286 + s] - ck.ll[ca * 286 + s];
    for (let s = 0; s < 30; s++) dc[s] = ck.dc[cb * 30 + s] - ck.dc[ca * 30 + s];
    addRange(seq, a, ca * STEP, ll, dc);
    addRange(seq, cb * STEP, b, ll, dc);
  } else addRange(seq, a, b, ll, dc);
  return { ll, dc };
}

function addRange(seq, a, b, ll, dc) {
  for (let k = a; k < b; k++) {
    const dd = seq.dist[k];
    if (dd === 0) ll[seq.lit[k]]++;
    else {
      ll[LEN_SYM[seq.lit[k]]]++;
      dc[DIST_SYM[dd]]++;
    }
  }
}

/** Estimated block bits for seq[a, b): a fast approximation (Huffman lengths without the run-friendly variant). */
function estimateBits(seq, ck, a, b) {
  const { ll, dc } = rangeCounts(seq, ck, a, b);
  ll[256] = 1;
  const llLen = new Uint8Array(286);
  const dLen = new Uint8Array(30);
  huffmanLengths(ll, 286, 15, llLen);
  let any = false;
  for (let s = 0; s < 30; s++) if (dc[s]) any = true;
  if (any) huffmanLengths(dc, 30, 15, dLen);
  else (dLen[0] = 1), (dLen[1] = 1);
  const hlit = trimmed(llLen, 257, 286);
  const hdist = trimmed(dLen, 1, 30);
  let bits = 3 + headerOf(llLen, hlit, dLen, hdist).bits;
  for (let s = 0; s < 286; s++) if (ll[s]) bits += ll[s] * (llLen[s] + (s > 256 ? LEXT[s - 257] : 0));
  for (let s = 0; s < 30; s++) if (dc[s]) bits += dc[s] * (dLen[s] + DEXT[s]);
  return bits;
}

/** zopfli-style search for the split point of seq[a, b) minimising the two halves' cost. */
function bestSplit(seq, ck, a, b) {
  let lo = a + 1;
  let hi = b;
  const NUM = 9;
  let bestPos = a + 1;
  let bestCost = Infinity;
  if (b - a <= 1024) {
    // small range: step through it coarsely
    for (let p = a + 1; p < b; p += Math.max(1, ((b - a) / 64) | 0)) {
      const c = estimateBits(seq, ck, a, p) + estimateBits(seq, ck, p, b);
      if (c < bestCost) (bestCost = c), (bestPos = p);
    }
    return { pos: bestPos, cost: bestCost };
  }
  let lastBest = Infinity;
  for (;;) {
    if (hi - lo <= NUM) break;
    const p = [];
    const vals = [];
    for (let k = 0; k < NUM; k++) {
      const pos = lo + Math.floor(((hi - lo) * (k + 1)) / (NUM + 1));
      p.push(pos);
      vals.push(estimateBits(seq, ck, a, pos) + estimateBits(seq, ck, pos, b));
    }
    let bk = 0;
    for (let k = 1; k < NUM; k++) if (vals[k] < vals[bk]) bk = k;
    if (vals[bk] > lastBest) break;
    lastBest = vals[bk];
    if (vals[bk] < bestCost) (bestCost = vals[bk]), (bestPos = p[bk]);
    lo = bk === 0 ? lo : p[bk - 1];
    hi = bk === NUM - 1 ? hi : p[bk + 1];
  }
  return { pos: bestPos, cost: bestCost };
}

/** Split points (symbol indices) of the parse, recursively, while a split saves bits; at most maxBlocks blocks. */
function splitPoints(seq, maxBlocks) {
  const ck = checkpoints(seq);
  const points = [];
  const done = new Set();
  let a = 0;
  let b = seq.n;
  for (;;) {
    if (b - a < 64) done.add(a);
    else {
      const { pos, cost } = bestSplit(seq, ck, a, b);
      const orig = estimateBits(seq, ck, a, b);
      if (cost >= orig - 64 || pos <= a || pos >= b) done.add(a);
      else {
        points.push(pos);
        points.sort((x, y) => x - y);
      }
    }
    if (points.length + 1 >= maxBlocks) break;
    // largest undone block
    const bounds = [0, ...points, seq.n];
    let best = -1;
    let bestLen = 0;
    for (let k = 0; k + 1 < bounds.length; k++) {
      if (done.has(bounds[k])) continue;
      const l = bounds[k + 1] - bounds[k];
      if (l > bestLen) (bestLen = l), (best = k);
    }
    if (best < 0) break;
    a = bounds[best];
    b = bounds[best + 1];
  }
  return points;
}

// ---- output ----

class Bits {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.acc = 0;
    this.cnt = 0;
  }
  put(v, n) {
    this.acc |= v << this.cnt;
    this.cnt += n;
    while (this.cnt >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 255;
      this.acc >>>= 8;
      this.cnt -= 8;
    }
  }
  grow() {
    const b = new Uint8Array(this.buf.length * 2);
    b.set(this.buf);
    this.buf = b;
  }
  flush() {
    if (this.cnt > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 255;
    }
    this.acc = 0;
    this.cnt = 0;
    return this.buf.subarray(0, this.pos);
  }
}

function writeBlock(bw, seq, a, b, codes, final) {
  const { llLen, dLen, hlit, hdist, header } = codes;
  bw.put(final ? 1 : 0, 1);
  bw.put(2, 2);
  bw.put(hlit - 257, 5);
  bw.put(hdist - 1, 5);
  bw.put(header.hclen - 4, 4);
  for (let k = 0; k < header.hclen; k++) bw.put(header.cl[CL_ORDER[k]], 3);
  const clCodes = codesOf(header.cl, 19);
  for (let k = 0; k < header.syms.length; k++) {
    const s = header.syms[k];
    bw.put(clCodes[s], header.cl[s]);
    if (s === 16) bw.put(header.extras[k], 2);
    else if (s === 17) bw.put(header.extras[k], 3);
    else if (s === 18) bw.put(header.extras[k], 7);
  }
  const llCodes = codesOf(llLen, 286);
  const dCodes = codesOf(dLen, 30);
  const { lit, dist } = seq;
  for (let k = a; k < b; k++) {
    const dd = dist[k];
    if (dd === 0) bw.put(llCodes[lit[k]], llLen[lit[k]]);
    else {
      const L = lit[k];
      const s = LEN_SYM[L];
      bw.put(llCodes[s], llLen[s]);
      if (LEN_EXTRA[L]) bw.put(LEN_EXTRA_VAL[L], LEN_EXTRA[L]);
      const ds = DIST_SYM[dd];
      bw.put(dCodes[ds], dLen[ds]);
      if (DEXT[ds]) bw.put(dd - DBASE[ds], DEXT[ds]);
    }
  }
  bw.put(llCodes[256], llLen[256]);
}

// ---- driver ----

/**
 * Compress `data` as a zlib stream. Options: nice and depth (match finder), passes (global optimisation passes),
 * blockPasses (per-block passes after splitting), maxBlocks.
 */
export function zlibOptimal(data, opts = {}) {
  const { nice = 258, depth = 64, skipDepth = depth, passes = 4, blockPasses = 4, maxBlocks = 24 } = opts;
  const n = data.length;
  const PROF = !!process.env.DEFLATE_PROF;
  let tp = performance.now();
  const lap = (what) => {
    if (!PROF) return;
    const t = performance.now();
    console.error('  ' + what, ((t - tp) / 1000).toFixed(3));
    tp = t;
  };
  const matches = findMatches(data, n, { nice, depth, skipDepth });
  if (PROF) {
    let pos = 0, work = 0;
    for (let i = 0; i < n; i++) if (matches.start[i + 1] > matches.start[i]) { pos++; work += matches.packed[matches.start[i + 1] - 1] >>> 16; }
    console.error('  positions with matches', pos, 'of', n, 'entries', matches.packed.length, 'dp work', work);
  }
  lap('matches');
  const scratch = {
    cost: new Float64Array(n + 1),
    len: new Uint16Array(n + 1),
    dist: new Uint16Array(n + 1),
    stackLen: new Uint16Array(n + 1),
    stackDist: new Uint16Array(n + 1),
  };
  // Seed with a greedy parse, then iterate the shortest path under the whole input's statistics.
  let seq = new Seq(Math.max(1024, n >> 2));
  greedy(data, 0, n, matches, seq);
  let bestSeq = seq;
  let bestBits = blockCodes(...Object.values(countsOf(seq, 0, seq.n))).bits;
  for (let p = 0; p < passes; p++) {
    const { ll, dc } = countsOf(seq, 0, seq.n);
    const cm = costsFromCounts(ll, dc);
    const next = new Seq(Math.max(1024, seq.n + 16));
    shortestPath(data, 0, n, matches, cm, scratch, next);
    const bits = blockCodes(...Object.values(countsOf(next, 0, next.n))).bits;
    seq = next;
    if (bits < bestBits) (bestBits = bits), (bestSeq = next);
  }
  seq = bestSeq;
  lap('global passes');
  // Split, then re-optimise each block under its own statistics.
  const points = maxBlocks > 1 ? splitPoints(seq, maxBlocks) : [];
  // Byte positions of the split points.
  const bytePos = [];
  {
    let pos = 0;
    let k = 0;
    for (const sp of points) {
      for (; k < sp; k++) pos += seq.dist[k] ? seq.lit[k] : 1;
      bytePos.push(pos);
    }
  }
  const bounds = [0, ...bytePos, n];
  lap('split ' + bounds.length);
  const outSeq = new Seq(seq.n + 1024);
  const blocks = [];
  let symPos = 0;
  for (let bi = 0; bi + 1 < bounds.length; bi++) {
    const a = bounds[bi];
    const b = bounds[bi + 1];
    // Start from the global parse's symbols for this block.
    const startSym = symPos;
    let pos = a;
    while (pos < b) {
      pos += seq.dist[symPos] ? seq.lit[symPos] : 1;
      symPos++;
    }
    let cur = new Seq(symPos - startSym + 16);
    cur.lit.set(seq.lit.subarray(startSym, symPos));
    cur.dist.set(seq.dist.subarray(startSym, symPos));
    cur.n = symPos - startSym;
    let best = cur;
    let bestCodes = blockCodes(...Object.values(countsOf(cur, 0, cur.n)));
    for (let p = 0; p < blockPasses; p++) {
      const { ll, dc } = countsOf(cur, 0, cur.n);
      const cm = costsFromCounts(ll, dc);
      const next = new Seq(cur.n + 16);
      shortestPath(data, a, b, matches, cm, scratch, next);
      const codes = blockCodes(...Object.values(countsOf(next, 0, next.n)));
      cur = next;
      if (codes.bits < bestCodes.bits) (bestCodes = codes), (best = next);
    }
    const off = outSeq.n;
    outSeq.ensure(best.n);
    outSeq.lit.set(best.lit.subarray(0, best.n), off);
    outSeq.dist.set(best.dist.subarray(0, best.n), off);
    outSeq.n += best.n;
    blocks.push({ a: off, b: outSeq.n, codes: bestCodes });
  }
  lap('block passes');
  const bw = new Bits(Math.max(1024, n >> 3));
  bw.put(0x78, 8);
  bw.put(0xda, 8);
  blocks.forEach((blk, k) => writeBlock(bw, outSeq, blk.a, blk.b, blk.codes, k === blocks.length - 1));
  const body = bw.flush();
  const out = new Uint8Array(body.length + 4);
  out.set(body);
  const ad = adler32(data);
  out[body.length] = ad >>> 24;
  out[body.length + 1] = (ad >>> 16) & 255;
  out[body.length + 2] = (ad >>> 8) & 255;
  out[body.length + 3] = ad & 255;
  return out;
}
