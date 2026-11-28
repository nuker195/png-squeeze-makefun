import { constants, deflateSync } from 'node:zlib';
import { encodePng, readRgbaPng } from './pngio.mjs';
import { applyFilters, filterChoices, formsOf } from './forms.mjs';
import { zlibOptimal } from './deflate.mjs';

const DEBUG = !!process.env.SQUEEZE_DEBUG;
const log = (...a) => DEBUG && console.error(...a);

const chunkBytes = (f) => (f.plte ? 12 + f.plte.length : 0) + (f.trns ? 12 + f.trns.length : 0);
const SCREEN = { level: 6, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };

export function squeeze(file, id = '') {
  const t0 = performance.now();
  const { width, height, rgba } = readRgbaPng(file);
  const forms = formsOf(rgba, width);
  const cands = [];
  for (const form of forms) {
    // Brute force (zlib per row) only pays on the channel forms; palettes win unfiltered or by heuristics.
    const brute = form.colourType !== 3;
    const choices = filterChoices(form.samples, width, height, form.bpp, { brute });
    const seen = new Set();
    for (const [name, types] of Object.entries(choices)) {
      const k = types.join('');
      if (seen.has(k)) continue;
      seen.add(k);
      const raw = applyFilters(form.samples, width, height, form.bpp, types);
      const z = deflateSync(raw, SCREEN);
      cands.push({ form, filter: name, raw, size: z.length + chunkBytes(form) });
    }
  }
  cands.sort((a, b) => a.size - b.size);
  if (DEBUG) for (const c of cands.slice(0, 4)) log(id, c.form.name, c.filter, c.size);
  const t1 = performance.now();
  const best = cands[0];
  // Our deflate on the winner; zlib at its best as a fallback (always valid, rarely smaller).
  // Small (one byte a pixel) data affords the full search; the big forms a lighter one, to keep the set inside its wall.
  // The time budget (60 s a set on the grader, which runs about 10% slower than a desktop core): the one-byte-a-pixel
  // forms take a deep search cheaply; the three- and four-byte ones a moderate one.
  const small = best.raw.length < 1500000;
  const opt = zlibOptimal(best.raw, small ? { nice: 258, depth: 256, passes: 6, blockPasses: 4, maxBlocks: 64 } : { nice: 258, depth: 128, passes: 5, blockPasses: 3, maxBlocks: 64 });
  const z9 = deflateSync(best.raw, { level: 9, memLevel: 9 });
  const idat = opt.length <= z9.length ? opt : new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
  log(id, 'screen', ((t1 - t0) / 1000).toFixed(2), 'encode', ((performance.now() - t1) / 1000).toFixed(2), 'opt', opt.length, 'z9', z9.length);
  return encodePng(width, height, best.form, idat);
}
