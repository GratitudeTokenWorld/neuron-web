/**
 * How long a message takes from one client to another through one relay, and how many are lost: as it was until 2026-12-31
 * (the relay a gossip DIRECT PEER of its clients) and with src/network/gossip-hub.ts. Everything in this process on 127.0.0.1: the relay's gossip options are those of
 * relay/p2p.ts, the client's those of src/network/libp2p-network.ts. No distance, no TLS: it shows waiting, not travel.
 *   npx tsx scripts/gossip-delay.mts [clients on one topic, default 2,30]
 */
import { createLibp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { identify } from '@libp2p/identify';
import { gossipsub } from '@chainsafe/libp2p-gossipsub';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { followSubscribers, RELAY_MESH } from '../src/network/gossip-hub';
import { applyGossipsubCompat } from '../src/network/gossipsub-compat';

applyGossipsubCompat();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
const base = { transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], connectionGater: { denyDialMultiaddr: () => false } };

type Mode = { name: string; direct: boolean; hub: boolean };
const MODES: Mode[] = [
  { name: 'before                ', direct: true, hub: false },
  { name: 'client alone          ', direct: false, hub: false },
  { name: 'old client, new relay ', direct: true, hub: true },
  { name: 'both                  ', direct: false, hub: true },
];

async function startRelay(privateKey: Any, hub: boolean, port = 0): Promise<Any> {
  const node: Any = await createLibp2p({ ...base, privateKey, addresses: { listen: [`/ip4/127.0.0.1/tcp/${port}/ws`] }, connectionManager: { maxConnections: 1000, inboundConnectionThreshold: 1000 },
    services: { identify: identify(), pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, runOnLimitedConnection: true, ...(hub ? RELAY_MESH : {}) }) as Any } } as Any);
  // As the relay does: it joins what its clients join.
  if (hub) followSubscribers(node.services.pubsub, () => true);
  else node.services.pubsub.addEventListener('subscription-change', (e: Any) => { for (const s of e.detail.subscriptions) if (s.subscribe) node.services.pubsub.subscribe(s.topic); });
  return node;
}
async function startClient(relay: Any, direct: boolean): Promise<Any> {
  const addr = relay.getMultiaddrs()[0];
  const directPeers = direct ? [{ id: relay.peerId, addrs: [addr] }] : [];
  const node: Any = await createLibp2p({ ...base, services: { identify: identify(),
    pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, directPeers, runOnLimitedConnection: true, directConnectTicks: 10 }) as Any } } as Any);
  await node.dial(addr);
  return node;
}
const show = (a: number[], want: number) => {
  const s = [...a].sort((x, y) => x - y), at = (q: number) => s.length ? `${s[Math.min(s.length - 1, Math.floor(q * s.length))]!.toFixed(0)} ms` : '-';
  return `median ${at(0.5)}, 95 % ${at(0.95)}, worst ${at(1)}, lost ${want - a.length} of ${want}`;
};

/** `sender` publishes `n` messages at random moments; every other client notes when each arrives. */
async function measure(clients: Any[], topic: string, n: number): Promise<{ took: number[]; want: number }> {
  const sent = new Map<string, number>(), took: number[] = [];
  const undo = clients.slice(1).map(c => {
    const on = (e: Any) => { const t = e.detail.topic === topic && sent.get(new TextDecoder().decode(e.detail.data)); if (t) took.push(performance.now() - t); };
    c.services.pubsub.addEventListener('message', on);
    return () => c.services.pubsub.removeEventListener('message', on);
  });
  for (let i = 0; i < n; i++) {
    const id = `${topic}-${i}-${Math.random()}`;
    sent.set(id, performance.now());
    await clients[0].services.pubsub.publish(topic, new TextEncoder().encode(id)).catch(() => {});
    await sleep(100 + Math.random() * 400);
  }
  await sleep(4_000);
  for (const u of undo) u();
  return { took, want: n * (clients.length - 1) };
}

async function scenario({ name: mode, direct, hub }: Mode, count: number): Promise<string[]> {
  const name = `${mode} ${String(count).padStart(3)} clients`, out: string[] = [];
  const key = await generateKeyPair('Ed25519');
  let relay = await startRelay(key, hub);
  const port = Number(/tcp\/(\d+)/.exec(relay.getMultiaddrs()[0].toString())![1]);
  const clients: Any[] = [];
  for (let i = 0; i < count; i++) clients.push(await startClient(relay, direct));
  // At once after joining, as a dial's signals are, then settled.
  for (const c of clients) c.services.pubsub.subscribe('t');
  await sleep(300);
  let r = await measure(clients, 't', 4);
  out.push(`${name}  just joined: ${show(r.took, r.want)}`);
  r = await measure(clients, 't', 30);
  out.push(`${name}  settled:     ${show(r.took, r.want)}`);
  await relay.stop();
  relay = await startRelay(key, hub, port);
  // The app's own reconnect dials again; so does this.
  await sleep(500);
  for (const c of clients) await c.dial(relay.getMultiaddrs()[0]).catch(() => {});
  await sleep(2_000);
  r = await measure(clients, 't', 15);
  out.push(`${name}  relay again: ${show(r.took, r.want)}`);
  await Promise.all([...clients, relay].map(n => n.stop()));
  return out;
}

const counts = (process.argv[2] ?? '2,30').split(',').map(Number);
for (const lines of await Promise.all(counts.flatMap(n => MODES.map(m => scenario(m, n))))) for (const l of lines) console.log(l);
process.exit(0);
