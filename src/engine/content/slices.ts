/**
 * A part of a file (8 MB) as slices at different people: any ten make the part again, and every other slice (docs/research/2027-01-01/pieces.md).
 * The first ten are the part itself. Reed-Solomon over GF(256), ten data rows and a Cauchy matrix below them, of which any ten rows can be solved.
 *
 * "Slice", because a "piece" is the 1 KB a timed walk reads (shelf-root.ts). Nothing here says whether a slice is right: each has its name in the file's manifest.
 */
import { sha256 } from '@noble/hashes/sha2';
import { concatBytes, utf8ToBytes } from '../core/hash.js';

/** How many make a part; how many are given out; at how many left the lost ones are made again; how many numbers there are, the rest for who takes over. */
export const SLICES_NEEDED = 10, SLICES_AIM = 50, SLICES_REPAIR_AT = 40, SLICES_MAX = 70;

const EXP = new Uint8Array(510), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x = x & 128 ? (x << 1) ^ 0x11d : x << 1; }
const mul = (a: number, b: number): number => (a && b ? EXP[LOG[a]! + LOG[b]!]! : 0);
const inv = (a: number): number => EXP[255 - LOG[a]!]!;

const K = SLICES_NEEDED;
const rowOf = (n: number): Uint8Array => Uint8Array.from({ length: K }, (_, c) => (n < K ? +(n === c) : inv(n ^ c)));

/** Of a K by K matrix. */
function inverse(m: readonly Uint8Array[]): Uint8Array[] {
  const a = m.map((r, i) => { const x = new Uint8Array(2 * K); x.set(r); x[K + i] = 1; return x; });
  for (let c = 0; c < K; c++) {
    const p = a.findIndex((r, i) => i >= c && r[c] !== 0);
    [a[c], a[p]] = [a[p]!, a[c]!];
    const top = a[c]!, f = inv(top[c]!);
    for (let j = 0; j < 2 * K; j++) top[j] = mul(top[j]!, f);
    for (let r = 0; r < K; r++) {
      const g = a[r]![c]!;
      if (r !== c && g) for (let j = 0; j < 2 * K; j++) a[r]![j]! ^= mul(g, top[j]!);
    }
  }
  return a.map(r => r.slice(K));
}

/** Small enough to stay in the processor's nearest memory. */
const STEP = 16384;
/** Four rows in one look-up: 24 MB/s for forty slices on a laptop, twice as fast as one by one (MEASURED, erasure_bench.mts). */
function combine(rows: readonly Uint8Array[], from: readonly Uint8Array[]): Uint8Array[] {
  const len = from[0]!.length, out = rows.map(() => new Uint8Array(len)), acc = new Uint32Array(Math.min(STEP, len));
  for (let r = 0; r < rows.length; r += 4) {
    const some = rows.slice(r, r + 4);
    const tables = from.map((_, c) => Uint32Array.from({ length: 256 }, (_, v) => some.reduce((w, row, q) => w | (mul(row[c]!, v) << (8 * q)), 0)));
    for (let at = 0; at < len; at += STEP) {
      const n = Math.min(STEP, len - at);
      acc.fill(0);
      from.forEach((s, c) => { const t = tables[c]!; for (let i = 0; i < n; i++) acc[i]! ^= t[s[at + i]!]!; });
      some.forEach((_, q) => { const o = out[r + q]!, shift = 8 * q; for (let i = 0; i < n; i++) o[at + i] = acc[i]! >>> shift; });
    }
  }
  return out;
}

export const sliceLength = (partBytes: number): number => Math.ceil(partBytes / K);
const isNumber = (n: number): boolean => Number.isInteger(n) && n >= 0 && n < SLICES_MAX;

