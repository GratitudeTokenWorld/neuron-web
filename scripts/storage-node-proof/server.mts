/**
 * Throwaway storage server for run.mts: the app's own block handler, signalling
 * hubs and smoke, on node-datachannel. Bundled by run.mts and started on Linux.
 *
 *   node server.mjs <dataDir>     env: BIND, FORWARDED (run.mts sets them), RELAY, CONTROL, and what-ifs:
 *   KEEP_ENDED=1  without the adapter's rule for ended connections
 *   ONE_CHUNK=1   an 8 MB block handed to smoke whole, not in the 64 KB pieces of Blob.stream()
 *   SCTP='{...}'  node-datachannel's setSctpSettings
 *   NO_DIRECT=1   gossip without marking the relay a direct peer
 */
import './globals.mts';
import { PUBLIC_PORT, SERVER_PORT } from './forward.mts';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, openAsBlob, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket as WsSocket } from 'ws';
import { createLibp2p } from 'libp2p';
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { identify } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { gossipsub } from '@chainsafe/libp2p-gossipsub';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { Network } from '@sinclair/smoke';
import { applyGossipsubCompat } from '../../src/network/gossipsub-compat';
import { gossipSubAdapter } from '../../src/network/node/peers';
import { GossipSubHub, RelayHub } from '../../src/network/smoke/hubs';
import { SMOKE_BLOCK_PORT, createBlockHandler } from '../../src/network/smoke/block-server';
import { OPFS_WRITE_THRESHOLD } from '../../src/network/smoke/manifest';
import { computeCID } from '../../src/network/smoke/cid';

/* eslint-disable @typescript-eslint/no-explicit-any */
const dir = process.argv[2]!;
const relay = process.env.RELAY || '127.0.0.1';
const control = Number(process.env.CONTROL || 9890);
mkdirSync(join(dir, 'blocks'), { recursive: true });

(globalThis as any).WebSocket ??= WsSocket;

// ── Blocks: 16 KB, 256 KB, 1 MB, 8 MB of repeatable noise, kept in files ──
const file = (cid: string) => join(dir, 'blocks', cid);
function noiseBytes(size: number): Uint8Array {
  const out = Buffer.alloc(size);
  for (let at = 0, i = 0; at < size; at += 32, i++) createHash('sha256').update(`${size}:${i}`).digest().copy(out, at);
  return new Uint8Array(out);
}
const blocks: { size: number; cid: string }[] = [];
for (const size of [16 * 1024, 256 * 1024, 1024 * 1024, 8 * 1024 * 1024]) {
  const data = noiseBytes(size);
  const cid = await computeCID(data);
  if (!existsSync(file(cid))) writeFileSync(file(cid), data);
  blocks.push({ size, cid });
}
const isLarge = async (cid: string) => existsSync(file(cid)) && (await openAsBlob(file(cid))).size >= OPFS_WRITE_THRESHOLD;
const cidOf = (path: string) => path.slice('/blocks/'.length);
const handler = createBlockHandler({
  fs: {
    exists: async (p: string) => existsSync(file(cidOf(p))) && !(await isLarge(cidOf(p))),
    read: async (p: string) => new Uint8Array(readFileSync(file(cidOf(p)))),
    write: async (p: string, d: Uint8Array) => writeFileSync(file(cidOf(p)), d),
    readdir: async () => readdirSync(join(dir, 'blocks')),
  } as any,
  opfs: {
    read: async (cid: string) => {
      if (!existsSync(file(cid))) return null;
      const blob = await openAsBlob(file(cid));
      if (!process.env.ONE_CHUNK) return blob;
      return { size: blob.size, slice: (a: number, b: number) => blob.slice(a, b),
        stream: () => new ReadableStream({ async start(c) { c.enqueue(new Uint8Array(await blob.arrayBuffer())); c.close(); } }) };
    },
    write: async (cid: string, d: Uint8Array) => writeFileSync(file(cid), d),
  } as any,
  onReadReceipt: () => undefined,
  onProviderProof: () => async (nonce) => ({ nonce }),
  onBlockPush: () => ({ admit: () => true, received: () => {} }),
});

