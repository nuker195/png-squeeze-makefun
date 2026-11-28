# png-squeeze

A lossless PNG re-compressor for make.fun's [Squeeze screenshots into the smallest PNG](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty. Pure JavaScript on Node 22, no dependencies.

- **Forms**: palette (several colour orders), grey, grey+alpha, RGB, RGBA, tRNS colour key.
- **Filters**: fixed, min-sum, entropy, global-statistics and zlib brute-force per-row choices, screened with zlib.
- **Deflate**: its own encoder: binary-tree match finder, iterated shortest-path (optimal) parsing, block splitting, package-merge Huffman codes, cheapest dynamic header.

Run: `MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts`