/** The slices `want` from any ten others: to put a part together (0 to 9), to make lost ones, and for the words below. */
export function slicesFrom(have: ReadonlyMap<number, Uint8Array>, want: readonly number[]): Uint8Array[] {
  // The part's own first: with all ten of them there is nothing to solve.
  const numbers = [...have.keys()].sort((a, b) => a - b).slice(0, K), from = numbers.map(n => have.get(n)!);
  if (numbers.length < K) throw new RangeError(`${numbers.length} slices, and it takes ${K}`);
  if (![...numbers, ...want].every(isNumber)) throw new RangeError('no such slice');
  if (from.some(s => s.length !== from[0]!.length)) throw new RangeError('slices of different lengths');
  const back = inverse(numbers.map(rowOf));
  const given = want.map(n => have.get(n)), missing = want.filter((_, i) => !given[i]);
  const made = missing.length === 0 ? [] : combine(missing.map((n) => {
    const row = rowOf(n);
    return Uint8Array.from({ length: K }, (_, c) => back.reduce((s, b, k) => s ^ mul(row[k]!, b[c]!), 0));
  }), from);
  return given.map(g => g ?? made.shift()!);
}

/** The slices of a part. What is missing to ten equal ones is zeros, which `partFrom` takes off again. */
export function slicesOf(part: Uint8Array, want: readonly number[]): Uint8Array[] {
  if (part.length === 0) throw new RangeError('an empty part');
  const len = sliceLength(part.length);
  const own = Array.from({ length: K }, (_, i) => { const s = new Uint8Array(len); s.set(part.subarray(i * len, (i + 1) * len)); return s; });
  return slicesFrom(new Map(own.map((s, i) => [i, s])), want);
}

export function partFrom(have: ReadonlyMap<number, Uint8Array>, partBytes: number): Uint8Array {
  const all = slicesFrom(have, Array.from({ length: K }, (_, i) => i)), len = sliceLength(partBytes);
  if (partBytes <= 0 || all[0]!.length !== len) throw new RangeError('slices of another part');
  const out = new Uint8Array(len * K);
  all.forEach((s, i) => out.set(s, i * len));
  return out.subarray(0, partBytes);
}

// ── The hourly question ──────────────────────────────────────────────────────

/** Bytes of an answer, as for whole copies (network/smoke/shelf.ts). */
export const SLICE_WORD = 8;

/** `n` bytes nobody knew before the nonce. */
function stream(seed: string, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let at = 0, i = 0; at < n; at += 32, i++) out.set(sha256(utf8ToBytes(`${seed}|${i}`)).subarray(0, n - at), at);
  return out;
}

/** The same for every block of a question, and a question has up to 500: the last one's are kept. */
let last: { ask: string; by: Uint8Array } = { ask: '', by: new Uint8Array(0) };
function weights(ask: string, n: number): Uint8Array {
  if (last.ask !== ask || last.by.length < n) last = { ask, by: stream(`slice-word-v1|${ask}`, n) };
  return last.by;
}

/**
 * What holder `number` of a part says, over the bytes of the asked range of its slice, the same range for every slice. Two slices are never alike, so answers cannot be
 * compared as those of whole copies are; but this is a sum that fits how slices are made, so {@link slicesFrom} on the answers of any ten says what every other must be.
 *
 * `ask`: who asks AND the nonce. Without the first, a holder that has nothing puts the same question to ten others as one of those who watch the file, and adds up its answer from
 * 80 bytes (found by attack, 2027-01-01). `length`: of the slice it has, so that one cut off before zeros says something else.
 *
 * Added to it is a word drawn for the part, which fits in the same way: a slice of zeros would otherwise say "00…", which means "not here".
 */
export function sliceWord(ask: string, part: string, number: number, length: number, bytes: Uint8Array): Uint8Array {
  if (!isNumber(number)) throw new RangeError('no such slice');
  const by = weights(ask, bytes.length * SLICE_WORD), drawn = stream(`slice-add-v1|${ask}|${part}|${length}`, K * SLICE_WORD);
  const row = rowOf(number), out = new Uint8Array(SLICE_WORD);
  for (let q = 0; q < SLICE_WORD; q++) {
    let w = 0;
    for (let i = 0; i < bytes.length; i++) w ^= mul(by[i * SLICE_WORD + q]!, bytes[i]!);
    for (let c = 0; c < K; c++) w ^= mul(row[c]!, drawn[c * SLICE_WORD + q]!);
    out[q] = w;
  }
  return out;
}

