// Timed whole-shelf check: how much may a cheater borrow? ASSUMED: deadline D covers the slowest honest phone (0.94 s per
// question-count.mjs) x1.2 plus a far checker's round trip; cheater on a PC (0.13 ms/question, MEASURED in the draft).
const binomTail=(n,p,k)=>{let s=0,c=1;for(let i=0;i<=n;i++){if(i>0)c=c*(n-i+1)/i;if(i>k)s+=c*p**i*(1-p)**(n-i)}return s};
for (const D of [1.13, 1.43]) for (const c of [0.02, 0.05]) for (const r of [0.005, 0.01, 0.02, 0.04]) {
  const B = Math.floor((D - c - 100 * 0.00013) / r);
  const need = [0, .2, .4, .5, .6, .8].map(f => [f, 1 - binomTail(100, 1 - f, B)]).find(([, ok]) => ok >= 0.99);
  console.log(`D ${D}s checker RTT ${c*1e3}ms source ${r*1e3}ms: may borrow ${Math.min(B,100)}/100; keeps >= ${need ? need[0]*100 : '>80'}% to pass 99% of bursts`);
}
for (const a of [0.05, 0.1, 0.2, 0.33]) console.log(`colluding share ${a}: 2 of 3 = ${(3*a*a-2*a**3).toFixed(3)}, 2 of 5 = ${(1-(1-a)**5-5*a*(1-a)**4).toFixed(3)}`);
for (const p of [0.7, 0.9, 0.99]) console.log(`checker available ${p}: honest holder paid on ${(3*p*p-2*p**3).toFixed(3)} of days`);
// faked popularity: N humans each read one S GB file once a day; copies = max(10, reads/50); extra copies pay S UNIT / 30 d each.
for (const S of [1, 10, 100]) for (const N of [10, 100, 1000]) { const copies = Math.max(10, Math.floor(N * S / 50)); console.log(`file ${S} GB, ${N} humans: ${copies} copies, new UNIT/person/30d = ${((copies - 10) * S / N).toFixed(1)}`); }
