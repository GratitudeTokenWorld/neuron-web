/**
 * Numbers for pieces.md: `npx tsx docs/research/2027-01-01/erasure_bench.mts` (about a minute).
 *  1 chances: exact sums, no random numbers. DERIVED; how much of the time holders are there is ASSUMED.
 *  2 sizes of what is signed: the app's own encoders. MEASURED.
 *  3 speed of a plain Reed-Solomon code over GF(256), and of the hashes. MEASURED on the machine it runs on.
 *  4 the hourly question for pieces: a check word that is linear, so the answers of ten give the right answer of all others.
 */
import { createHash } from 'node:crypto';
import { signLines, signStatement } from '../../../src/engine/content/day-pay.js';
import { piecesRoot } from '../../../src/engine/content/shelf-root.js';
import { holderListPayload } from '../../../src/engine/content/holder-list.js';
import { generateKeyPair } from '../../../src/engine/core/keys.js';
import { hashHex, utf8ToBytes } from '../../../src/engine/core/hash.js';

const say = (...x: unknown[]) => console.log(...x), pct = (x: number) => (x >= 0.995 ? '100 %' : x >= 1e-4 ? `${(100 * x).toPrecision(2)} %` : x.toExponential(0));
const table = (head: string[], rows: string[][]) => { say(`| ${head.join(' | ')} |`); say(`|${head.map(() => '---').join('|')}|`); rows.forEach(r => say(`| ${r.join(' | ')} |`)); say(); };

// ── 1 Chances ───────────────────────────────────────────────────────────────
const lf = [0]; for (let i = 1; i < 400; i++) lf.push(lf[i - 1]! + Math.log(i));
/** Chance that fewer than k of n are there. */
const fewer = (n: number, k: number, p: number): number => {
  if (p <= 0) return 1; if (p >= 1) return n < k ? 1 : 0;
  let s = 0; for (let i = 0; i < Math.min(k, n + 1); i++) s += Math.exp(lf[n]! - lf[i]! - lf[n - i]! + i * Math.log(p) + (n - i) * Math.log(1 - p)); return Math.min(1, s);
};
/** The same when the share that is there moves up and down for all together: Beta with mean p and correlation r between two holders. */
const swinging = (f: (p: number) => number, p: number, r: number): number => {
  const a = p * (1 / r - 1), b = (1 - p) * (1 / r - 1), N = 1000; let s = 0, w = 0;
  for (let i = 0; i < N; i++) { const x = (i + 0.5) / N, d = Math.exp((a - 1) * Math.log(x) + (b - 1) * Math.log(1 - x)); w += d; s += d * f(x); }
  return s / w;
};
const P = [0.3, 0.5, 0.7, 0.9];
/** [name, whole copies, k, n] */
const S: Array<[string, number, number, number]> = [['10 copies', 10, 1, 0], ['4 copies', 4, 1, 0], ['5 of 20', 0, 5, 20], ['8 of 32', 0, 8, 32], ['10 of 40', 0, 10, 40], ['16 of 48', 0, 16, 48], ['10 of 50', 0, 10, 50], ['1 copy + 10 of 30', 1, 10, 30], ['2 copies + 10 of 30', 2, 10, 30]];
const bad = (c: number, k: number, n: number, p: number) => (1 - p) ** c * (n ? fewer(n, k, p) : 1);
const space = (c: number, k: number, n: number) => c + n / k;
say('### not readable, each holder on its own'); table(['scheme', 'space', ...P.map(p => `${p * 100} %`)], S.map(([s, c, k, n]) => [s, space(c, k, n).toFixed(1), ...P.map(p => pct(bad(c, k, n, p)))]));
for (const gone of [0.2, 0.4]) { say(`### ${gone * 100} % of the holders cut off at once, the others there as often as said`);
  table(['scheme', ...P.map(p => `${p * 100} %`)], S.map(([s, c, k, n]) => [s, ...P.map(p => pct(bad(Math.round(c * (1 - gone)), k, Math.round(n * (1 - gone)), p)))])); }