// ── Signalling: gossip through the relay, as the app does ──
const info = await (await fetch(`http://${relay}:9092/relay-info`)).json() as { peerId: string };
const relayAddr = `/ip4/${relay}/tcp/9090/ws`;
applyGossipsubCompat();
const keyFile = join(dir, 'peer.key');
const privateKey = existsSync(keyFile) ? privateKeyFromProtobuf(readFileSync(keyFile)) : await generateKeyPair('Ed25519');
writeFileSync(keyFile, privateKeyToProtobuf(privateKey), { mode: 0o600 });
const node = await createLibp2p({
  privateKey,
  connectionGater: { denyDialMultiaddr: () => false },
  transports: [webSockets()],
  connectionEncrypters: [noise()],
  streamMuxers: [yamux()],
  services: {
    identify: identify(), ping: ping(),
    pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, directConnectTicks: 10,
      directPeers: (process.env.NO_DIRECT ? [] : [{ id: peerIdFromString(info.peerId), addrs: [multiaddr(relayAddr)] }]) as any }) as any,
  },
});
await node.dial(multiaddr(`${relayAddr}/p2p/${info.peerId}`) as any);
const peerId = node.peerId.toString();
// FORWARDED: browsers are told the forwarder's ports (forward.mts) in place of our own.
function advertised<H extends { send(m: { to: string; data: unknown }): void }>(hub: H): H {
  const send = hub.send.bind(hub); const own = / (42\d{3}) typ host/g;
  if (process.env.FORWARDED) hub.send = (m) => send(JSON.parse(JSON.stringify(m).replace(own, (_, port) => ` ${Number(port) - SERVER_PORT + PUBLIC_PORT} typ host`)));
  return hub;
}
if (process.env.FORWARDED) spawn(process.execPath, ['forward.mjs', process.env.BIND!], { stdio: 'inherit' });
const hub1 = new GossipSubHub(gossipSubAdapter(node.services.pubsub as any, peerId, 'testnet'));
const network = new Network({ hub: advertised(hub1) as any });
// A second door over the relay's /smoke-hub (the app's fallback): there one page can be many visitors.
const hub2 = new RelayHub(`ws://${relay}:9092/smoke-hub`);
const network2 = new Network({ hub: advertised(hub2) as any });
for (const n of [network, network2]) n.Http.listen({ port: SMOKE_BLOCK_PORT }, handler);

// ── A channel without smoke's NetSocket: how fast is the same connection? ──
// Label 5999; the request is JSON { bytes, msg, queue, poll }.
const next = (dc: any) => new Promise<any>((r) => dc.addEventListener('message', (e: any) => r(e.data), { once: true }));
(network as any).WebRtc.listen({ port: 5999 }, async (_peer: any, dc: any) => {
  const { bytes, msg, queue, poll } = JSON.parse(String(await next(dc)));
  const buf = noiseBytes(msg);
  dc.bufferedAmountLowThreshold = queue / 2;
  for (let sent = 0; sent < bytes && dc.readyState === 'open'; sent += msg) {
    if (poll) {   // as smoke waits (net/socket.mjs): a timer before EVERY message, even with nothing queued
      await new Promise<void>((r) => { const timer = setInterval(() => { if (dc.bufferedAmount <= queue) { clearInterval(timer); r(); } }); });
    } else while (dc.bufferedAmount > queue) {
      await new Promise<void>((r) => dc.addEventListener('bufferedamountlow', () => r(), { once: true }));
    }
    dc.send(buf);
  }
});

// ── Control, loopback only ──
const status = (key: string) => !existsSync('/proc/self/status') ? -1 : Number(new RegExp(`${key}:\\s+(\\d+)`).exec(readFileSync('/proc/self/status', 'utf8'))?.[1] ?? -1);
createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://x');
  const reply = (v: unknown) => res.end(JSON.stringify(v));
  try {
    if (url.pathname === '/info') return reply({ peerId, hubAddress: await hub2.address(), blocks, node: process.version, arch: process.arch });
    if (url.pathname === '/stats') {
      (globalThis as any).gc?.();
      await new Promise((r) => setTimeout(r, 200));
      (globalThis as any).gc?.();
      const real = (n: Network) => n.WebRtc.stats().filter((p: any) => !p.localAddress.startsWith('loopback'));
      return reply({
        peers: real(network).length, hubPeers: real(network2).length,
        channels: [...real(network), ...real(network2)].reduce((s: number, p: any) => s + p.channelCount, 0),
        rssMB: Math.round(process.memoryUsage().rss / 1048576), heapMB: +(process.memoryUsage().heapUsed / 1048576).toFixed(1),
        threads: status('Threads'), fds: existsSync('/proc/self/fd') ? readdirSync('/proc/self/fd').length : -1, cpuMs: Math.round(process.cpuUsage().user / 1000 + process.cpuUsage().system / 1000),
      });
    }
    if (url.pathname === '/pull') {   // the server reads a block FROM a browser
      const peer = url.searchParams.get('peer')!; const cid = url.searchParams.get('cid')!;
      const t = performance.now();
      const r = await network.Http.fetch(`http://${peer}:${SMOKE_BLOCK_PORT}/block/${cid}`);
      const got = await computeCID(new Uint8Array(await r.arrayBuffer()));
      return reply({ ok: got === cid, ms: performance.now() - t });
    }
    if (url.pathname === '/stop') { reply({}); for (const n of [network, network2]) n.WebRtc.dispose(); setTimeout(() => process.exit(0), 300); return; }
    if (url.pathname === '/kill') { process.kill(process.pid, 'SIGKILL'); return; }
    res.statusCode = 404; reply({});
  } catch (e) { reply({ ok: false, error: e instanceof Error ? e.message : String(e) }); }
}).listen(control, '127.0.0.1', () => console.log(`READY ${peerId}`));
process.on('unhandledRejection', (e) => console.error('UNHANDLED', e instanceof Error ? e.message : e));
