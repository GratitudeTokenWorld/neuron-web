// 100 chained questions inside a browser: 1 KB at a random place of a random stored part, then a hash that picks the next. OPFS as the app keeps
// parts of 4 MB and more; IndexedDB as it keeps smaller blocks (a read brings the whole block). Chrome also with its CPU slowed 6 times.
import { createRequire } from 'node:module'; import { createServer } from 'node:http';
const { chromium, firefox } = createRequire(process.argv[2] + '/package.json')('@playwright/test');
const job = async () => {
  const out = {}, root = await navigator.storage.getDirectory(), P = 24, size = 8 << 20, small = 1 << 20;
  const rnd = n => { const b = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536))); return b; };
  if (!self.ready) {
    for (let i = 0; i < P; i++) { const f = await (await root.getFileHandle('p' + i, { create: true })).createWritable(); await f.write(rnd(size)); await f.close(); }
    self.db = await new Promise((ok, no) => { const r = indexedDB.open('x', 1); r.onupgradeneeded = () => r.result.createObjectStore('b'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    for (let i = 0; i < P; i++) await new Promise((ok, no) => { const t = db.transaction('b', 'readwrite'); t.objectStore('b').put(rnd(small), i); t.oncomplete = ok; t.onerror = () => no(t.error); });
    self.ready = true;
  }
  const opfs = async (i, at) => new Uint8Array(await (await (await root.getFileHandle('p' + i)).getFile()).slice(at, at + 1024).arrayBuffer());
  const idb = (i, at) => new Promise((ok, no) => { const r = db.transaction('b').objectStore('b').get(i); r.onsuccess = () => ok(r.result.subarray(at % (small - 1024), at % (small - 1024) + 1024)); r.onerror = () => no(r.error); });
  for (const [k, read] of [['opfs', opfs], ['indexedDB 1 MB blocks', idb]]) {
    const xs = [];
    for (let r = 0; r < 7; r++) { const t = performance.now(); let h = rnd(32); for (let q = 0; q < 100; q++) { const v = new DataView(h.buffer); const d = await read(v.getUint32(0) % P, v.getUint32(4) % (size - 1024)); const j = new Uint8Array(1056); j.set(h); j.set(d, 32); h = new Uint8Array(await crypto.subtle.digest('SHA-256', j)); } xs.push((performance.now() - t) / 1000); }
    xs.sort((a, b) => a - b); out[k] = `${xs[3].toFixed(2)} s, slowest of 7: ${xs[6].toFixed(2)} s`;
  }
  return out;
};
const srv = createServer((_, r) => r.setHeader('content-type', 'text/html').end('<p>')).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
for (const b of [chromium, firefox]) { const w = await b.launch(), p = await w.newPage(); await p.goto(`http://127.0.0.1:${srv.address().port}`); console.log(b.name(), JSON.stringify(await p.evaluate(job))); if (b === chromium) { await (await p.context().newCDPSession(p)).send('Emulation.setCPUThrottlingRate', { rate: 6 }); console.log('chromium, CPU 6 times slower', JSON.stringify(await p.evaluate(job))); } await w.close(); }
srv.close();
