# png-squeeze

[![make.fun bounty](https://make.fun/badge/bounty/png-squeeze-01-run-20261127)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun rank](https://make.fun/badge/rank/png-squeeze-01-run-20261127)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun reward](https://make.fun/badge/reward/png-squeeze-01-run-20261127)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG squeezer for 1280x720 RGBA screenshots. It decodes each
screenshot, shrinks the colour type (palette, grey, grey+alpha, or RGB when
the alpha channel is opaque), picks the best PNG filter per scanline, and
re-encodes with a from-scratch deflate: lazy LZ77 matching over hash chains
plus package-merge length-limited Huffman codes, choosing dynamic, fixed or
stored blocks per 256 KiB block by exact bit cost.

## Run

```sh
node main.ts
```

It reads `/input/<id>/image.png` for `i001`..`i008` and writes
`/output/<id>/image.png`, creating the output directories itself. For local
runs the directories can be overridden:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22, standard library only, no network, no clock, no randomness — two
runs on the same input write identical bytes.