say('### all rise and fall together (correlation 0.1)'); table(['scheme', ...P.map(p => `${p * 100} %`)], S.map(([s, c, k, n]) => [s, ...P.map(p => pct(swinging(x => bad(c, k, n, x), p, 0.1)))]));
say('### just before repair: 9 copies, or that many pieces left'); table(['left', ...[0.5, 0.6, 0.65, 0.7, 0.8].map(p => `${p * 100} %`)], ([['9 copies', 9, 1, 0], ['40 pieces', 0, 10, 40], ['32 pieces', 0, 10, 32], ['30 pieces', 0, 10, 30]] as const).map(([s, c, k, n]) => [s, ...[0.5, 0.6, 0.65, 0.7, 0.8].map(p => pct(bad(c, k, n, p)))]));
const cross = (f: (p: number) => number, g: (p: number) => number) => { for (let p = 0.2; p < 0.95; p += 0.01) if (f(p) < g(p)) return p.toFixed(2); return 'not below 0.95'; };
say('### pieces beat copies from this presence on'); table(['correlation', '40 pieces / 10 copies', '30 pieces / 9 copies', '50 pieces / 10 copies', '40 pieces / 9 copies'], [0, 0.02, 0.05, 0.1].map(r => [String(r), ...([[40, 10], [30, 9], [50, 10], [40, 9]] as const).map(([n, c]) => {
  const at = (f: (p: number) => number) => (p: number) => (r ? swinging(f, p, r) : f(p)); return cross(at(p => bad(0, 10, n, p)), at(p => bad(c, 1, 0, p))); })]));
say('### holders to ask at once so that ten answer, 99 times of 100'); table(['there', 'ask'], [0.5, 0.7, 0.9, 0.95].map(p => { let n = 10; while (fewer(n, 10, p) > 0.01) n++; return [pct(p), String(n)]; }));
say('### people, 40 pieces shared evenly (70 % there)'); table(['people', 'pieces each', 'people needed', 'not readable'], [10, 14, 20, 40].map(n => { const each = Math.ceil(40 / n), need = Math.ceil(10 / each); return [String(n), String(each), String(need), pct(fewer(n, need, 0.7))]; }));
say('### pieces placed before the storer may delete its own: a tenth are an attacker\'s, 30 % of the rest leave'); table(['proven', 'lost'], [['2 copies', pct(0.37 ** 2)], ['5 copies', pct(0.37 ** 5)], ...[16, 20, 24, 26, 28, 30].map(m => [`${m} pieces`, pct(fewer(m, 10, 0.63))])]);
say('### a group with this share of all holders saves disk on a file (needs 2 copies, or 11 pieces)'); table(['share', '10 copies: chance', 'disk saved', '10 of 40: chance', 'disk saved', '10 of 50: chance', 'disk saved'], [0.05, 0.1, 0.2, 0.3].map(a => {
  const saved = (n: number, k: number) => { let s = 0; for (let g = k + 1; g <= n; g++) s += (fewer(n, g + 1, a) - fewer(n, g, a)) * (g - k); return s / (n * a); };
  return [pct(a), pct(1 - fewer(10, 2, a)), pct(saved(10, 1)), pct(1 - fewer(40, 11, a)), pct(saved(40, 10)), pct(1 - fewer(50, 11, a)), pct(saved(50, 10))]; }));
say('### traffic to make lost bytes again, per lost byte: wait until m pieces are lost, one device makes all'); table(['k', 'm=1', 'm=4', 'm=8', 'm=10'], [5, 8, 10, 16].map(k => [String(k), ...[1, 4, 8, 10].map(m => (k / m + 1).toFixed(1))]));

// ── 2 Sizes ─────────────────────────────────────────────────────────────────
const me = generateKeyPair(), key = (i: number) => `02${hashHex(utf8ToBytes(`k${i}`))}`, h = (s: string) => hashHex(utf8ToBytes(s)), bytesOf = (x: unknown) => utf8ToBytes(JSON.stringify(x)).length, sig = () => '0'.repeat(128);
const post = (n: number) => bytesOf(signLines({ network: 'testnet', owner: me.pub, part: '0a1b2c3d', number: Date.now(), lines: Array.from({ length: n }, (_, i) => ({ holder: key(i), filesRoot: h(`f${i}`), bytes: 123_456_789 })) }, sig));
const shelf = (n: number) => bytesOf(Array.from({ length: n }, (_, i) => [key(i), '0a1b2c3d', Date.now()]));
const list = (holders: number, standIns: number) => { const l = { cid: `bafkrei${'a'.repeat(52)}`, owner: me.pub, timestamp: Date.now(), holders: Array.from({ length: holders }, (_, i) => key(i)), standIns: Array.from({ length: standIns }, (_, i) => key(100 + i)), parts: h('p') }; holderListPayload(l, 'testnet'); return bytesOf({ ...l, signature: sig() }); };
const stated = (n: number) => bytesOf(signStatement({ network: 'testnet', day: 20_000, holders: Array.from({ length: n }, (_, i) => ({ holder: key(i), person: key(i), root: h(`r${i}`) })), storers: [], failed: [] }, me));
say('### bytes'); table(['what', 'bytes'], [['lines message, 10 holders', post(10)], ['40 holders', post(40)], ['50', post(50)], ['100', post(100)], ['one line more', (post(100) - post(50)) / 50], ['shelf, a line', (shelf(600) - shelf(100)) / 500], ['statement, a holder', (stated(200) - stated(100)) / 100],
  ['holder list 10 + 20', list(10, 20)], ['holder list 40 + 20', list(40, 20)], ['holder list 50 + 20', list(50, 20)], ['manifest an 8 MB chunk, now', 64], ['the same with 40 / 70 piece names', `${64 * 41} / ${64 * 71}`]].map(r => r.map(String)));
