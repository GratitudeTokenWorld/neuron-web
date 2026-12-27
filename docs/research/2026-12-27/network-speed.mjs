import https from 'node:https';
const hr=()=>performance.now(), med=a=>[...a].sort((x,y)=>x-y)[a.length>>1], p=(a,q)=>[...a].sort((x,y)=>x-y)[Math.min(a.length-1,Math.floor(a.length*q))];
const get=(url,agent,range)=>new Promise((ok,no)=>{const t=hr();let n=0,first;https.get(url,{agent,headers:range?{Range:`bytes=${range[0]}-${range[1]}`}:{}},r=>{r.on('data',d=>{first??=hr()-t;n+=d.length});r.on('end',()=>ok({ms:hr()-t,first,n,code:r.statusCode,h:r.headers}));}).on('error',no)});
async function run(name,url){
  const a=new https.Agent({keepAlive:true,maxSockets:1});
  const h=await get(url,a,[0,0]); const size=+(h.h['content-range']||'').split('/')[1]; if(h.code!==206||!size){console.log(name,'no ranges',h.code);return}
  console.log(`\n${name}: object ${(size/1e6).toFixed(0)} MB, first request incl. connection ${h.ms.toFixed(0)} ms`);
  const at=len=>{const o=Math.floor(Math.random()*(size-len));return[o,o+len-1]};
  const seq=[];for(let i=0;i<50;i++)seq.push((await get(url,a,at(1024))).ms);
  console.log(`  1 KB, one after another: middle ${med(seq).toFixed(0)} ms, slow 10% ${p(seq,.9).toFixed(0)} ms, 50 in a row ${(seq.reduce((x,y)=>x+y)/1e3).toFixed(2)} s`);
  for(const len of [1e4,1e5,1e6,3e6,1e7,3e7].filter(l=>l<size*.9)){const t=[];for(let i=0;i<(len>5e6?2:5);i++)t.push((await get(url,a,at(len))).ms);console.log(`  ${(len/1e6).toString().padStart(5)} MB: ${(med(t)/1e3).toFixed(2)} s  (${(len*8/med(t)/1e3).toFixed(0)} Mbit/s)`)}
  if(name.startsWith('S3')){const b=new https.Agent({keepAlive:true,maxSockets:50});await Promise.all(Array.from({length:50},()=>get(url,b,at(1024))));const T=[];for(let k=0;k<5;k++){const t=hr();await Promise.all(Array.from({length:50},()=>get(url,b,at(1024))));T.push(hr()-t)}console.log(`  50 at once, warm connections: middle ${med(T).toFixed(0)} ms, worst of 5 ${Math.max(...T).toFixed(0)} ms`);b.destroy()}
  a.destroy();
}
for(const [n,u] of [['S3 US east','https://noaa-ghcn-pds.s3.amazonaws.com/csv/by_year/2020.csv'],['S3 US west','https://sentinel-cogs.s3.us-west-2.amazonaws.com/sentinel-s2-l2a-cogs/36/Q/WD/2020/7/S2A_36QWD_20200701_0_L2A/B04.tif']]) try{await run(n,u)}catch(e){console.log(n,'failed',e.message)}
