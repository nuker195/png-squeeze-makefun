// png-squeeze entry: rewrites each screenshot as the smallest lossless PNG it can find.
//   1. try every form the image fits (palette in several orders, grey, grey+alpha, RGB, RGBA, tRNS colour key);
//   2. for each, several per-row filter strategies, each weighed by zlib;
//   3. write the best candidates with our own optimal-parsing deflate and keep the smallest file.
// All work is fixed by the input (no clocks), so two runs write the same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { squeeze } from './lib/squeeze.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const png = squeeze(new Uint8Array(readFileSync(join(I, id, 'image.png'))), id);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