say('### different holders of one owner (N devices in the network, f files)'); table(['N', 'f', '10 copies', '40 pieces'], ([[100, 30], [1000, 30], [1000, 300], [10000, 300], [10000, 1000]] as const).map(([N, f]) => [String(N), String(f), ...[10, 40].map(n => (N * (1 - (1 - n / N) ** f)).toFixed(0))]));

// ── 3 Speed ─────────────────────────────────────────────────────────────────
const EXP = new Uint8Array(512), LOG = new Uint8Array(256); for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x = x & 128 ? (x << 1) ^ 0x11d : x << 1; }
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a]! + LOG[b]!]! : 0), inv = (a: number) => EXP[255 - LOG[a]!]!;
/** The first k rows give the data itself, the others 1/(row ^ column): any k rows can be solved (Cauchy). */
const code = (k: number, n: number) => Array.from({ length: n }, (_, r) => Uint8Array.from({ length: k }, (_, c) => (r < k ? +(r === c) : inv(r ^ c))));
function invert(m: Uint8Array[]): Uint8Array[] {
  const k = m.length, a = m.map((r, i) => { const x = new Uint8Array(2 * k); x.set(r); x[k + i] = 1; return x; });
  for (let c = 0; c < k; c++) {
    const p = a.findIndex((r, i) => i >= c && r[c]); [a[c], a[p]] = [a[p]!, a[c]!];
    const f = inv(a[c]![c]!); a[c] = a[c]!.map(v => mul(v, f));
    for (let r = 0; r < k; r++) if (r !== c && a[r]![c]) { const g = a[r]![c]!; for (let j = 0; j < 2 * k; j++) a[r]![j]! ^= mul(g, a[c]![j]!); }
  }
  return a.map(r => r.slice(k));
}
/** One table look-up for each byte and row. */
function plain(rows: Uint8Array[], src: Uint8Array[], out: Uint8Array[]): void {
  rows.forEach((row, r) => { const o = out[r]!; o.fill(0); src.forEach((s, c) => { const t = Uint8Array.from({ length: 256 }, (_, v) => mul(row[c]!, v)); for (let i = 0; i < o.length; i++) o[i]! ^= t[s[i]!]!; }); });
}
/** Four rows in one look-up. */
function four(rows: Uint8Array[], src: Uint8Array[], out: Uint8Array[]): void {
  const len = src[0]!.length, STEP = 16384, acc = new Uint32Array(STEP);
  for (let r = 0; r < rows.length; r += 4) {
    const ts = src.map((_, c) => Uint32Array.from({ length: 256 }, (_, v) => { let w = 0; for (let q = 3; q >= 0; q--) w = (w << 8) | (rows[r + q] ? mul(rows[r + q]![c]!, v) : 0); return w >>> 0; }));
    for (let at = 0; at < len; at += STEP) {
      const n = Math.min(STEP, len - at); acc.fill(0);
      src.forEach((s, c) => { const t = ts[c]!; for (let i = 0; i < n; i++) acc[i]! ^= t[s[at + i]!]!; });
      for (let q = 0; q < 4 && rows[r + q]; q++) { const o = out[r + q]!, sh = 8 * q; for (let i = 0; i < n; i++) o[at + i] = acc[i]! >>> sh; }
    }
  }
}
const MB = 1024 * 1024, CHUNK = 8 * MB, CHUNKS = 8;
const chunk = new Uint8Array(CHUNK); for (let i = 0, x = 1; i < CHUNK; i++) { x = (Math.imul(x, 1103515245) + 12345) >>> 0; chunk[i] = x >>> 16; }
const speed = (ms: number) => `${(CHUNKS * 8 / (ms / 1000)).toFixed(0)} MB/s`, out: string[][] = [];
const best = (f: () => void) => { f(); const t = performance.now(); for (let i = 0; i < CHUNKS; i++) f(); return performance.now() - t; };
let kept: { k: number; G: Uint8Array[]; all: Uint8Array[] } | undefined;
for (const [k, n] of [[10, 40], [16, 48], [10, 50]] as const) {
  const len = Math.ceil(CHUNK / k), G = code(k, n), data = Array.from({ length: k }, (_, i) => { const p = new Uint8Array(len); p.set(chunk.subarray(i * len, (i + 1) * len)); return p; }), parity = Array.from({ length: n - k }, () => new Uint8Array(len));
  const a = n === 50 ? NaN : best(() => plain(G.slice(k), data, parity)), b = best(() => four(G.slice(k), data, parity)), all = [...data, ...parity];
  // The worst case: every data piece is missing, so all of them are worked out.
  const have = Array.from({ length: k }, (_, i) => k + i), back = Array.from({ length: k }, () => new Uint8Array(len)), d = best(() => four(invert(have.map(r => G[r]!)), have.map(r => all[r]!), back));
  const d3 = best(() => { const from = all.map((_, i) => i).filter(i => i >= 3).slice(0, k), M = invert(from.map(r => G[r]!)); four(M.slice(0, 3), from.map(r => all[r]!), back.slice(0, 3)); });
  if (!back.every((p, i) => p.every((v, j) => v === data[i]![j]))) throw new Error('not the same bytes back');
  out.push([`${k} of ${n}`, a ? `${speed(a)} (${(a / 1000).toFixed(1)} s)` : '-', `${speed(b)} (${(b / 1000).toFixed(1)} s)`, speed(d), speed(d3)]);
  if (n === 40) kept = { k, G, all };
}
say('### 64 MB of file, in chunks of 8 MB'); table(['code', 'encode, plain', 'encode, four rows at once', 'decode, all data pieces missing', 'decode, 3 missing'], out);
{ const p = kept!.all[20]!, t = performance.now(); for (let i = 0; i < 40; i++) piecesRoot(p); const u = performance.now(); for (let i = 0; i < 40; i++) createHash('sha256').update(p).digest(); const v = performance.now();
  say(`hashes of the 40 pieces of one 8 MB chunk (33.6 MB): over 1 KB parts ${(u - t).toFixed(0)} ms (the app's own code), whole ${(v - u).toFixed(0)} ms (native)`); say(`so for 64 MB: ${((u - t) * 8 / 1000).toFixed(1)} s and ${((v - u) * 8 / 1000).toFixed(1)} s\n`); }

