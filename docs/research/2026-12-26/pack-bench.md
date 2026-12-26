# Packed files against one file per block (D33): measurement

Date 2026-12-26. Script: `src/storage/pack-bench.mts`. Node 20.20, ext4 inside WSL on a laptop, 3 repeats, medians.
All figures MEASURED there. **Not yet the deciding measurement:** the disk is a virtual one that Windows may cache, so
the figures that settle D33 must come from a real Linux machine.

Falsifier, set before measuring (PROPOSALS Part 14): under 1.5× on 16 KB-1 MB blocks, keep one file per block.

Packed ÷ one file per block. First figure: neither waits for the disk. In brackets: both wait for it.

| step | 16 KB | 256 KB | 1 MB |
|---|---|---|---|
| write, 16 at once | 10.9 (9.8) | 0.88 (5.3) | 0.28 (1.06) |
| write, one at a time | 3.6 (2.6) | 2.9 (2.4) | 1.2 (0.71) |
| random read from disk, one at a time | 2.4 (2.5) | 1.8 (1.7) | 0.82 (0.47) |
| random read from disk, 16 at once | 1.7 (2.0) | 1.1 (0.93) | 0.72 (0.91) |
| random read from memory, 16 at once | 3.6 (4.0) | 1.6 (1.6) | 1.5 (1.6) |
| in-order read from disk, one at a time | 5.6 (5.9) | 3.8 (3.5) | 5.6 (2.0) |
| replace every block, 16 at once | 0.82 (9.6) | not run | not run |

Opening 50,000 blocks of 16 KB from disk: 11.0 s packed, 2.8 s one file per block (counting what it holds). Index: 189
bytes of memory per block. Single-write figures at 1 MB vary up to 3× between repeats.

**Reading.** The hypothesis holds at 16 KB, is mixed at 256 KB and FAILS at 1 MB. Taken literally, the falsifier is met
for part of the range. It matters because of the sizes the app makes: a file up to 8 MB is one block, a larger one is cut
into 8 MB blocks (`DEFAULT_CHUNK_SIZE`). So most BYTES would sit in blocks where packing does not help, while small
images and manifests are where it does. Blocks over 1 MB were not measured.

**Consequence.** One file per block stays the default. Packing is a candidate for small blocks only, with the limit taken
from a run on a real Linux disk (add 64 KB, 512 KB and 8 MB). A rule "small blocks packed, the rest as files" was thought of
AFTER seeing these figures, so it needs its own measurement, against the same 1.5×, before it is used.
