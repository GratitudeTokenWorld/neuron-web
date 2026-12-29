// Does a group that stores computable files with itself gain, when a share `b` of the storage fee is burned? `node burn-share.mjs`
// Its shelf: `real` GB of strangers' files on a disk, `x` GB of strangers' files it only borrows when asked, `g` GB of its own
// files, computed from a key (no disk, no time), whose fee it pays to itself. The timed check walks over all of it by size.
// ASSUMED: 100 steps in 2.5 s, 0.3 s of it for its own steps and the line, honest sources wait 0.2 s and are 10 ms away; two of three checks
// make a paid day; no two of the group have the same stranger's file. 1 UNIT per GB held per 30 days, `1 - b` of it to the holder. DERIVED: all below.
const cdf = (n, p, k) => { let c = (1 - p) ** n, s = c; for (let i = 1; i <= k; i++) { c *= (n - i + 1) / i * p / (1 - p); s += c; } return p >= 1 ? 0 : s; };
const paid = (share, steps) => { const q = cdf(100, share, steps); return q * q * (3 - 2 * q); };
/** What the shelf brings in 30 days, beyond what its real part brings an honest holder. */
const gain = (b, real, x, g, steps) => paid(x / (real + x + g), steps) * ((1 - b) * (real + x) - b * g) - (1 - b) * real;
const best = (b, real, cap, steps, own = true) => {
  let top = { gain: 0, x: 0, g: 0 };
  for (let g = 0; g <= (own ? cap - real : 0); g += Math.max(1, cap / 200)) for (let i = 0; i <= 400; i++) {
    const x = (cap - real - g) * i / 400, v = gain(b, real, x, g, steps);
    if (v > top.gain) top = { gain: v, x, g };
  }
  return top;
};
const r = (n) => n.toFixed(1).padStart(7);
for (const wait of [200, 0]) {
  const steps = Math.min(99, Math.floor(2200 / (wait + 10)));
  console.log(`\nReads wait ${wait / 1000} s: ${steps} of 100 steps can be borrowed. Gain in UNIT per person per 30 days, limit 1,000 GB a person`);
  console.log('burned   nothing on disk (its own files / borrowed GB)      100 GB on disk       the same without files of its own');
  for (const b of [0, 0.03, 0.05, 0.07, 0.08, 0.1, 0.15, 0.2, 0.5]) {
    const none = best(b, 0, 1000, steps), some = best(b, 100, 1000, steps), plain = best(b, 100, 1000, steps, false);
    console.log(`${String(Math.round(b * 100)).padStart(4)} %  ${r(none.gain)}  (${none.g.toFixed(0)} / ${none.x.toFixed(0)})`.padEnd(58), r(some.gain), ' '.repeat(12), r(plain.gain));
  }
}
