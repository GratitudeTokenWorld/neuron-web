// Speed, in a real browser on one thread, of the two ways to make a copy only its owner can make. BigInt is all a page
// has for raw RSA (WebCrypto only signs or pads), so this is the slow end; compiled WebAssembly would be faster (not measured).
import { createRequire } from 'node:module';
const { chromium, firefox } = createRequire(process.argv[2] + '/package.json')('@playwright/test');
const job = async () => {
  const out = {};
  const key = await crypto.subtle.generateKey({ name: 'AES-CTR', length: 256 }, false, ['encrypt']);
  const block = new Uint8Array(8 << 20); let n = 0, t = performance.now();
  while (performance.now() - t < 1500) { await crypto.subtle.encrypt({ name: 'AES-CTR', counter: new Uint8Array(16), length: 64 }, key, block); n++; }
  out.aesMBs = Math.round(n * 8.39 / ((performance.now() - t) / 1000));
  const k = await crypto.subtle.exportKey('jwk', (await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['decrypt', 'encrypt'])).privateKey);
  const big = s => BigInt('0x' + [...atob(s.replace(/-/g, '+').replace(/_/g, '/'))].map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join(''));
  const [N, P, Q, DP, DQ, QI] = [k.n, k.p, k.q, k.dp, k.dq, k.qi].map(big);
  const pow = (b, e, m) => { const T = [1n]; for (let i = 1; i < 32; i++) T.push(T[i - 1] * b % m); const bits = e.toString(2).padStart(Math.ceil(e.toString(2).length / 5) * 5, '0'); let r = 1n; for (let i = 0; i < bits.length; i += 5) { for (let j = 0; j < 5; j++) r = r * r % m; const w = parseInt(bits.slice(i, i + 5), 2); if (w) r = r * T[w] % m; } return r; };
  const lock = x => { const a = pow(x % P, DP, P), b = pow(x % Q, DQ, Q); let h = (a - b) * QI % P; if (h < 0n) h += P; return b + h * Q; };
  const open = y => { let r = y; for (let i = 0; i < 16; i++) r = r * r % N; return r * y % N; };
  const rnd = () => BigInt('0x' + [...crypto.getRandomValues(new Uint8Array(255))].map(b => b.toString(16).padStart(2, '0')).join(''));
  const xs = Array.from({ length: 40 }, rnd), ys = xs.map(lock); if (open(ys[0]) !== xs[0]) throw new Error('does not open');
  const run = (f, a) => { let c = 0; const s = performance.now(); while (performance.now() - s < 2500) { f(a[c % 40]); c++; } return c * 255 / 1e6 / ((performance.now() - s) / 1000); };
  out.rsaLockMBs = run(lock, xs).toFixed(3); out.rsaOpenMBs = run(open, ys).toFixed(2); out.cores = navigator.hardwareConcurrency;
  return out;
};
import { createServer } from 'node:http';
const srv = createServer((_, r) => r.setHeader('content-type', 'text/html').end('<p>')).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
for (const b of [chromium, firefox]) { const w = await b.launch(); const p = await w.newPage(); await p.goto(`http://127.0.0.1:${srv.address().port}`); console.log(b.name(), JSON.stringify(await p.evaluate(job))); await w.close(); }
srv.close();
