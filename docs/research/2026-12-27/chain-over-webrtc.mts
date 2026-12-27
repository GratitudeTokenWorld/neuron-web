// The timed chain over real WebRTC (the app's own transport). Checker C, holder H, source S in one process; the namespace
// delays every packet, so C-H and H-S are equally far. argv: rtt label, file, modes
import { pathToFileURL } from 'node:url'; import { resolve } from 'node:path'; import { openSync, readSync, fstatSync } from 'node:fs'; import { createHash } from 'node:crypto';
import { installRtcGlobals } from './src/storage-node/rtc-adapter.ts';
const rtc = await import(pathToFileURL(resolve('node_modules/node-datachannel/dist/esm/polyfill/index.mjs')).href); installRtcGlobals(rtc.RTCPeerConnection);
const { Network, Hubs } = await import(pathToFileURL(resolve('node_modules/@sinclair/smoke/index.mjs')).href);
const Stream = await import(pathToFileURL(resolve('node_modules/@sinclair/smoke/stream/index.mjs')).href);
const [label, file, modes] = [process.argv[2]!, process.argv[3]!, process.argv[4]!.split(',')];
const fd = openSync(file, 'r'), size = fstatSync(fd).size, Q = 100;
const piece = (at: number) => { const b = Buffer.alloc(1024); readSync(fd, b, 0, 1024, at); return b; };
const mk = async () => { const hub = new Hubs.Private(); return { net: new Network({ hub }), addr: await hub.address() as string }; };
const C = await mk(), H = await mk(), S = await mk(); const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
S.net.Http.listen({ port: 5891 }, async (req: Request) => { const w = Number(new URL(req.url, 'http://x').searchParams.get('w') ?? 0); if (w) await sleep(w); const m = /bytes=(\d+)-/.exec(req.headers.get('range') ?? '')!; const b = piece(Number(m[1])); return new Response(new Uint8Array(b).buffer, { status: 206, headers: { 'Content-Range': `bytes ${m[1]}-${Number(m[1]) + 1023}/${size}`, 'Content-Length': '1024' } }); });
S.net.Net.listen({ port: 7000 }, async (sock: unknown) => { const d = new Stream.FrameDuplex(sock as never); for (;;) { const q = await d.read(); if (!q) return; const v = new DataView(q.buffer, q.byteOffset); const w = v.getUint32(8); if (w) await sleep(w); await d.write(new Uint8Array(piece(Number(v.getBigUint64(0))))); } });
let raw: { read(): Promise<Uint8Array | null>; write(b: Uint8Array): Promise<void> } | undefined;
const ask: Record<string, (at: number, w: number) => Promise<Uint8Array>> = {
  own: async at => piece(at),
  http: async (at, w) => new Uint8Array(await (await H.net.Http.fetch(`http://${S.addr}:5891/block/x?w=${w}`, { headers: { Range: `bytes=${at}-${at + 1023}` } })).arrayBuffer()),
  raw: async (at, w) => { raw ??= new Stream.FrameDuplex(await H.net.Net.connect({ hostname: S.addr, port: 7000 }) as never) as never; const q = new DataView(new ArrayBuffer(12)); q.setBigUint64(0, BigInt(at)); q.setUint32(8, w); await raw!.write(new Uint8Array(q.buffer)); return (await raw!.read())!; },
};
H.net.Net.listen({ port: 7001 }, async (sock: unknown) => { const d = new Stream.FrameDuplex(sock as never); for (;;) { const q = await d.read(); if (!q) return; const [n, m, w] = JSON.parse(Buffer.from(q).toString()); let h = createHash('sha256').update(n).digest(); for (let i = 0; i < Q; i++) h = createHash('sha256').update(h).update(await ask[m]!(Math.floor(h.readUIntBE(0, 6) / 2 ** 48 * (size - 1024)), w)).digest(); await d.write(new Uint8Array(h)); } });
const line = new Stream.FrameDuplex(await C.net.Net.connect({ hostname: H.addr, port: 7001 }) as never) as unknown as NonNullable<typeof raw>;
const check = async (m: string, w: number) => { const t = performance.now(); await line.write(new Uint8Array(Buffer.from(JSON.stringify([String(Math.random()), m, w])))); const r = await line.read(); if (r?.length !== 32) throw new Error('no answer'); return (performance.now() - t) / 1000; };
await check('own', 0); if (modes.some(m => m !== 'own')) { await ask.http(0, 0); await ask.raw(0, 0); }
for (const m of modes) { const [k, w] = m.split(':'); const xs = []; for (let i = 0; i < (Number(w) ? 1 : k === 'own' ? 9 : 3); i++) xs.push(await check(k!, Number(w ?? 0))); xs.sort((a, b) => a - b); console.log(`rtt ${label} ms  ${m.padEnd(9)} ${xs.map(x => x.toFixed(2)).join(' ')} s`); }
process.exit(0);