// ── 4 The hourly question ───────────────────────────────────────────────────
{ const { k, G, all } = kept!, SPAN = 4096, at = 123_392, seed = createHash('sha512').update('the fresh number').digest();
  const c = new Uint8Array(SPAN * 8); for (let i = 0; i < c.length; i += 64) c.set(createHash('sha512').update(seed).update(String(i)).digest(), i);
  const word = (p: Uint8Array) => { const w = new Uint8Array(8); for (let i = 0; i < SPAN; i++) for (let q = 0; q < 8; q++) w[q]! ^= mul(c[i * 8 + q]!, p[at + i]!); return w; };
  const t = performance.now(), words = all.map(word), ms = (performance.now() - t) / all.length; words[25]![3]! ^= 1;   // one holder answers wrong
  const from = [3, 7, 11, 14, 18, 22, 27, 30, 33, 39], M = invert(from.map(r => G[r]!)), data = Array.from({ length: k }, (_, i) => Uint8Array.from({ length: 8 }, (_, q) => from.reduce((s, r, j) => s ^ mul(M[i]![j]!, words[r]![q]!), 0)));
  const wrong = all.map((_, r) => r).filter(r => !words[r]!.every((v, q) => v === G[r]!.reduce((s, g, i) => s ^ mul(g, data[i]![q]!), 0)));
  say(`linear check word, 8 bytes over 4 KB: ${ms.toFixed(2)} ms a holder; worked out from ten answers, the wrong ones are: ${wrong.join(', ')} (made wrong: 25)`); if (wrong.join() !== '25') throw new Error('the check word does not work'); }
