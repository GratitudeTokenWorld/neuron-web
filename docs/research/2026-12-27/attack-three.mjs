// All inputs ASSUMED unless marked; outputs DERIVED. Seeded PRNG, runs in < 2 s.
let s=7;const rnd=()=>{s=s+0x6D2B79F5|0;let t=Math.imul(s^s>>>15,1|s);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/2**32};
const g=()=>Math.sqrt(-2*Math.log(rnd()+1e-12))*Math.cos(6.283*rnd());
const Q=(a,p)=>a.slice().sort((x,y)=>x-y)[Math.floor(a.length*p)];
// 1. C: deadline vs the checker<->holder line. Disk part = question-count.mjs's honest phone (0.94 s at 0.1%).
// Line: random checker anywhere: base RTT lognormal median 120 ms; 15% of checks on a loaded mobile line add bufferbloat 300-2000 ms.
const disk=()=>{const sl=Math.exp(.35*g());let t=0;for(let k=0;k<100;k++)t+=3*sl*Math.exp(.4*g());return t+(rnd()<.02?500+rnd()*2000:0)};
const line=()=>120*Math.exp(.6*g())+(rnd()<.15?300+rnd()*1700:0);
const proofUp=(kb,mbit)=>kb*8/(mbit*1e3)*1e3; // ms to upload proofs if they must arrive inside the deadline
console.log('1. C deadline: honest phone fails a burst (middle of 3) at deadline D, line included');
for(const D of [1430,2500,4000]) for(const timedProofs of [false,true]){
  let fail=0,n=20000;for(let i=0;i<n;i++){const b=[0,1,2].map(()=>disk()+line()+(timedProofs?proofUp(150,0.5+rnd()*4.5):0)).sort((a,b)=>a-b)[1];if(b>D)fail++}
  const borrow=r=>Math.min(100,Math.floor((D-20-13)/r));
  console.log(`  D ${D} ms, proofs ${timedProofs?'timed (150 KB, 0.5-5 Mbit up)':'after the hash'}: honest phone fails ${(100*fail/n).toFixed(1)} % of days; near cheater (checker 20 ms) may borrow ${borrow(10)}/${borrow(20)}/${borrow(40)} of 100 from a source 10/20/40 ms away`);}
// 2. Phones online a few hours a day, random window; holder and checkers both phones; a check needs both online at once.
console.log('2. phones as holders and checkers (A and C need the holder online; B-others only the morning key)');
for(const h of [2,4,8,16]){let paid=0,weekFail=0,n=20000;for(let i=0;i<n;i++){let streak=0,anyWeek=false;for(let d=0;d<30;d++){const hs=rnd()*24;let pass=0;for(let c=0;c<3;c++){const cs=rnd()*24;const ov=Math.abs(((hs-cs+36)%24)-12);/*circular start distance*/const dist=Math.min(Math.abs(hs-cs),24-Math.abs(hs-cs));if(dist<h)pass++}const ok=pass>=2;if(ok){paid++;streak=0}else{streak++;if(streak>=7)anyWeek=true}}if(anyWeek)weekFail++}
 console.log(`  ${String(h).padStart(2)} h online/day: paid days ${(100*paid/n/30).toFixed(0)} %, months with a 7-day failure streak (earnings lost + 30-day ban) ${(100*weekFail/n).toFixed(0)} %`)}
// 3. A: owner away, no new distinct copy can be made; holders leave at annual rate c; stand-ins unpaid (assume they also leave).
console.log('3. A private file, owner away: chance all 10 distinct copies are gone');
for(const c of [.1,.3,.5]){const row=[1,2,5,10].map(y=>{const p=(1-c)**y;return (100*(1-p)**10).toFixed(y<2?3:1)+'%'});console.log(`  holder churn ${c*100}%/yr: after 1/2/5/10 years ${row.join(' / ')}; copies left after 5 y ${(10*(1-c)**5).toFixed(1)}`)}
// 4. Heat map + C borrowing + space-for-space: ring of R humans in one city fakes reads of a 1 TB public file it owns.
console.log('4. ring in one city, 1 TB public file it owns, each human counts 2 GB/day, 1 copy per 50 GB/day');
for(const R of [100,300,1000]){const extra=Math.floor(R*2/50);const minted=extra*1000;const credit=extra*1000/10;// GB of free storage earned by "filled" TB
 console.log(`  ${R} humans: ${extra} extra copies placed in their city; ${minted} new UNIT/30 d if all held by the ring with 1 physical copy; their filled-space credit ${credit} GB covers ${Math.min(100,credit/10).toFixed(0)}% of the file's own 1,000 GB fee`)}
