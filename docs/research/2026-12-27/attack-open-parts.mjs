// Attacks on the FIRST version of "The four open parts" (b), (c), (d) in pay-for-holding-by-random-checks.md; `node attack-open-parts.mjs`. Inputs ASSUMED where marked; results DERIVED.
let seed = 12345; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const H = 60; // minutes
console.log('(b) Holder refuses every anonymous read except in the 60 min after an answered check.');
console.log('    Checker: check at a uniform time, disguised read at a uniform time of the same day (ASSUMED reading of "a random time, before or after").');
for (const sem of ['clock-hour', 'within-60-min']) for (const busy of [false, true]) {
  let fails = 0, unpaid = 0, days = 20000, served = 0;
  for (let d = 0; d < days; d++) {
    let passes = 0;
    for (let c = 0; c < 3; c++) {
      let check = rnd() * 1440, read = rnd() * 1440;
      // holder serves the read only if it follows the check by < 60 min
      const servedRead = read >= check && read - check < H;
      const same = (a, b) => sem === 'clock-hour' ? Math.floor(a / H) === Math.floor(b / H) : Math.abs(a - b) < H;
      if (!servedRead && read < check && same(read, check) && busy) {
        // holder says "busy" until the window has passed; checker retries 10-30 min later (ASSUMED)
        while (same(read, check)) check += 10 + rnd() * 20;
        if (check >= 1440) { continue; } // no verdict that day (not a fail)
      }
      const fail = !servedRead && same(read, check) && read <= check + H;
      const refusedAfter = !(read >= check && read - check < H) && read > check && same(read, check);
      if (fail || refusedAfter) fails++; else passes++;
    }
    if (passes < 2) unpaid++;
  }
  console.log(`    ${sem.padEnd(14)} busy=${busy}: checker verdicts failed ${(100 * fails / (3 * days)).toFixed(2)} %, days unpaid by (b) ${(100 * unpaid / days).toFixed(2)} %`);
}
console.log('    Share of the day the holder serves anonymous readers: at most 3 x 60 / 1440 =', (300 / 1440 * 100 / (300/180)).toFixed(1), '%; named readers 0 %');

console.log('\n(b) A relay that drops relayed reads to one holder; checkers pick one of R relays at random (ASSUMED), q = 0.9 answer rate');
const atLeast2 = x => 3 * x * x * (1 - x) + x ** 3;
for (const R of [2, 5, 20]) {
  const pass = 0.9 * (1 - 1 / R), fail = 0.9 * (1 / R);
  const failedDay = 3 * fail * fail * (1 - fail) + fail ** 3;
  // a "week of failures": 7 failed days in a 30-day month (one reading) vs 7 in a row (another)
  let pAny7 = 0; { const C = (n, k) => { let r = 1; for (let i = 0; i < k; i++) r = r * (n - i) / (i + 1); return r; }; for (let k = 7; k <= 30; k++) pAny7 += C(30, k) * failedDay ** k * (1 - failedDay) ** (30 - k); }
  let run = 0, monthsHit = 0; for (let m = 0; m < 20000; m++) { run = 0; let hit = false; for (let d = 0; d < 30; d++) { if (rnd() < failedDay) { if (++run >= 7) hit = true; } else run = 0; } if (hit) monthsHit++; }
  console.log(`    R=${R}: honest holder paid ${(100 * atLeast2(pass)).toFixed(0)} % of days (97 % without), failed days ${(100 * failedDay).toFixed(1)} %; penalty month if "7 failed days in 30" ${(100 * pAny7).toFixed(0)} %, if "7 in a row" ${(100 * monthsHit / 20000).toFixed(1)} %`);
}

console.log('\n(c) Ring spread over places; the copy it borrows sits ~3,684 km away (placement sim); RTT ASSUMED 55 ms (37 ms fibre x 1.5)');
const save = s => 1 - (1 - (1 - s) ** 10) / (10 * s);
for (const s of [0.01, 0.05, 0.1, 0.168, 0.3]) {
  const x = save(s), t = 100 * x * 0.055 + 0.05;
  console.log(`    s=${s}: saved ${(100 * x).toFixed(1)} %, chain ${t.toFixed(2)} s -> ${t <= 2.5 ? 'passes 2.5 s' : 'fails'}`);
}
console.log('    Claimed space: ring of 1 % of humans claiming the 1 TB cap, honest humans offering 50 GB on average (ASSUMED)');
for (const [ring, honest] of [[0.01, 50], [0.01, 100], [0.05, 50]]) {
  const s = ring * 1000 / (ring * 1000 + (1 - ring) * honest);
  console.log(`    ring ${ring * 100} %, honest ${honest} GB: draw share s=${s.toFixed(3)}, saves ${(100 * save(s)).toFixed(0)} % of what it is paid to hold`);
}

console.log('\n(d) Minting: owner pays P = 100 GB beyond the free one, root lists 10 x 100 GB to colluding holders');
const P = 100, rate = 1; // UNIT per GB per 30 days per holder
for (const M of [1, 10, 100]) {
  const destroyed = 10 * P * 1; // a month of accrual; commits seconds apart add ~0
  const paidIfRootsNotSuperseded = M * 10 * P * rate;
  console.log(`    ${M} commits within one hour: destroyed ${destroyed} UNIT/month; paid if each root is claimed for its whole month ${paidIfRootsNotSuperseded}`);
}
console.log('    Owner silent after its commit (lazy accrual, storage-charge.ts): destroyed 0 until its next block; paid 1,000 UNIT/month to holders');

console.log('\n(d) Group grinding: L humans on one group\'s 16 h list, r ring humans grind a device ID into that group');
const two = p => 3 * p * p * (1 - p) + p ** 3;
for (const [L, r] of [[10000, 1000], [10000, 3000], [10000, 10000], [1000, 1000]]) {
  const p = r / (L + r);
  console.log(`    L=${L}, r=${r}: ring seat share ${(100 * p).toFixed(0)} %, a ring holder storing nothing passes ${(100 * two(p)).toFixed(1)} % of days`);
}
console.log('    For comparison, 10^10 humans, 10 % on 16 h lists, 10^5 groups -> L = 10^4: r = 10^4 humans = 1e-6 of humanity gives 50 % in one group');

console.log('\n(d) Checks per 16 h device: holders x 3 / checkers. Share f of humans on the list (ASSUMED)');
for (const f of [0.5, 0.2, 0.1]) console.log(`    f=${f}: ${(3 / f).toFixed(0)} checks + ${(3 / f).toFixed(0)} disguised reads per checker per day, ~${(3 / f * 0.15).toFixed(1)} MB`);
