// The storage node's own path over a real self-run S3 server (floci 2.7.0), and the 100 chained questions when the files lie only there.
// npx tsx own-s3-server.mts <repo> http://127.0.0.1:4566
import { createHash, randomBytes } from 'node:crypto'; import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { pathToFileURL } from 'node:url';
const R = pathToFileURL(process.argv[2]! + '/src/').href, E = process.argv[3]!;
const { claimStoreAccount, openStore, prepareStoreDirs } = await import(R + 'storage-node/program-dirs.ts'); const { openDataDir } = await import(R + 'storage-node/data-dir.ts');
const { parseConfig } = await import(R + 'storage-node/program-config.ts'); const { keepSharedKey } = await import(R + 'storage-node/program-group.ts'); const { computeCID } = await import(R + 'network/smoke/cid.ts');
const root = mkdtempSync(join(tmpdir(), 'own-s3-')), key = join(root, 'key.json'); writeFileSync(key, JSON.stringify({ accessKeyId: 'AKIDTEST', secretAccessKey: 'not-a-real-one' })); chmodSync(key, 0o600);
let bad = 0; const ok = (n: string, v: boolean, x = '') => { if (!v) bad++; console.log(v ? 'ok  ' : 'FAIL', n, x); };
console.log('bucket', (await fetch(E + '/neuron-node', { method: 'PUT' })).status);
const node = async (name: string, prefix: string) => {
  const c = parseConfig(JSON.stringify({ dataDir: join(root, name), markDir: join(root, name + '-marks'), offerGB: 5, localGB: 0.001, s3: { endpoint: E, bucket: 'neuron-node', region: 'us-east-1', prefix, credentialsFile: key } }), 'config');
  const account = { s3: c.s3!, budget: c.budget!, localGB: c.localGB!, env: {} }; prepareStoreDirs(c, true); await (await openDataDir(c.dataDir, { init: true })).close();
  return { c, account, init: () => claimStoreAccount({ ...c, account }), open: async () => { const s = await openStore({ ...c, account }); await s.running(); return s; } };
};
const a = await node('a', 'node-a'); await a.init(); let s = await a.open();
const held = new Map<string, Uint8Array>();
for (let i = 0; i < 64; i++) { const b = new Uint8Array(randomBytes(i < 24 ? 8 << 20 : i < 44 ? 1 << 20 : 3000 + i)), cid = await computeCID(b); await s.blocks.write(cid, b); held.set(cid, b); }
await s.close(); s = await a.open(); const t = await s.tierState(); console.log('after a restart:', JSON.stringify({ disk: t?.local, server: t?.remote }));
let same = 0; for (const [cid, b] of held) { const r = await s.blocks.serve(new Request(`http://n/block/${cid}`)); if (r.status === 200 && Buffer.compare(new Uint8Array(await r.arrayBuffer()), b) === 0) same++; } ok('every block comes back after a restart', same === 64, `${same}/64`);
const big = [...held].filter(([, b]) => b.length >= 1 << 20), ts: number[] = []; let wrong = 0;
for (let r = 0; r < 9; r++) { const t0 = performance.now(); let h = randomBytes(32); for (let q = 0; q < 100; q++) { const [cid, b] = big[h.readUInt32BE(0) % big.length]!, at = h.readUInt32BE(4) % (b.length - 1024);
  const g = new Uint8Array(await (await s.blocks.serve(new Request(`http://n/block/${cid}`, { headers: { range: `bytes=${at}-${at + 1023}` } }))).arrayBuffer()); if (g.length !== 1024 || Buffer.compare(g, b.subarray(at, at + 1024))) wrong++; h = createHash('sha256').update(h).update(g).digest(); } ts.push((performance.now() - t0) / 1000); }
ts.sort((x, y) => x - y); ok('100 chained questions, right bytes', wrong === 0, `${ts[4]!.toFixed(2)} s, slowest of 9: ${ts[8]!.toFixed(2)} s`);
await s.close(); const b = await node('b', 'node-a'); ok('another node may not take the same prefix', await b.init().then(() => false, (e: Error) => /another node/.test(e.message)));
const c = await node('c', 'node-c'); await c.init(); const s1 = await a.open(), s2 = await c.open(); const keys: (string | undefined)[] = [];
for (const [x, y] of [[s1, a], [s2, c]] as const) { const k = keepSharedKey({ remote: x.account!.remote.s3, where: x.account!.where, dir: y.c.indexDir, use: () => {}, log: () => {} }); await k.refresh(); keys.push(k.key()?.pub); k.stop(); }
ok('two nodes on one server name the same shared key', !!keys[0] && keys[0] === keys[1]); await s1.close(); await s2.close();
rmSync(root, { recursive: true, force: true }); console.log(bad ? `${bad} FAILED` : 'ALL OK'); process.exit(bad ? 1 : 0);
