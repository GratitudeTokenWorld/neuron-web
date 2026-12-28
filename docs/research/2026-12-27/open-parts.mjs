// The four parts left open in pay-for-holding-by-random-checks.md: figures DERIVED from the inputs marked ASSUMED. `node open-parts.mjs`
const row = (...c) => console.log(c.map((x, i) => String(x).padEnd(i ? 16 : 44)).join(''));
const pois = (l, k) => { let p = Math.exp(-l), s = p; for (let i = 1; i <= k; i++) { p *= l / i; s += p; } return s; };   // P(X <= k)

console.log('(a) Questions one holder answers a day (24 sweeps)');
row('it keeps files of', 'per file today', 'per holder now');
for (const [owners, files] of [[1, 3], [10, 20], [100, 100], [1000, 100], [100, 5000]]) {
  const now = owners * (24 * Math.min(files, Math.max(4, 2 + Math.ceil(files / 168))));
  const parts = owners * 24 * files * Math.min(1 / 6, Math.min(files, Math.max(4, 2 + Math.ceil(files / 168))) / files);
  row(`${owners} owners x ${files} files`, Math.round(owners * files * 28), Math.round(now + parts));
}
console.log('\n    Sweeps until a loss is met (4 files asked a sweep)');
for (const f of [1, 0.5, 0.1, 0.01]) row(`${f * 100} % of the files lost`, (1 / (1 - (1 - f) ** 4)).toFixed(1));
row('one file of 1,000 lost: at most', 168);

console.log('\n(c) Partners with changed software in different places, holding what the cheater claims to hold');
row('share of all space', 'first ten: saved', 'copies they need');
for (const s of [0.001, 0.01, 0.05, 0.1]) {
  const paid = 10 * s, distinct = 1 - (1 - s) ** 10;
  row(`${s * 100} %`, `${(100 * (1 - distinct / paid)).toFixed(1)} %`, `${(100 * distinct / paid).toFixed(1)} %`);
}

console.log('\n(d) Two passes of three named checkers. q = a checker answers (ASSUMED), p = share of cheating humans');
const two = p => 3 * p * p * (1 - p) + p ** 3;
row('three exact seats out of a signed list', `q=.9 ${(100 * two(.9)).toFixed(0)} %`, `p=.1 ${(100 * two(.1)).toFixed(1)} %`, `p=.2 ${(100 * two(.2)).toFixed(1)} %`);
for (const l of [3, 5]) row(`self-drawn, ${l} expected`, `q=.9 ${(100 * (1 - pois(l * .9, 1))).toFixed(0)} %`, `p=.1 ${(100 * (1 - pois(l * .1, 1))).toFixed(1)} %`, `p=.2 ${(100 * (1 - pois(l * .2, 1))).toFixed(1)} %`);

console.log('\n(d) What a month of pay weighs, bytes');
const N = 1e10, depth = Math.ceil(Math.log2(N)), pass = 64 + 33 + 16 + depth * 32;
row('evidence shown to the referees, without chains of the owners', 30 * 2 * pass + 30 * 200);
row('claim on the chain: a number and k = 2 signatures', 250 + 2 * 120);
row('the same evidence on the chain', 250 + 30 * 2 * pass);
row('all holders (5e9, ASSUMED), claims a year', `${(5e9 * 12 * 490 / 1e12).toFixed(0)} TB`);
row('  the same with the evidence', `${(5e9 * 12 * (250 + 60 * pass) / 1e15).toFixed(1)} PB`);

console.log('\n(b) Disguised reads through a relay, as a measurement: 3 readers x 64 KB a day for each holder');
row('a relay with 10,000 holders carries', `${(10_000 * 3 * 65536 * 2 / 1e9).toFixed(1)} GB/day`, `${(10_000 * 3 * 65536 * 2 * 8 / 86400 / 1e6).toFixed(2)} Mbit/s`);
