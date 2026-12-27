// How many questions? Same device/jitter model as timed-check.mjs (ASSUMED), 3 bursts a day, the middle one counts.
let s=11;const rnd=()=>{s=s+0x6D2B79F5|0;let t=Math.imul(s^s>>>15,1|s);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/2**32};
const g=()=>Math.sqrt(-2*Math.log(rnd()+1e-12))*Math.cos(6.283*rnd());
const burst=(N,ms)=>{const slow=Math.exp(.35*g());let t=0;for(let k=0;k<N;k++)t+=ms*slow*Math.exp(.4*g());return t+(rnd()<.02?500+rnd()*2000:0)};
const mid=(N,ms)=>[burst(N,ms),burst(N,ms),burst(N,ms)].sort((a,b)=>a-b)[1];
const q=(a,p)=>a.sort((x,y)=>x-y)[Math.floor(a.length*p)];
console.log('  N | honest phone, slowest 0.1% of days | cheater 10 / 20 / 40 ms away, FASTEST 1% (jitter 15%) | deadline fits?');
for(const N of [10,25,50,100,200]){const h=q(Array.from({length:20000},()=>mid(N,3)),.999);const b=[10,20,40].map(r=>q(Array.from({length:4000},()=>{let t=0;for(let k=0;k<N;k++)t+=r*Math.exp(.15*g());return t}),.01));
 const f=.01;console.log(String(N).padStart(3),'|',(h/1e3).toFixed(2),'s |',b.map(x=>(x/1e3).toFixed(2)).join(' / '),'|',b.map(x=>x>h*1.2?'yes':'no').join(' / '),'| misses 1% missing after 30 days:',((1-f)**(N*90)).toExponential(1),' 0.1%:',((1-.001)**(N*90)).toExponential(1))}
