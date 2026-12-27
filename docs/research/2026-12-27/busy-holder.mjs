// Does an honest browser still answer 100 chained questions within 2.5 s while it is busy? N checks at the same moment, then one check while
// ordinary readers take 256 KB pieces without a pause. Chrome, also with its CPU slowed 6 times. node busy-holder.mjs <repo>
import { createRequire } from 'node:module'; import { createServer } from 'node:http';
const { chromium } = createRequire(process.argv[2] + '/package.json')('@playwright/test');
const job = async () => {
  const out = {}, root = await navigator.storage.getDirectory(), P = 24, size = 8 << 20, small = 1 << 20;
  const rnd = n => { const b = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536))); return b; };
  if (!self.ready) {
    for (let i = 0; i < P; i++) { const f = await (await root.getFileHandle('p' + i, { create: true })).createWritable(); await f.write(rnd(size)); await f.close(); }
    self.db = await new Promise((ok, no) => { const r = indexedDB.open('x', 1); r.onupgradeneeded = () => r.result.createObjectStore('b'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    for (let i = 0; i < P; i++) await new Promise((ok, no) => { const t = db.transaction('b', 'readwrite'); t.objectStore('b').put(rnd(small), i); t.oncomplete = ok; t.onerror = () => no(t.error); });
    self.ready = true;
  }
  const opfs = async (i, at, n = 1024) => new Uint8Array(await (await (await root.getFileHandle('p' + i)).getFile()).slice(at, at + n).arrayBuffer());
  const idb = (i, at) => new Promise((ok, no) => { const r = db.transaction('b').objectStore('b').get(i); r.onsuccess = () => ok(r.result.subarray(at % (small - 1024), at % (small - 1024) + 1024)); r.onerror = () => no(r.error); });
  const chain = async read => { const t = performance.now(); let h = rnd(32); for (let q = 0; q < 100; q++) { const v = new DataView(h.buffer), d = await read(v.getUint32(0) % P, v.getUint32(4) % (size - 1024)), j = new Uint8Array(1056); j.set(h); j.set(d, 32); h = new Uint8Array(await crypto.subtle.digest('SHA-256', j)); } return (performance.now() - t) / 1000; };
  for (const [k, read] of [['files', opfs], ['small blocks', idb]]) {
    for (const n of [1, 3, 10, 30]) { let worst = 0; for (let r = 0; r < 2; r++) worst = Math.max(worst, ...await Promise.all(Array.from({ length: n }, () => chain(read)))); out[`${k}, ${n} at once`] = +worst.toFixed(2); }
    for (const n of [4, 16]) { let on = true, bytes = 0; const t = performance.now(); const load = Array.from({ length: n }, async () => { while (on) { const b = await opfs(Math.floor(Math.random() * P), Math.floor(Math.random() * (size - 262144)), 262144); await crypto.subtle.digest('SHA-256', b); bytes += b.length; } });
      const xs = [await chain(read), await chain(read)]; on = false; await Promise.all(load); out[`${k}, 1 check + ${n} readers`] = `${Math.max(...xs).toFixed(2)} (readers got ${Math.round(bytes / 1e6 / ((performance.now() - t) / 1000))} MB/s)`; }
  }
  return out;
};
const srv = createServer((_, r) => r.setHeader('content-type', 'text/html').end('<p>')).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
const w = await chromium.launch(), p = await w.newPage(); await p.goto(`http://127.0.0.1:${srv.address().port}`); console.log('Chrome, slowest in seconds', JSON.stringify(await p.evaluate(job), null, 1));
await (await p.context().newCDPSession(p)).send('Emulation.setCPUThrottlingRate', { rate: 6 }); console.log('CPU 6 times slower', JSON.stringify(await p.evaluate(job), null, 1)); await w.close(); srv.close();
