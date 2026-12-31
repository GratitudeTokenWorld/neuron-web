// @vitest-environment node
/** Real connections on 127.0.0.1: a relay with the options relay/p2p.ts gives it, clients with the app's. */
import { afterEach, describe, expect, it } from 'vitest';
import { createLibp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { identify } from '@libp2p/identify';
import { gossipsub, type GossipSub } from '@chainsafe/libp2p-gossipsub';
import { applyGossipsubCompat } from './gossipsub-compat';
import { followSubscribers, graftSubscriber, RELAY_MESH } from './gossip-hub';

applyGossipsubCompat();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
type Node = Awaited<ReturnType<typeof createLibp2p>>;
const nodes: Node[] = [];
afterEach(async () => { await Promise.all(nodes.splice(0).map(n => n.stop())); });

async function node(listen: string[], mesh: object): Promise<Node> {
  const n = await createLibp2p({
    transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], addresses: { listen },
    connectionManager: { inboundConnectionThreshold: 1_000 },   // all from one address here
    connectionGater: { denyDialMultiaddr: () => false },
    services: { identify: identify(), pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, runOnLimitedConnection: true, ...mesh }) as unknown as () => unknown },
  } as Parameters<typeof createLibp2p>[0]);
  nodes.push(n);
  return n;
}
const ps = (n: Node) => (n.services as unknown as { pubsub: GossipSub }).pubsub;
async function hub() {
  const relay = await node(['/ip4/127.0.0.1/tcp/0/ws'], RELAY_MESH);
  followSubscribers(ps(relay), () => true);
  const client = async () => { const c = await node([], {}); await c.dial(relay.getMultiaddrs()[0]!); return c; };
  return { relay, client };
}
/** What each client receives on `topic`, as text. */
const hear = (c: Node, topic: string) => {
  const got: string[] = [];
  ps(c).addEventListener('message', e => { if (e.detail.topic === topic) got.push(new TextDecoder().decode(e.detail.data)); });
  return got;
};
const until = async (ok: () => boolean, ms = 5_000) => { for (const t = Date.now(); !ok(); await sleep(5)) if (Date.now() - t > ms) throw new Error('not in time'); };

describe('a relay as the hub of its clients', () => {
  it('hands every message to every one of 24 subscribers, and at once, not at the next one-second beat', async () => {
    const { client } = await hub();
    const clients: Node[] = [];
    for (let i = 0; i < 24; i++) clients.push(await client());
    const heard = clients.map(c => hear(c, 't'));
    for (const c of clients) ps(c).subscribe('t');
    await sleep(1_500);
    const took: number[] = [];
    for (let i = 0; i < 12; i++) {
      const t = performance.now();
      await ps(clients[0]!).publish('t', new TextEncoder().encode(`m${i}`));
      await until(() => heard.slice(1).every(h => h.includes(`m${i}`)));
      took.push(performance.now() - t);
      await sleep(70);   // drifts through the beat
    }
    took.sort((a, b) => a - b);
    expect(took[6]).toBeLessThan(250);   // waiting for the beat, the median is over 500
  }, 60_000);

  it('a subscriber gets what is published right after it joined a topic the relay carries already', async () => {
    const { relay, client } = await hub();
    const [a, b] = [await client(), await client()];
    for (let i = 0; i < 6; i++) {
      const topic = `t${i}`, heard = hear(b, topic);
      ps(a).subscribe(topic);
      ps(b).subscribe(topic);   // before the relay's own subscription reaches it, so it cannot ask to be taken in
      await until(() => ps(relay).getSubscribers(topic).length === 2 && ps(a).getSubscribers(topic).length === 1);
      await sleep(50);   // the relay's stream back to a client that has only just connected
      await ps(a).publish(topic, new TextEncoder().encode('first'));
      await until(() => heard.length === 1, 3_500);
    }
  }, 60_000);

  it('takes in nobody it backs off from, with a bad score, without a stream, or on a topic it does not carry', () => {
    const now = 1_000, sent: string[] = [];
    const g = {
      mesh: new Map([['t', new Set<string>(['in'])]]), backoff: new Map([['t', new Map([['pruned', now + 1], ['long ago', now - 1]])]]),
      streamsOutbound: new Map(['in', 'pruned', 'long ago', 'bad', 'good'].map(x => [x, {}])),
      score: { score: (id: string) => id === 'bad' ? -1 : 0, graft: () => {} }, sendGraft: (id: string) => { sent.push(id); },
    };
    expect(['in', 'pruned', 'bad', 'no stream', 'long ago', 'good'].map(id => graftSubscriber(g, id, 't', now))).toEqual([false, false, false, false, true, true]);
    expect(graftSubscriber(g, 'good', 'other', now)).toBe(false);
    expect(sent).toEqual(['long ago', 'good']);
  });
});
