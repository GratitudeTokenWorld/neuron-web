// A ring in one city reads its own public file so that extra copies are made and paid, and keeps one real copy between its members
// (they are near each other and run changed software, so the check passes). Does it pay? DERIVED from ASSUMED: network size, the
// city holds 2 % of all devices, honest devices have 136 GB free on average (placement.ts, 30 % full), a claim counts up to 1,000 GB per
// person, one copy per 50 GB read a day, a person counts for 2 GB of a file and 100 GB in all per day. Fee 10 UNIT per GB per 30 days.
const run = (N, R, S, perPart) => {
  const share = L => R * 1000 / (R * 1000 + L * 136), city = share(N * .02), world = share(N);
  const read = Math.min(2, S), extra = Math.max(0, R * read / 50 - 10), paidGB = perPart ? read : S; // perPart: only the parts that were read get the extra copies
  const net = extra * paidGB * city + 10 * S * world - 10 * S, files = Math.floor(100 / read);
  return { city, perFile: net, perPerson: Math.max(0, net * files / R) };
};
for (const N of [1e3, 1e5, 1e6, 1e8]) for (const R of [30, 300, 3000]) { if (R > N * .5) continue;
  const f = (S, p) => { const r = run(N, R, S, p); return r.perPerson.toFixed(r.perPerson < 10 ? 1 : 0); };
  console.log(`network ${N.toLocaleString('en')} people, ring ${R}: UNIT per member per 30 days, whole file copied: 2 GB ${f(2, false)} / 100 GB ${f(100, false)} / 1 TB ${f(1000, false)} | only the parts read: ${f(2, true)} / ${f(100, true)} / ${f(1000, true)}`); }
