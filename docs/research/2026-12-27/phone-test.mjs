// A page that times the 100 chained questions on a real phone: on the browser's own storage, on a file picked from a memory card, and the
// answer's way over the phone's line. Serves only this page and takes its results. node phone-test.mjs [port] [results file]
// Or as one file for any web server, which sends nothing and shows the result to copy: node phone-test.mjs --static <file>
import { createServer } from 'node:http'; import { appendFileSync, writeFileSync } from 'node:fs';
const still = process.argv[2] === '--static', port = Number(process.argv[2] ?? 5199), out = process.argv[3] ?? 'phone-results.jsonl', MAX = 256 * 1024;
const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Phone storage test</title>
<style>:root{color-scheme:light dark}body{font:17px/1.5 system-ui;margin:0 auto;max-width:34rem;padding:20px}h1{font-size:1.5rem}button,.pick{display:block;box-sizing:border-box;width:100%;font:inherit;font-weight:600;padding:14px;margin:12px 0;border:0;border-radius:10px;background:#2459d3;color:#fff;text-align:center;cursor:pointer}
button:disabled,.off{opacity:.5}input{position:absolute;opacity:0;width:1px;height:1px}input:focus-visible+.pick{outline:3px solid #f90}td{padding:6px 12px 6px 0;vertical-align:top}small{opacity:.8}</style>
<h1>Phone storage test</h1>
<p>This checks whether your phone can prove quickly enough that it keeps files. It takes about a minute. Keep this page open and the screen on.</p>
<p><small>It writes 400 MB of random data in this browser and deletes it at the end. ${still ? 'Nothing is sent anywhere: the result appears below for you to copy.' : "The times and your browser's name are sent to the computer running the test. Nothing else is."}</small></p>
<button id="go">1. Test the phone</button>
<input type="file" id="f"><label class="pick" for="f">2. Test a memory card (optional)</label>
<p><small>For a memory card, pick a large video that is stored on the card. It is only read here, never sent.</small></p>
<p id="s" role="status"></p><table id="t"></table>
${still ? '<button id="c" hidden>Copy the result</button>' : ''}
<script>
const $=i=>document.getElementById(i),say=m=>{$('s').textContent=m},KB=1024,PART=8<<20,N=50,SMALL=1<<20,M=24;
const row=(a,b)=>{const r=$('t').insertRow();r.insertCell().textContent=a;r.insertCell().textContent=b};
const rnd=n=>{const b=new Uint8Array(n);for(let i=0;i<n;i+=65536)crypto.getRandomValues(b.subarray(i,Math.min(n,i+65536)));return b};
async function chain(read){const xs=[];for(let r=0;r<9;r++){const t=performance.now();let h=rnd(32);for(let q=0;q<100;q++){const v=new DataView(h.buffer),d=await read(v.getUint32(0),v.getUint32(4)),j=new Uint8Array(32+KB);j.set(h);j.set(d,32);h=new Uint8Array(await crypto.subtle.digest('SHA-256',j))}xs.push((performance.now()-t)/1000)}
 return{first:+xs[0].toFixed(3),middle:+[...xs].sort((a,b)=>a-b)[4].toFixed(3),slowest:+Math.max(...xs).toFixed(3)}}
const show=(n,r)=>row(n,r.middle+' s (slowest '+r.slowest+' s) '+(r.slowest<2.5?'✓ fast enough':'✗ too slow'));
const still=${still},all=[];
async function send(o){o={...o,browser:navigator.userAgent,memoryGB:navigator.deviceMemory,cores:navigator.hardwareConcurrency,net:navigator.connection&&navigator.connection.effectiveType};all.push(o);
 if(still){$('c').hidden=false;$('c').onclick=async()=>{try{await navigator.clipboard.writeText(JSON.stringify(all));say('Copied. Paste it into the chat.')}catch{say('Could not copy. Please take a screenshot.')}};say('Done. Copy the result, or take a screenshot.');return}
 try{const r=await fetch('result',{method:'POST',body:JSON.stringify(o)});if(!r.ok)throw 0;say('Done. The result was sent.')}catch{say('Done, but the result could not be sent. Please take a screenshot.')}}
const busy=b=>{$('go').disabled=b;$('f').disabled=b;document.querySelector('label').classList.toggle('off',b)};
const clean=async()=>{try{const root=await navigator.storage.getDirectory();await root.removeEntry('phone-test',{recursive:true})}catch{}await new Promise(r=>{const q=indexedDB.deleteDatabase('phone-test');q.onsuccess=q.onerror=q.onblocked=r})};
$('go').onclick=async()=>{const q=await navigator.storage.estimate().catch(()=>({}));if(!(q.quota-q.usage>2e9)){say('Not started: this browser has less than 2 GB free, and filling it could remove other sites’ data.');return}busy(true);const o={kind:'phone'};let db,lock;try{try{lock=await navigator.wakeLock.request('screen')}catch{}
 await clean();
 try{const dir=await(await navigator.storage.getDirectory()).getDirectoryHandle('phone-test',{create:true}),t=performance.now();
  for(let i=0;i<N;i++){say('Writing test data: '+Math.round(i/N*100)+'%');const w=await(await dir.getFileHandle('p'+i,{create:true})).createWritable();await w.write(rnd(PART));await w.close()}
  o.writeMBs=Math.round(N*PART/1e6/((performance.now()-t)/1000));say('Asking 900 questions…');
  o.files=await chain(async(a,b)=>new Uint8Array(await(await(await dir.getFileHandle('p'+a%N)).getFile()).slice(b%(PART-KB),b%(PART-KB)+KB).arrayBuffer()));show('Large files',o.files)}catch(e){o.filesError=String(e);row('Large files','could not be tested: '+e.name)}
 try{db=await new Promise((k,n)=>{const r=indexedDB.open('phone-test',1);r.onupgradeneeded=()=>r.result.createObjectStore('b');r.onsuccess=()=>k(r.result);r.onerror=()=>n(r.error)});
  for(let i=0;i<M;i++)await new Promise((k,n)=>{const t=db.transaction('b','readwrite');t.objectStore('b').put(rnd(SMALL),i);t.oncomplete=k;t.onerror=()=>n(t.error)});
  say('Asking about small files…');o.small=await chain((a,b)=>new Promise((k,n)=>{const at=b%(SMALL-KB),r=db.transaction('b').objectStore('b').get(a%M);r.onsuccess=()=>k(r.result.slice(at,at+KB));r.onerror=()=>n(r.error)}));show('Small files',o.small)}catch(e){o.smallError=String(e);row('Small files','could not be tested: '+e.name)}
 if(!still){say('Sending an answer…');const xs=[];for(let i=0;i<5;i++){const t=performance.now();await fetch('answer',{method:'POST',body:rnd(160*KB)});xs.push((performance.now()-t)/1000)}o.sendAnswer=xs.map(x=>+x.toFixed(2));row('Sending the answer (not part of the limit)',[...xs].sort((a,b)=>a-b)[2].toFixed(2)+' s')}
}catch(e){o.error=String(e)}finally{if(db)db.close();await clean();try{lock&&lock.release()}catch{}}await send(o);busy(false)};
$('f').onchange=async()=>{const f=$('f').files[0];if(!f)return;if(f.size<100e6){say('Please pick a file larger than 100 MB.');return}busy(true);say('Asking 900 questions…');const o={kind:'card',sizeMB:Math.round(f.size/1e6)};
 try{o.card=await chain(async(a,b)=>new Uint8Array(await(at=>f.slice(at,at+KB).arrayBuffer())(Math.floor((a*4294967296+b)%(f.size-KB)))));show('Memory card',o.card)}catch(e){o.cardError=String(e);row('Memory card','could not be tested: '+e.name)}await send(o);busy(false);$('f').value=''};
</script></html>`;
if (still) { writeFileSync(process.argv[3], page); process.exit(0); }
createServer((q, r) => {
  const path = q.url.split('?')[0]; r.setHeader('cache-control', 'no-store');
  if (q.method === 'GET' && path === '/') return r.setHeader('content-type', 'text/html; charset=utf-8').end(page);
  if (q.method !== 'POST' || (path !== '/result' && path !== '/answer')) return r.writeHead(404).end();
  let n = 0; const parts = [];
  q.on('data', d => { n += d.length; if (n > MAX) { r.writeHead(413).end(); q.destroy(); } else if (path === '/result') parts.push(d); });
  q.on('end', () => { if (n > MAX) return; if (path === '/result') { if (n > 4096) return r.writeHead(413).end(); try { const line = JSON.stringify({ at: new Date().toISOString(), ...JSON.parse(Buffer.concat(parts).toString()) }); appendFileSync(out, line + '\n'); console.log(line); } catch { return r.writeHead(400).end(); } } r.end('ok'); });
}).listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}`));
