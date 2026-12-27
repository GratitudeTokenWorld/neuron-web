// Can a timed chain of tiny random reads over a holder's whole shelf tell holder from borrower?
// Honest step = its disk; borrower = min(one round trip per step, download the shelf it lacks once, or each touched 8 MB block).
// Step/transport costs MEASURED on this PC (~0.13 ms disk); device classes and lines ASSUMED.
const MB=1e6/8*8, dev={ 'this PC (SSD)':.13,'SD card board':1.5,'phone browser':3,'old spinning disk':12 };
const N=200, rnd=(s=>()=>((s=Math.imul(s^s>>>15,2246822507)+0x9e3779b9|0)>>>0)/2**32)(7);
const g=()=>Math.sqrt(-2*Math.log(rnd()+1e-12))*Math.cos(6.283*rnd());
const q=(a,p)=>a.sort((x,y)=>x-y)[Math.min(a.length-1,Math.floor(a.length*p))];
const honest=(ms)=>{const a=[];for(let i=0;i<4000;i++){const slow=Math.exp(.35*g());let t=0;for(let k=0;k<N;k++)t+=ms*slow*Math.exp(.4*g());a.push(t+(rnd()<.02?500+rnd()*2000:0))}return a};
console.log('HONEST seconds for',N,'questions (typical / slowest 1%)');
for(const[k,v]of Object.entries(dev)){const a=honest(v);console.log(' ',k.padEnd(20),(q(a,.5)/1e3).toFixed(2),'/',(q(a,.99)/1e3).toFixed(2))}
console.log('BORROWER seconds, best of its tricks, by shelf size and line (round trip to nearest source)');
for(const rtt of [2,10,20,40]) for(const mbit of [100,1000]){ const row=[]; for(const gb of [.003,.1,1,10,100]){
  const bytes=gb*1e9, blocks=Math.max(1,Math.ceil(bytes/8.4e6)), touched=blocks*(1-(1-1/blocks)**N);
  const step=N*(rtt+.3), all=bytes*8/(mbit*1e3)+rtt, perBlock=touched*Math.min(8.4e6,bytes)*8/(mbit*1e3)+touched*rtt;
  row.push((Math.min(step,all,perBlock)/1e3).toFixed(2).padStart(7)) }
  console.log(`  ${String(rtt).padStart(2)} ms ${String(mbit).padStart(4)} Mbit`,'3MB/100MB/1GB/10GB/100GB:',row.join(' ')) }
console.log('PARTIAL: keeps share f, fetches the rest at 20 ms: seconds'); for(const f of [.5,.8,.9,.95,.99]) console.log('  keeps',f,(N*(1-f)*20.3/1e3+N*f*.13/1e3).toFixed(2));
console.log('PARTIAL without a source: chance to pass one check of',N); for(const f of [.9,.99,.999]) console.log('  keeps',f,(f**N).toExponential(1),' passes 30 daily checks:',(f**(N*30)).toExponential(1));
console.log('REPLY with proofs, 1 KB pieces of 8 MB blocks, 13 levels:',((N*(1024+13*32))/1e3).toFixed(0),'KB; hash only (checker has the bytes): 0.03 KB');
console.log('EARN per 30 days at 1 UNIT per GB held: full / half / 10% / 5% filled'); for(const [n,c] of [['phone 10 GB',10],['small device 100 GB',100],['server 10 TB',10000]]) console.log('  ',n,[1,.5,.1,.05].map(x=>c*x).join(' / '));
