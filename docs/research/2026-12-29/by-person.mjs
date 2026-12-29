// The timed check with a part of its 100 steps drawn by PERSON (each owner on the shelf equally often), the rest by bytes. `node by-person.mjs`
// A cheater holds files of `n` strangers and has none of them on disk; `r` people of its group each store computable files with it.
// Gain in UNIT per GB of strangers' files per 30 days (an honest holder earns 1 - b). ASSUMED as in burn-share.mjs: 10 steps can be borrowed from
// honest sources that wait 0.2 s, 55 from a partner 40 ms away with changed software; two of three checks make a paid day. DERIVED: the rest.
const pmf = (n, p) => { const o = []; let c = (1 - p) ** n; for (let i = 0; i <= n; i++) { o.push(p >= 1 ? +(i === n) : c); c *= (n - i) / (i + 1) * p / (1 - p); } return o; };
function pass(byOwner, pOwner, pBytes, steps) {
  const a = pmf(byOwner, pOwner), b = pmf(100 - byOwner, pBytes);
  let q = 0;
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length && i + j <= steps; j++) q += a[i] * b[j];
  return q * q * (3 - 2 * q);
}
/** The best amount of its own files per GB of strangers' files. */
function best(byOwner, n, r, b, steps) {
  let top = 0;
  for (let g = 0; g < 2000; g = g * 1.15 + 0.05) top = Math.max(top, pass(byOwner, n / (n + r), 1 / (1 + g), steps) * (1 - b - b * g));
  return top.toFixed(3).padStart(8);
}
for (const steps of [10, 55]) {
  console.log(`\n${steps} steps can be borrowed (${steps === 10 ? 'honest sources' : 'a partner 40 ms away that has the same files'})`);
  console.log('steps by person | strangers / own people:  1000/1   1000/30    100/30   100/100   100/1000    10/100');
  for (const by of [0, 25, 50, 75]) for (const b of [0, 0.1])
    console.log(`${String(by).padStart(6)}, burned ${String(b * 100).padStart(2)} %`.padEnd(40), [[1000, 1], [1000, 30], [100, 30], [100, 100], [100, 1000], [10, 100]].map(([n, r]) => best(by, n, r, b, steps)).join('  '));
}