/** What the part's own ten must say for these ten to be right; the words stand beside the matrix, for the tables of `combine` cost more than all of this. */
function solve(ten: ReadonlyArray<readonly [number: number, word: Uint8Array]>): Uint8Array[] {
  const W = K + SLICE_WORD, a = ten.map(([n, w]) => { const r = new Uint8Array(W); r.set(rowOf(n)); r.set(w, K); return r; });
  for (let c = 0; c < K; c++) {
    const p = a.findIndex((r, i) => i >= c && r[c] !== 0);
    [a[c], a[p]] = [a[p]!, a[c]!];
    const top = a[c]!, f = inv(top[c]!);
    for (let j = c; j < W; j++) top[j] = mul(top[j]!, f);
    for (let r = 0; r < K; r++) { const g = a[r]![c]!; if (r !== c && g) for (let j = c; j < W; j++) a[r]![j]! ^= mul(g, top[j]!); }
  }
  return a.map(r => r.subarray(K));
}
/** What the holder of this number must say, by what the part's own ten say. */
export function wordFrom(own: readonly Uint8Array[], number: number): Uint8Array {
  const row = rowOf(number);
  return Uint8Array.from({ length: SLICE_WORD }, (_, q) => own.reduce((s, w, c) => s ^ mul(row[c]!, w[q]!), 0));
}
function fits(own: readonly Uint8Array[], number: number, word: Uint8Array): boolean {
  const row = rowOf(number);
  for (let q = 0; q < SLICE_WORD; q++) { let s = 0; for (let c = 0; c < K; c++) s ^= mul(row[c]!, own[c]![q]!); if (s !== word[q]) return false; }
  return true;
}

/** `fit`: all of them, which is proof only if ten of them are honest. */
export type WordsSay = { all: 'fit' } | { wrong: number[] } | { all: 'unclear' };
/**
 * Who of those that answered is wrong. Ten always fit each other, so from eleven on one sees that something is wrong; whose it is only when (answers + ten) / 2 of them agree: two
 * solutions that many agree with share ten answers and are one. With half of the answers, which looks like enough, liars who know the right words pick a solution that nine honest ones fit
 * as well, and 2 of 12 made honest holders wrong every time (found by attack). Up to 15 liars of 40 or 20 of 50 do nothing now.
 *
 * `proven`: numbers whose word the asker made itself, from a slice with the right name; with ten of them the rest is certain. **Nobody is blamed on this alone.** The slice is fetched, and if one of
 * the wrong has the right one after all, the whole word is void and those who agreed are to be looked at.
 */
export function wordsSay(words: ReadonlyMap<number, Uint8Array>, proven: readonly number[] = [], random: () => number = Math.random, tries = 4_000): WordsSay {
  const all = [...words].filter(([n, w]) => isNumber(n) && w.length === SLICE_WORD), sure = all.filter(([n]) => proven.includes(n)), rest = all.filter(([n]) => !proven.includes(n));
  if (all.length <= K) return { all: 'unclear' };
  const need = sure.length >= K ? 0 : Math.ceil((all.length + K) / 2);
  for (let t = 0; t < tries; t++) {
    for (let i = 0; i < K - sure.length; i++) { const j = i + Math.floor(random() * (rest.length - i)); [rest[i], rest[j]] = [rest[j]!, rest[i]!]; }
    const own = solve([...sure, ...rest].slice(0, K)), wrong = all.filter(([n, w]) => !fits(own, n, w)).map(([n]) => n);
    if (wrong.length === 0) return { all: 'fit' };
    if (all.length - wrong.length >= need && !wrong.some(n => proven.includes(n))) return { wrong };
    if (sure.length >= K) break;
  }
  return { all: 'unclear' };
}
